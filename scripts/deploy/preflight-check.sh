#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# preflight-check.sh
#
# Read-only intranet pre-deployment & upgrade doctor for the Cyber Range Platform.
#
# Checks:
#   - Docker Engine & Docker Compose v2 (>= 2.24.4)
#   - BuildKit / docker buildx availability (graceful warning if absent)
#   - Disk space, RAM & swap
#   - Host port availability (distinguishing active project containers)
#   - .env permissions (0600), required keys, weak/placeholder secrets, URL sanity
#   - TLS certificate expiry and SAN match against PLATFORM_PUBLIC_URL / CADDY_PUBLIC_HOST
#   - Postgres connectivity on upgrade deployments
# ==============================================================================

SCRIPT_NAME=$(basename "$0")

ENV_FILE=""
COMPOSE_DIR=""
DATA_DIR=""
TLS_DIR=""
MIN_DISK_GB=20
FAIL_DISK_GB=5
MIN_RAM_MB=4096
FAIL_RAM_MB=2048
STRICT=0

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} [OPTIONS]

Run read-only pre-deployment / pre-upgrade health checks on an intranet host.

Options:
  --env-file <path>       Path to deployment .env file (default: <compose-dir>/.env)
  --compose-dir <dir>     Compose deployment directory (default: deploy/current-system or .)
  --data-dir <dir>        Persistent data directory to check disk space (default: CYBER_RANGE_DATA_DIR or /)
  --tls-dir <dir>         TLS certificate directory (default: TLS_CERT_DIR from .env)
  --min-disk-gb <gb>      Warning threshold for free disk space in GB (default: ${MIN_DISK_GB})
  --min-ram-mb <mb>       Warning threshold for total RAM in MB (default: ${MIN_RAM_MB})
  --strict                Exit non-zero on warnings as well as failures
  -h, --help              Show this help message
EOF
}

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*"
}

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    printf '[FAIL] Option %s requires a value.\n' "$opt" >&2
    exit 2
  fi
}

read_env_value() {
  local file="$1"
  local key="$2"
  [[ -r "$file" ]] || return 0
  awk -v k="$key" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      line = $0
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      idx = index(line, "=")
      if (idx == 0) next
      name = substr(line, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      if (name != k) next
      val = substr(line, idx + 1)
      sub(/\r$/, "", val)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
      if ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") ||
          (substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'")) {
        val = substr(val, 2, length(val) - 2)
      }
      result = val
    }
    END { if (result != "") print result }
  ' "$file"
}

