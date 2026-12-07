"""Local-only backup coordinator. The backup API accepts fixed operations over a local Unix socket."""

import datetime as dt
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import socketserver
import threading

import oss2
import psycopg
from installation import Existing, Installation, atomic_json
from objects import Cloud, NAME, REGION


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat()


class Jobs:
    def __init__(self, installation):
        self.install = installation
        self.lock = threading.Lock()
        self.busy = threading.Lock()
        self.file = installation.private / "operations.json"
        self.states = json.loads(self.file.read_text()) if self.file.exists() else {}
        for uid, state in list(self.states.items()):
            if state["state"] in ("checking", "saving", "restoring"):
                self.set(uid, "failed", "上次操作中断，可重新检测或备份。", state.get("location"))
        journal = installation.private / "cutover.json"
        if journal.exists():
            cut = json.loads(journal.read_text())
            self.install.finish(cut)
            location = self.states.get(cut["uid"], {}).get("location")
            self.set(cut["uid"], "restored", "平台数据已导入，请用原平台账号重新登录。", location)

    def set(self, uid, state, message, location):
        with self.lock:
            result = {"state": state, "message": message, "updatedAt": now(), "location": location}
            updated = {**self.states, uid: result}
            atomic_json(self.file, updated)
            self.states = updated
            return result

    def accept(self, input):
        uid = input.get("accountUid", "")
        action = input.get("action")
        if (
            not isinstance(uid, str)
            or not re.fullmatch("[0-9]{1,32}", uid)
            or action not in ("status", "bind", "discover", "backup")
        ):
            raise ValueError("操作无效")
        if action == "status":
            return {"state": "idle", "message": "", "location": None, **self.states.get(uid, {})}
        if not self.busy.acquire(blocking=False):
            raise Busy("已有备份或恢复作业正在执行，请在结束后重试。")
        try:
            if (self.install.private / "cutover.json").exists():
                raise Busy("上次导入正在切换，请先恢复本机备份服务。")
            location = self.states.get(uid, {}).get("location")
            if action == "bind":
                name, region = input.get("bucket"), input.get("regionId")
                if not isinstance(name, str) or not NAME.fullmatch(name):
                    raise ValueError("请输入有效的 OSS 存储桶名称。")
                if not isinstance(region, str) or len(region) > 64 or not REGION.fullmatch(region):
                    raise ValueError("请输入有效的 OSS 桶地域。")
                location = {"bucket": name, "regionId": region}
            if not location:
                raise ValueError("请先绑定备份存储桶。")
            account = {**input, **location}
            cloud = Cloud(account)
            saving = action == "backup"
            state = self.set(uid, "saving" if saving else "checking",
                             "正在备份平台数据。" if saving else "正在检测所绑定桶中的平台备份。", location)
            threading.Thread(target=self.work, args=(uid, action, account, cloud, location), daemon=False).start()
            return state
        except BaseException:
            self.busy.release()
            raise

    def work(self, uid, action, account, cloud, location):
        def progress(state, message):
            return self.set(uid, state, message, location)

        try:
            if action == "backup":
                meta = self.install.backup(cloud)
                progress(
                    "saved",
                    f"备份已保存至 {meta['bucket']}，共 {meta['size']:,} 字节。",
                )
            else:
                record = cloud.latest(cloud.destination(), cloud.region)
                if not record:
                    progress("empty", "此桶中尚无该账号的完整平台备份。")
                    return
                imported = self.install.runtime / "imported.json"
                if (
                    imported.is_file()
                    and json.loads(imported.read_text()).get("id") == record["id"]
                ):
                    progress("restored", "本机已导入这份备份。")
                    return
                self.install.restore(
                    cloud,
                    record,
                    account,
                    progress,
                )
                progress("restored", "平台数据已导入。请用原平台账号重新登录。")
        except Existing:
            progress("existing", "已找到备份。本机已有平台数据，已保留当前内容。")
        except oss2.exceptions.NoSuchBucket:
            progress("failed", "找不到绑定的 OSS 存储桶，请核对桶名和地域。")
        except (oss2.exceptions.ServerError, oss2.exceptions.RequestError):
            progress(
                "failed",
                "OSS 文件读写失败，请核对存储桶区域和备份目录的访问权限。",
            )
        except psycopg.errors.LockNotAvailable:
            progress("failed", "平台正在写入，请在操作结束后重试。")
        except ValueError as err:
            # Never forward SDK details, connection strings, paths or database contents.
            message = str(err)
            progress(
                "failed",
                message
                if re.fullmatch(r"[\u3000-\u9fffA-Za-z 。，、]{1,110}", message)
                else "备份数据或部署配置未通过校验。",
            )
        except Exception as err:
            print("platform backup operation failed:", type(err).__name__, flush=True)
            progress("failed", "平台数据操作未完成，请查看本机备份服务状态。")
        finally:
            self.busy.release()


class Busy(Exception):
    pass


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.path != "/operations" or not 0 < size <= 8192:
                raise ValueError()
            state = self.server.jobs.accept(json.loads(self.rfile.read(size)))
            code = 200
        except Busy as err:
            state = {"message": str(err)}
            code = 409
        except (ValueError, KeyError, TypeError) as err:
            message = str(err)
            state = {"message": message if re.fullmatch(r"[\u3000-\u9fffA-Za-z 。，、]{1,80}", message) else "备份请求无效。"}
            code = 400
        body = json.dumps(state, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    os.umask(0o077)
    root = os.environ.get("PLATFORM_BACKUP_ROOT", "/var/lib/cyber-range-backup")
    project = os.environ["PLATFORM_BACKUP_PROJECT"]
    path = Path(
        os.environ.get("PLATFORM_BACKUP_SOCKET", "/run/cyber-range-backup/agent.sock")
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    # Only one coordinator may run for an installation, including during recovery after a restart.
    import fcntl

    installation = Installation(root, project)
    lock = (installation.private / "agent.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    jobs = Jobs(installation)
    path.unlink(missing_ok=True)
    with socketserver.ThreadingUnixStreamServer(str(path), Handler) as server:
        os.chmod(path, 0o660)
        server.jobs = jobs
        server.serve_forever()
