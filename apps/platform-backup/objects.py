"""A completed record is published only after the encrypted object can be read back."""

import hashlib
import json
import re
import uuid
from urllib.parse import urlencode

import oss2
from receipt import ReceiptAuthority

NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]")
REGION = re.compile(r"[a-z]{2}-[a-z0-9-]+")
HEADERS = {
    "x-oss-object-acl": "private",
    "x-oss-server-side-encryption": "AES256",
    "x-oss-forbid-overwrite": "true",
}


def digest_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class Cloud:
    def __init__(self, account):
        self.account = account
        self.uid = account["accountUid"]
        if not re.fullmatch(r"[0-9]{1,32}", self.uid):
            raise ValueError("云账号 UID 无效")
        self.auth = oss2.AuthV4(account["accessKeyId"], account["accessKeySecret"])
        self.region = account["regionId"]
        if not REGION.fullmatch(self.region):
            raise ValueError("云区域无效")
        self.prefix = f"platform-recovery/v1/{self.uid}/"
        self.default_bucket = account.get("bucket")

    def bucket(self, name, region):
        if not NAME.fullmatch(name) or not REGION.fullmatch(region):
            raise ValueError("存储桶地址无效")
        return oss2.Bucket(
            self.auth,
            f"https://oss-{region}.aliyuncs.com",
            name,
            region=region,
            connect_timeout=10,
        )

    def verify_private(self, bucket):
        try:
            info = bucket.get_bucket_info()
        except oss2.exceptions.AccessDenied:
            raise ValueError(
                "阿里云拒绝读取存储桶信息，请确认桶属于当前主账号且绑定凭据有读桶信息权限"
            ) from None
        if (
            info.owner.id != self.uid
            or info.name != bucket.bucket_name
            or info.location.removeprefix("oss-") != bucket.region
            or info.acl.grant != "private"
        ):
            raise ValueError("备份存储桶必须属于所选阿里云账号并已设为私有")
        return info

    def storage_headers(self, bucket):
        info = self.verify_private(bucket)
        rule = getattr(info, "bucket_encryption_rule", None)
        headers = dict(HEADERS)
        if getattr(rule, "sse_algorithm", None) == "KMS":
            headers["x-oss-server-side-encryption"] = "KMS"
            if rule.kms_master_keyid:
                headers["x-oss-server-side-encryption-key-id"] = rule.kms_master_keyid
        return headers

    def authority(self, bucket, create=False, installation=None):
        return ReceiptAuthority(
            bucket,
            self.uid,
            self.storage_headers(bucket),
            create=create,
            installation=installation,
        )

    def verify_policy(self, bucket):
        try:
            policy = json.loads(bucket.get_bucket_policy().policy)
        except oss2.exceptions.ServerError as err:
            if err.status == 404 and err.code in ("NoSuchBucketPolicy", "NoSuchPolicy"):
                return
            if err.status == 403:
                raise ValueError(
                    "阿里云拒绝读取存储桶策略，请为绑定凭据开放读桶策略权限"
                ) from None
            raise
        statements = policy.get("Statement", [])
        if isinstance(statements, dict):
            statements = [statements]
        for statement in statements:
            if statement.get("Effect") != "Allow":
                continue
            resources = statement.get("Resource", "*")
            if isinstance(resources, str):
                resources = [resources]
            roots = [
                r.rsplit(":", 1)[-1].split("*")[0].split("?")[0] for r in resources
            ]
            protected = [
                bucket.bucket_name + "/" + prefix
                for prefix in (self.prefix, f"platform-recovery-keys/v1/{self.uid}/")
            ]
            if not any(
                path.startswith(root) or root.startswith(path)
                for path in protected
                for root in roots
            ):
                continue
            principals = statement.get("Principal", "*")
            if isinstance(principals, dict):
                principals = principals.get("ACS", "*")
            if isinstance(principals, str):
                principals = [principals]
            if not principals or any(
                p != self.uid
                and not re.fullmatch("acs:ram::" + self.uid + r":[^*]+", p)
                for p in principals
            ):
                raise ValueError("桶策略允许外部身份访问平台备份目录")

    def destination(self):
        if not self.default_bucket:
            raise ValueError("请先在基础配置中设置私有 OSS 存储桶")
        bucket = self.bucket(self.default_bucket, self.region)
        self.verify_private(bucket)
        self.verify_policy(bucket)
        return bucket

    def latest(self, bucket, region):
        try:
            rows = oss2.ObjectIterator(bucket, prefix=self.prefix + "commits/")
            entries = [
                obj
                for obj in rows
                if re.fullmatch(
                    re.escape(self.prefix) + r"commits/[0-9a-f]{32}\.json", obj.key
                )
            ]
        except oss2.exceptions.NoSuchBucket:
            return None
        if not entries:
            return None
        latest = max(entries, key=lambda obj: (obj.last_modified, obj.key))
        self.verify_private(bucket)
        self.verify_policy(bucket)
        obj = bucket.get_object(latest.key)
        if obj.content_length > 8192 or obj.headers.get(
            "x-oss-server-side-encryption"
        ) not in (
            "AES256",
            "KMS",
        ):
            raise ValueError("备份记录的保护方式无效")
        raw = obj.read(8193)
        tags = bucket.get_object_tagging(latest.key).tag_set.tagging_rule
        if (
            tags.get("PlatformBackupOwner") != self.uid
            or tags.get("PlatformBackupReceipt") != hashlib.sha256(raw).hexdigest()
        ):
            raise ValueError("缺少备份发布者的完整校验标记")
        data = json.loads(raw)
        self.validate(data, latest.key.rsplit("/", 1)[1][:-5])
        self.authority(bucket).verify(data)
        return {**data, "bucket": bucket.bucket_name, "region": region}

    def discover(self):
        service = oss2.Service(
            self.auth,
            "https://oss-" + self.region + ".aliyuncs.com",
            region=self.region,
        )
        found = []
        denied = 0
        for entry in oss2.BucketIterator(service):
            region = entry.location.removeprefix("oss-")
            if not REGION.fullmatch(region):
                continue
            bucket = self.bucket(entry.name, region)
            try:
                hit = self.latest(bucket, region)
            except oss2.exceptions.AccessDenied:
                denied += 1
                continue
            if hit:
                found.append(hit)
        if len(found) > 1:
            raise ValueError(
                "此账号有多个存储桶保存了平台备份，请在基础配置中指定要导入的桶"
            )
        if not found and denied:
            raise ValueError("部分存储桶无法读取，请指定原备份桶并检查恢复目录权限")
        return found[0] if found else None

    def validate(self, item, expected):
        if (
            not isinstance(item, dict)
            or item.get("version") != 1
            or item.get("accountUid") != self.uid
            or item.get("id") != expected
            or not re.fullmatch("[a-f0-9]{32}", expected)
        ):
            raise ValueError("备份版本或账号不匹配")
        if (
            type(item.get("size")) is not int
            or item["size"] <= 0
            or not re.fullmatch("[a-f0-9]{64}", str(item.get("sha256", "")))
        ):
            raise ValueError("备份清单无效")

    def publish(self, archive, origin):
        bucket = self.destination()
        authority = self.authority(
            bucket, create=True, installation=origin["installation"]
        )
        headers = self.storage_headers(bucket)
        backup_id = uuid.uuid4().hex
        identity = {
            "version": 1,
            "id": backup_id,
            "accountUid": self.uid,
            "installation": origin["installation"],
        }
        encrypted = archive.with_suffix(".sealed")
        envelope = authority.seal(archive, encrypted, identity)
        data = {
            **identity,
            "envelope": envelope,
            "size": encrypted.stat().st_size,
            "sha256": digest_file(encrypted),
            "createdAt": origin["createdAt"],
        }
        data["receipt"] = authority.sign(data)
        key = self.prefix + "data/" + backup_id + ".sealed"
        store = oss2.ResumableStore(root=str(archive.parent / "uploads"))
        oss2.resumable_upload(
            bucket,
            key,
            str(encrypted),
            store=store,
            headers=headers,
            multipart_threshold=16 * 1024 * 1024,
        )
        self.verify_stream(bucket, key, data)
        receipt = json.dumps(data, separators=(",", ":")).encode()
        tags = urlencode(
            {
                "PlatformBackupOwner": self.uid,
                "PlatformBackupReceipt": hashlib.sha256(receipt).hexdigest(),
            }
        )
        bucket.put_object(
            self.prefix + "commits/" + backup_id + ".json",
            receipt,
            headers={**headers, "x-oss-tagging": tags},
        )
        return {**data, "bucket": bucket.bucket_name, "region": self.region}

    def verify_stream(self, bucket, key, data, out=None):
        stream = bucket.get_object(key)
        if stream.content_length != data["size"] or stream.headers.get(
            "x-oss-server-side-encryption"
        ) not in ("AES256", "KMS"):
            raise ValueError("备份文件的大小或加密状态不符")
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
            if out:
                out.write(chunk)
        if digest.hexdigest() != data["sha256"]:
            raise ValueError("备份文件校验失败")

    def download(self, meta, path):
        self.validate(meta, meta["id"])
        bucket = self.bucket(meta["bucket"], meta["region"])
        self.verify_private(bucket)
        authority = self.authority(bucket)
        authority.verify(meta)
        encrypted = path.with_suffix(".sealed")
        try:
            with encrypted.open("xb") as out:
                self.verify_stream(
                    bucket, self.prefix + "data/" + meta["id"] + ".sealed", meta, out
                )
            authority.open(encrypted, path, meta)
        finally:
            encrypted.unlink(missing_ok=True)
