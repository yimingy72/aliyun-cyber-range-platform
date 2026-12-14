#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

DATA_DIR="${CYBER_RANGE_DATA_DIR:-/data/cyber-range}"
BACKUP_DIR=""
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
KEEP_MIN="${BACKUP_MIN_KEEP:-3}"
CINDER_VOLUME="${OPENSTACK_CINDER_VOLUME_ID:-}"
COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-}"
POSTGRES_DB_NAME="${POSTGRES_DB:-cyber_range}"
POSTGRES_DB_USER="${POSTGRES_USER:-postgres}"
KEYCLOAK_DB_NAME_VAL="${KEYCLOAK_DB_NAME:-keycloak}"
KEYCLOAK_DB_USER_VAL="${KEYCLOAK_DB_USER:-keycloak}"
ENV_FILE=""
SKIP_DB=0
DRY_RUN=0
TIMESTAMP="${BACKUP_TIMESTAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"
COMPOSE_FILES=()

usage() {
  cat <<'EOF'
Usage: openstack-backup.sh [options]

Atomically backs up Cyber Range OpenStack deployment state:
  - postgres (pg_dump custom format)
  - keycloak-postgres (pg_dump custom format)
  - opentofu-workspaces (OpenTofu state/workspaces)
  - teaching-attachments (local practical attachments & teacher WriteUps)
  - non-secret deployment manifest + SHA256SUMS

Options:
  --data-dir <path>         Persistent data directory (default: $CYBER_RANGE_DATA_DIR or /data/cyber-range)
  --backup-dir <path>       Backup output root (default: <data-dir>/backups)
  --deploy-dir <path>       Deploy directory containing Compose/Caddy files (default: deploy/current-system)
  --env-file <path>         Optional .env file for non-secret key inventory (values are NEVER copied)
  --compose-file <path>     Compose file (repeatable; defaults to yml + images + openstack)
  --compose-project <name>  Optional Docker Compose project name
  --retention-days <days>   Delete backups older than N days (default: 14)
  --keep-min <count>        Always keep at least N newest backups (default: 3)
  --cinder-volume <id>      Optional OpenStack Cinder volume ID/name to snapshot after backup
  --timestamp <utc>         Override backup timestamp (format: YYYYMMDDTHHMMSSZ)
  --skip-db                 Skip pg_dump (for filesystem-only / offline drills)
  --dry-run                 Print planned actions without writing or deleting files
  -h, --help                Show this help
EOF
}

log() {
  printf '[openstack-backup] %s\n' "$*" >&2
}

die() {
  printf '[openstack-backup] ERROR: %s\n' "$*" >&2
  exit 1
}

