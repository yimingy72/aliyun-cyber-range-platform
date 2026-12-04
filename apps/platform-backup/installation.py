import base64
import datetime as dt
import json
import os
import shutil
import stat
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import build_opener, ProxyHandler, Request

from psycopg import sql
from psycopg.conninfo import make_conninfo
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from database import (
    connect,
    locked_sources,
    require_fresh,
    restore_schema,
    stage_database,
    switch_database,
    write_database,
)
from bundle import (
    KEYS,
    business_files,
    copy_files,
    file_stamps,
    inventory,
    save_attachments,
    pack,
    unpack,
    json_bytes,
    unpack64,
    encode_credential,
)
from objects import digest_file


class Existing(Exception):
    pass


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as fp:
        json.dump(value, fp, ensure_ascii=False)
        fp.flush()
        os.fsync(fp.fileno())
        tmp = fp.name
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def env_of(row):
    return dict(item.split("=", 1) for item in row["Config"]["Env"] if "=" in item)


def checked_mount(container, dest):
    matches = [
        Path(m["Source"])
        for m in container["Mounts"]
        if m["Destination"] == dest and m["Type"] in ("bind", "volume")
    ]
    if len(matches) != 1 or not matches[0].is_dir() or matches[0] == Path("/"):
        raise ValueError("缺少业务目录的持久化挂载")
    return matches[0]


