import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import zipfile

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from objects import Cloud, digest_file

KEYS = (
    "IDENTITY_CREDENTIAL_ENCRYPTION_KEY",
    "CLOUD_CREDENTIALS_ENCRYPTION_KEY",
    "PLATFORM_IMAGE_SECRET_KEY",
    "KEYCLOAK_PROVISIONER_CLIENT_ID",
    "KEYCLOAK_PROVISIONER_CLIENT_SECRET",
    "OIDC_UNIFIED_CLIENT_UUID",
)
ATTACHMENT = re.compile(
    r"training/([a-z0-9][a-z0-9-]{0,30})/(question-attachments|teacher-wp)/([0-9a-f]{32})/(?:(\d{1,32})\.([a-z0-9-]+)\.([a-z0-9-]+)\.(\d+)/)?[a-f0-9]{64}"
)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def unpack64(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def decode_credential(text, key, binding):
    if not text.startswith("cloud-credential:v1:"):
        return text
    iv, tag, body = map(unpack64, text.removeprefix("cloud-credential:v1:").split("."))
    return (
        AESGCM(bytes.fromhex(key)).decrypt(iv, body + tag, json_bytes(binding)).decode()
    )


def encode_credential(secret, key, binding):
    iv = os.urandom(12)
    data = AESGCM(bytes.fromhex(key)).encrypt(iv, secret.encode(), json_bytes(binding))
    return "cloud-credential:v1:" + ".".join(
        base64.urlsafe_b64encode(x).decode().rstrip("=")
        for x in (iv, data[-16:], data[:-16])
    )


def inventory(conn):
    files = conn.execute('''SELECT "objectKey",size,sha256,"cloudWorkspaceId" FROM "TeachingQuestionAttachment" WHERE "verifiedAt" IS NOT NULL OR "linkedAt" IS NOT NULL
        UNION SELECT "objectKey",size,sha256,"cloudWorkspaceId" FROM "TeachingQuestionWp"''').fetchall()
    contexts = {}
    for key, size, digest, workspace in files:
        match = ATTACHMENT.fullmatch(key)
        if (
            not match
            or match[3] != hashlib.sha256(workspace.encode()).hexdigest()[:32]
            or not re.fullmatch("[a-f0-9]{64}", digest)
        ):
            raise ValueError("教学文件来源不完整，备份未发布")
        if match[4] and (workspace, match[4], match[5]) not in contexts:
            row = conn.execute(
                """SELECT "accessKeyId","accessKeySecret" FROM "CloudAccountContext" WHERE "cloudWorkspaceId"=%s AND "accountUid"=%s AND "regionId"=%s AND provider='alibaba_cloud' AND status='ready' """,
                (workspace, match[4], match[5]),
            ).fetchone()
            if row:
                contexts[(workspace, match[4], match[5])] = row
    return files, contexts


def business_files(source, workspaces=False):
    for root, dirs, files in os.walk(source, followlinks=False):
        directory = Path(root)
        if workspaces:
            caches = {".terraform"}
            if directory == source:
                caches.add("provider-mirror-unpacked")
            dirs[:] = [
                name
                for name in dirs
                if name not in caches or (directory / name).is_symlink()
            ]
        for name in [*dirs, *files]:
            path = directory / name
            metadata = path.lstat()
            if (
                not workspaces
                and path == source / "sync.sock"
                and stat.S_ISSOCK(metadata.st_mode)
            ):
                continue
            if not (stat.S_ISREG(metadata.st_mode) or stat.S_ISDIR(metadata.st_mode)):
                raise ValueError("业务目录含有未识别的文件类型")
            yield path, metadata


def file_stamps(source, exclude_provider_cache=False):
    return {
        str(path.relative_to(source)): (
            st.st_ino,
            st.st_size,
            st.st_mtime_ns,
            st.st_ctime_ns,
        )
        for path, st in business_files(source, exclude_provider_cache)
    }


def copy_files(source, target, exclude_provider_cache=False):
    target.mkdir(parents=True, exist_ok=True)
    for path, metadata in business_files(source, exclude_provider_cache):
        dest = target / path.relative_to(source)
        if stat.S_ISDIR(metadata.st_mode):
            dest.mkdir(exist_ok=True)
        else:
            with path.open("rb") as inp, dest.open("xb") as out:
                shutil.copyfileobj(inp, out, 1024 * 1024)
            dest.chmod(0o700 if metadata.st_mode & 0o100 else 0o600)


def save_attachments(files, contexts, env, restored, dest):
    dest.mkdir()
    for key, size, digest, workspace in files:
        hashed = hashlib.sha256(key.encode()).hexdigest()
        copy = dest / hashed
        prior = restored / hashed
        if prior.is_file():
            shutil.copyfile(prior, copy)
        else:
            match = ATTACHMENT.fullmatch(key)
            if match[4]:
                uid, region, bucket = match[4], match[5], match[6]
                cred = contexts.get((workspace, uid, region))
                if not cred:
                    raise ValueError("教学文件的原账号不可读")
                secret = decode_credential(
                    cred[1],
                    env.get("CLOUD_CREDENTIALS_ENCRYPTION_KEY", ""),
                    ["alibaba_cloud", uid, region, cred[0]],
                )
                cloud = Cloud(
                    dict(
                        accountUid=uid,
                        regionId=region,
                        accessKeyId=cred[0],
                        accessKeySecret=secret,
                    )
                )
                obj = cloud.bucket(bucket, region)
                info = cloud.verify_private(obj)
                import datetime as dt

                if int(
                    dt.datetime.fromisoformat(
                        info.creation_date.replace("Z", "+00:00")
                    ).timestamp()
                    * 1000
                ) != int(match[7]):
                    raise ValueError("教学文件所用的原存储桶已变化")
            elif env.get("TEACHING_ATTACHMENT_STORAGE") == "local-preview":
                root = Path(env["TEACHING_ATTACHMENT_LOCAL_ROOT"])
                shutil.copyfile(root / key, copy)
                obj = None
            else:
                import oss2

                region = env["TEACHING_ATTACHMENT_OSS_REGION"]
                bucket = env["TEACHING_ATTACHMENT_OSS_BUCKET"]
                token = env.get("TEACHING_ATTACHMENT_OSS_SESSION_TOKEN")
                auth = (
                    oss2.StsAuth(
                        env["TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID"],
                        env["TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET"],
                        token,
                        auth_version="v4",
                    )
                    if token
                    else oss2.AuthV4(
                        env["TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID"],
                        env["TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET"],
                    )
                )
                obj = oss2.Bucket(
                    auth,
                    "https://oss-" + region + ".aliyuncs.com",
                    bucket,
                    region=region,
                )
            if obj is not None:
                stream = obj.get_object(key)
                if stream.content_length != size:
                    raise ValueError("教学文件大小与题目记录不符")
                with copy.open("xb") as out:
                    shutil.copyfileobj(stream, out, 1024 * 1024)
        if copy.stat().st_size != size or digest_file(copy) != digest:
            raise ValueError("教学文件内容与题目记录不符")


def pack(folder, dest):
    with zipfile.ZipFile(
        dest, "x", zipfile.ZIP_DEFLATED, compresslevel=3, allowZip64=True
    ) as archive:
        for path in sorted(folder.rglob("*")):
            archive.write(path, path.relative_to(folder).as_posix())


def unpack(source, folder):
    folder.mkdir()
    seen = set()
    with zipfile.ZipFile(source) as archive:
        if (
            sum(i.file_size for i in archive.infolist())
            > shutil.disk_usage(folder).free
        ):
            raise ValueError("导入暂存空间不足")
        for entry in archive.infolist():
            name = entry.filename.rstrip("/")
            p = PurePosixPath(name)
            if (
                not p.parts
                or name != str(p)
                or p.is_absolute()
                or ".." in p.parts
                or "\\" in name
                or "\x00" in name
                or name in seen
                or p.parts[0]
                not in {
                    "platform",
                    "identity",
                    "workspaces",
                    "catalogue",
                    "attachments",
                    "manifest.json",
                    "keys.json",
                }
            ):
                raise ValueError("备份中包含无效路径")
            seen.add(name)
            path = folder / p
            if entry.is_dir():
                path.mkdir(parents=True, exist_ok=True)
                continue
            if stat.S_ISLNK(entry.external_attr >> 16):
                raise ValueError("备份中包含符号链接")
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as src, path.open("xb") as out:
                shutil.copyfileobj(src, out, 1024 * 1024)
            if (
                p.parts[0] in ("workspaces", "catalogue")
                and entry.external_attr >> 16 & 0o100
            ):
                path.chmod(0o700)
    for n in ("platform", "identity", "workspaces", "catalogue", "attachments"):
        if not (folder / n).is_dir():
            raise ValueError("备份缺少必要内容")
