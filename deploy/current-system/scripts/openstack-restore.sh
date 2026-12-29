#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
LOG_PREFIX="openstack-restore"
for _c in \
  "${SCRIPT_DIR}/lib/common.sh" \
  "${SCRIPT_DIR}/../lib/common.sh" \
  "${SCRIPT_DIR}/../../../scripts/lib/common.sh"; do
  if [[ -r "$_c" ]]; then
    # shellcheck source=../../../scripts/lib/common.sh
    source "$_c"
    break
  fi
done
declare -F compose_cmd >/dev/null || { printf '[openstack-restore] ERROR: missing scripts/lib/common.sh\n' >&2; exit 1; }

DATA_DIR="${CYBER_RANGE_DATA_DIR:-/data/cyber-range}"
BACKUP_DIR=""
BACKUP_SOURCE=""
USE_LATEST=0
FROM_SWIFT=""
SWIFT_CONTAINER="${OPENSTACK_BACKUP_SWIFT_CONTAINER:-cyber-range-backups}"
SWIFT_PREFIX="${OPENSTACK_BACKUP_SWIFT_PREFIX:-backups}"
SWIFT_TEMP_DIR=""
COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-}"
ENV_FILE=""
POSTGRES_DB_OVERRIDE=""
POSTGRES_USER_OVERRIDE=""
KEYCLOAK_DB_OVERRIDE=""
KEYCLOAK_USER_OVERRIDE=""
DRY_RUN=0
ASSUME_YES=0
SKIP_DB=0
SKIP_SERVICE_STOP=0
COMPOSE_FILES=()

RESTORE_TS=""
STAGING_DIR=""
SWAPPED_DIRS=()
POSTGRES_SAFETY_DUMP=""
POSTGRES_RESTORED=0
RESTORE_SUCCEEDED=0

usage() {
  cat <<'EOF'
Usage: openstack-restore.sh (--backup <dir> | --latest) [options]

Strictly verifies SHA256SUMS completeness and tar archive safety (blocking symlink,
hardlink, device, and path-traversal escapes), stops writers, pre-checks DB health,
restores persistent directories + databases transactionally, and rolls back swapped
directories automatically if a later step fails.

Options:
  --backup <path>           Path to a specific backup timestamp directory
  --latest                  Resolve backup from <backup-dir>/latest
  --from-swift <ts|latest>  Pull and verify backup bundle from OpenStack Swift container
  --swift-container <name>  Swift container name (default: $OPENSTACK_BACKUP_SWIFT_CONTAINER or cyber-range-backups)
  --swift-prefix <prefix>   Object prefix inside Swift container (default: backups)
  --backup-dir <path>       Backup root directory for --latest (default: <data-dir>/backups)
  --data-dir <path>         Target persistent data directory (default: $CYBER_RANGE_DATA_DIR or /data/cyber-range)
  --deploy-dir <path>       Deploy directory containing Compose files (default: deploy/current-system)
  --env-file <path>         Optional .env file passed to docker compose
  --compose-file <path>     Compose file (repeatable; defaults to yml + images + openstack)
  --compose-project <name>  Optional Docker Compose project name
  --postgres-db <name>      Override platform PostgreSQL database name (default: container POSTGRES_DB)
  --postgres-user <user>    Override platform PostgreSQL user (default: container POSTGRES_USER)
  --keycloak-db <name>      Override Keycloak PostgreSQL database name (default: container POSTGRES_DB)
  --keycloak-user <user>    Override Keycloak PostgreSQL user (default: container POSTGRES_USER)
  --dry-run                 Verify SHA256SUMS and archive integrity only; modify nothing
  --yes, --confirm          Confirm destructive restore without interactive prompt
  --skip-db                 Skip pg_restore (filesystem restore only; writers still stopped unless --skip-service-stop)
  --skip-service-stop       Do not stop application containers before restore
  -h, --help                Show this help
EOF
}