class Installation:
    def __init__(self, root, project):
        self.root = Path(root)
        self.runtime = self.root / "runtime"
        self.private = self.root / "private"
        self.private.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.runtime.mkdir(mode=0o755, parents=True, exist_ok=True)
        ident = self.private / "installation.json"
        if not ident.exists():
            atomic_json(ident, uuid.uuid4().hex)
        self.id = json.loads(ident.read_text())
        self.project = project

    def services(self, stopped_ids=()):
        ids = subprocess.check_output(
            [
                "docker",
                "ps",
                "-aq",
                "--filter",
                "label=com.docker.compose.project=" + self.project,
            ],
            text=True,
        ).split()
        if not ids:
            raise ValueError("未找到本机平台部署")
        result = {}
        for row in json.loads(subprocess.check_output(["docker", "inspect", *ids])):
            labels = row["Config"]["Labels"]
            name = labels.get("com.docker.compose.service")
            if name not in (
                "postgres",
                "keycloak-postgres",
                "api",
                "keycloak",
                "mcp",
                "provisioner-worker",
                "billing-worker",
            ):
                continue
            if labels.get("com.docker.compose.oneoff", "False").lower() == "true":
                continue
            if not row["State"]["Running"] and row["Id"] not in stopped_ids:
                continue
            if name in result:
                raise ValueError("此部署存在服务副本，请核对备份服务配置")
            result[name] = row
        if not {"api", "postgres", "keycloak-postgres", "keycloak"}.issubset(result):
            raise ValueError("平台部署缺少必要服务")
        return result

    def storage(self, rows):
        api = rows["api"]
        env = env_of(api)
        adopted = self.runtime / "business" / "keys.json"
        keys = {k: env.get(k, "") for k in KEYS}
        if adopted.is_file():
            keys.update(json.loads(adopted.read_text()))
        env.update({k: v for k, v in keys.items() if v})
        return (
            env,
            keys,
            checked_mount(
                api,
                env.get("OPENTOFU_WORKSPACES_ROOT", "/var/lib/cyber-range/workspaces"),
            ),
            checked_mount(api, "/var/lib/cyber-range/mogong"),
        )

    def dsns(self, rows):
        result = []
        for service in ("postgres", "keycloak-postgres"):
            item = rows[service]
            env = env_of(item)
            nets = list(item["NetworkSettings"]["Networks"].values())
            ip = next((n["IPAddress"] for n in nets if n.get("IPAddress")), None)
            if not ip:
                raise ValueError("无法连接本机数据库")
            if service == "postgres":
                os.environ["PLATFORM_BACKUP_PGCLIENT"] = item["Id"]
            result.append(
                make_conninfo(
                    host=ip,
                    port="5432",
                    dbname=env["POSTGRES_DB"],
                    user=env["POSTGRES_USER"],
                    password=env["POSTGRES_PASSWORD"],
                )
            )
        return result

    def backup(self, cloud):
        bucket = cloud.destination()
        imported = self.runtime / "imported.json"
        lineage = (
            json.loads(imported.read_text())["installation"]
            if imported.is_file()
            else self.id
        )
        if (self.runtime / "business" / "cloud-hold.json").exists():
            raise ValueError("请在原服务器退出运行、完成接管后备份")
        cloud.authority(bucket, create=True, installation=lineage)
        rows = self.services()
        env, keys, workspaces, catalogue = self.storage(rows)
        with tempfile.TemporaryDirectory(dir=self.private) as temp:
            temp = Path(temp)
            folder = temp / "bundle"
            folder.mkdir()
            meta = {
                "format": 1,
                "accountUid": cloud.uid,
                "installation": lineage,
                "issuer": env.get("OIDC_ISSUER", ""),
                "realm": env.get("KEYCLOAK_REALM", "cyber-range"),
                "authMode": env.get("PLATFORM_AUTH_MODE", "legacy"),
                "rbacMode": env.get("PLATFORM_RBAC_MODE", "off"),
                "createdAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                "release": rows["api"]["Config"]["Image"],
            }
            states = file_stamps(workspaces, True)
            catalogue_states = file_stamps(catalogue)
            copy_files(workspaces, folder / "workspaces", True)
            copy_files(catalogue, folder / "catalogue")

            def verify_files():
                if states != file_stamps(
                    workspaces, True
                ) or catalogue_states != file_stamps(catalogue):
                    raise ValueError("靶机状态或镜像目录正在变化，请稍后重试")

            with locked_sources(*self.dsns(rows), verify_files) as (
                db,
                kc,
                app_tables,
                kc_tables,
                app_seq,
                kc_seq,
            ):
                write_database(db, folder / "platform", app_tables, app_seq)
                write_database(kc, folder / "identity", kc_tables, kc_seq)
                files, contexts = inventory(db)
            if env.get("TEACHING_ATTACHMENT_STORAGE") == "local-preview":
                env["TEACHING_ATTACHMENT_LOCAL_ROOT"] = str(
                    checked_mount(rows["api"], env["TEACHING_ATTACHMENT_LOCAL_ROOT"])
                )
            save_attachments(
                files,
                contexts,
                env,
                self.runtime / "business" / "attachments",
                folder / "attachments",
            )
            atomic_json(folder / "keys.json", keys)
            atomic_json(folder / "manifest.json", meta)
            archive = temp / "platform.zip"
            pack(folder, archive)
            return cloud.publish(archive, meta)

    def fresh(self, dsns, uid, workspaces, catalogue, realm="cyber-range"):
        if (
            any(
                stat.S_ISREG(st.st_mode)
                for source in (workspaces, catalogue)
                for _, st in business_files(source, source == workspaces)
            )
            or (self.runtime / "imported.json").exists()
        ):
            raise Existing()
        with connect(dsns[0]) as db, connect(dsns[1]) as kc:
            try:
                require_fresh(db, kc, uid, realm)
            except ValueError as error:
                raise Existing() from error

    def restore(self, cloud, record, account, progress):
        rows = self.services()
        dsns = self.dsns(rows)
        env, _, workspaces, catalogue = self.storage(rows)
        realm = env.get("KEYCLOAK_REALM", "cyber-range")
        self.fresh(dsns, cloud.uid, workspaces, catalogue, realm)
        for service in ("api", "provisioner-worker", "billing-worker"):
            if service not in rows:
                continue
            if (
                checked_mount(
                    rows[service], "/var/lib/cyber-range/backup-runtime"
                ).resolve()
                != (self.runtime / "business").resolve()
            ):
                raise ValueError("当前部署尚未安装恢复运行目录")
        if record["installation"] == self.id:
            raise Existing()
        job_id = uuid.uuid4().hex
        temp = self.private / job_id
        temp.mkdir()
        journal = self.private / "cutover.json"
        plans = []
        durable = False
        try:
            archive = temp / "platform.zip"
            cloud.download(record, archive)
            folder = temp / "bundle"
            unpack(archive, folder)
            meta = json.loads((folder / "manifest.json").read_text())
            keys = json.loads((folder / "keys.json").read_text())
            if (
                meta.get("format") != 1
                or meta.get("accountUid") != cloud.uid
                or meta.get("installation") != record["installation"]
                or set(keys) != set(KEYS)
                or any(not isinstance(v, str) or len(v) > 4096 for v in keys.values())
            ):
                raise ValueError("备份来源或密钥格式无效")
            if meta.get("realm") != env.get("KEYCLOAK_REALM", "cyber-range"):
                raise ValueError("目标服务器与来源服务器的身份领域不同")
            if meta.get("authMode") != env.get(
                "PLATFORM_AUTH_MODE", "legacy"
            ) or meta.get("rbacMode") != env.get("PLATFORM_RBAC_MODE", "off"):
                raise ValueError("请使用与原平台相同的登录和权限模式后导入")
            for dsn, name in zip(dsns, ("platform", "identity")):
                plans.append(
                    stage_database(dsn, folder / name, job_id, defer_constraints=True)
                )
            self.adapt(dsns, plans, meta, env, keys, account)
            for dsn, plan in zip(dsns, plans):
                restore_schema(dsn, make_conninfo(dsn, dbname=plan["new"]), "post-data")
            self.fresh(dsns, cloud.uid, workspaces, catalogue, realm)
            progress(
                "restoring", "数据已校验，正在切换新服务器。完成后请用原平台账号登录。"
            )
            running = [
                r["Id"]
                for name, r in rows.items()
                if name not in ("postgres", "keycloak-postgres")
                and r["State"]["Running"]
            ]
            if not {rows["api"]["Id"], rows["keycloak"]["Id"]}.issubset(running):
                raise ValueError("新服务器的业务和登录服务需要先完成启动")
            cut = {
                "job": job_id,
                "plans": plans,
                "running": running,
                "uid": cloud.uid,
                "id": record["id"],
                "installation": record["installation"],
                "phase": "prepared",
            }
            atomic_json(journal, cut)
            durable = True
            self.finish(cut)
        finally:
            if not durable:
                for dsn, plan in zip(dsns, plans):
                    with connect(
                        make_conninfo(dsn, dbname="postgres"), autocommit=True
                    ) as conn:
                        conn.execute(
                            sql.SQL("DROP DATABASE IF EXISTS {}").format(
                                sql.Identifier(plan["new"])
                            )
                        )
            if not journal.exists():
                shutil.rmtree(temp, ignore_errors=True)

    def finish(self, cut):
        rows = self.services(stopped_ids=cut["running"])
        dsns = self.dsns(rows)
        env, _, workspaces, catalogue = self.storage(rows)
        folder = self.private / cut["job"] / "bundle"
        journal = self.private / "cutover.json"
        # Only service IDs recorded from this deployment may be stopped or restarted.
        known = {
            r["Id"]
            for name, r in rows.items()
            if name not in ("postgres", "keycloak-postgres")
        }
        if not set(cut["running"]) <= known:
            raise ValueError("服务部署已变化，需核对恢复状态")
        if cut["phase"] == "prepared":
            if cut["running"]:
                subprocess.run(
                    ["docker", "stop", "--time", "25", *cut["running"]],
                    check=True,
                    stdout=subprocess.DEVNULL,
                )
            try:
                self.fresh(
                    dsns,
                    cut["uid"],
                    workspaces,
                    catalogue,
                    env.get("KEYCLOAK_REALM", "cyber-range"),
                )
            except BaseException:
                if cut["running"]:
                    subprocess.run(
                        ["docker", "start", *cut["running"]],
                        check=True,
                        stdout=subprocess.DEVNULL,
                    )
                journal.unlink()
                raise
            cut["phase"] = "switching"
            atomic_json(journal, cut)
        for dsn, plan in zip(dsns, cut["plans"]):
            switch_database(dsn, plan)
        for src, dest in [
            ("workspaces", workspaces),
            ("catalogue", catalogue),
            ("attachments", self.runtime / "business" / "attachments"),
        ]:
            dest.mkdir(parents=True, exist_ok=True)
            for path in (folder / src).rglob("*"):
                out = dest / path.relative_to(folder / src)
                if path.is_dir():
                    out.mkdir(exist_ok=True, parents=True)
                    continue
                if out.exists() and digest_file(out) == digest_file(path):
                    continue
                if out.exists():
                    raise ValueError("目标目录发生变化，停止恢复")
                out.parent.mkdir(parents=True, exist_ok=True)
                with (
                    tempfile.NamedTemporaryFile(dir=out.parent, delete=False) as f,
                    path.open("rb") as inp,
                ):
                    shutil.copyfileobj(inp, f)
                    if path.stat().st_mode & 0o100:
                        os.fchmod(f.fileno(), 0o700)
                    f.flush()
                    os.fsync(f.fileno())
                    tmp = f.name
                os.replace(tmp, out)
        keys = json.loads((folder / "keys.json").read_text())
        atomic_json(self.runtime / "business" / "keys.json", keys)
        # Cloud-resource execution is fenced on the new host until the old executor is retired.
        atomic_json(
            self.runtime / "business" / "cloud-hold.json", {"restored": cut["id"]}
        )
        if cut["running"]:
            subprocess.run(
                ["docker", "start", *cut["running"]],
                check=True,
                stdout=subprocess.DEVNULL,
            )
        self.wait_for_services(cut["running"])
        atomic_json(
            self.runtime / "imported.json",
            {
                "id": cut["id"],
                "accountUid": cut["uid"],
                "installation": cut["installation"],
            },
        )
        journal.unlink()
        shutil.rmtree(folder.parent, ignore_errors=True)

    def wait_for_services(self, running):
        opener = build_opener(ProxyHandler({}))
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            rows = self.services()
            if set(running) <= {row["Id"] for row in rows.values()} and all(
                row["State"]["Running"]
                and row["State"].get("Health", {}).get("Status", "healthy") == "healthy"
                for row in rows.values()
                if row["Id"] in running
            ):
                env = env_of(rows["api"])
                issuer = env["OIDC_ISSUER"].rstrip("/")
                realm = quote(env.get("KEYCLOAK_REALM", "cyber-range"), safe="")
                ip = next(
                    n["IPAddress"]
                    for n in rows["keycloak"]["NetworkSettings"]["Networks"].values()
                    if n.get("IPAddress")
                )
                headers = {
                    "Host": urlsplit(issuer).netloc,
                    "X-Forwarded-Host": urlsplit(issuer).netloc,
                    "X-Forwarded-Proto": urlsplit(issuer).scheme,
                }
                probe = Request(
                    f"http://{ip}:8080/realms/{realm}/.well-known/openid-configuration",
                    headers=headers,
                )
                try:
                    with opener.open(probe, timeout=3) as response:
                        if json.loads(response.read(65536)).get("issuer") == issuer:
                            return
                except (OSError, ValueError):
                    pass
            time.sleep(2)
        raise ValueError("导入数据已暂存，服务尚未就绪，请检查服务后重新启动备份服务")

    @staticmethod
    def adapt(dsns, plans, meta, env, keys, account):
        old = meta["issuer"]
        new = env.get("OIDC_ISSUER", "")
        realm = meta["realm"]
        if not all(
            urlsplit(v).scheme in ("http", "https") and urlsplit(v).netloc
            for v in (old, new)
        ):
            raise ValueError("备份或目标服务器的身份地址无效")
        with connect(make_conninfo(dsns[1], dbname=plans[1]["new"])) as kc:
            identities = {
                row[0]
                for row in kc.execute(
                    "SELECT u.id FROM user_entity u JOIN realm r ON r.id=u.realm_id WHERE r.name=%s",
                    (realm,),
                )
            }
        with connect(make_conninfo(dsns[0], dbname=plans[0]["new"])) as db:
            active = {
                row[0]
                for row in db.execute(
                    """SELECT "oidcSubject" FROM "PlatformUser" WHERE "oidcIssuer"=%s AND status='active' AND "accountDeletedAt" IS NULL""",
                    (old,),
                )
            }
            if not active or not active <= identities:
                raise ValueError("备份中的启用账号和身份库不一致")
            contexts = db.execute(
                """SELECT id,"regionId" FROM "CloudAccountContext" WHERE provider='alibaba_cloud' AND "accountUid"=%s""",
                (account["accountUid"],),
            ).fetchall()
            if not contexts:
                raise ValueError("备份中没有当前已验证的阿里云账号")
            for id, region in contexts:
                binding = [
                    "alibaba_cloud",
                    account["accountUid"],
                    region,
                    account["accessKeyId"],
                ]
                secret = encode_credential(
                    account["accessKeySecret"],
                    keys["CLOUD_CREDENTIALS_ENCRYPTION_KEY"],
                    binding,
                )
                db.execute(
                    'UPDATE "CloudAccountContext" SET "accessKeyId"=%s,"accessKeySecret"=%s WHERE id=%s',
                    (account["accessKeyId"], secret, id),
                )
            db.execute('DELETE FROM "McpOAuthRecord"')
            db.execute('DELETE FROM "LearnerLoginContext"')
            if old != new:
                rows = db.execute(
                    """SELECT id,"targetUserId","externalSubject","credentialVersion","savedEncryptedCredential" FROM "IdentityAccountOperation" WHERE issuer=%s AND "savedEncryptedCredential" IS NOT NULL""",
                    (old,),
                ).fetchall()
                for id, user, subject, version, encrypted in rows:
                    cipher = AESGCM(
                        bytes.fromhex(keys["IDENTITY_CREDENTIAL_ENCRYPTION_KEY"])
                    )

                    def aad(issuer):
                        return json_bytes(
                            dict(
                                purpose="platform-set-password:v1",
                                operationId=id,
                                userId=user,
                                issuer=issuer,
                                subject=subject,
                                credentialVersion=version,
                            )
                        )

                    iv, tag, body = map(unpack64, encrypted.split("."))
                    plain = cipher.decrypt(iv, body + tag, aad(old))
                    iv = os.urandom(12)
                    sealed = cipher.encrypt(iv, plain, aad(new))
                    value = ".".join(
                        base64.urlsafe_b64encode(v).decode().rstrip("=")
                        for v in (iv, sealed[-16:], sealed[:-16])
                    )
                    db.execute(
                        'UPDATE "IdentityAccountOperation" SET "savedEncryptedCredential"=%s WHERE id=%s',
                        (value, id),
                    )
                for table, col in [
                    ("PlatformUser", "oidcIssuer"),
                    ("IdentityAccountOperation", "issuer"),
                    ("ClassIdentityOperation", "issuer"),
                ]:
                    db.execute(
                        sql.SQL("UPDATE {} SET {}=%s WHERE {}=%s").format(
                            sql.Identifier(table),
                            sql.Identifier(col),
                            sql.Identifier(col),
                        ),
                        (new, old),
                    )
        # Keep target OIDC clients, origins and secrets usable; restore users, password hashes, groups and realm keys from the backup.
        with (
            connect(dsns[1]) as local,
            connect(make_conninfo(dsns[1], dbname=plans[1]["new"])) as kc,
        ):
            allowed = (
                "cyber-range",
                "platform-admin",
                "platform-web",
                "mcp-gateway",
                "platform-api",
                "identity-provisioner",
                env.get("KEYCLOAK_PROVISIONER_CLIENT_ID", ""),
                env.get("KEYCLOAK_ADMIN_CLIENT_ID", ""),
                env.get("OIDC_UNIFIED_CLIENT_ID", ""),
                env.get("MCP_GATEWAY_CLIENT_ID", ""),
            )
            clients = local.execute(
                "SELECT c.id,c.client_id,c.secret,c.root_url,c.base_url,c.management_url FROM client c JOIN realm r ON r.id=c.realm_id WHERE r.name=%s AND c.client_id=ANY(%s)",
                (realm, list(allowed)),
            ).fetchall()
            for cid, name, secret, root, base, management in clients:
                if name == keys.get("KEYCLOAK_PROVISIONER_CLIENT_ID") and keys.get(
                    "KEYCLOAK_PROVISIONER_CLIENT_SECRET"
                ):
                    secret = keys["KEYCLOAK_PROVISIONER_CLIENT_SECRET"]
                target = kc.execute(
                    "UPDATE client c SET secret=%s,root_url=%s,base_url=%s,management_url=%s FROM realm r WHERE r.id=c.realm_id AND r.name=%s AND c.client_id=%s RETURNING c.id",
                    (secret, root, base, management, realm, name),
                ).fetchone()
                if not target:
                    raise ValueError("备份与目标服务器的身份客户端不同")
                for table in ("redirect_uris", "web_origins"):
                    stmt = sql.Identifier(table)
                    values = local.execute(
                        sql.SQL("SELECT value FROM {} WHERE client_id=%s").format(stmt),
                        (cid,),
                    ).fetchall()
                    kc.execute(
                        sql.SQL("DELETE FROM {} WHERE client_id=%s").format(stmt),
                        target,
                    )
                    for (value,) in values:
                        kc.execute(
                            sql.SQL(
                                "INSERT INTO {} (client_id,value) VALUES(%s,%s)"
                            ).format(stmt),
                            (target[0], value),
                        )
                addresses = [
                    "post.logout.redirect.uris",
                    "backchannel.logout.url",
                    "frontchannel.logout.url",
                ]
                kc.execute(
                    "DELETE FROM client_attributes WHERE client_id=%s AND name=ANY(%s)",
                    (target[0], addresses),
                )
                for name, value in local.execute(
                    "SELECT name,value FROM client_attributes WHERE client_id=%s AND name=ANY(%s)",
                    (cid, addresses),
                ):
                    kc.execute(
                        "INSERT INTO client_attributes(client_id,name,value) VALUES(%s,%s,%s)",
                        (target[0], name, value),
                    )
            target_realm = kc.execute(
                "SELECT id FROM realm WHERE name=%s", (realm,)
            ).fetchone()[0]
            kc.execute(
                "DELETE FROM realm_attribute WHERE realm_id=%s AND name='frontendUrl'",
                (target_realm,),
            )
            address = local.execute(
                "SELECT a.value FROM realm_attribute a JOIN realm r ON r.id=a.realm_id WHERE r.name=%s AND a.name='frontendUrl'",
                (realm,),
            ).fetchone()
            if address:
                kc.execute(
                    "INSERT INTO realm_attribute(realm_id,name,value) VALUES(%s,'frontendUrl',%s)",
                    (target_realm, address[0]),
                )
            kc.execute("DELETE FROM offline_client_session")
            kc.execute("DELETE FROM offline_user_session")
            kc.execute(
                "UPDATE realm SET not_before=GREATEST(COALESCE(not_before,0),%s)",
                (int(time.time()),),
            )
