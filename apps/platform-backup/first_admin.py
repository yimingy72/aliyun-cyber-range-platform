"""Connect a fresh unified installation's first administrator to the original migration seed."""

import os
import sys
from urllib.parse import quote, urlsplit

import requests
from database import connect, require_seed_data
from installation import Installation, env_of


def setup(install):
    rows = install.services()
    api = env_of(rows["api"])
    if (
        api.get("PLATFORM_AUTH_MODE") != "keycloak"
        or (install.runtime / "imported.json").exists()
    ):
        return
    install.wait_for_services([rows["api"]["Id"], rows["keycloak"]["Id"]])
    dsns = install.dsns(rows)
    username = api.get("ADMIN_USERNAME", "admin")
    realm = api.get("KEYCLOAK_REALM", "cyber-range")
    client_name = api.get("OIDC_UNIFIED_CLIENT_ID", "cyber-range")
    with connect(dsns[0]) as db, connect(dsns[1]) as kc:
        # A configured platform is outside the initial installation path.
        db.execute('LOCK TABLE "PlatformUser" IN SHARE ROW EXCLUSIVE MODE')
        seed = db.execute(
            'SELECT id, "oidcSubject","oidcIssuer","isPlatformManager",status FROM "PlatformUser"'
        ).fetchall()
        if len(seed) != 1 or seed[0][0] != "admin" or seed[0][3:] != (True, "active"):
            return
        subject, issuer = seed[0][1:3]
        grant = db.execute("""SELECT status FROM "UserRoleAssignment"
            WHERE id='legacy-admin-admin' AND "userId"='admin' AND "roleId"='role-platform-admin'
            AND "scopeType"='platform' AND "scopeId"='' AND "grantedByUserId" IS NULL AND "revokedAt" IS NULL FOR UPDATE""").fetchone()
        if grant not in (("pending",), ("active",)):
            return
        if subject and (grant != ("pending",) or issuer != api["OIDC_ISSUER"]):
            return
        require_seed_data(db, None)
        humans = kc.execute(
            """SELECT u.id,u.username FROM user_entity u JOIN realm r ON r.id=u.realm_id
            WHERE r.name=%s AND u.service_account_client_link IS NULL""",
            (realm,),
        ).fetchall()
        if len(humans) > 1 or humans and humans[0][1] != username:
            raise ValueError("已有登录用户，请按原安装方式完成管理员身份绑定")
        container = rows["keycloak"]
        host = next(
            n["IPAddress"]
            for n in container["NetworkSettings"]["Networks"].values()
            if n.get("IPAddress")
        )
        base = "http://" + host + ":8080"
        session = requests.Session()
        session.trust_env = False
        session.headers.update(
            {
                "Host": urlsplit(api["OIDC_ISSUER"]).netloc,
                "X-Forwarded-Proto": urlsplit(api["OIDC_ISSUER"]).scheme,
            }
        )
        config = env_of(container)

        def call(method, path, **args):
            response = session.request(
                method, base + path, timeout=8, allow_redirects=False, **args
            )
            if not 200 <= response.status_code < 300:
                raise ValueError("无法通过本机身份服务完成首次管理员配置")
            return response

        credentials = {
            "client_id": "admin-cli",
            "grant_type": "password",
            "username": config["KC_BOOTSTRAP_ADMIN_USERNAME"],
            "password": config["KC_BOOTSTRAP_ADMIN_PASSWORD"],
        }
        token = call(
            "POST", "/realms/master/protocol/openid-connect/token", data=credentials
        ).json()["access_token"]
        session.headers["Authorization"] = "Bearer " + token
        admin = "/admin/realms/" + quote(realm, safe="")
        clients = call(
            "GET", admin + "/clients", params={"clientId": client_name}
        ).json()
        (client_id,) = [c["id"] for c in clients if c.get("clientId") == client_name]
        role = call("GET", admin + "/clients/" + client_id + "/roles/admin").json()
        created = None
        if not humans:
            password = api.get("ADMIN_PASSWORD")
            if not password or password == "change-me":
                raise ValueError("请为新安装设置管理员密码")
            result = call(
                "POST",
                admin + "/users",
                json={
                    "username": username,
                    "enabled": True,
                    "email": f"platform-{install.id}@bootstrap.invalid",
                    "emailVerified": True,
                    "firstName": "Platform",
                    "lastName": "Admin",
                    "attributes": {"platform-bootstrap": [install.id]},
                    "credentials": [
                        {"type": "password", "value": password, "temporary": False}
                    ],
                },
            )
            created = result.headers["Location"].rstrip("/").rsplit("/", 1)[-1]
        matches = call(
            "GET", admin + "/users", params={"username": username, "exact": "true"}
        ).json()
        (user,) = [
            u for u in matches if u.get("username") == username and u.get("enabled")
        ]
        if humans and user["id"] != humans[0][0]:
            raise ValueError("初始登录身份已变化")
        if subject and subject != user["id"]:
            raise ValueError("迁移种子已绑定其他登录身份")
        path = admin + "/users/" + user["id"] + "/role-mappings/clients/" + client_id
        if role["id"] not in {r["id"] for r in call("GET", path + "/composite").json()}:
            if user["id"] != created and user.get("attributes", {}).get(
                "platform-bootstrap"
            ) != [install.id]:
                raise ValueError("已有登录身份尚未取得平台管理员角色")
            call("POST", path, json=[role])
        db.execute(
            """UPDATE "PlatformUser" SET username=%s,"loginUsername"=%s,"oidcIssuer"=%s,"oidcSubject"=%s
            WHERE id='admin' AND "oidcSubject" IS NULL AND "oidcIssuer" IS NULL""",
            (username, username, api["OIDC_ISSUER"], user["id"]),
        )
        db.execute("""UPDATE "UserRoleAssignment" SET status='active'
            WHERE id='legacy-admin-admin' AND status='pending'""")


if __name__ == "__main__":
    setup(
        Installation(
            os.environ.get("PLATFORM_BACKUP_ROOT", "/var/lib/cyber-range-backup"),
            sys.argv[1],
        )
    )
