import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qsl

import oss2
from objects import Cloud


class Bucket:
    """An isolated OSS transport fixture; all cryptography and publication code is real."""

    bucket_name = "training-fixture"
    region = "cn-beijing"

    def __init__(self):
        self.objects = {}
        self.owned = "123"
        self.policy = {"Statement": []}

    def get_bucket_info(self):
        return SimpleNamespace(
            owner=SimpleNamespace(id=self.owned),
            name=self.bucket_name,
            location="oss-" + self.region,
            acl=SimpleNamespace(grant="private"),
        )

    def get_bucket_policy(self):
        return SimpleNamespace(policy=json.dumps(self.policy))

    def get_object_acl(self, key):
        return SimpleNamespace(acl=self.objects[key][1]["x-oss-object-acl"])

    def get_object_tagging(self, key):
        return SimpleNamespace(
            tag_set=SimpleNamespace(
                tagging_rule=dict(parse_qsl(self.objects[key][1]["x-oss-tagging"]))
            )
        )

    def get_object(self, key):
        if key not in self.objects:
            raise oss2.exceptions.NoSuchKey(404, {}, "fixture", {"Code": "NoSuchKey"})
        value, headers = self.objects[key]
        stream = io.BytesIO(value)
        stream.content_length = len(value)
        stream.headers = headers
        return stream

    def put_object(self, key, data, headers):
        if key in self.objects:
            raise AssertionError("Attempted to overwrite a recovery object")
        self.objects[key] = (data, headers)


class TransferTest(unittest.TestCase):
    def test_new_key_for_same_cloud_account_restores_an_authenticated_encrypted_snapshot(
        self,
    ):
        bucket = Bucket()
        args = dict(
            accountUid="123",
            regionId=bucket.region,
            bucket=bucket.bucket_name,
            accessKeyId="fixture",
            accessKeySecret="test-a",
        )
        source = Cloud(args)
        target = Cloud({**args, "accessKeyId": "another", "accessKeySecret": "test-b"})

        def items(b, prefix, max_keys=100):
            return iter(
                SimpleNamespace(key=k, last_modified=i)
                for i, k in enumerate(b.objects)
                if k.startswith(prefix)
            )

        def upload(b, k, path, headers, **kw):
            b.put_object(k, Path(path).read_bytes(), headers)

        with (
            tempfile.TemporaryDirectory() as work,
            patch.object(Cloud, "bucket", return_value=bucket),
            patch.object(oss2, "ObjectIterator", side_effect=items),
            patch.object(oss2, "resumable_upload", side_effect=upload),
        ):
            root = Path(work)
            archive = root / "source.zip"
            archive.write_bytes("班级、题库、参考答案".encode() * 100)
            original = {"installation": "a" * 32, "createdAt": "2026-12-04T00:00:00Z"}
            self.assertIsNone(target.latest(bucket, bucket.region))
            source.publish(archive, original)
            record = target.latest(bucket, bucket.region)
            dest = root / "new-host.zip"
            target.download(record, dest)
            self.assertEqual(archive.read_bytes(), dest.read_bytes())
            data_key = next(k for k in bucket.objects if "/data/" in k)
            self.assertNotIn("参考答案".encode(), bucket.objects[data_key][0])
            self.assertNotIn("test-a", json.dumps(record))
            bad = {**record, "installation": "f" * 32}
            self.assertRaises(ValueError, target.download, bad, root / "wrong.zip")
            encrypted, headers = bucket.objects[data_key]
            bucket.objects[data_key] = (
                bytes([encrypted[0] ^ 1]) + encrypted[1:],
                headers,
            )
            self.assertRaises(ValueError, target.download, record, root / "corrupt.zip")
            self.assertFalse((root / "corrupt.zip").exists())
            bucket.policy = {
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Principal": "*",
                        "Resource": "acs:oss:*:*:training-fixture/platform-recovery-keys/*",
                    }
                ]
            }
            self.assertRaises(ValueError, source.destination)


if __name__ == "__main__":
    unittest.main()
