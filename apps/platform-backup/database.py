"""PostgreSQL data transfer. DDL always comes from the destination installation."""

import contextlib
import hashlib
import json
import os
import subprocess

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo, conninfo_to_dict


def connect(dsn, **kwargs):
    return psycopg.connect(
        dsn, connect_timeout=10, application_name="platform-backup", **kwargs
    )


def catalogue(conn):
    rows = conn.execute("""SELECT c.relname, a.attname, format_type(a.atttypid,a.atttypmod)
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relispartition AND a.attgenerated=''
        ORDER BY c.relname,a.attnum""").fetchall()
    result = {}
    for table, name, datatype in rows:
        result.setdefault(table, []).append([name, datatype])
    if not result:
        raise ValueError("目标数据库尚未完成平台初始化")
    return result


def table_id(name):
    return sql.Identifier("public", name)


def sequence_values(conn):
    rows = conn.execute(
        "SELECT sequencename FROM pg_sequences WHERE schemaname='public' ORDER BY 1"
    ).fetchall()
    return {
        name: list(
            conn.execute(
                sql.SQL("SELECT last_value,is_called FROM {}").format(table_id(name))
            ).fetchone()
        )
        for (name,) in rows
    }


def lock_catalogue(conn, tables):
    conn.execute("SET LOCAL lock_timeout='1200ms'")
    conn.execute(
        sql.SQL("LOCK TABLE {} IN SHARE MODE").format(
            sql.SQL(",").join(map(table_id, tables))
        )
    )


def no_cloud_writes(conn):
    busy = conn.execute("""SELECT EXISTS(SELECT FROM "ProvisionJob" WHERE status='running') OR
        EXISTS(SELECT FROM "ImageImportJob" WHERE "leaseToken" IS NOT NULL AND "leaseExpiresAt" > now()) OR
        EXISTS(SELECT FROM "PackedImageArtifact" WHERE "leaseToken" IS NOT NULL AND "leaseExpiresAt" > now())""").fetchone()[
        0
    ]
    if busy:
        raise ValueError("有正在执行的靶机或镜像作业，请在作业结束后备份")


def release_identity(conn, tables):
    if "_prisma_migrations" in tables:
        rows = conn.execute(
            "SELECT migration_name,checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name"
        ).fetchall()
    elif "databasechangelog" in tables:
        rows = conn.execute(
            "SELECT id,author,filename,md5sum FROM databasechangelog ORDER BY filename,author,id"
        ).fetchall()
    else:
        rows = []
    return [
        conn.info.server_version // 10000,
        hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest(),
    ]


def postgres_keycloak_history(conn):
    # Keycloak marks this Oracle-only change as ran on PostgreSQL and accepts any checksum for it.
    return conn.execute("""
        SELECT filename, author, id,
               CASE WHEN filename = 'META-INF/jpa-changelog-2.5.0.xml'
                          AND author = 'hmlnarik@redhat.com'
                          AND id = '2.5.0-unicode-oracle' AND exectype = 'MARK_RAN'
                    THEN 'skipped-oracle' ELSE md5sum END
        FROM public.databasechangelog ORDER BY filename, author, id
    """).fetchall()


def write_database(conn, folder, tables, sequences=None):
    folder.mkdir()
    meta = {
        "tables": tables,
        "sequences": sequence_values(conn) if sequences is None else sequences,
        "schema": schema_hash(tables),
        "release": release_identity(conn, tables),
    }
    for i, (name, columns) in enumerate(tables.items()):
        statement = sql.SQL("COPY {} ({}) TO STDOUT (FORMAT binary)").format(
            table_id(name), sql.SQL(",").join(sql.Identifier(c[0]) for c in columns)
        )
        with (
            (folder / f"{i}.copy").open("xb") as out,
            conn.cursor().copy(statement) as stream,
        ):
            for chunk in stream:
                out.write(chunk)
    (folder / "database.json").write_text(json.dumps(meta, ensure_ascii=False))


