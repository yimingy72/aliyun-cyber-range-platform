#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

DATA_DIR="${CYBER_RANGE_DATA_DIR:-/data/cyber-range}"
BACKUP_SOURCE=""
USE_LATEST=0
COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-}"
POSTGRES_DB_NAME="${POSTGRES_DB:-cyber_range}"
POSTGRES_DB_USER="${POSTGRES_USER:-postgres}"
KEYCLOAK_DB_NAME_VAL="${KEYCLOAK_DB_NAME:-keycloak}"
KEYCLOAK_DB_USER_VAL="${KEYCLOAK_DB_USER:-keycloak}"
DRY_RUN=0
ASSUME_YES=0
SKIP_DB=0
SKIP_SERVICE_STOP=0
COMPOSE_FILES=()

usage() {
  cat <<'EOF'
Usage: openstack-restore.sh (--backup <dir> | --latest) [options]

Verifies checksums and archive safety, then restores Cyber Range OpenStack
persistent state (opentofu-workspaces, teaching-attachments, postgres, keycloak-postgres).

Options:
  --backup <path>           Path to a specific backup timestamp directory
  --latest                  Resolve backup from <data-dir>/backups/latest
  --data-dir <path>         Target persistent data directory (default: $CYBER_RANGE_DATA_DIR or /data/cyber-range)
  --deploy-dir <path>       Deploy directory containing Compose files (default: deploy/current-system)
  --compose-file <path>     Compose file (repeatable; defaults to yml + images + openstack)
  --compose-project <name>  Optional Docker Compose project name
  --dry-run                 Verify SHA256SUMS and archive integrity only; modify nothing
  --yes, --confirm          Confirm destructive restore without interactive prompt
  --skip-db                 Skip pg_restore (filesystem restore only)
  --skip-service-stop       Do not stop/start application containers around restore
  -h, --help                Show this help
EOF
}

log() {
  printf '[openstack-restore] %s\n' "$*" >&2
}

die() {
  printf '[openstack-restore] ERROR: %s\n' "$*" >&2
  exit 1
}

verify_checksums() {
  local dir="$1"
  [[ -f "${dir}/SHA256SUMS" ]] || die "Missing checksum manifest: ${dir}/SHA256SUMS"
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
  [[ -f "$archive" ]] || die "Missing archive: ${archive}"
  local count=0
  while IFS= read -r entry; do
    count="$((count + 1))"
    # Strip optional leading ./
    local clean="${entry#./}"
    [[ -n "$clean" ]] || continue
    if [[ "$clean" == /* ]]; then
      die "Unsafe absolute path in archive ${archive}: ${entry}"
    fi
    if [[ "$clean" == ".." || "$clean" == ../* || "$clean" == */../* || "$clean" == */.. ]]; then
      die "Unsafe parent traversal path in archive ${archive}: ${entry}"
    fi
    if [[ "$clean" != "$expected_prefix" && "$clean" != "${expected_prefix}/"* ]]; then
      die "Unexpected top-level entry in archive ${archive} (expected ${expected_prefix}/*): ${entry}"
    fi
  done < <(tar -tzf "$archive")
  [[ "$count" -gt 0 ]] || die "Archive is empty: ${archive}"
  log "Archive verified (${count} entries): $(basename -- "$archive")"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup) BACKUP_SOURCE="$2"; shift 2 ;;
    --latest) USE_LATEST=1; shift ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --deploy-dir) DEPLOY_DIR="$2"; shift 2 ;;
    --compose-file) COMPOSE_FILES+=("$2"); shift 2 ;;
    --compose-project) COMPOSE_PROJECT="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes|--confirm) ASSUME_YES=1; shift ;;
    --skip-db) SKIP_DB=1; shift ;;
    --skip-service-stop) SKIP_SERVICE_STOP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

if [[ "$USE_LATEST" -eq 1 ]]; then
  [[ -z "$BACKUP_SOURCE" ]] || die "Specify either --backup or --latest, not both"
  LATEST_LINK="${DATA_DIR}/backups/latest"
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

COMPOSE_CMD=(docker compose)
if [[ -n "$COMPOSE_PROJECT" ]]; then
  COMPOSE_CMD+=(-p "$COMPOSE_PROJECT")
fi
for f in "${COMPOSE_FILES[@]}"; do
  COMPOSE_CMD+=(-f "$f")
done

# 1. Integrity & safety verification (always runs, including --dry-run)
log "Verifying backup integrity in ${BACKUP_SOURCE}..."
[[ -f "${BACKUP_SOURCE}/deployment-manifest.json" ]] || die "Missing deployment-manifest.json in ${BACKUP_SOURCE}"
verify_checksums "$BACKUP_SOURCE"
verify_tar_archive "${BACKUP_SOURCE}/opentofu-workspaces.tar.gz" "opentofu-workspaces"

HAS_ATTACHMENTS=0
if [[ -f "${BACKUP_SOURCE}/teaching-attachments.tar.gz" ]]; then
  verify_tar_archive "${BACKUP_SOURCE}/teaching-attachments.tar.gz" "teaching-attachments"
  HAS_ATTACHMENTS=1
