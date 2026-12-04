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
from objects import Cloud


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
                self.set(uid, "failed", "上次操作中断，可重新检测或备份。")
        journal = installation.private / "cutover.json"
        if journal.exists():
            cut = json.loads(journal.read_text())
            self.install.finish(cut)
            self.set(cut["uid"], "restored", "平台数据已导入，请用原平台账号重新登录。")

    def set(self, uid, state, message):
        with self.lock:
            result = {"state": state, "message": message, "updatedAt": now()}
            self.states[uid] = result
            atomic_json(self.file, self.states)
            return result

    def accept(self, input):
        uid = input.get("accountUid", "")
        action = input.get("action")
        if (
            not isinstance(uid, str)
            or not re.fullmatch("[0-9]{1,32}", uid)
            or action not in ("status", "discover", "backup")
        ):
            raise ValueError("操作无效")
        if action == "status":
            return self.states.get(uid, {"state": "idle", "message": ""})
        if (self.install.private / "cutover.json").exists():
            return {
                "state": "failed",
                "message": "本机上次导入还在切换，需先恢复备份服务。",
            }
        cloud = Cloud(input)
        if not self.busy.acquire(blocking=False):
            current = self.states.get(uid)
            if current and current["state"] in ("saving", "checking", "restoring"):
                return current
            return {"state": "failed", "message": "已有其他备份或恢复作业正在执行。"}
        state = self.set(
            uid,
            "saving" if action == "backup" else "checking",
            "正在备份平台数据。"
            if action == "backup"
            else "正在检测 OSS 中的平台备份。",
        )
        threading.Thread(
            target=self.work, args=(uid, action, input, cloud), daemon=False
        ).start()
        return state

    def work(self, uid, action, account, cloud):
        try:
            if action == "backup":
                meta = self.install.backup(cloud)
                self.set(
                    uid,
                    "saved",
                    f"备份已保存至 {meta['bucket']}，共 {meta['size']:,} 字节。",
                )
            else:
                # On a retry with an explicit destination, a restricted RAM user only needs this bucket.
                record = (
                    cloud.latest(cloud.destination(), cloud.region)
                    if cloud.default_bucket
                    else cloud.discover()
                )
                if not record:
                    self.set(uid, "empty", "此账号下尚未发现完整的平台备份。")
                    return
                imported = self.install.runtime / "imported.json"
                if (
                    imported.is_file()
                    and json.loads(imported.read_text()).get("id") == record["id"]
                ):
                    self.set(uid, "restored", "本机已导入这份备份。")
                    return
                self.install.restore(
                    cloud,
                    record,
                    account,
                    lambda state, message: self.set(uid, state, message),
                )
                self.set(uid, "restored", "平台数据已导入。请用原平台账号重新登录。")
        except Existing:
            self.set(uid, "existing", "已找到备份。本机已有平台数据，已保留当前内容。")
        except (oss2.exceptions.ServerError, oss2.exceptions.RequestError):
            self.set(
                uid,
                "failed",
                "OSS 操作失败，请核对存储桶区域、私有访问策略和备份目录权限。",
            )
        except psycopg.errors.LockNotAvailable:
            self.set(uid, "failed", "平台正在写入，请在操作结束后重试。")
        except ValueError as err:
            # Never forward SDK details, connection strings, paths or database contents.
            message = str(err)
            self.set(
                uid,
                "failed",
                message
                if re.fullmatch(r"[\u3000-\u9fffA-Za-z 。，、]{1,110}", message)
                else "备份数据或部署配置未通过校验。",
            )
        except Exception as err:
            print("platform backup operation failed:", type(err).__name__, flush=True)
            self.set(uid, "failed", "平台数据操作未完成，请查看本机备份服务状态。")
        finally:
            self.busy.release()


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
        except (ValueError, KeyError, TypeError):
            state = {}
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