def schema_hash(tables):
    return hashlib.sha256(
        json.dumps(tables, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def restore_schema(dsn, staging_dsn, section):
    # The local installed schema is trusted. Backup objects can only provide typed COPY data.
    def pg_env(connection):
        params = conninfo_to_dict(connection)
        names = {
            "dbname": "PGDATABASE",
            "host": "PGHOST",
            "port": "PGPORT",
            "user": "PGUSER",
            "password": "PGPASSWORD",
        }
        return {
            **os.environ,
            **{env: params[k] for k, env in names.items() if k in params},
        }

    env = pg_env(dsn)
    runner = []
    if os.environ.get("PLATFORM_BACKUP_PGCLIENT"):
        runner = ["docker", "exec", "-i"]
        for name in ("PGDATABASE", "PGUSER", "PGPASSWORD", "PGHOST", "PGPORT"):
            runner.extend(["-e", name])
        runner.append(os.environ["PLATFORM_BACKUP_PGCLIENT"])
    with subprocess.Popen(
        [
            *runner,
            "pg_dump",
            "--schema-only",
            "--no-owner",
            "--no-privileges",
            "--schema=public",
            "--section=" + section,
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as source:
        result = subprocess.run(
            [*runner, "psql", "-Xq", "-v", "ON_ERROR_STOP=1"],
            stdin=source.stdout,
            env=pg_env(staging_dsn),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        source.stdout.close()
        if source.wait() or result.returncode:
            raise ValueError("目标服务器的数据库结构无法用于恢复")


def stage_database(dsn, folder, marker, *, defer_constraints=False):
    meta = json.loads((folder / "database.json").read_text())
    expected_history = None
    with connect(dsn) as local:
        tables = catalogue(local)
        if (
            meta["tables"] != tables
            or meta["schema"] != schema_hash(tables)
            or set(meta["sequences"]) != set(sequence_values(local))
        ):
            raise ValueError("备份与本机数据库结构不同，请安装对应版本后导入")
        release = release_identity(local, tables)
        archived_release = meta.get("release")
        if archived_release != release:
            if (
                folder.name != "identity"
                or "databasechangelog" not in tables
                or not isinstance(archived_release, list)
                or len(archived_release) != 2
                or archived_release[0] != release[0]
            ):
                raise ValueError("备份与本机数据库迁移版本不同，请安装对应版本后导入")
            expected_history = postgres_keycloak_history(local)
        old = local.info.dbname
    admin = make_conninfo(dsn, dbname="postgres")
    suffix = marker + "_" + hashlib.sha256(old.encode()).hexdigest()[:8]
    stage = "platform_restore_" + suffix
    staged = make_conninfo(dsn, dbname=stage)
    with connect(admin, autocommit=True) as ddl:
        ddl.execute(
            sql.SQL("CREATE DATABASE {} TEMPLATE template0").format(
                sql.Identifier(stage)
            )
        )
    try:
        with connect(staged) as target:
            target.execute("DROP SCHEMA public")
        restore_schema(dsn, staged, "pre-data")
        with connect(staged) as target:
            for i, (name, columns) in enumerate(meta["tables"].items()):
                stmt = sql.SQL("COPY {} ({}) FROM STDIN (FORMAT binary)").format(
                    table_id(name),
                    sql.SQL(",").join(sql.Identifier(c[0]) for c in columns),
                )
                with (
                    (folder / f"{i}.copy").open("rb") as src,
                    target.cursor().copy(stmt) as stream,
                ):
                    while chunk := src.read(1024 * 1024):
                        stream.write(chunk)
            if expected_history is not None and (
                release_identity(target, tables) != archived_release
                or postgres_keycloak_history(target) != expected_history
            ):
                raise ValueError("备份与本机身份库迁移记录不同，请安装对应版本后导入")
            for name, (value, called) in meta["sequences"].items():
                target.execute(
                    "SELECT setval(%s::regclass,%s,%s)",
                    (table_id(name).as_string(target), value, called),
                )
        if not defer_constraints:
            restore_schema(dsn, staged, "post-data")
        with connect(admin) as db:
            ids = dict(
                db.execute(
                    "SELECT datname,oid FROM pg_database WHERE datname=ANY(%s)",
                    ([old, stage],),
                ).fetchall()
            )
        return {
            "old": old,
            "new": stage,
            "originalOid": ids[old],
            "restoreOid": ids[stage],
            "previous": "platform_previous_" + suffix,
        }
    except BaseException:
        with connect(admin, autocommit=True) as db:
            db.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(stage)))
        raise


def switch_database(dsn, spec):
    admin = make_conninfo(dsn, dbname="postgres")
    with connect(admin, autocommit=True) as ctl:
        current = ctl.execute(
            "SELECT oid FROM pg_database WHERE datname=%s", (spec["old"],)
        ).fetchone()
        if current == (spec["restoreOid"],):
            return
        if current != (spec["originalOid"],):
            raise ValueError("目标数据库身份已变化，停止导入")
        ctl.execute(
            sql.SQL("ALTER DATABASE {} WITH ALLOW_CONNECTIONS false").format(
                sql.Identifier(spec["old"])
            )
        )
        ctl.execute(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datid=%s",
            (spec["originalOid"],),
        )
        with ctl.transaction():
            ctl.execute(
                sql.SQL("ALTER DATABASE {} RENAME TO {}").format(
                    sql.Identifier(spec["old"]), sql.Identifier(spec["previous"])
                )
            )
            ctl.execute(
                sql.SQL("ALTER DATABASE {} RENAME TO {}").format(
                    sql.Identifier(spec["new"]), sql.Identifier(spec["old"])
                )
            )


def count(conn, table, predicate=sql.SQL("TRUE")):
    return conn.execute(
        sql.SQL("SELECT count(*) FROM {} WHERE {}").format(table_id(table), predicate)
    ).fetchone()[0]


def require_seed_data(platform, uid):
    # Only deployment seeds, the bootstrap admin, and the binding that triggered discovery may be present.
    seeded = {
        "_prisma_migrations",
        "CloudWorkspace",
        "CloudAccountContext",
        "SystemCloudConfig",
        "PlatformUser",
        "PlatformRole",
        "PlatformRolePermission",
        "UserRoleAssignment",
        "WorkspaceMembership",
        "OperationAuditEvent",
        "McpOAuthRecord",
        "ResourcePatrolSettings",
        "CloudApiReadBudget",
    }
    for table in catalogue(platform):
        if table not in seeded and count(platform, table):
            raise ValueError("当前服务器已有业务数据，已保留现有内容")
    if count(
        platform,
        "OperationAuditEvent",
        sql.SQL(
            """"toolName" NOT IN ('cloud_account_bind','platform_backup_bind','platform_backup_discover','platform_backup_backup','cloud_config_update')"""
        ),
    ):
        raise ValueError("当前服务器已有业务操作记录")
    if platform.execute(
        'SELECT EXISTS(SELECT FROM "CloudWorkspace" WHERE "accountUid" IS NOT NULL AND ("accountUid" IS DISTINCT FROM %s OR provider::text<>\'alibaba_cloud\'))',
        (uid,),
    ).fetchone()[0]:
        raise ValueError("当前服务器已绑定其他云账号")
    if (
        count(platform, "PlatformUser") != 1
        or count(
            platform,
            "PlatformUser",
            sql.SQL("\"isPlatformManager\" AND status='active'"),
        )
        != 1
    ):
        raise ValueError("当前服务器已有其他平台身份")
    if count(platform, "PlatformRole", sql.SQL("NOT preset")):
        raise ValueError("当前服务器已有自定义角色")


def require_fresh(platform, identity, uid, realm="cyber-range"):
    require_seed_data(platform, uid)
    users = identity.execute(
        "SELECT u.id FROM user_entity u JOIN realm r ON r.id=u.realm_id WHERE r.name=%s AND u.service_account_client_link IS NULL",
        (realm,),
    ).fetchall()
    admin = platform.execute(
        'SELECT "oidcSubject" FROM "PlatformUser" WHERE "isPlatformManager"'
    ).fetchone()
    if len(users) != 1 or users[0] != admin:
        raise ValueError("当前服务器已有其他登录身份")


@contextlib.contextmanager
def locked_sources(platform_dsn, identity_dsn, verify_files):
    # Pin both MVCC snapshots at the same cut. Ordinary writers resume before the dumps start.
    with connect(platform_dsn) as app, connect(identity_dsn) as identity:
        for reader in (app, identity):
            reader.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        with connect(platform_dsn) as guard, connect(identity_dsn) as id_guard:
            app_tables, id_tables = catalogue(guard), catalogue(id_guard)
            lock_catalogue(guard, app_tables)
            lock_catalogue(id_guard, id_tables)
            for reader, tables in ((app, app_tables), (identity, id_tables)):
                reader.execute("SELECT pg_current_snapshot()")
                reader.execute(
                    sql.SQL("LOCK TABLE {} IN ACCESS SHARE MODE").format(
                        sql.SQL(",").join(map(table_id, tables))
                    )
                )
            no_cloud_writes(app)
            verify_files()
            app_seq, id_seq = sequence_values(app), sequence_values(identity)
        yield app, identity, app_tables, id_tables, app_seq, id_seq