log() { printf '[openstack-restore] %s\n' "$*" >&2; }
require_arg() { require_opt_arg "$1" "$2" 1; }

verify_checksums() {
  local dir="$1"
  local skip_db="$2"
  [[ -f "${dir}/SHA256SUMS" ]] || die "Missing checksum manifest: ${dir}/SHA256SUMS"
  [[ -f "${dir}/deployment-manifest.json" ]] || die "Missing deployment-manifest.json in ${dir}"

  # Validate SHA256SUMS path hygiene and mandatory coverage of all required artifacts.
  BACKUP_DIR_CHECK="$dir" SKIP_DB_CHECK="$skip_db" python3 - <<'PY'
import json, os, posixpath, re, sys

root = os.environ["BACKUP_DIR_CHECK"]
skip_db = os.environ["SKIP_DB_CHECK"] == "1"
sums_path = os.path.join(root, "SHA256SUMS")
manifest_path = os.path.join(root, "deployment-manifest.json")

with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
artifacts = manifest.get("artifacts", {}) if isinstance(manifest, dict) else {}

line_re = re.compile(r"^([0-9a-fA-F]{64}) [ *](.+)$")
listed = set()
with open(sums_path, "r", encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, start=1):
        line = raw.rstrip("\r\n")
        if not line:
            continue
        m = line_re.match(line)
        if not m:
            sys.exit(f"Malformed SHA256SUMS line {lineno}: {line!r}")
        rel = m.group(2)
        if "\x00" in rel or "\\" in rel or rel.startswith("/") or rel.startswith("./"):
            sys.exit(f"Unsafe path in SHA256SUMS line {lineno}: {rel!r}")
        parts = rel.split("/")
        if any(part in ("", ".", "..") for part in parts):
            sys.exit(f"Traversal/invalid segment in SHA256SUMS line {lineno}: {rel!r}")
        norm = posixpath.normpath(rel)
        if norm != rel:
            sys.exit(f"Non-normalized path in SHA256SUMS line {lineno}: {rel!r}")
        if rel in listed:
            sys.exit(f"Duplicate path in SHA256SUMS line {lineno}: {rel!r}")
        listed.add(rel)

required = {"deployment-manifest.json", "opentofu-workspaces.tar.gz"}
if artifacts.get("teachingAttachments") or os.path.exists(os.path.join(root, "teaching-attachments.tar.gz")):
    required.add("teaching-attachments.tar.gz")
if artifacts.get("caddyData") or os.path.exists(os.path.join(root, "caddy-data.tar.gz")):
    required.add("caddy-data.tar.gz")
if not skip_db:
    required.add("postgres.dump")
    required.add("keycloak-postgres.dump")
else:
    for dump in ("postgres.dump", "keycloak-postgres.dump"):
        if os.path.exists(os.path.join(root, dump)):
            required.add(dump)

missing = sorted(required - listed)
if missing:
    sys.exit(f"SHA256SUMS is missing required artifact entries: {', '.join(missing)}")

for item in sorted(required):
    if not os.path.isfile(os.path.join(root, item)):
        sys.exit(f"Required artifact missing on disk: {item}")
PY

  (
    cd -- "$dir"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -c SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -c SHA256SUMS
    else
      die "Neither sha256sum nor shasum is installed"
    fi
  )
}