require_nonneg_int() {
  local name="$1" value="$2"
  [[ "$value" =~ ^[0-9]+$ ]] || die "${name} must be a non-negative integer (got: ${value})"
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
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --backup-dir) BACKUP_DIR="$2"; shift 2 ;;
    --deploy-dir) DEPLOY_DIR="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --compose-file) COMPOSE_FILES+=("$2"); shift 2 ;;
    --compose-project) COMPOSE_PROJECT="$2"; shift 2 ;;
    --retention-days) RETENTION_DAYS="$2"; shift 2 ;;
    --keep-min) KEEP_MIN="$2"; shift 2 ;;
    --cinder-volume) CINDER_VOLUME="$2"; shift 2 ;;
    --timestamp) TIMESTAMP="$2"; shift 2 ;;
    --skip-db) SKIP_DB=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[[ "$TIMESTAMP" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "Invalid timestamp format (expected YYYYMMDDTHHMMSSZ): ${TIMESTAMP}"
require_nonneg_int "retention-days" "$RETENTION_DAYS"
require_nonneg_int "keep-min" "$KEEP_MIN"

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

COMPOSE_CMD=(docker compose)
if [[ -n "$COMPOSE_PROJECT" ]]; then
  COMPOSE_CMD+=(-p "$COMPOSE_PROJECT")
fi
for f in "${COMPOSE_FILES[@]}"; do
  COMPOSE_CMD+=(-f "$f")
done

FINAL_DIR="${BACKUP_DIR}/${TIMESTAMP}"
STAGING_DIR="${BACKUP_DIR}/.staging-${TIMESTAMP}-$$"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "DRY-RUN mode enabled; no files or snapshots will be modified."
  log "Data dir: ${DATA_DIR}"
  log "Backup target: ${FINAL_DIR}"
  log "Compose command: ${COMPOSE_CMD[*]}"
  log "DB dump: $([[ "$SKIP_DB" -eq 1 ]] && echo 'skipped (--skip-db)' || echo "postgres (${POSTGRES_DB_NAME}) + keycloak-postgres (${KEYCLOAK_DB_NAME_VAL})")"
  log "Persistent dirs: opentofu-workspaces, teaching-attachments"
  log "Retention: ${RETENTION_DAYS} days (keep at least ${KEEP_MIN})"
  if [[ -n "$CINDER_VOLUME" ]]; then
    log "Cinder snapshot: openstack volume snapshot create --force --volume ${CINDER_VOLUME} cyber-range-${TIMESTAMP}"
  fi
  exit 0
fi

[[ -d "$DATA_DIR" ]] || die "Data directory does not exist: ${DATA_DIR}"
[[ -d "${DATA_DIR}/opentofu-workspaces" ]] || die "Core OpenTofu state directory missing: ${DATA_DIR}/opentofu-workspaces"
[[ ! -e "$FINAL_DIR" ]] || die "Backup directory already exists: ${FINAL_DIR}"

mkdir -p "$BACKUP_DIR"
mkdir -p "$STAGING_DIR/deploy-config"

cleanup() {
  if [[ -d "$STAGING_DIR" ]]; then
    rm -rf -- "$STAGING_DIR"
  fi
}
trap cleanup EXIT

# 1. Database dumps
POSTGRES_INCLUDED=false
KEYCLOAK_INCLUDED=false
if [[ "$SKIP_DB" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found (use --skip-db for offline filesystem backup)"
  log "Dumping postgres (${POSTGRES_DB_NAME})..."
  "${COMPOSE_CMD[@]}" exec -T postgres \
    pg_dump -U "$POSTGRES_DB_USER" -d "$POSTGRES_DB_NAME" --format=custom --no-owner --no-privileges \
    > "${STAGING_DIR}/postgres.dump"
  [[ -s "${STAGING_DIR}/postgres.dump" ]] || die "postgres.dump is empty"
  POSTGRES_INCLUDED=true

  log "Dumping keycloak-postgres (${KEYCLOAK_DB_NAME_VAL})..."
  "${COMPOSE_CMD[@]}" exec -T keycloak-postgres \
    pg_dump -U "$KEYCLOAK_DB_USER_VAL" -d "$KEYCLOAK_DB_NAME_VAL" --format=custom --no-owner --no-privileges \
    > "${STAGING_DIR}/keycloak-postgres.dump"
  [[ -s "${STAGING_DIR}/keycloak-postgres.dump" ]] || die "keycloak-postgres.dump is empty"
  KEYCLOAK_INCLUDED=true
else
  log "Skipping database dumps (--skip-db)."
fi

# 2. Core OpenTofu workspaces archive
log "Archiving opentofu-workspaces..."
tar -C "$DATA_DIR" -czf "${STAGING_DIR}/opentofu-workspaces.tar.gz" opentofu-workspaces

# 3. Teaching attachments archive
ATTACHMENTS_INCLUDED=false
if [[ -d "${DATA_DIR}/teaching-attachments" ]]; then
  log "Archiving teaching-attachments..."
  tar -C "$DATA_DIR" -czf "${STAGING_DIR}/teaching-attachments.tar.gz" teaching-attachments
  ATTACHMENTS_INCLUDED=true
else
  log "WARNING: ${DATA_DIR}/teaching-attachments does not exist; recording absent in manifest."
fi

# 4. Non-secret deployment configuration snapshot & manifest
for cfg in docker-compose.openstack.yml Caddyfile.openstack; do
  if [[ -f "${DEPLOY_DIR}/${cfg}" ]]; then
    cp -- "${DEPLOY_DIR}/${cfg}" "${STAGING_DIR}/deploy-config/${cfg}"
  fi
done

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  # Record only non-secret config entries; redact anything sensitive.
  awk -F= '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      key = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      if (key == "") next
      upper = toupper(key)
      if (upper ~ /(PASSWORD|SECRET|TOKEN|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|ENCRYPTION_KEY|API_KEY)/) {
        printf "%s=<REDACTED>\n", key
      } else {
        val = substr($0, index($0, "=") + 1)
        printf "%s=%s\n", key, val
      }
    }
  ' "$ENV_FILE" | LC_ALL=C sort > "${STAGING_DIR}/deploy-config/env-sanitized.txt"
fi

GIT_COMMIT="unknown"
if command -v git >/dev/null 2>&1 && git -C "$DEPLOY_DIR" rev-parse --short HEAD >/dev/null 2>&1; then
  GIT_COMMIT="$(git -C "$DEPLOY_DIR" rev-parse HEAD)"
fi

HOST_NAME="$(hostname 2>/dev/null || echo unknown)"
cat > "${STAGING_DIR}/deployment-manifest.json" <<EOF
{
  "formatVersion": 1,
  "timestampUtc": "${TIMESTAMP}",
  "hostname": "${HOST_NAME}",
  "gitCommit": "${GIT_COMMIT}",
  "dataDir": "${DATA_DIR}",
  "artifacts": {
    "postgresDump": ${POSTGRES_INCLUDED},
    "keycloakPostgresDump": ${KEYCLOAK_INCLUDED},
    "opentofuWorkspaces": true,
    "teachingAttachments": ${ATTACHMENTS_INCLUDED}
  },
  "databases": {
    "postgresDb": "${POSTGRES_DB_NAME}",
    "keycloakDb": "${KEYCLOAK_DB_NAME_VAL}"
  }
}
EOF

# 5. Generate SHA-256 manifest
log "Generating SHA256SUMS..."
sha256_tree "$STAGING_DIR"

# 6. Atomic publish
mv -- "$STAGING_DIR" "$FINAL_DIR"
ln -sfn -- "$TIMESTAMP" "${BACKUP_DIR}/.latest.tmp.$$"
mv -f -- "${BACKUP_DIR}/.latest.tmp.$$" "${BACKUP_DIR}/latest"
log "Backup published atomically: ${FINAL_DIR}"

# 7. Optional OpenStack Cinder volume snapshot
if [[ -n "$CINDER_VOLUME" ]]; then
  command -v openstack >/dev/null 2>&1 || die "openstack CLI not found; cannot create Cinder snapshot for ${CINDER_VOLUME}"
  log "Creating OpenStack Cinder snapshot for volume ${CINDER_VOLUME}..."
  SNAP_NAME="cyber-range-${TIMESTAMP}"
  openstack volume snapshot create \
    --force \
    --description "Cyber Range backup ${TIMESTAMP} on ${HOST_NAME}" \
    --volume "$CINDER_VOLUME" \
    "$SNAP_NAME" > "${FINAL_DIR}/cinder-snapshot.txt"
  log "Cinder snapshot recorded in ${FINAL_DIR}/cinder-snapshot.txt"
fi

# 8. Retention rotation cleanup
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
    # Parse YYYYMMDDTHHMMSSZ to UTC epoch (GNU date or BSD date)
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
      rm -rf -- "${BACKUP_DIR}/${name}"
    fi
  done
fi

log "Backup complete: ${FINAL_DIR}"