version_gte() {
  local v1="$1"
  local v2="$2"
  local a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "${v1#v}"
  IFS='.' read -r b1 b2 b3 <<< "${v2#v}"
  a1="${a1%%[^0-9]*}"; a2="${a2%%[^0-9]*}"; a3="${a3%%[^0-9]*}"
  b1="${b1%%[^0-9]*}"; b2="${b2%%[^0-9]*}"; b3="${b3%%[^0-9]*}"
  a1="${a1:-0}"; a2="${a2:-0}"; a3="${a3:-0}"
  b1="${b1:-0}"; b2="${b2:-0}"; b3="${b3:-0}"
  if (( 10#$a1 != 10#$b1 )); then (( 10#$a1 > 10#$b1 )); return $?; fi
  if (( 10#$a2 != 10#$b2 )); then (( 10#$a2 > 10#$b2 )); return $?; fi
  (( 10#$a3 >= 10#$b3 ))
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      require_opt_arg "$1" $#
      ENV_FILE="$2"
      shift 2
      ;;
    --compose-dir)
      require_opt_arg "$1" $#
      COMPOSE_DIR="$2"
      shift 2
      ;;
    --data-dir)
      require_opt_arg "$1" $#
      DATA_DIR="$2"
      shift 2
      ;;
    --tls-dir)
      require_opt_arg "$1" $#
      TLS_DIR="$2"
      shift 2
      ;;
    --min-disk-gb)
      require_opt_arg "$1" $#
      MIN_DISK_GB="$2"
      shift 2
      ;;
    --min-ram-mb)
      require_opt_arg "$1" $#
      MIN_RAM_MB="$2"
      shift 2
      ;;
    --strict)
      STRICT=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf '[FAIL] Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! [[ "$MIN_DISK_GB" =~ ^[0-9]+$ && "$MIN_RAM_MB" =~ ^[0-9]+$ ]]; then
  printf '[FAIL] --min-disk-gb and --min-ram-mb must be non-negative integers.\n' >&2
  exit 2
fi

if [[ -z "$COMPOSE_DIR" ]]; then
  if [[ -n "$ENV_FILE" ]]; then
    COMPOSE_DIR=$(CDPATH='' cd -- "$(dirname -- "$ENV_FILE")" && pwd)
  elif [[ -d "./deploy/current-system" ]]; then
    COMPOSE_DIR="./deploy/current-system"
  else
    COMPOSE_DIR="."
  fi
fi

if [[ -z "$ENV_FILE" && -f "${COMPOSE_DIR%/}/.env" ]]; then
  ENV_FILE="${COMPOSE_DIR%/}/.env"
fi

printf '=== Cyber Range Platform Intranet Preflight Check ===\n'

# 1. Docker & Compose checks
DOCKER_OK=0
if command -v docker >/dev/null 2>&1; then
  if docker_ver=$(docker version --format '{{.Server.Version}}' 2>/dev/null); then
    DOCKER_OK=1
    pass "Docker Engine reachable (v${docker_ver})"
  else
    fail "Docker CLI found but Docker daemon is not reachable (check dockerd / permissions)."
  fi

  if compose_raw=$(docker compose version --short 2>/dev/null); then
    if version_gte "$compose_raw" "2.24.4"; then
      pass "Docker Compose v2 detected (v${compose_raw#v} >= 2.24.4)"
    else
      warn "Docker Compose v${compose_raw#v} is older than 2.24.4 (OpenStack overlay uses !override/!reset tags)."
    fi
  else
    fail "Docker Compose v2 plugin ('docker compose') is not available."
  fi

  if docker buildx version >/dev/null 2>&1; then
    pass "Docker BuildKit / buildx plugin available"
  else
    warn "Docker buildx plugin is not installed; if building images locally, use DOCKER_BUILDKIT=0 (all platform Dockerfiles are classic-builder compatible) or load prebuilt offline images."
  fi
else
  fail "Docker is not installed or not in PATH."
fi

# 2. Disk space check
if [[ -z "$DATA_DIR" && -n "$ENV_FILE" && -r "$ENV_FILE" ]]; then
  DATA_DIR=$(read_env_value "$ENV_FILE" "CYBER_RANGE_DATA_DIR" || true)
fi
CHECK_DIR="${DATA_DIR:-$COMPOSE_DIR}"
while [[ ! -d "$CHECK_DIR" && "$CHECK_DIR" != "/" ]]; do
  CHECK_DIR=$(dirname "$CHECK_DIR")
done
[[ -d "$CHECK_DIR" ]] || CHECK_DIR="/"

avail_kb=$(df -Pk "$CHECK_DIR" 2>/dev/null | awk 'NR==2 { print $4 }')
if [[ -n "$avail_kb" && "$avail_kb" =~ ^[0-9]+$ ]]; then
  avail_gb=$(( avail_kb / 1024 / 1024 ))
  if (( avail_gb < FAIL_DISK_GB )); then
    fail "Low disk space on ${CHECK_DIR}: ${avail_gb} GB free (< ${FAIL_DISK_GB} GB minimum)."
  elif (( avail_gb < MIN_DISK_GB )); then
    warn "Limited disk space on ${CHECK_DIR}: ${avail_gb} GB free (recommended >= ${MIN_DISK_GB} GB)."
  else
    pass "Disk space on ${CHECK_DIR}: ${avail_gb} GB free"
  fi
else
  warn "Could not determine free disk space for ${CHECK_DIR}."
fi

# 3. RAM & swap check
ram_mb=""
swap_mb=""
if [[ -r /proc/meminfo ]]; then
  ram_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || true)
  swap_kb=$(awk '/^SwapTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || true)
  [[ -n "$ram_kb" ]] && ram_mb=$(( ram_kb / 1024 ))
  [[ -n "$swap_kb" ]] && swap_mb=$(( swap_kb / 1024 ))
elif command -v sysctl >/dev/null 2>&1; then
  ram_bytes=$(sysctl -n hw.memsize 2>/dev/null || true)
  [[ -n "$ram_bytes" && "$ram_bytes" =~ ^[0-9]+$ ]] && ram_mb=$(( ram_bytes / 1024 / 1024 ))
fi

if [[ -n "$ram_mb" ]]; then
  if (( ram_mb < FAIL_RAM_MB )); then
    fail "Total RAM is ${ram_mb} MB (< ${FAIL_RAM_MB} MB minimum)."
  elif (( ram_mb < MIN_RAM_MB )); then
    warn "Total RAM is ${ram_mb} MB (recommended >= ${MIN_RAM_MB} MB)."
  else
    pass "Total RAM: ${ram_mb} MB${swap_mb:+ (swap: ${swap_mb} MB)}"
  fi
else
  warn "Could not determine system RAM."
fi

# 4. .env audit (permissions, required keys, weak defaults, URL consistency)
PUBLIC_URL_VAL=""
CADDY_HOST_VAL=""
CADDY_HTTP_PORT_VAL="80"
CADDY_HTTPS_PORT_VAL="443"
POSTGRES_PORT_VAL="5432"
PROJECT_NAME_VAL=""

if [[ -n "$ENV_FILE" && -r "$ENV_FILE" ]]; then
  # Permissions check
  env_perm=$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || true)
  if [[ "$env_perm" == "600" ]]; then
    pass ".env permissions are 0600 (${ENV_FILE})"
  elif [[ -n "$env_perm" ]]; then
    warn ".env permissions are ${env_perm} (recommended 0600: chmod 600 ${ENV_FILE})."
  fi

  PUBLIC_URL_VAL=$(read_env_value "$ENV_FILE" "PLATFORM_PUBLIC_URL" || true)
  WEB_URL_VAL=$(read_env_value "$ENV_FILE" "WEB_PUBLIC_URL" || true)
  OIDC_ISSUER_VAL=$(read_env_value "$ENV_FILE" "OIDC_ISSUER" || true)
  KC_HOST_VAL=$(read_env_value "$ENV_FILE" "KEYCLOAK_HOSTNAME" || true)
  CADDY_HOST_VAL=$(read_env_value "$ENV_FILE" "CADDY_PUBLIC_HOST" || true)
  CADDY_HTTP_PORT_VAL=$(read_env_value "$ENV_FILE" "CADDY_HTTP_PORT" || true); CADDY_HTTP_PORT_VAL="${CADDY_HTTP_PORT_VAL:-80}"
  CADDY_HTTPS_PORT_VAL=$(read_env_value "$ENV_FILE" "CADDY_HTTPS_PORT" || true); CADDY_HTTPS_PORT_VAL="${CADDY_HTTPS_PORT_VAL:-443}"
  POSTGRES_PORT_VAL=$(read_env_value "$ENV_FILE" "POSTGRES_PORT" || true); POSTGRES_PORT_VAL="${POSTGRES_PORT_VAL:-5432}"
  PROJECT_NAME_VAL=$(read_env_value "$ENV_FILE" "COMPOSE_PROJECT_NAME" || true)
  [[ -z "$TLS_DIR" ]] && TLS_DIR=$(read_env_value "$ENV_FILE" "TLS_CERT_DIR" || true)

  if [[ -n "$PUBLIC_URL_VAL" ]]; then
    if [[ "$PUBLIC_URL_VAL" =~ ^https?://(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$ ]]; then
      pass "PLATFORM_PUBLIC_URL syntax valid (${PUBLIC_URL_VAL})"
    elif [[ "$PUBLIC_URL_VAL" =~ ^https?://(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?/$ ]]; then
      warn "PLATFORM_PUBLIC_URL has a trailing slash (${PUBLIC_URL_VAL}); remove the trailing '/' to prevent double slashes in Compose templates."
    else
      fail "PLATFORM_PUBLIC_URL is malformed: ${PUBLIC_URL_VAL}"
    fi
  elif [[ -n "$WEB_URL_VAL" || -n "$OIDC_ISSUER_VAL" ]]; then
    warn "PLATFORM_PUBLIC_URL is not set; using legacy per-service URL variables."
  else
    fail "Neither PLATFORM_PUBLIC_URL nor OIDC_ISSUER/WEB_PUBLIC_URL is configured in ${ENV_FILE}."
  fi

  # Check consistency between PLATFORM_PUBLIC_URL and explicit OIDC_ISSUER if both set
  if [[ -n "$PUBLIC_URL_VAL" && -n "$OIDC_ISSUER_VAL" ]]; then
    norm_pub="${PUBLIC_URL_VAL%/}"
    case "$OIDC_ISSUER_VAL" in
      "${norm_pub}/realms/"*)
        pass "OIDC_ISSUER aligns with PLATFORM_PUBLIC_URL"
        ;;
      *)
        warn "OIDC_ISSUER (${OIDC_ISSUER_VAL}) does not match PLATFORM_PUBLIC_URL (${norm_pub}); verify if split-domain is intentional."
        ;;
    esac
  fi

  # Check required & weak secrets (NEVER print secret values!)
  weak_found=0
  placeholder_found=0
  AUTH_MODE_VAL=$(read_env_value "$ENV_FILE" "PLATFORM_AUTH_MODE" || true)
  for skey in POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD ADMIN_PASSWORD ADMIN_TOKEN PLATFORM_IMAGE_SECRET_KEY KEYCLOAK_ADMIN_CLIENT_SECRET MCP_OIDC_CLIENT_SECRET; do
    sval=$(read_env_value "$ENV_FILE" "$skey" || true)
    if [[ -z "$sval" ]]; then
      warn "Secret key '${skey}' is empty in ${ENV_FILE}."
      continue
    fi
    case "$sval" in
      *__GENERATE_*__*|replace-with-*)
        fail "Secret key '${skey}' still contains an unreplaced template placeholder."
        placeholder_found=$((placeholder_found + 1))
        ;;
      change-me|postgres|keycloak|dev-admin-token|change-this-before-production|platform-admin-dev-only|mcp-gateway-dev-only)
        warn "Secret key '${skey}' uses a weak development default; rotate before production."
        weak_found=$((weak_found + 1))
        ;;
    esac
  done
  for ukey in OIDC_UNIFIED_CLIENT_SECRET OIDC_MCP_DELEGATION_KEY OIDC_MCP_BROKER_KEY KEYCLOAK_PROVISIONER_CLIENT_SECRET; do
    uval=$(read_env_value "$ENV_FILE" "$ukey" || true)
    if [[ -z "$uval" ]]; then
      if [[ "$AUTH_MODE_VAL" == "keycloak" && ( "$ukey" == "OIDC_UNIFIED_CLIENT_SECRET" || "$ukey" == "OIDC_MCP_DELEGATION_KEY" || "$ukey" == "OIDC_MCP_BROKER_KEY" ) ]]; then
        fail "Unified auth key '${ukey}' is required when PLATFORM_AUTH_MODE=keycloak."
        placeholder_found=$((placeholder_found + 1))
      fi
      continue
    fi
    case "$uval" in
      *__GENERATE_*__*|replace-with-*)
        fail "Secret key '${ukey}' still contains an unreplaced template placeholder."
        placeholder_found=$((placeholder_found + 1))
        ;;
    esac
  done
  # Catch any other unreplaced __GENERATE_*__ template placeholder across .env without printing values
  while IFS= read -r pkey; do
    [[ -n "$pkey" ]] || continue
    case "$pkey" in
      POSTGRES_PASSWORD|KEYCLOAK_DB_PASSWORD|KEYCLOAK_ADMIN_PASSWORD|ADMIN_PASSWORD|ADMIN_TOKEN|PLATFORM_IMAGE_SECRET_KEY|KEYCLOAK_ADMIN_CLIENT_SECRET|MCP_OIDC_CLIENT_SECRET|OIDC_UNIFIED_CLIENT_SECRET|OIDC_MCP_DELEGATION_KEY|OIDC_MCP_BROKER_KEY|KEYCLOAK_PROVISIONER_CLIENT_SECRET|CLOUD_CREDENTIALS_ENCRYPTION_KEY|IDENTITY_CREDENTIAL_ENCRYPTION_KEY)
        continue
        ;;
    esac
    fail "Env key '${pkey}' still contains an unreplaced template placeholder."
    placeholder_found=$((placeholder_found + 1))
  done < <(awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      line = $0
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      idx = index(line, "=")
      if (idx == 0) next
      name = substr(line, 1, idx - 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      val = substr(line, idx + 1)
      if (val ~ /__GENERATE_[A-Z0-9_]+__/) print name
    }
  ' "$ENV_FILE")
  if [[ "$weak_found" -eq 0 && "$placeholder_found" -eq 0 ]]; then
    pass "Checked core secret keys in .env (no weak defaults or template placeholders)"
  fi

  # Check 32-byte hex keys if present
  for hkey in CLOUD_CREDENTIALS_ENCRYPTION_KEY IDENTITY_CREDENTIAL_ENCRYPTION_KEY OIDC_MCP_BROKER_KEY; do
    hval=$(read_env_value "$ENV_FILE" "$hkey" || true)
    if [[ -n "$hval" ]]; then
      case "$hval" in
        *__GENERATE_*__*|replace-with-*)
          if [[ "$hkey" != "OIDC_MCP_BROKER_KEY" ]]; then
            fail "Secret key '${hkey}' still contains an unreplaced template placeholder."
          fi
          ;;
        *)
          if [[ "$hval" =~ ^[0-9a-fA-F]{64}$ ]]; then
            pass "${hkey} is a valid 64-hex AES-256 key"
          else
            fail "${hkey} is set but is NOT a 64-character hex string."
          fi
          ;;
      esac
    fi
  done