verify_tar_archive() {
  local archive="$1"
  local expected_prefix="$2"
  local strict_no_links="$3"
  [[ -f "$archive" ]] || die "Missing archive: ${archive}"

  TAR_PATH="$archive" EXPECTED_PREFIX="$expected_prefix" STRICT_NO_LINKS="$strict_no_links" python3 - <<'PY'
import os, posixpath, sys, tarfile

archive = os.environ["TAR_PATH"]
prefix = os.environ["EXPECTED_PREFIX"]
strict_no_links = os.environ["STRICT_NO_LINKS"] == "1"

def check_member_path(raw: str, label: str) -> str:
    if "\x00" in raw or "\\" in raw:
        sys.exit(f"Unsafe {label} path in {archive}: {raw!r}")
    clean = raw[2:] if raw.startswith("./") else raw
    clean = clean.rstrip("/")
    if not clean:
        return ""
    if clean.startswith("/"):
        sys.exit(f"Unsafe absolute {label} path in {archive}: {raw!r}")
    parts = clean.split("/")
    if any(part in ("..", "") for part in parts):
        sys.exit(f"Unsafe traversal {label} path in {archive}: {raw!r}")
    if clean != prefix and not clean.startswith(prefix + "/"):
        sys.exit(f"Unexpected top-level {label} path in {archive} (expected {prefix}/*): {raw!r}")
    return clean

count = 0
with tarfile.open(archive, "r:gz") as tf:
    for m in tf.getmembers():
        count += 1
        clean = check_member_path(m.name, "member")
        if m.isfifo() or m.ischr() or m.isblk() or m.isdev():
            sys.exit(f"Disallowed device/FIFO entry in {archive}: {m.name!r}")
        if m.issym() or m.islnk():
            if strict_no_links:
                sys.exit(f"Disallowed symlink/hardlink in {archive}: {m.name!r} -> {m.linkname!r}")
            target = m.linkname
            if not target or "\x00" in target or "\\" in target or target.startswith("/"):
                sys.exit(f"Unsafe absolute/invalid link target in {archive}: {m.name!r} -> {target!r}")
            if m.islnk():
                check_member_path(target, "hardlink target")
            else:
                parent = posixpath.dirname(clean)
                resolved = posixpath.normpath(posixpath.join(parent, target))
                if resolved != prefix and not resolved.startswith(prefix + "/"):
                    sys.exit(f"Symlink escapes {prefix} in {archive}: {m.name!r} -> {target!r} (resolves to {resolved!r})")

if count == 0:
    sys.exit(f"Archive is empty: {archive}")
print(f"[openstack-restore] Archive verified ({count} entries): {os.path.basename(archive)}", file=sys.stderr)
PY
}

