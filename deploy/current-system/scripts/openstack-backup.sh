#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
LOG_PREFIX="openstack-backup"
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
declare -F compose_cmd >/dev/null || { printf '[openstack-backup] ERROR: missing scripts/lib/common.sh\n' >&2; exit 1; }

DATA_DIR="${CYBER_RANGE_DATA_DIR:-/data/cyber-range}"
BACKUP_DIR=""
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
KEEP_MIN="${BACKUP_MIN_KEEP:-3}"
CINDER_VOLUME="${OPENSTACK_CINDER_VOLUME_ID:-}"
BACKUP_TARGET="${OPENSTACK_BACKUP_TARGET:-auto}"
SWIFT_CONTAINER="${OPENSTACK_BACKUP_SWIFT_CONTAINER:-cyber-range-backups}"
SWIFT_PREFIX="${OPENSTACK_BACKUP_SWIFT_PREFIX:-backups}"
COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-}"
POSTGRES_DB_OVERRIDE=""
POSTGRES_USER_OVERRIDE=""
KEYCLOAK_DB_OVERRIDE=""
KEYCLOAK_USER_OVERRIDE=""
ENV_FILE=""
SKIP_DB=0
DRY_RUN=0
TIMESTAMP="${BACKUP_TIMESTAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
COMPOSE_FILES=()

LOCK_MODE=""
LOCK_DIR=""
STAGING_DIR=""
SWIFT_BUNDLE=""

usage() {
  cat <<'EOF'
Usage: openstack-backup.sh [options]

Atomically backs up Cyber Range OpenStack deployment state with concurrency lock:
  - postgres (pg_dump custom format using container DB env)
  - keycloak-postgres (pg_dump custom format using container DB env)
  - opentofu-workspaces (OpenTofu state/workspaces)
  - teaching-attachments (local practical attachments & teacher WriteUps)
  - caddy-data (optional internal CA / TLS state if present)
  - non-secret deployment manifest + env key names only + SHA256SUMS

Options:
  --data-dir <path>         Persistent data directory (default: $CYBER_RANGE_DATA_DIR or /data/cyber-range)
  --backup-dir <path>       Backup output root (default: <data-dir>/backups)
  --deploy-dir <path>       Deploy directory containing Compose/Caddy files (default: deploy/current-system)
  --env-file <path>         Optional .env file for compose and key-name inventory (values are NEVER copied)
  --compose-file <path>     Compose file (repeatable; defaults to yml + images + openstack)
  --compose-project <name>  Optional Docker Compose project name
  --postgres-db <name>      Override platform PostgreSQL database name (default: container POSTGRES_DB)
  --postgres-user <user>    Override platform PostgreSQL user (default: container POSTGRES_USER)
  --keycloak-db <name>      Override Keycloak PostgreSQL database name (default: container POSTGRES_DB)
  --keycloak-user <user>    Override Keycloak PostgreSQL user (default: container POSTGRES_USER)
  --retention-days <days>   Delete backups older than N days (default: 14)
  --keep-min <count>        Always keep at least N newest backups (default: 3)
  --target <auto|local|swift> Backup target mode (default: $OPENSTACK_BACKUP_TARGET or auto)
  --swift-container <name>  Swift container for remote backups (default: cyber-range-backups)
  --swift-prefix <prefix>   Object prefix inside Swift container (default: backups)
  --cinder-volume <id>      Optional OpenStack Cinder volume ID/name to snapshot after publish
  --timestamp <utc>         Override backup timestamp (format: YYYYMMDDTHHMMSSZ)
  --skip-db                 Skip pg_dump (for filesystem-only / offline drills)
  --dry-run                 Print planned actions without writing or deleting files
  -h, --help                Show this help
EOF
}

log() { printf '[openstack-backup] %s\n' "$*" >&2; }
require_arg() { require_opt_arg "$1" "$2" 1; }