fi

HAS_POSTGRES_DUMP=0
HAS_KEYCLOAK_DUMP=0
[[ -f "${BACKUP_SOURCE}/postgres.dump" ]] && HAS_POSTGRES_DUMP=1
[[ -f "${BACKUP_SOURCE}/keycloak-postgres.dump" ]] && HAS_KEYCLOAK_DUMP=1

if [[ "$SKIP_DB" -eq 0 && ( "$HAS_POSTGRES_DUMP" -eq 0 || "$HAS_KEYCLOAK_DUMP" -eq 0 ) ]]; then
  die "Database dumps missing in backup (use --skip-db for filesystem-only restore)"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "DRY-RUN verification PASSED."
  log "Backup source: ${BACKUP_SOURCE}"
  log "Target data dir: ${DATA_DIR}"
  log "Would restore opentofu-workspaces: yes"
  log "Would restore teaching-attachments: $([[ "$HAS_ATTACHMENTS" -eq 1 ]] && echo yes || echo no)"
  log "Would restore databases: $([[ "$SKIP_DB" -eq 1 ]] && echo 'skipped (--skip-db)' || echo "postgres (${POSTGRES_DB_NAME}) + keycloak-postgres (${KEYCLOAK_DB_NAME_VAL})")"
  exit 0
fi

# 2. Explicit operator confirmation
if [[ "$ASSUME_YES" -ne 1 ]]; then
  if [[ ! -t 0 ]]; then
    die "Refusing non-interactive restore without --yes / --confirm"
  fi
  printf 'WARNING: This will overwrite persistent state in %s' "$DATA_DIR" >&2
  if [[ "$SKIP_DB" -eq 0 ]]; then
    printf ' and databases (%s, %s)' "$POSTGRES_DB_NAME" "$KEYCLOAK_DB_NAME_VAL" >&2
  fi
  printf '.\nType RESTORE to continue: ' >&2
  read -r ANSWER
  [[ "$ANSWER" == "RESTORE" ]] || die "Restore cancelled by operator."
fi

mkdir -p "$DATA_DIR"
RESTORE_TS="$(date -u +%Y%m%dT%H%M%SZ)"
STAGING_DIR="${DATA_DIR}/.restore-staging-${RESTORE_TS}-$$"
mkdir -p "$STAGING_DIR"

cleanup() {
  if [[ -d "$STAGING_DIR" ]]; then
    rm -rf -- "$STAGING_DIR"
  fi
}
trap cleanup EXIT

# 3. Stop application writers before mutating state
if [[ "$SKIP_SERVICE_STOP" -eq 0 && "$SKIP_DB" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
  log "Stopping application containers before restore..."
  "${COMPOSE_CMD[@]}" stop api provisioner-worker billing-worker keycloak web mcp || true
fi

# 4. Extract archives into staging and swap atomically with pre-restore backup
log "Extracting opentofu-workspaces into staging..."
tar -C "$STAGING_DIR" -xzf "${BACKUP_SOURCE}/opentofu-workspaces.tar.gz"
[[ -d "${STAGING_DIR}/opentofu-workspaces" ]] || die "Extracted opentofu-workspaces directory missing"

if [[ "$HAS_ATTACHMENTS" -eq 1 ]]; then
  log "Extracting teaching-attachments into staging..."
  tar -C "$STAGING_DIR" -xzf "${BACKUP_SOURCE}/teaching-attachments.tar.gz"
  [[ -d "${STAGING_DIR}/teaching-attachments" ]] || die "Extracted teaching-attachments directory missing"
fi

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
  log "Restored ${live}"
}

swap_dir "opentofu-workspaces"
if [[ "$HAS_ATTACHMENTS" -eq 1 ]]; then
  swap_dir "teaching-attachments"
fi

# 5. Restore PostgreSQL databases
if [[ "$SKIP_DB" -eq 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
  log "Restoring postgres (${POSTGRES_DB_NAME})..."
  "${COMPOSE_CMD[@]}" exec -T postgres \
    pg_restore -U "$POSTGRES_DB_USER" -d "$POSTGRES_DB_NAME" --clean --if-exists --no-owner --no-privileges --exit-on-error \
    < "${BACKUP_SOURCE}/postgres.dump"

  log "Restoring keycloak-postgres (${KEYCLOAK_DB_NAME_VAL})..."
  "${COMPOSE_CMD[@]}" exec -T keycloak-postgres \
    pg_restore -U "$KEYCLOAK_DB_USER_VAL" -d "$KEYCLOAK_DB_NAME_VAL" --clean --if-exists --no-owner --no-privileges --exit-on-error \
    < "${BACKUP_SOURCE}/keycloak-postgres.dump"
else
  log "Skipping database restore (--skip-db)."
fi

log "Restore completed successfully."
log "Next steps:"
log "  1. Start services: ${COMPOSE_CMD[*]} up -d"
log "  2. Verify health:  ${COMPOSE_CMD[*]} ps"
log "  3. After verification, remove *.pre-restore-${RESTORE_TS} directories under ${DATA_DIR}."
