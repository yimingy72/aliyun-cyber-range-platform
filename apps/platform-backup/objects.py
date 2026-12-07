"""A completed record is published only after the encrypted object can be read back."""

import hashlib
import json
import re
import uuid
from pathlib import Path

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

    def authority(self, bucket, create=False, installation=None):
        return ReceiptAuthority(
            bucket,
            self.uid,
            HEADERS,
            create=create,
            installation=installation,
        )

    def destination(self):
        if not self.default_bucket:
            raise ValueError("请先在基础配置中指定 OSS 存储桶")
        return self.bucket(self.default_bucket, self.region)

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
        obj = bucket.get_object(latest.key)
        if obj.content_length > 8192 or obj.headers.get(
            "x-oss-server-side-encryption"
        ) not in (
            "AES256",
            "KMS",
        ):
            raise ValueError("备份记录的保护方式无效")
        raw = obj.read(8193)
        data = json.loads(raw)
        self.validate(data, latest.key.rsplit("/", 1)[1][:-5])
        self.authority(bucket).verify(data)
        return {**data, "bucket": bucket.bucket_name, "region": region}

    def discover(self):
        locations = Path(__file__).with_name("platform-backup-locations.json")
        denied = 0
        if locations.is_file():
            account = hashlib.sha256(self.uid.encode("ascii")).hexdigest()
            location = json.loads(locations.read_bytes()).get(account)
            if location:
                region = location["region"]
                try:
                    record = self.latest(self.bucket(location["bucket"], region), region)
                except oss2.exceptions.AccessDenied:
                    denied += 1
                else:
                    if record:
                        return record
        service = oss2.Service(
            self.auth,
            "https://oss-" + self.region + ".aliyuncs.com",
            region=self.region,
        )
        found = []
        try:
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
        except oss2.exceptions.AccessDenied:
            raise ValueError(
                "无法列出账号下的存储桶，请在基础配置中指定原备份桶后重新检测"
            ) from None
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
        headers = authority.storage_headers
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
        bucket.put_object(self.prefix + "commits/" + backup_id + ".json", receipt, headers=headers)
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
