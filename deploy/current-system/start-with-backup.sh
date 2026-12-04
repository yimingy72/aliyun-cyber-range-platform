#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
export PLATFORM_BACKUP_BUSINESS_MOUNT=/var/lib/cyber-range-backup/runtime/business
export PLATFORM_BACKUP_SOCKET_MOUNT=/run/cyber-range-backup
if [ "${1:-}" = "--teaching" ]; then
    shift
    export KEYCLOAK_BUILD_CONTEXT=../../infra/keycloak
    export KEYCLOAK_UNIFIED_IMPORT_PATH=../../infra/keycloak-unified
    export KEYCLOAK_THEMES_PATH=../../infra/keycloak/themes
    export PLATFORM_RBAC_MODE=enforce
    set -- -f docker-compose.yml -f ../../docker-compose.keycloak-unified.yml "$@"
fi
project=$(docker compose "$@" config --format json | python3 -c 'import json,sys;print(json.load(sys.stdin)["name"])')
../../apps/platform-backup/install.sh "$project"
docker compose "$@" up -d --build
/opt/cyber-range-platform-backup/venv/bin/python /opt/cyber-range-platform-backup/first_admin.py "$project"