cleanup_and_rollback() {
  local exit_code=$?
  local preserve_pg_dump=""
  if [[ "$RESTORE_SUCCEEDED" -ne 1 ]]; then
    if [[ "$POSTGRES_RESTORED" -eq 1 && -n "$POSTGRES_SAFETY_DUMP" && -s "$POSTGRES_SAFETY_DUMP" ]]; then
      log "Restore failed (exit ${exit_code}) after overwriting postgres; rolling back postgres from pre-restore safety snapshot..."
      if "${COMPOSE_CMD[@]}" exec -T postgres sh -eu -c \
        'u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-cyber_range}}"; exec pg_restore -U "$u" -d "$d" --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error' \
        -- "$POSTGRES_USER_OVERRIDE" "$POSTGRES_DB_OVERRIDE" \
        < "$POSTGRES_SAFETY_DUMP"; then
        log "Rolled back postgres from pre-restore safety snapshot."
      else
        preserve_pg_dump="${DATA_DIR}/postgres.pre-restore-${RESTORE_TS}.dump"
        mv -- "$POSTGRES_SAFETY_DUMP" "$preserve_pg_dump" || true
        log "ERROR: Failed to roll back postgres automatically; preserved pre-restore dump at ${preserve_pg_dump}."
      fi
    fi
    if [[ ${#SWAPPED_DIRS[@]} -gt 0 ]]; then
      log "Restore failed (exit ${exit_code}); rolling back swapped directories..."
      local idx
      for (( idx=${#SWAPPED_DIRS[@]}-1; idx>=0; idx-- )); do
        local name="${SWAPPED_DIRS[$idx]}"
        local live="${DATA_DIR}/${name}"
        local prev="${DATA_DIR}/${name}.pre-restore-${RESTORE_TS}"
        local failed="${DATA_DIR}/${name}.failed-${RESTORE_TS}"
        if [[ -e "$live" ]]; then
          mv -- "$live" "$failed" || true
        fi
        if [[ -e "$prev" ]]; then
          mv -- "$prev" "$live" && log "Rolled back ${name} from ${prev}"
        fi
        if [[ -e "$failed" ]]; then
          rm -rf -- "$failed" || true
        fi
      done
    fi
  fi
  if [[ -n "$STAGING_DIR" && -d "$STAGING_DIR" ]]; then
    rm -rf -- "$STAGING_DIR"
  fi
  if [[ -n "$SWIFT_TEMP_DIR" && -d "$SWIFT_TEMP_DIR" ]]; then
    rm -rf -- "$SWIFT_TEMP_DIR"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup) require_arg "$1" "$#"; BACKUP_SOURCE="$2"; shift 2 ;;
    --latest) USE_LATEST=1; shift ;;
    --from-swift) require_arg "$1" "$#"; FROM_SWIFT="$2"; shift 2 ;;
    --swift-container) require_arg "$1" "$#"; SWIFT_CONTAINER="$2"; shift 2 ;;
    --swift-prefix) require_arg "$1" "$#"; SWIFT_PREFIX="$2"; shift 2 ;;
    --backup-dir) require_arg "$1" "$#"; BACKUP_DIR="$2"; shift 2 ;;
    --data-dir) require_arg "$1" "$#"; DATA_DIR="$2"; shift 2 ;;
    --deploy-dir) require_arg "$1" "$#"; DEPLOY_DIR="$2"; shift 2 ;;
    --env-file) require_arg "$1" "$#"; ENV_FILE="$2"; shift 2 ;;
    --compose-file) require_arg "$1" "$#"; COMPOSE_FILES+=("$2"); shift 2 ;;
    --compose-project) require_arg "$1" "$#"; COMPOSE_PROJECT="$2"; shift 2 ;;
    --postgres-db) require_arg "$1" "$#"; POSTGRES_DB_OVERRIDE="$2"; shift 2 ;;
    --postgres-user) require_arg "$1" "$#"; POSTGRES_USER_OVERRIDE="$2"; shift 2 ;;
    --keycloak-db) require_arg "$1" "$#"; KEYCLOAK_DB_OVERRIDE="$2"; shift 2 ;;
    --keycloak-user) require_arg "$1" "$#"; KEYCLOAK_USER_OVERRIDE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes|--confirm) ASSUME_YES=1; shift ;;
    --skip-db) SKIP_DB=1; shift ;;
    --skip-service-stop) SKIP_SERVICE_STOP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

command -v python3 >/dev/null 2>&1 || die "python3 is required for checksum and tar safety verification"

if [[ -z "$BACKUP_DIR" ]]; then
  BACKUP_DIR="${DATA_DIR}/backups"
fi
if [[ -z "$ENV_FILE" && -f "${DEPLOY_DIR}/.env" ]]; then
  ENV_FILE="${DEPLOY_DIR}/.env"
fi