require_nonneg_int() {
  local name="$1" value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || die "${name} must be a non-negative integer (got: ${value})"
}

acquire_lock() {
  mkdir -p "$BACKUP_DIR"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"${BACKUP_DIR}/.backup.lock"
    flock -n 9 || die "Another backup process holds ${BACKUP_DIR}/.backup.lock"
    LOCK_MODE="flock"
  else
    LOCK_DIR="${BACKUP_DIR}/.backup.lock.d"
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      die "Another backup process holds ${LOCK_DIR}"
    fi
    printf '%s\n' "$$" > "${LOCK_DIR}/pid"
    LOCK_MODE="mkdir"
  fi
}

cleanup() {
  if [[ -n "$STAGING_DIR" && -d "$STAGING_DIR" ]]; then
    rm -rf -- "$STAGING_DIR"
  fi
  if [[ -n "$SWIFT_BUNDLE" && -f "$SWIFT_BUNDLE" ]]; then
    rm -f -- "$SWIFT_BUNDLE"
  fi
  if [[ "$LOCK_MODE" == "mkdir" && -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    rm -rf -- "$LOCK_DIR"
  fi
}

archive_dir() {
  local subdir="$1"
  local out_file="$2"
  local rc=0
  COPYFILE_DISABLE=1 tar -C "$DATA_DIR" -czf "$out_file" "$subdir" || rc=$?
  if [[ "$rc" -eq 1 ]]; then
    log "WARNING: tar reported files changed while archiving ${subdir} (exit 1); verifying archive readability..."
    tar -tzf "$out_file" >/dev/null || die "Archive verification failed after concurrent change: ${out_file}"
  elif [[ "$rc" -ne 0 ]]; then
    die "tar failed while archiving ${subdir} (exit ${rc})"
  fi
}

sha256_tree() {
  local dir="$1"
  (
    cd -- "$dir"
    local files=()
    while IFS= read -r rel; do
      files+=("${rel#./}")
    done < <(find . -type f ! -name 'SHA256SUMS' | LC_ALL=C sort)
    if [[ ${#files[@]} -eq 0 ]]; then
      die "No files staged for checksum generation"
    fi
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum -- "${files[@]}" > SHA256SUMS
    elif command -v shasum >/dev/null 2>&1; then
      shasum -a 256 -- "${files[@]}" > SHA256SUMS
    else
      die "Neither sha256sum nor shasum is installed"
    fi
  )
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) require_arg "$1" "$#"; DATA_DIR="$2"; shift 2 ;;
    --backup-dir) require_arg "$1" "$#"; BACKUP_DIR="$2"; shift 2 ;;
    --deploy-dir) require_arg "$1" "$#"; DEPLOY_DIR="$2"; shift 2 ;;
    --env-file) require_arg "$1" "$#"; ENV_FILE="$2"; shift 2 ;;
    --compose-file) require_arg "$1" "$#"; COMPOSE_FILES+=("$2"); shift 2 ;;
    --compose-project) require_arg "$1" "$#"; COMPOSE_PROJECT="$2"; shift 2 ;;
    --postgres-db) require_arg "$1" "$#"; POSTGRES_DB_OVERRIDE="$2"; shift 2 ;;
    --postgres-user) require_arg "$1" "$#"; POSTGRES_USER_OVERRIDE="$2"; shift 2 ;;
    --keycloak-db) require_arg "$1" "$#"; KEYCLOAK_DB_OVERRIDE="$2"; shift 2 ;;
    --keycloak-user) require_arg "$1" "$#"; KEYCLOAK_USER_OVERRIDE="$2"; shift 2 ;;
    --retention-days) require_arg "$1" "$#"; RETENTION_DAYS="$2"; shift 2 ;;
    --keep-min) require_arg "$1" "$#"; KEEP_MIN="$2"; shift 2 ;;
    --target) require_arg "$1" "$#"; BACKUP_TARGET="$2"; shift 2 ;;
    --swift-container) require_arg "$1" "$#"; SWIFT_CONTAINER="$2"; shift 2 ;;
    --swift-prefix) require_arg "$1" "$#"; SWIFT_PREFIX="$2"; shift 2 ;;
    --cinder-volume) require_arg "$1" "$#"; CINDER_VOLUME="$2"; shift 2 ;;
    --timestamp) require_arg "$1" "$#"; TIMESTAMP="$2"; shift 2 ;;
    --skip-db) SKIP_DB=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[[ "$TIMESTAMP" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "Invalid timestamp format (expected YYYYMMDDTHHMMSSZ): ${TIMESTAMP}"
[[ "$BACKUP_TARGET" =~ ^(auto|local|swift)$ ]] || die "Invalid --target (expected auto|local|swift): ${BACKUP_TARGET}"
[[ "$SWIFT_CONTAINER" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "Invalid --swift-container: ${SWIFT_CONTAINER}"
[[ "$SWIFT_PREFIX" =~ ^[A-Za-z0-9._/-]{1,128}$ && "$SWIFT_PREFIX" != *".."* && "$SWIFT_PREFIX" != /* && "$SWIFT_PREFIX" != */ ]] || die "Invalid --swift-prefix: ${SWIFT_PREFIX}"
require_nonneg_int "retention-days" "$RETENTION_DAYS"
require_nonneg_int "keep-min" "$KEEP_MIN"
command -v python3 >/dev/null 2>&1 || die "python3 is required for safe manifest generation"

detect_swift_available() {
  if [[ "$BACKUP_TARGET" == "local" ]]; then
    return 1
  fi
  if [[ -z "${OS_AUTH_URL:-}" ]]; then
    if [[ "$BACKUP_TARGET" == "swift" ]]; then
      die "OPENSTACK_BACKUP_TARGET=swift requires OS_AUTH_URL and OpenStack credentials in environment"
    fi
    return 1
  fi
  if ! command -v openstack >/dev/null 2>&1; then
    if [[ "$BACKUP_TARGET" == "swift" ]]; then
      die "OPENSTACK_BACKUP_TARGET=swift requires openstack CLI to be installed"
    fi
    return 1
  fi
  if openstack catalog show object-store >/dev/null 2>&1; then
    return 0
  fi
  if [[ "$BACKUP_TARGET" == "swift" ]]; then
    die "OpenStack Swift (object-store) endpoint is unavailable for --target swift"
  fi
  return 1
}

if [[ -z "$BACKUP_DIR" ]]; then
  BACKUP_DIR="${DATA_DIR}/backups"
fi
if [[ -z "$ENV_FILE" && -f "${DEPLOY_DIR}/.env" ]]; then
  ENV_FILE="${DEPLOY_DIR}/.env"
fi
if [[ ${#COMPOSE_FILES[@]} -eq 0 ]]; then
  COMPOSE_FILES=(
    "${DEPLOY_DIR}/docker-compose.yml"
    "${DEPLOY_DIR}/docker-compose.images.yml"
    "${DEPLOY_DIR}/docker-compose.openstack.yml"
  )
fi
compose_cmd "$DEPLOY_DIR" "$ENV_FILE" "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}"

FINAL_DIR="${BACKUP_DIR}/${TIMESTAMP}"
STAGING_DIR="${BACKUP_DIR}/.staging-${TIMESTAMP}-$$"

if [[ "$DRY_RUN" -eq 1 ]]; then
  RESOLVED_TARGET="local"
  if [[ "$BACKUP_TARGET" == "swift" ]]; then
    RESOLVED_TARGET="swift"
  elif [[ "$BACKUP_TARGET" == "auto" && -n "${OS_AUTH_URL:-}" ]] && command -v openstack >/dev/null 2>&1 && openstack catalog show object-store >/dev/null 2>&1; then
    RESOLVED_TARGET="swift"
  fi
  log "DRY-RUN mode enabled; no files, locks, or snapshots will be modified."
  log "Data dir: ${DATA_DIR}"
  log "Backup target: ${FINAL_DIR} (mode=${RESOLVED_TARGET}, requested=${BACKUP_TARGET})"
  if [[ "$RESOLVED_TARGET" == "swift" ]]; then
    log "Swift destination: container=${SWIFT_CONTAINER}, prefix=${SWIFT_PREFIX}/${TIMESTAMP}/ (bundle + SHA256SUMS + manifest)"
  fi
  log "Compose command: ${COMPOSE_CMD[*]}"
  log "DB dump: $([[ "$SKIP_DB" -eq 1 ]] && echo 'skipped (--skip-db)' || echo 'postgres + keycloak-postgres (via container env)')"
  log "Persistent dirs: opentofu-workspaces, teaching-attachments, caddy-data (if present)"
  log "Retention: ${RETENTION_DAYS} days (keep at least ${KEEP_MIN})"
  if [[ -n "$CINDER_VOLUME" ]]; then
    log "Cinder snapshot: openstack volume snapshot create --force --volume ${CINDER_VOLUME} cyber-range-${TIMESTAMP} (sidecar: ${BACKUP_DIR}/${TIMESTAMP}.cinder-snapshot.txt)"
  fi
  exit 0
fi

[[ -d "$DATA_DIR" ]] || die "Data directory does not exist: ${DATA_DIR}"
[[ -d "${DATA_DIR}/opentofu-workspaces" ]] || die "Core OpenTofu state directory missing: ${DATA_DIR}/opentofu-workspaces"

trap cleanup EXIT
acquire_lock

[[ ! -e "$FINAL_DIR" ]] || die "Backup directory already exists: ${FINAL_DIR}"
mkdir -p "$STAGING_DIR/deploy-config"

# 1. Database dumps using container environment (or explicit CLI overrides)
POSTGRES_INCLUDED=0
KEYCLOAK_INCLUDED=0
if [[ "$SKIP_DB" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found (use --skip-db for offline filesystem backup)"

  log "Dumping postgres..."
  "${COMPOSE_CMD[@]}" exec -T postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-postgres}}"; d="${2:-${POSTGRES_DB:-cyber_range}}"; exec pg_dump -U "$u" -d "$d" --format=custom --no-owner --no-privileges' \
    -- "$POSTGRES_USER_OVERRIDE" "$POSTGRES_DB_OVERRIDE" \
    > "${STAGING_DIR}/postgres.dump"
  [[ -s "${STAGING_DIR}/postgres.dump" ]] || die "postgres.dump is empty"
  POSTGRES_INCLUDED=1

  log "Dumping keycloak-postgres..."
  "${COMPOSE_CMD[@]}" exec -T keycloak-postgres sh -eu -c \
    'u="${1:-${POSTGRES_USER:-keycloak}}"; d="${2:-${POSTGRES_DB:-keycloak}}"; exec pg_dump -U "$u" -d "$d" --format=custom --no-owner --no-privileges' \
    -- "$KEYCLOAK_USER_OVERRIDE" "$KEYCLOAK_DB_OVERRIDE" \
    > "${STAGING_DIR}/keycloak-postgres.dump"
  [[ -s "${STAGING_DIR}/keycloak-postgres.dump" ]] || die "keycloak-postgres.dump is empty"
  KEYCLOAK_INCLUDED=1
else
  log "Skipping database dumps (--skip-db)."
fi

# 2. Core OpenTofu workspaces archive
log "Archiving opentofu-workspaces..."
archive_dir "opentofu-workspaces" "${STAGING_DIR}/opentofu-workspaces.tar.gz"

# 3. Teaching attachments archive
ATTACHMENTS_INCLUDED=0
if [[ -d "${DATA_DIR}/teaching-attachments" ]]; then
  log "Archiving teaching-attachments..."
  archive_dir "teaching-attachments" "${STAGING_DIR}/teaching-attachments.tar.gz"
  ATTACHMENTS_INCLUDED=1
else
  log "WARNING: ${DATA_DIR}/teaching-attachments does not exist; recording absent in manifest."
fi

# 4. Optional Caddy TLS CA/state archive
CADDY_DATA_INCLUDED=0
if [[ -d "${DATA_DIR}/caddy-data" ]]; then
  log "Archiving caddy-data..."
  archive_dir "caddy-data" "${STAGING_DIR}/caddy-data.tar.gz"
  CADDY_DATA_INCLUDED=1
fi

# 5. Non-secret deployment configuration snapshot & key-names-only env inventory
for cfg in docker-compose.openstack.yml Caddyfile.openstack Caddyfile.openstack.http Caddyfile.routes.inc; do
  if [[ -f "${DEPLOY_DIR}/${cfg}" ]]; then
    cp -- "${DEPLOY_DIR}/${cfg}" "${STAGING_DIR}/deploy-config/${cfg}"
  fi
done

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  # Record ONLY sorted variable key names; values are NEVER copied.
  awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      line = $0
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      idx = index(line, "=")
      if (idx == 0) next
      key = substr(line, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      if (key ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print key
    }
  ' "$ENV_FILE" | LC_ALL=C sort -u > "${STAGING_DIR}/deploy-config/env-sanitized.txt"
fi

GIT_COMMIT="unknown"
if command -v git >/dev/null 2>&1 && git -C "$DEPLOY_DIR" rev-parse --short HEAD >/dev/null 2>&1; then
  GIT_COMMIT="$(git -C "$DEPLOY_DIR" rev-parse HEAD)"
fi
HOST_NAME="$(hostname 2>/dev/null || echo unknown)"

MANIFEST_PATH="${STAGING_DIR}/deployment-manifest.json" \
MANIFEST_TS="$TIMESTAMP" \
MANIFEST_HOST="$HOST_NAME" \
MANIFEST_COMMIT="$GIT_COMMIT" \
MANIFEST_DATA_DIR="$DATA_DIR" \
MANIFEST_PG="$POSTGRES_INCLUDED" \
MANIFEST_KC="$KEYCLOAK_INCLUDED" \
MANIFEST_ATT="$ATTACHMENTS_INCLUDED" \
MANIFEST_CADDY="$CADDY_DATA_INCLUDED" \
python3 - <<'PY'
import json, os

manifest = {
    "formatVersion": 2,
    "timestampUtc": os.environ["MANIFEST_TS"],
    "hostname": os.environ["MANIFEST_HOST"],
    "gitCommit": os.environ["MANIFEST_COMMIT"],
    "dataDir": os.environ["MANIFEST_DATA_DIR"],
    "artifacts": {
        "postgresDump": os.environ["MANIFEST_PG"] == "1",
        "keycloakPostgresDump": os.environ["MANIFEST_KC"] == "1",
        "opentofuWorkspaces": True,
        "teachingAttachments": os.environ["MANIFEST_ATT"] == "1",
        "caddyData": os.environ["MANIFEST_CADDY"] == "1",
    },
}
with open(os.environ["MANIFEST_PATH"], "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, indent=2, ensure_ascii=False)
    fh.write("\n")
PY

# 6. Generate SHA-256 manifest
log "Generating SHA256SUMS..."
sha256_tree "$STAGING_DIR"

# 7. Atomic publish (directory sealed with SHA256SUMS)
mv -- "$STAGING_DIR" "$FINAL_DIR"
STAGING_DIR=""
ln -sfn -- "$TIMESTAMP" "${BACKUP_DIR}/.latest.tmp.$$"
mv -f -- "${BACKUP_DIR}/.latest.tmp.$$" "${BACKUP_DIR}/latest"
log "Backup published atomically: ${FINAL_DIR}"

# 8. Optional OpenStack Swift remote backup upload & rotation (falls back cleanly to local + Cinder)
SWIFT_UPLOADED=0
if detect_swift_available; then
  log "Uploading verified backup ${TIMESTAMP} to OpenStack Swift container ${SWIFT_CONTAINER}/${SWIFT_PREFIX}/${TIMESTAMP}/..."
  SWIFT_BUNDLE="${BACKUP_DIR}/.${TIMESTAMP}.swift-bundle.tar.gz"
  COPYFILE_DISABLE=1 tar -C "$BACKUP_DIR" -czf "$SWIFT_BUNDLE" "$TIMESTAMP"
  openstack container create "$SWIFT_CONTAINER" >/dev/null 2>&1 || true
  openstack object create --name "${SWIFT_PREFIX}/${TIMESTAMP}/backup.tar.gz" "$SWIFT_CONTAINER" "$SWIFT_BUNDLE" >/dev/null
  openstack object create --name "${SWIFT_PREFIX}/${TIMESTAMP}/SHA256SUMS" "$SWIFT_CONTAINER" "${FINAL_DIR}/SHA256SUMS" >/dev/null
  openstack object create --name "${SWIFT_PREFIX}/${TIMESTAMP}/deployment-manifest.json" "$SWIFT_CONTAINER" "${FINAL_DIR}/deployment-manifest.json" >/dev/null
  rm -f -- "$SWIFT_BUNDLE"
  SWIFT_UPLOADED=1

  # Record Swift receipt sidecar outside sealed backup directory.
  SWIFT_SIDECAR="${BACKUP_DIR}/${TIMESTAMP}.swift-backup.json" \
  SWIFT_CONT="$SWIFT_CONTAINER" SWIFT_PREF="$SWIFT_PREFIX" SWIFT_TS="$TIMESTAMP" \
  python3 - <<'PY'
import json, os, datetime
with open(os.environ["SWIFT_SIDECAR"], "w", encoding="utf-8") as fh:
    json.dump({
        "container": os.environ["SWIFT_CONT"],
        "prefix": f"{os.environ['SWIFT_PREF']}/{os.environ['SWIFT_TS']}",
        "timestampUtc": os.environ["SWIFT_TS"],
        "uploadedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    }, fh, indent=2)
    fh.write("\n")
PY
  log "Swift upload complete and sidecar written: ${BACKUP_DIR}/${TIMESTAMP}.swift-backup.json"

  # Prune expired backup timestamps in Swift respecting RETENTION_DAYS and KEEP_MIN.
  if [[ "$RETENTION_DAYS" -gt 0 ]]; then
    NOW_EPOCH="$(date -u +%s)"
    CUTOFF_EPOCH="$(( NOW_EPOCH - RETENTION_DAYS * 86400 ))"
    SWIFT_TIMESTAMPS=()
    while IFS= read -r ts; do
      [[ -n "$ts" ]] && SWIFT_TIMESTAMPS+=("$ts")
    done < <(openstack object list "$SWIFT_CONTAINER" --prefix "${SWIFT_PREFIX}/" -f value -c Name 2>/dev/null \
      | awk -F/ '{print $(NF-1)}' | grep -E '^[0-9]{8}T[0-9]{6}Z$' | LC_ALL=C sort -ru)
    SCOUNT=0
    for ts in "${SWIFT_TIMESTAMPS[@]}"; do
      SCOUNT="$((SCOUNT + 1))"
      [[ "$SCOUNT" -le "$KEEP_MIN" ]] && continue
      S_EPOCH=""
      if date -u -d "${ts:0:4}-${ts:4:2}-${ts:6:2} ${ts:9:2}:${ts:11:2}:${ts:13:2}" +%s >/dev/null 2>&1; then
        S_EPOCH="$(date -u -d "${ts:0:4}-${ts:4:2}-${ts:6:2} ${ts:9:2}:${ts:11:2}:${ts:13:2}" +%s)"
      elif date -u -j -f "%Y%m%dT%H%M%SZ" "$ts" +%s >/dev/null 2>&1; then
        S_EPOCH="$(date -u -j -f "%Y%m%dT%H%M%SZ" "$ts" +%s)"
      fi
      if [[ -n "$S_EPOCH" && "$S_EPOCH" -lt "$CUTOFF_EPOCH" ]]; then
        log "Pruning expired Swift backup: ${SWIFT_CONTAINER}/${SWIFT_PREFIX}/${ts}/"
        for obj in backup.tar.gz SHA256SUMS deployment-manifest.json; do
          openstack object delete "$SWIFT_CONTAINER" "${SWIFT_PREFIX}/${ts}/${obj}" >/dev/null 2>&1 || true
        done
      fi
    done
  fi
fi

# 9. Optional OpenStack Cinder volume snapshot (recorded in external sidecar outside sealed backup dir)
if [[ -n "$CINDER_VOLUME" ]]; then
  command -v openstack >/dev/null 2>&1 || die "openstack CLI not found; cannot create Cinder snapshot for ${CINDER_VOLUME}"
  log "Creating OpenStack Cinder snapshot for volume ${CINDER_VOLUME}..."
  SNAP_NAME="cyber-range-${TIMESTAMP}"
  SIDECAR="${BACKUP_DIR}/${TIMESTAMP}.cinder-snapshot.txt"
  openstack volume snapshot create \
    --force \
    --description "Cyber Range backup ${TIMESTAMP} on ${HOST_NAME}" \
    --volume "$CINDER_VOLUME" \
    "$SNAP_NAME" > "$SIDECAR"
  log "Cinder snapshot sidecar recorded in ${SIDECAR}"
fi

# 9. Retention rotation cleanup
if [[ "$RETENTION_DAYS" -gt 0 ]]; then
  NOW_EPOCH="$(date -u +%s)"
  CUTOFF_EPOCH="$(( NOW_EPOCH - RETENTION_DAYS * 86400 ))"
  BACKUP_LIST=()
  while IFS= read -r name; do
    [[ -n "$name" ]] && BACKUP_LIST+=("$name")
  done < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | grep -E '^[0-9]{8}T[0-9]{6}Z$' | LC_ALL=C sort -r)

  COUNT=0
  for name in "${BACKUP_LIST[@]}"; do
    COUNT="$((COUNT + 1))"
    if [[ "$COUNT" -le "$KEEP_MIN" ]]; then
      continue
    fi
    YEAR="${name:0:4}"
    MON="${name:4:2}"
    DAY="${name:6:2}"
    HOUR="${name:9:2}"
    MIN="${name:11:2}"
    SEC="${name:13:2}"
    DIR_EPOCH=""
    if date -u -d "${YEAR}-${MON}-${DAY} ${HOUR}:${MIN}:${SEC}" +%s >/dev/null 2>&1; then
      DIR_EPOCH="$(date -u -d "${YEAR}-${MON}-${DAY} ${HOUR}:${MIN}:${SEC}" +%s)"
    elif date -u -j -f "%Y%m%dT%H%M%SZ" "$name" +%s >/dev/null 2>&1; then
      DIR_EPOCH="$(date -u -j -f "%Y%m%dT%H%M%SZ" "$name" +%s)"
    fi
    if [[ -n "$DIR_EPOCH" && "$DIR_EPOCH" -lt "$CUTOFF_EPOCH" ]]; then
      log "Pruning expired backup: ${BACKUP_DIR}/${name}"
      rm -rf -- "${BACKUP_DIR}/${name}" "${BACKUP_DIR}/${name}.cinder-snapshot.txt" "${BACKUP_DIR}/${name}.swift-backup.json"
    fi
  done
fi

log "Backup complete: ${FINAL_DIR}"
