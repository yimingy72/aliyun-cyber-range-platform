"""在本机启动工作台预览，13521 的演示网关转发到 13531。"""

import argparse
import json
import os
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--production', action='store_true', help='本机构建后使用正式运行模式')
    args = parser.parse_args()
    api_env = json.loads(subprocess.check_output([
        "docker", "inspect", "--format", "{{json .Config.Env}}", "r12-api",
    ]))
    settings = dict(entry.split("=", 1) for entry in api_env)
    api_url = "http://127.0.0.1:13501"
    issuer = "http://127.0.0.1:13580/realms/cyber-range"
    env = {
        **os.environ,
        "NEXT_PUBLIC_PLATFORM_AUTH_MODE": "keycloak",
        "NEXT_PUBLIC_API_BASE_URL": api_url,
        "NEXT_PUBLIC_OIDC_CLIENT_ID": settings["OIDC_UNIFIED_CLIENT_ID"],
        "NEXT_PUBLIC_OIDC_ISSUER": issuer,
        "PLATFORM_API_BASE_URL": api_url,
        "OIDC_TOKEN_ENDPOINT": f"{issuer}/protocol/openid-connect/token",
        "OIDC_UNIFIED_WEB_REDIRECT_URI": "http://127.0.0.1:13521/admin/callback",
        "OIDC_UNIFIED_CLIENT_SECRET": settings["OIDC_UNIFIED_CLIENT_SECRET"],
        "NEXT_TELEMETRY_DISABLED": "1",
    }
    os.chdir(Path(__file__).resolve().parents[2] / "apps/web")
    if args.production:
        subprocess.run(["pnpm", "exec", "next", "build"], env=env, check=True)
    mode = ["start"] if args.production else ["dev", "--turbopack"]
    os.execvpe("pnpm", ["pnpm", "exec", "next", *mode, "--hostname", "127.0.0.1", "--port", "13531"], env)


if __name__ == "__main__":
    main()