if [[ -n "$FROM_SWIFT" ]]; then
  [[ -z "$BACKUP_SOURCE" && "$USE_LATEST" -eq 0 ]] || die "Do not combine --from-swift with --backup or --latest"
  [[ "$SWIFT_CONTAINER" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "Invalid --swift-container: ${SWIFT_CONTAINER}"
  [[ "$SWIFT_PREFIX" =~ ^[A-Za-z0-9._/-]{1,128}$ && "$SWIFT_PREFIX" != *".."* && "$SWIFT_PREFIX" != /* && "$SWIFT_PREFIX" != */ ]] || die "Invalid --swift-prefix: ${SWIFT_PREFIX}"
  if [[ "$DRY_RUN" -eq 1 ]] && { ! command -v openstack >/dev/null 2>&1 || [[ -z "${OS_AUTH_URL:-}" ]]; }; then
    log "DRY-RUN mode: would download ${SWIFT_CONTAINER}/${SWIFT_PREFIX}/${FROM_SWIFT}/backup.tar.gz and verify SHA256SUMS + tar safety."
    exit 0
  fi
  command -v openstack >/dev/null 2>&1 || die "openstack CLI is required for --from-swift"
  SWIFT_TS="$FROM_SWIFT"
  if [[ "$SWIFT_TS" == "latest" ]]; then
    SWIFT_TS="$(openstack object list "$SWIFT_CONTAINER" --prefix "${SWIFT_PREFIX}/" -f value -c Name \
      | awk -F/ '{print $(NF-1)}' | { grep -E '^[0-9]{8}T[0-9]{6}Z$' || true; } | LC_ALL=C sort -ru | head -n 1)"
    [[ -n "$SWIFT_TS" ]] || die "No timestamped backups found in Swift ${SWIFT_CONTAINER}/${SWIFT_PREFIX}/"
  fi
  [[ "$SWIFT_TS" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "Invalid Swift backup timestamp: ${SWIFT_TS}"
  SWIFT_TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-swift-restore.XXXXXX")"
  trap cleanup_and_rollback EXIT
  log "Downloading Swift backup ${SWIFT_CONTAINER}/${SWIFT_PREFIX}/${SWIFT_TS}/backup.tar.gz..."
  openstack object save --file "${SWIFT_TEMP_DIR}/backup.tar.gz" "$SWIFT_CONTAINER" "${SWIFT_PREFIX}/${SWIFT_TS}/backup.tar.gz"
  verify_tar_archive "${SWIFT_TEMP_DIR}/backup.tar.gz" "$SWIFT_TS" 1
  tar -C "$SWIFT_TEMP_DIR" -xzf "${SWIFT_TEMP_DIR}/backup.tar.gz"
  BACKUP_SOURCE="${SWIFT_TEMP_DIR}/${SWIFT_TS}"
fi

if [[ "$USE_LATEST" -eq 1 ]]; then
  [[ -z "$BACKUP_SOURCE" ]] || die "Specify either --backup or --latest, not both"
  LATEST_LINK="${BACKUP_DIR}/latest"
  [[ -L "$LATEST_LINK" || -d "$LATEST_LINK" ]] || die "Latest backup link not found: ${LATEST_LINK}"
  BACKUP_SOURCE="$(cd -- "$LATEST_LINK" && pwd)"
fi

[[ -n "$BACKUP_SOURCE" ]] || { usage; die "Missing required --backup <path> or --latest"; }
[[ -d "$BACKUP_SOURCE" ]] || die "Backup directory not found: ${BACKUP_SOURCE}"
BACKUP_SOURCE="$(cd -- "$BACKUP_SOURCE" && pwd)"

if [[ ${#COMPOSE_FILES[@]} -eq 0 ]]; then
  COMPOSE_FILES=(
    "${DEPLOY_DIR}/docker-compose.yml"
    "${DEPLOY_DIR}/docker-compose.images.yml"
    "${DEPLOY_DIR}/docker-compose.openstack.yml"
  )
fi
compose_cmd "$DEPLOY_DIR" "$ENV_FILE" "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}"

# 1. Integrity & safety verification (always runs, including --dry-run)
log "Verifying backup integrity in ${BACKUP_SOURCE}..."
verify_checksums "$BACKUP_SOURCE" "$SKIP_DB"
verify_tar_archive "${BACKUP_SOURCE}/opentofu-workspaces.tar.gz" "opentofu-workspaces" 0

HAS_ATTACHMENTS=0
if [[ -f "${BACKUP_SOURCE}/teaching-attachments.tar.gz" ]]; then
  verify_tar_archive "${BACKUP_SOURCE}/teaching-attachments.tar.gz" "teaching-attachments" 1
  HAS_ATTACHMENTS=1
fi

HAS_CADDY_DATA=0
if [[ -f "${BACKUP_SOURCE}/caddy-data.tar.gz" ]]; then
  verify_tar_archive "${BACKUP_SOURCE}/caddy-data.tar.gz" "caddy-data" 0
  HAS_CADDY_DATA=1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "DRY-RUN verification PASSED."
  log "Backup source: ${BACKUP_SOURCE}"
  log "Target data dir: ${DATA_DIR}"
  log "Would restore opentofu-workspaces: yes"
  log "Would restore teaching-attachments: $([[ "$HAS_ATTACHMENTS" -eq 1 ]] && echo yes || echo no)"
  log "Would restore caddy-data: $([[ "$HAS_CADDY_DATA" -eq 1 ]] && echo yes || echo no)"
  log "Would restore databases: $([[ "$SKIP_DB" -eq 1 ]] && echo 'skipped (--skip-db)' || echo 'postgres + keycloak-postgres (single-transaction)')"
  exit 0
fi

# 2. Explicit operator confirmation
if [[ "$ASSUME_YES" -ne 1 ]]; then
  if [[ ! -t 0 ]]; then
    die "Refusing non-interactive restore without --yes / --confirm"
  fi
  printf 'WARNING: This will overwrite persistent state in %s' "$DATA_DIR" >&2
  if [[ "$SKIP_DB" -eq 0 ]]; then
    printf ' and PostgreSQL databases (postgres, keycloak-postgres)' >&2
  fi
  printf '.\nType RESTORE to continue: ' >&2
  read -r ANSWER
  [[ "$ANSWER" == "RESTORE" ]] || die "Restore cancelled by operator."
fi

# 3. Always stop writers before mutating disk (unless --skip-service-stop)
if [[ "$SKIP_SERVICE_STOP" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found (pass --skip-service-stop only when containers are already stopped)"
  log "Checking running application services to stop before restore..."
  RUNNING_SVCS="$("${COMPOSE_CMD[@]}" ps --status running --services)"
  RUNNING_WRITERS=()
  while IFS= read -r svc; do
    case "$svc" in
      api|provisioner-worker|billing-worker|platform-ingress-gateway|keycloak|web|mcp|caddy-direct)
        RUNNING_WRITERS+=("$svc")
        ;;
    esac
  done <<< "$RUNNING_SVCS"
  if [[ ${#RUNNING_WRITERS[@]} -gt 0 ]]; then
    log "Stopping application containers: ${RUNNING_WRITERS[*]}..."
    "${COMPOSE_CMD[@]}" stop "${RUNNING_WRITERS[@]}"
  else
    log "No running application writer containers detected."
  fi
fi

# 4. Pre-check DB container health before swapping any live directory
if [[ "$SKIP_DB" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
  log "Pre-checking postgres and keycloak-postgres readiness..."
  "${COMPOSE_CMD[@]}" exec -T postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-cyber_range}}"; exec pg_isready -U "$u" -d "$d"' \
    -- "$POSTGRES_USER_OVERRIDE" "$POSTGRES_DB_OVERRIDE" >/dev/null
  "${COMPOSE_CMD[@]}" exec -T keycloak-postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-keycloak}}"; d="${2:-${POSTGRES_DB:-keycloak}}"; exec pg_isready -U "$u" -d "$d"' \
    -- "$KEYCLOAK_USER_OVERRIDE" "$KEYCLOAK_DB_OVERRIDE" >/dev/null
fi

mkdir -p "$DATA_DIR"
RESTORE_TS="$(date -u +%Y%m%dT%H%M%SZ)"
STAGING_DIR="${DATA_DIR}/.restore-staging-${RESTORE_TS}-$$"
mkdir -p "$STAGING_DIR"
trap cleanup_and_rollback EXIT

# 5. Extract verified archives into staging
log "Extracting opentofu-workspaces into staging..."
tar -C "$STAGING_DIR" -xzf "${BACKUP_SOURCE}/opentofu-workspaces.tar.gz"
[[ -d "${STAGING_DIR}/opentofu-workspaces" ]] || die "Extracted opentofu-workspaces directory missing"

if [[ "$HAS_ATTACHMENTS" -eq 1 ]]; then
  log "Extracting teaching-attachments into staging..."
  tar -C "$STAGING_DIR" -xzf "${BACKUP_SOURCE}/teaching-attachments.tar.gz"
  [[ -d "${STAGING_DIR}/teaching-attachments" ]] || die "Extracted teaching-attachments directory missing"
fi

if [[ "$HAS_CADDY_DATA" -eq 1 ]]; then
  log "Extracting caddy-data into staging..."
  tar -C "$STAGING_DIR" -xzf "${BACKUP_SOURCE}/caddy-data.tar.gz"
  [[ -d "${STAGING_DIR}/caddy-data" ]] || die "Extracted caddy-data directory missing"
fi

# 6. Atomic directory swap (auto-rolled back on any subsequent failure)
swap_dir() {
  local name="$1"
  local live="${DATA_DIR}/${name}"
  local staged="${STAGING_DIR}/${name}"
  local prev="${DATA_DIR}/${name}.pre-restore-${RESTORE_TS}"
  if [[ -e "$live" ]]; then
    mv -- "$live" "$prev"
    log "Saved previous ${name} at ${prev}"
  fi
  mv -- "$staged" "$live"
  SWAPPED_DIRS+=("$name")
  log "Restored ${live}"
}

swap_dir "opentofu-workspaces"
if [[ "$HAS_ATTACHMENTS" -eq 1 ]]; then
  swap_dir "teaching-attachments"
fi
if [[ "$HAS_CADDY_DATA" -eq 1 ]]; then
  swap_dir "caddy-data"
fi

# 7. Transactional PostgreSQL restores (failure triggers automatic DB + directory rollback via trap)
if [[ "$SKIP_DB" -eq 0 ]]; then
  POSTGRES_SAFETY_DUMP="${STAGING_DIR}/postgres.pre-restore.dump"
  log "Capturing pre-restore postgres safety snapshot..."
  "${COMPOSE_CMD[@]}" exec -T postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-cyber_range}}"; exec pg_dump -U "$u" -d "$d" -Fc' \
    -- "$POSTGRES_USER_OVERRIDE" "$POSTGRES_DB_OVERRIDE" \
    > "$POSTGRES_SAFETY_DUMP"
  [[ -s "$POSTGRES_SAFETY_DUMP" ]] || die "Pre-restore postgres safety snapshot is empty"

  log "Restoring postgres (single-transaction)..."
  "${COMPOSE_CMD[@]}" exec -T postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-cyber_range}}"; exec pg_restore -U "$u" -d "$d" --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error' \
    -- "$POSTGRES_USER_OVERRIDE" "$POSTGRES_DB_OVERRIDE" \
    < "${BACKUP_SOURCE}/postgres.dump"
  POSTGRES_RESTORED=1

  log "Restoring keycloak-postgres (single-transaction)..."
  "${COMPOSE_CMD[@]}" exec -T keycloak-postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-keycloak}}"; d="${2:-${POSTGRES_DB:-keycloak}}"; exec pg_restore -U "$u" -d "$d" --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error' \
    -- "$KEYCLOAK_USER_OVERRIDE" "$KEYCLOAK_DB_OVERRIDE" \
    < "${BACKUP_SOURCE}/keycloak-postgres.dump"
else
  log "Skipping database restore (--skip-db)."
fi

RESTORE_SUCCEEDED=1
log "Restore completed successfully."
log "Next steps:"
log "  1. Start services: ${COMPOSE_CMD[*]} up -d"
log "  2. Verify health:  ${COMPOSE_CMD[*]} ps"
log "  3. After verification, remove *.pre-restore-${RESTORE_TS} directories under ${DATA_DIR}."
