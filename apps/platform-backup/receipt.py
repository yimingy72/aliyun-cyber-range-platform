"""The recovery key stays in a separate, private OSS prefix. No source-host secret is needed."""

import base64
import hashlib
import hmac
import json
import os
import re

import oss2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


def canonical(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode()


def encode(value):
    return base64.b64encode(value).decode("ascii")


def decode(value):
    return base64.b64decode(value, validate=True)


class ReceiptAuthority:
    def __init__(self, bucket, uid, storage_headers, create=False, installation=None):
        path = f"platform-recovery-keys/v1/{uid}/authority"
        try:
            obj = bucket.get_object(path)
        except oss2.exceptions.NoSuchKey:
            if not create:
                raise ValueError("缺少平台恢复密钥对象") from None
            if next(
                iter(
                    oss2.ObjectIterator(
                        bucket,
                        prefix=f"platform-recovery/v1/{uid}/commits/",
                        max_keys=1,
                    )
                ),
                None,
            ):
                raise ValueError("已有备份的恢复密钥缺失，不能替换")
            try:
                bucket.put_object(
                    path,
                    os.urandom(32),
                    headers={
                        **storage_headers,
                        "x-oss-meta-platform-installation": installation,
                    },
                )
            except oss2.exceptions.ServerError as err:
                if err.status != 409:
                    raise
            obj = bucket.get_object(path)
        encryption = obj.headers.get("x-oss-server-side-encryption")
        if obj.content_length != 32 or encryption not in ("AES256", "KMS"):
            raise ValueError("恢复密钥对象校验失败")
        self.storage_headers = {**storage_headers, "x-oss-server-side-encryption": encryption}
        kms_key = obj.headers.get("x-oss-server-side-encryption-key-id")
        if encryption == "KMS" and kms_key:
            self.storage_headers["x-oss-server-side-encryption-key-id"] = kms_key
        self.installation = obj.headers.get("x-oss-meta-platform-installation", "")
        if (
            not re.fullmatch("[a-f0-9]{32}", self.installation)
            or installation
            and self.installation != installation
        ):
            raise ValueError("此桶已经属于另一套平台备份，请先在空白服务器导入")
        secret = obj.read(33)
        if len(secret) != 32:
            raise ValueError("恢复密钥对象不完整")
        keys = HKDF(
            algorithm=hashes.SHA256(),
            length=64,
            salt=None,
            info=b"platform-recovery/v1/keys",
        ).derive(secret)
        self.wrapping = AESGCM(keys[:32])
        self.signing = keys[32:]

    def sign(self, data):
        return hmac.new(
            self.signing,
            canonical(
                {
                    k: v
                    for k, v in data.items()
                    if k not in ("receipt", "bucket", "region")
                }
            ),
            hashlib.sha256,
        ).hexdigest()

    def verify(self, data):
        value = data.get("receipt")
        if (
            data.get("installation") != self.installation
            or not isinstance(value, str)
            or not hmac.compare_digest(self.sign(data), value)
        ):
            raise ValueError("备份来源证明校验失败")

    def seal(self, source, dest, identity):
        aad = canonical(identity)
        key = os.urandom(32)
        nonce = os.urandom(12)
        wrap_nonce = os.urandom(12)
        cipher = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
        cipher.authenticate_additional_data(aad)
        with source.open("rb") as inp, dest.open("xb") as out:
            for chunk in iter(lambda: inp.read(1024 * 1024), b""):
                out.write(cipher.update(chunk))
            out.write(cipher.finalize())
        return {
            "wrapped": encode(self.wrapping.encrypt(wrap_nonce, key, aad)),
            "wrapNonce": encode(wrap_nonce),
            "nonce": encode(nonce),
            "tag": encode(cipher.tag),
        }

    def open(self, source, dest, data):
        self.verify(data)
        identity = {k: data[k] for k in ("version", "id", "accountUid", "installation")}
        aad = canonical(identity)
        envelope = data["envelope"]
        key = self.wrapping.decrypt(
            decode(envelope["wrapNonce"]), decode(envelope["wrapped"]), aad
        )
        cipher = Cipher(
            algorithms.AES(key),
            modes.GCM(decode(envelope["nonce"]), decode(envelope["tag"])),
        ).decryptor()
        cipher.authenticate_additional_data(aad)
        # The destination lives in a private staging directory; it is consumed only after authentication.
        try:
            with source.open("rb") as inp, dest.open("xb") as out:
                for chunk in iter(lambda: inp.read(1024 * 1024), b""):
                    out.write(cipher.update(chunk))
                out.write(cipher.finalize())
        except BaseException:
            dest.unlink(missing_ok=True)
            raise