else
  warn "No .env file found at ${ENV_FILE:-${COMPOSE_DIR%/}/.env}; skipping .env secret & URL checks."
fi

# 5. Port availability checks
check_port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "sport = :${port}" 2>/dev/null | awk 'NR>1 { found=1 } END { exit !found }'
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
  else
    return 1
  fi
}

for port_spec in "HTTP:${CADDY_HTTP_PORT_VAL}" "HTTPS:${CADDY_HTTPS_PORT_VAL}" "Postgres:${POSTGRES_PORT_VAL}"; do
  plabel="${port_spec%%:*}"
  pnum="${port_spec#*:}"
  if ! [[ "$pnum" =~ ^[0-9]{1,5}$ ]]; then
    warn "Invalid port configured for ${plabel}: ${pnum}"
    continue
  fi
  if check_port_in_use "$pnum"; then
    if [[ "$DOCKER_OK" -eq 1 && -n "$PROJECT_NAME_VAL" ]] && docker ps --filter "label=com.docker.compose.project=${PROJECT_NAME_VAL}" --format '{{.Ports}}' 2>/dev/null | grep -Eq ":${pnum}->"; then
      pass "Port ${pnum} (${plabel}) is currently bound by running project '${PROJECT_NAME_VAL}' (upgrade mode)"
    else
      warn "Port ${pnum} (${plabel}) is already in use by another process on this host."
    fi
  else
    pass "Port ${pnum} (${plabel}) is available"
  fi
done

# 6. TLS certificate & SAN match check
TARGET_HOST=""
if [[ -n "$PUBLIC_URL_VAL" ]]; then
  rest="${PUBLIC_URL_VAL#http://}"
  rest="${rest#https://}"
  rest="${rest%/}"
  if [[ "$rest" =~ ^\[([0-9A-Fa-f:]+)\](:[0-9]+)?$ ]]; then
    TARGET_HOST="${BASH_REMATCH[1]}"
  else
    TARGET_HOST="${rest%%:*}"
  fi
elif [[ -n "$CADDY_HOST_VAL" ]]; then
  TARGET_HOST="${CADDY_HOST_VAL%%:*}"
fi

if [[ -n "$TLS_DIR" && -f "${TLS_DIR}/server.crt" ]]; then
  if command -v openssl >/dev/null 2>&1; then
    if ! openssl x509 -in "${TLS_DIR}/server.crt" -noout -checkend 0 >/dev/null 2>&1; then
      fail "TLS certificate ${TLS_DIR}/server.crt is EXPIRED."
    elif ! openssl x509 -in "${TLS_DIR}/server.crt" -noout -checkend 2592000 >/dev/null 2>&1; then
      warn "TLS certificate ${TLS_DIR}/server.crt expires within 30 days."
    else
      pass "TLS certificate ${TLS_DIR}/server.crt is valid (> 30 days remaining)"
    fi

    if [[ -n "$TARGET_HOST" ]]; then
      san_tokens=$(openssl x509 -in "${TLS_DIR}/server.crt" -noout -ext subjectAltName 2>/dev/null | awk '
        /X509v3 Subject Alternative Name/ { next }
        {
          n = split($0, parts, ",")
          for (i = 1; i <= n; i++) {
            item = parts[i]
            gsub(/^[[:space:]]+|[[:space:]]+$/, "", item)
            if (item ~ /^DNS:/) print "DNS:" substr(item, 5)
            else if (item ~ /^IP Address:/) print "IP:" substr(item, 12)
            else if (item ~ /^IP:/) print "IP:" substr(item, 4)
          }
        }
      ' || true)
      san_matched=0
      if [[ -n "$san_tokens" ]]; then
        if command -v python3 >/dev/null 2>&1; then
          if CERT_SANS="$san_tokens" TARGET_HOST="$TARGET_HOST" python3 -c '
import ipaddress, os, sys
target = os.environ["TARGET_HOST"].strip()
try:
    target_ip = ipaddress.ip_address(target)
except ValueError:
    target_ip = None
for line in os.environ["CERT_SANS"].splitlines():
    line = line.strip()
    if line.startswith("IP:") and target_ip is not None:
        try:
            if ipaddress.ip_address(line[3:].strip()) == target_ip:
                sys.exit(0)
        except ValueError:
            pass
    elif line.startswith("DNS:") and target_ip is None:
        if line[4:].strip().lower() == target.lower():
            sys.exit(0)
sys.exit(1)
'; then
            san_matched=1
          fi
        else
          target_lc=$(printf '%s' "$TARGET_HOST" | tr '[:upper:]' '[:lower:]')
          while IFS= read -r sline; do
            sval="${sline#DNS:}"; sval="${sval#IP:}"
            sval_lc=$(printf '%s' "$sval" | tr '[:upper:]' '[:lower:]')
            if [[ "$sval_lc" == "$target_lc" ]]; then
              san_matched=1
              break
            fi
          done <<< "$san_tokens"
        fi
      fi
      if [[ "$san_matched" -eq 1 ]]; then
        pass "TLS certificate SAN covers target host '${TARGET_HOST}'"
      else
        fail "TLS certificate ${TLS_DIR}/server.crt SAN does NOT cover target host '${TARGET_HOST}' (run rebind-public-url.sh or generate-internal-tls.sh)."
      fi
    fi
  else
    warn "openssl not found; skipping TLS certificate inspection."
  fi
else
  pass "No external server.crt configured in TLS_CERT_DIR (Caddy internal TLS or fresh install)"
fi

# 7. Database connectivity check on upgrades (read-only)
if [[ "$DOCKER_OK" -eq 1 && -n "$PROJECT_NAME_VAL" ]]; then
  pg_cid=$(docker ps --filter "label=com.docker.compose.project=${PROJECT_NAME_VAL}" --filter "label=com.docker.compose.service=postgres" -q 2>/dev/null | head -n 1 || true)
  if [[ -n "$pg_cid" ]]; then
    pg_user=$(read_env_value "$ENV_FILE" "POSTGRES_USER" || true); pg_user="${pg_user:-postgres}"
    pg_db=$(read_env_value "$ENV_FILE" "POSTGRES_DB" || true); pg_db="${pg_db:-cyber_range}"
    if docker exec "$pg_cid" pg_isready -U "$pg_user" -d "$pg_db" >/dev/null 2>&1 \
      && docker exec "$pg_cid" psql -U "$pg_user" -d "$pg_db" -tAc "SELECT 1" 2>/dev/null | grep -qx "1"; then
      pass "Running Postgres database '${pg_db}' is reachable (upgrade ready)"
    else
      fail "Running Postgres container (${pg_cid}) failed connectivity check for database '${pg_db}'."
    fi
  fi
fi

printf '\n=== Summary: %d passed, %d warning(s), %d failure(s) ===\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  exit 1
fi
if [[ "$STRICT" -eq 1 && "$WARN_COUNT" -gt 0 ]]; then
  exit 1
fi
exit 0
