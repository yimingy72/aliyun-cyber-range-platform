#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# rebind-public-url.sh
#
# One-command IP / domain / port migration (~20s, ZERO image rebuild!).
#
# What it does:
#   1. Strictly validates --public-url (rejects shell metacharacters, CRLF,
#      invalid schemes/ports/paths).
#   2. Backs up .env (mode 0600) and atomically updates PLATFORM_PUBLIC_URL plus
#      any legacy explicit URL entries pointing at the previous origin.
#   3. Checks TLS server certificate SANs; if the new host/IP is missing and the
#      existing internal CA (ca.crt + ca.key) is present, re-issues ONLY the
#      leaf server certificate while keeping ca.crt untouched!
#   4. Recreates ONLY affected Compose services (`--no-build --no-deps`), never
#      rebuilding any Docker image.
#   5. Invokes sync-keycloak-realm.sh to reconcile Keycloak realm & client URIs.
#   6. Atomically migrates stored DB issuer/URLs in a parameterized Postgres
#      transaction (PlatformUser.oidcIssuer, IdentityOperation.issuer,
#      ClassIdentityOperation.issuer, LearnerLoginContext.issuer,
#      CloudAccountContext.providerConfig.novncPublicBaseUrl, and with
#      --sync-workspace-ingress also platformIngressHost + active
#      PlatformPortMapping.publicHost), taking a pre-rebind pg_dump backup first.
#   7. Runs built-in HTTPS + /api/health + /runtime-config.json + OIDC discovery
#      issuer verification.
# ==============================================================================

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "${SCRIPT_DIR}/../.." && pwd)

PUBLIC_URL=""
OLD_PUBLIC_URL=""
ENV_FILE=""
COMPOSE_DIR=""
PROJECT_NAME=""
COMPOSE_FILES=()
TLS_DIR=""
CADDYFILE_PATH=""
KEEP_ORIGINS=()
CLIENT_IDS=()
SYNC_WORKSPACE_INGRESS=0
SKIP_DB_SYNC=0
SKIP_DB_BACKUP=0
SKIP_KEYCLOAK_SYNC=0
SKIP_TLS=0
SKIP_RESTART=0
SKIP_VERIFY=0
DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} --public-url <url> [OPTIONS]

Switch platform public IP / domain / port in place with ZERO Docker image rebuild.

Required:
  --public-url <url>            New platform public URL (e.g. https://10.20.30.40:8443)

Options:
  --old-public-url <url>        Previous platform public URL (auto-detected from .env if omitted)
  --env-file <path>             Deployment .env file (default: <compose-dir>/.env)
  --compose-dir <dir>           Directory containing docker-compose.yml (default: deploy/current-system)
  --compose-file <file>         Compose file to include (repeatable)
  --project <name>              Docker Compose project name override
  --tls-dir <dir>               TLS certificate directory (default: TLS_CERT_DIR from .env)
  --caddyfile <path>            Custom generated Caddyfile to update if host changed
  --keep-origin <origin>        Extra origin to preserve in Keycloak client URIs (repeatable)
  --client-id <id>              Specific Keycloak OIDC clientId(s) to sync (repeatable)
  --sync-workspace-ingress      Also update matching CloudAccountContext.providerConfig.platformIngressHost
                                and active PlatformPortMapping.publicHost rows in Postgres
  --skip-db-sync                Skip updating stored DB issuer/URL rows
  --skip-db-backup              Skip pre-rebind pg_dump snapshot before DB update
  --skip-keycloak-sync          Skip live Keycloak realm/client reconciliation
  --skip-tls                    Skip TLS SAN check and leaf cert renewal
  --skip-restart                Update .env / TLS only; skip container recreation
  --skip-verify                 Skip post-rebind HTTPS / health / OIDC discovery checks
  --dry-run                     Validate inputs and print full plan without mutating anything
  -h, --help                    Show this help message
EOF
}

log_info() {
  printf '[rebind] %s\n' "$*"
}

log_warn() {
  printf '[rebind] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[rebind] ERROR: %s\n' "$*" >&2
}

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit 2
  fi
}

# Strict URL validator (origin only: http(s)://host[:port], zero injection chars)
validate_public_url() {
  local label="$1"
  local raw="$2"
  local cleaned="${raw%/}"
  if [[ -z "$cleaned" ]]; then
    log_err "${label} cannot be empty."
    exit 2
  fi
  if [[ "$cleaned" == *$'\n'* || "$cleaned" == *$'\r'* || "$cleaned" == *$'\t'* || "$cleaned" == *" "* ]]; then
    log_err "${label} must not contain whitespace or CRLF."
    exit 2
  fi
  case "$cleaned" in
    *';'*|*'$'*|*'`'*|*'{'*|*'}'*|*'"'*|*"'"*|*'|'*|*'&'*|*'<'*|*'>'*|*'\\'*|*'('*|*')'*|*'*'*|*'?'*|*'#'*|*'@'*)
      log_err "${label} contains forbidden characters: ${raw}"
      exit 2
      ;;
  esac
  if ! [[ "$cleaned" =~ ^https?://(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$ ]]; then
    log_err "${label} must be a valid http(s)://host[:port] URL without path/query/credentials: ${raw}"
    exit 2
  fi
  local rest="${cleaned#http://}"
  rest="${rest#https://}"
  if [[ "$rest" =~ :([0-9]{1,5})$ ]]; then
    local port="${BASH_REMATCH[1]}"
    if (( 10#$port < 1 || 10#$port > 65535 )); then
      log_err "${label} port out of range (1-65535): ${port}"
      exit 2
    fi
  fi
  printf '%s' "$cleaned"
}

extract_host_from_url() {
  local url="$1"
  local rest="${url#http://}"
  rest="${rest#https://}"
  if [[ "$rest" =~ ^\[([0-9A-Fa-f:]+)\](:[0-9]+)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf '%s' "${rest%%:*}"
  fi
}

extract_authority_from_url() {
  local url="$1"
  local rest="${url#http://}"
  rest="${rest#https://}"
  printf '%s' "$rest"
}

extract_port_from_url() {
  local url="$1"
  local rest="${url#http://}"
  rest="${rest#https://}"
  if [[ "$rest" =~ ^\[[0-9A-Fa-f:]+\]:([0-9]{1,5})$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ "$rest" =~ ^[^:]+:([0-9]{1,5})$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    printf ''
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

has_env_key() {
  local file="$1"
  local key="$2"
  [[ -r "$file" ]] || return 1
  grep -Eq "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url)
      require_opt_arg "$1" $#
      PUBLIC_URL="$2"
      shift 2
      ;;
    --old-public-url)
      require_opt_arg "$1" $#
      OLD_PUBLIC_URL="$2"
      shift 2
      ;;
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
    --compose-file)
      require_opt_arg "$1" $#
      COMPOSE_FILES+=("$2")
      shift 2
      ;;
    --project)
      require_opt_arg "$1" $#
      PROJECT_NAME="$2"
      shift 2
      ;;
    --tls-dir)
      require_opt_arg "$1" $#
      TLS_DIR="$2"
      shift 2
      ;;
    --caddyfile)
      require_opt_arg "$1" $#
      CADDYFILE_PATH="$2"
      shift 2
      ;;
    --keep-origin)
      require_opt_arg "$1" $#
      KEEP_ORIGINS+=("$2")
      shift 2
      ;;
    --client-id)
      require_opt_arg "$1" $#
      CLIENT_IDS+=("$2")
      shift 2
      ;;
    --sync-workspace-ingress)
      SYNC_WORKSPACE_INGRESS=1
      shift
      ;;
    --skip-db-sync)
      SKIP_DB_SYNC=1
      shift
      ;;
    --skip-db-backup)
      SKIP_DB_BACKUP=1
      shift
      ;;
    --skip-keycloak-sync)
      SKIP_KEYCLOAK_SYNC=1
      shift
      ;;
    --skip-tls)
      SKIP_TLS=1
      shift
      ;;
    --skip-restart)
      SKIP_RESTART=1
      shift
      ;;
    --skip-verify)
      SKIP_VERIFY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "Unknown argument: $1"
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$PUBLIC_URL" ]]; then
  log_err "--public-url is required."
  usage >&2
  exit 2
fi

PUBLIC_URL=$(validate_public_url "--public-url" "$PUBLIC_URL")
NEW_HOST=$(extract_host_from_url "$PUBLIC_URL")
NEW_AUTHORITY=$(extract_authority_from_url "$PUBLIC_URL")
NEW_PORT=$(extract_port_from_url "$PUBLIC_URL")
NEW_SCHEME="${PUBLIC_URL%%://*}"

# Resolve compose dir & env file
if [[ -z "$COMPOSE_DIR" ]]; then
  if [[ -n "$ENV_FILE" ]]; then
    COMPOSE_DIR=$(CDPATH='' cd -- "$(dirname -- "$ENV_FILE")" && pwd)
  elif [[ -d "${REPO_ROOT}/deploy/current-system" ]]; then
    COMPOSE_DIR="${REPO_ROOT}/deploy/current-system"
  else
    COMPOSE_DIR=$(pwd)
  fi
fi

if [[ -z "$ENV_FILE" ]]; then
  ENV_FILE="${COMPOSE_DIR%/}/.env"
fi

if [[ ! -r "$ENV_FILE" ]]; then
  log_err "Deployment .env file not found or not readable: ${ENV_FILE}"
  exit 1
fi

REALM=$(read_env_value "$ENV_FILE" "KEYCLOAK_REALM" || true)
REALM="${REALM:-cyber-range}"
if ! [[ "$REALM" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
  log_err "Invalid KEYCLOAK_REALM in ${ENV_FILE}: ${REALM}"
  exit 1
fi

# Auto-detect OLD_PUBLIC_URL if omitted
if [[ -z "$OLD_PUBLIC_URL" ]]; then
  old_candidate=$(read_env_value "$ENV_FILE" "PLATFORM_PUBLIC_URL" || true)
  if [[ -z "$old_candidate" ]]; then
    old_candidate=$(read_env_value "$ENV_FILE" "WEB_PUBLIC_URL" || true)
  fi
  if [[ -z "$old_candidate" ]]; then
    old_issuer_env=$(read_env_value "$ENV_FILE" "OIDC_ISSUER" || true)
    if [[ -n "$old_issuer_env" ]]; then
      old_candidate="${old_issuer_env%/realms/*}"
    fi
  fi
  if [[ -z "$old_candidate" ]]; then
    old_caddy_host=$(read_env_value "$ENV_FILE" "CADDY_PUBLIC_HOST" || true)
    if [[ -n "$old_caddy_host" ]]; then
      old_https_port=$(read_env_value "$ENV_FILE" "CADDY_HTTPS_PORT" || true)
      if [[ -n "$old_https_port" && "$old_https_port" != "443" && "$old_caddy_host" != *:* ]]; then
        old_candidate="https://${old_caddy_host}:${old_https_port}"
      else
        old_candidate="https://${old_caddy_host}"
      fi
    fi
  fi
  if [[ -n "$old_candidate" ]]; then
    OLD_PUBLIC_URL=$(validate_public_url "detected old public URL" "$old_candidate")
  fi
else
  OLD_PUBLIC_URL=$(validate_public_url "--old-public-url" "$OLD_PUBLIC_URL")
fi

OLD_HOST=""
OLD_AUTHORITY=""
OLD_ISSUER=""
OLD_NOVNC=""
if [[ -n "$OLD_PUBLIC_URL" ]]; then
  OLD_HOST=$(extract_host_from_url "$OLD_PUBLIC_URL")
  OLD_AUTHORITY=$(extract_authority_from_url "$OLD_PUBLIC_URL")
  OLD_ISSUER="${OLD_PUBLIC_URL}/realms/${REALM}"
  OLD_NOVNC="${OLD_PUBLIC_URL}/vnc-proxy"
fi

NEW_ISSUER="${PUBLIC_URL}/realms/${REALM}"
NEW_NOVNC="${PUBLIC_URL}/vnc-proxy"

if [[ -z "$TLS_DIR" ]]; then
  TLS_DIR=$(read_env_value "$ENV_FILE" "TLS_CERT_DIR" || true)
fi
if [[ -z "$PROJECT_NAME" ]]; then
  PROJECT_NAME=$(read_env_value "$ENV_FILE" "COMPOSE_PROJECT_NAME" || true)
fi

# Locate companion scripts (work both from repo and extracted offline bundle)
SYNC_KC_SCRIPT="${SCRIPT_DIR}/sync-keycloak-realm.sh"
TLS_GEN_SCRIPT="${REPO_ROOT}/scripts/openstack/generate-internal-tls.sh"
if [[ ! -x "$TLS_GEN_SCRIPT" && -x "${SCRIPT_DIR}/generate-internal-tls.sh" ]]; then
  TLS_GEN_SCRIPT="${SCRIPT_DIR}/generate-internal-tls.sh"
fi

# Build compose command array
build_compose_cmd() {
  COMPOSE_CMD=(docker compose)
  if [[ -n "$PROJECT_NAME" ]]; then
    COMPOSE_CMD+=(-p "$PROJECT_NAME")
  fi
  COMPOSE_CMD+=(--env-file "$ENV_FILE")
  if [[ ${#COMPOSE_FILES[@]} -gt 0 ]]; then
    local cf
    for cf in "${COMPOSE_FILES[@]}"; do
      COMPOSE_CMD+=(-f "$cf")
    done
  else
    if [[ -f "${COMPOSE_DIR%/}/docker-compose.yml" ]]; then
      COMPOSE_CMD+=(-f "${COMPOSE_DIR%/}/docker-compose.yml")
    fi
    if [[ -f "${COMPOSE_DIR%/}/docker-compose.images.yml" ]]; then
      COMPOSE_CMD+=(-f "${COMPOSE_DIR%/}/docker-compose.images.yml")
    fi
    if [[ -f "${COMPOSE_DIR%/}/docker-compose.openstack.yml" ]]; then
      COMPOSE_CMD+=(-f "${COMPOSE_DIR%/}/docker-compose.openstack.yml")
    fi
  fi
}

# Check if TLS leaf cert already covers NEW_HOST
cert_covers_host() {
  local cert_file="$1"
  local host="$2"
  [[ -r "$cert_file" ]] || return 1
  local san_text
  san_text=$(openssl x509 -in "$cert_file" -noout -ext subjectAltName 2>/dev/null || true)
  [[ -n "$san_text" ]] || return 1
  printf '%s\n' "$san_text" | grep -Eq "(^|,|[[:space:]])(DNS:${host}|IP Address:${host})(,|[[:space:]]|$)"
}

TLS_ACTION="skipped (--skip-tls)"
if [[ "$SKIP_TLS" -eq 0 ]]; then
  if [[ -z "$TLS_DIR" || ! -f "${TLS_DIR}/server.crt" ]]; then
    TLS_ACTION="no custom TLS leaf cert found in '${TLS_DIR:-<unset>}' (Caddy internal TLS or external proxy will handle certs)"
  elif cert_covers_host "${TLS_DIR}/server.crt" "$NEW_HOST"; then
    TLS_ACTION="existing ${TLS_DIR}/server.crt already covers SAN '${NEW_HOST}' (no renewal needed)"
  elif [[ -f "${TLS_DIR}/ca.crt" && -f "${TLS_DIR}/ca.key" ]]; then
    TLS_ACTION="re-issue leaf ${TLS_DIR}/server.crt for SAN '${NEW_HOST}' signed by existing ${TLS_DIR}/ca.crt (preserving CA)"
  else
    TLS_ACTION="WARN: ${TLS_DIR}/server.crt does NOT cover '${NEW_HOST}' and ca.key is absent; please import updated server cert manually"
  fi
fi

# Plan .env updates (key=value lines, evaluated cleanly via python3/awk without shell eval)
compute_env_updates() {
  local env_path="$1"
  local out_path="$2"
  local mode="$3" # "preview" or "write"
  NEW_PUBLIC_URL_V="$PUBLIC_URL" \
  OLD_PUBLIC_URL_V="$OLD_PUBLIC_URL" \
  NEW_HOST_V="$NEW_HOST" \
  OLD_HOST_V="$OLD_HOST" \
  NEW_AUTHORITY_V="$NEW_AUTHORITY" \
  OLD_AUTHORITY_V="$OLD_AUTHORITY" \
  NEW_PORT_V="$NEW_PORT" \
  NEW_ISSUER_V="$NEW_ISSUER" \
  OLD_ISSUER_V="$OLD_ISSUER" \
  NEW_NOVNC_V="$NEW_NOVNC" \
  OLD_NOVNC_V="$OLD_NOVNC" \
  ENV_IN="$env_path" \
  ENV_OUT="$out_path" \
  UPDATE_MODE="$mode" \
  awk '
    function replace_token(val, old_t, new_t,    idx) {
      if (old_t == "" || old_t == new_t) return val
      idx = index(val, old_t)
      while (idx > 0) {
        val = substr(val, 1, idx - 1) new_t substr(val, idx + length(old_t))
        idx = index(substr(val, idx + length(new_t)), old_t)
        if (idx > 0) idx = idx + (length(val) - length(substr(val, idx)))
        break
      }
      return val
    }
    function replace_all_exact(val, old_t, new_t,    out, pos) {
      if (old_t == "" || old_t == new_t) return val
      out = ""
      while ((pos = index(val, old_t)) > 0) {
        out = out substr(val, 1, pos - 1) new_t
        val = substr(val, pos + length(old_t))
      }
      return out val
    }
    BEGIN {
      new_url = ENVIRON["NEW_PUBLIC_URL_V"]
      old_url = ENVIRON["OLD_PUBLIC_URL_V"]
      new_host = ENVIRON["NEW_HOST_V"]
      old_host = ENVIRON["OLD_HOST_V"]
      new_auth = ENVIRON["NEW_AUTHORITY_V"]
      old_auth = ENVIRON["OLD_AUTHORITY_V"]
      new_port = ENVIRON["NEW_PORT_V"]
      new_iss = ENVIRON["NEW_ISSUER_V"]
      old_iss = ENVIRON["OLD_ISSUER_V"]
      new_novnc = ENVIRON["NEW_NOVNC_V"]
      old_novnc = ENVIRON["OLD_NOVNC_V"]
      mode = ENVIRON["UPDATE_MODE"]
      out_file = ENVIRON["ENV_OUT"]
      seen_platform_url = 0
      changed = 0
    }
    {
      raw = $0
      sub(/\r$/, "", raw)
      if (raw ~ /^[[:space:]]*#/ || raw ~ /^[[:space:]]*$/ || index(raw, "=") == 0) {
        if (mode == "write") print raw > out_file
        next
      }
      idx = index(raw, "=")
      prefix = substr(raw, 1, idx - 1)
      key = prefix
      sub(/^[[:space:]]*export[[:space:]]+/, "", key)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      val = substr(raw, idx + 1)
      new_val = val

      if (key == "PLATFORM_PUBLIC_URL") {
        seen_platform_url = 1
        new_val = new_url
      } else if (key == "CADDY_PUBLIC_HOST") {
        new_val = new_host
      } else if (key == "KEYCLOAK_HOSTNAME") {
        new_val = new_url
      } else if (key == "WEB_PUBLIC_URL" || key == "OIDC_UNIFIED_WEB_ORIGIN" || key == "OIDC_MCP_PUBLIC_ORIGIN") {
        if (val != "" && (old_url == "" || val == old_url || val == old_url "/")) new_val = new_url
      } else if (key == "OIDC_UNIFIED_WEB_REDIRECT_URI") {
        if (val != "" && (old_url == "" || val == old_url "/admin/callback")) new_val = new_url "/admin/callback"
      } else if (key == "OIDC_ISSUER" || key == "NEXT_PUBLIC_OIDC_ISSUER" || key == "PLATFORM_PUBLIC_OIDC_ISSUER" || key == "OIDC_PUBLIC_ISSUER") {
        if (val != "" && (old_iss == "" || val == old_iss)) new_val = new_iss
      } else if (key == "NEXT_PUBLIC_API_BASE_URL" || key == "PLATFORM_PUBLIC_API_BASE_URL") {
        if (val != "" && old_url != "" && (val == old_url "/api" || val == old_url "/api/")) new_val = "/api"
      } else if (key == "MCP_PUBLIC_URL") {
        if (val != "" && (old_url == "" || val == old_url "/mcp")) new_val = new_url "/mcp"
      } else if (key == "OPENSTACK_NOVNC_PUBLIC_BASE_URL") {
        if (val != "" && (old_novnc == "" || val == old_novnc)) new_val = new_novnc
      } else if (key == "OPENSTACK_PORT_MAPPING_PUBLIC_HOST") {
        if (val != "" && old_host != "" && val == old_host) new_val = new_host
      } else if (key == "IMAGE_IMPORT_ALLOWED_ORIGINS" || key == "MCP_ALLOWED_ORIGINS" || key == "CORS_ORIGINS") {
        if (val != "" && old_url != "" && index(val, old_url) > 0) {
          new_val = replace_all_exact(val, old_url, new_url)
        }
      } else if (key == "MCP_ALLOWED_HOSTS") {
        if (val != "" && old_auth != "" && index(val, old_auth) > 0) {
          new_val = replace_all_exact(val, old_auth, new_auth)
        }
      } else if (key == "CADDY_HTTPS_PORT" && new_port != "" && val != "" && val != new_port) {
        new_val = new_port
      }

      if (new_val != val) {
        changed++
        if (mode == "preview") {
          printf("  - %s: %s -> %s\n", key, val, new_val)
        }
      }
      if (mode == "write") {
        print prefix "=" new_val > out_file
      }
    }
    END {
      if (!seen_platform_url) {
        changed++
        if (mode == "preview") {
          printf("  + PLATFORM_PUBLIC_URL=%s\n", new_url)
        } else if (mode == "write") {
          print "PLATFORM_PUBLIC_URL=" new_url > out_file
        }
      }
      if (mode == "preview" && changed == 0) {
        print "  (no .env changes needed)"
      }
    }
  ' "$env_path"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Rebind plan (ZERO files/containers/DB rows mutated):"
  log_info "  - Env file:          ${ENV_FILE}"
  log_info "  - Old public URL:    ${OLD_PUBLIC_URL:-<not detected>}"
  log_info "  - New public URL:    ${PUBLIC_URL} (host=${NEW_HOST}, authority=${NEW_AUTHORITY})"
  log_info "  - OIDC issuer:       ${OLD_ISSUER:-<none>} -> ${NEW_ISSUER}"
  log_info "  - Planned .env changes:"
  compute_env_updates "$ENV_FILE" "" "preview"
  log_info "  - TLS action:        ${TLS_ACTION}"
  if [[ "$SKIP_RESTART" -eq 0 ]]; then
    log_info "  - Container action:  docker compose up -d --no-build --no-deps --force-recreate (affected services only; ZERO docker build)"
  else
    log_info "  - Container action:  skipped (--skip-restart)"
  fi
  if [[ "$SKIP_KEYCLOAK_SYNC" -eq 0 ]]; then
    log_info "  - Keycloak sync:     ${SYNC_KC_SCRIPT} --public-url ${PUBLIC_URL} --realm ${REALM}"
  else
    log_info "  - Keycloak sync:     skipped (--skip-keycloak-sync)"
  fi
  if [[ "$SKIP_DB_SYNC" -eq 0 && -n "$OLD_PUBLIC_URL" && "$OLD_PUBLIC_URL" != "$PUBLIC_URL" ]]; then
    log_info "  - DB backup:         $( [[ "$SKIP_DB_BACKUP" -eq 0 ]] && printf 'pg_dump -Fc snapshot (mode 0600)' || printf 'skipped (--skip-db-backup)' )"
    log_info "  - DB transaction:    UPDATE PlatformUser.oidcIssuer / IdentityOperation.issuer / ClassIdentityOperation.issuer / LearnerLoginContext.issuer (${OLD_ISSUER} -> ${NEW_ISSUER})"
    log_info "                       UPDATE CloudAccountContext.providerConfig.novncPublicBaseUrl (${OLD_NOVNC} -> ${NEW_NOVNC})"
    if [[ "$SYNC_WORKSPACE_INGRESS" -eq 1 ]]; then
      log_info "                       UPDATE CloudAccountContext.providerConfig.platformIngressHost & active PlatformPortMapping.publicHost (${OLD_HOST} -> ${NEW_HOST})"
    fi
  else
    log_info "  - DB migration:      skipped (same origin, no old URL, or --skip-db-sync)"
  fi
  if [[ "$SKIP_VERIFY" -eq 0 ]]; then
    log_info "  - Post-verify:       ${PUBLIC_URL}/api/health, ${PUBLIC_URL}/runtime-config.json, ${PUBLIC_URL}/realms/${REALM}/.well-known/openid-configuration"
  fi
  exit 0
fi

# 1. Backup and atomically update .env (preserving mode 0600)
TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
ENV_BACKUP="${ENV_FILE}.bak.${TIMESTAMP}"
(
  umask 077
  cp "$ENV_FILE" "$ENV_BACKUP"
  chmod 0600 "$ENV_BACKUP"
)
log_info "Backed up .env to ${ENV_BACKUP} (mode 0600)."

ENV_TMP="${ENV_FILE}.tmp.$$"
cleanup() {
  rm -f "$ENV_TMP"
  if [[ -n "${TLS_TMP_DIR:-}" && -d "${TLS_TMP_DIR:-}" ]]; then
    rm -rf "$TLS_TMP_DIR"
  fi
}
trap cleanup EXIT HUP INT TERM

(
  umask 077
  compute_env_updates "$ENV_FILE" "$ENV_TMP" "write"
  chmod 0600 "$ENV_TMP"
)
mv "$ENV_TMP" "$ENV_FILE"
log_info "Updated ${ENV_FILE} atomically for ${PUBLIC_URL}."

# 2. Check & re-issue TLS leaf cert if needed (preserving existing internal CA!)
if [[ "$SKIP_TLS" -eq 0 && -n "$TLS_DIR" && -f "${TLS_DIR}/server.crt" ]]; then
  if cert_covers_host "${TLS_DIR}/server.crt" "$NEW_HOST"; then
    log_info "TLS certificate in ${TLS_DIR} already covers '${NEW_HOST}'."
  elif [[ -f "${TLS_DIR}/ca.crt" && -f "${TLS_DIR}/ca.key" ]]; then
    if [[ ! -x "$TLS_GEN_SCRIPT" ]]; then
      log_err "Cannot re-issue leaf TLS cert: ${TLS_GEN_SCRIPT} not found or not executable."
      exit 1
    fi
    log_info "Re-issuing TLS leaf certificate for '${NEW_HOST}' signed by existing CA (preserving ca.crt & ca.key)..."
    TLS_TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-rebind-tls.XXXXXX")
    chmod 0700 "$TLS_TMP_DIR"
    cp "${TLS_DIR}/ca.crt" "${TLS_TMP_DIR}/ca.crt"
    cp "${TLS_DIR}/ca.key" "${TLS_TMP_DIR}/ca.key"
    chmod 0600 "${TLS_TMP_DIR}/ca.key"
    # Preserve previous host in SAN too if different, so rolling switchover stays valid
    SAN_LIST="$NEW_HOST"
    if [[ -n "$OLD_HOST" && "$OLD_HOST" != "$NEW_HOST" ]]; then
      SAN_LIST="${NEW_HOST},${OLD_HOST}"
    fi
    "$TLS_GEN_SCRIPT" \
      --output-dir "$TLS_DIR" \
      --host "$NEW_HOST" \
      --san "$SAN_LIST" \
      --import-ca-cert "${TLS_TMP_DIR}/ca.crt" \
      --import-ca-key "${TLS_TMP_DIR}/ca.key" \
      --force
    # Ensure ca.key remains intact with strict 0600 permissions
    install -m 0600 "${TLS_TMP_DIR}/ca.key" "${TLS_DIR}/ca.key"
    log_info "Leaf TLS certificate re-issued in ${TLS_DIR} (existing internal Root CA preserved)."
  else
    log_warn "TLS certificate ${TLS_DIR}/server.crt does not cover '${NEW_HOST}', and ca.key is not present in ${TLS_DIR}; skipping automatic renewal."
  fi
fi

# 3. Optional custom Caddyfile update
if [[ -n "$CADDYFILE_PATH" && -r "$CADDYFILE_PATH" && -n "$OLD_HOST" && "$OLD_HOST" != "$NEW_HOST" ]]; then
  CADDY_BAK="${CADDYFILE_PATH}.bak.${TIMESTAMP}"
  cp "$CADDYFILE_PATH" "$CADDY_BAK"
  CADDY_TMP="${CADDYFILE_PATH}.tmp.$$"
  OLD_AUTH_V="$OLD_AUTHORITY" NEW_AUTH_V="$NEW_AUTHORITY" OLD_HOST_V="$OLD_HOST" NEW_HOST_V="$NEW_HOST" \
  awk '
    function rep(s, a, b,    out, pos) {
      if (a == "" || a == b) return s
      out = ""
      while ((pos = index(s, a)) > 0) {
        out = out substr(s, 1, pos - 1) b
        s = substr(s, pos + length(a))
      }
      return out s
    }
    {
      line = rep($0, ENVIRON["OLD_AUTH_V"], ENVIRON["NEW_AUTH_V"])
      line = rep(line, ENVIRON["OLD_HOST_V"], ENVIRON["NEW_HOST_V"])
      print line
    }
  ' "$CADDYFILE_PATH" > "$CADDY_TMP"
  mv "$CADDY_TMP" "$CADDYFILE_PATH"
  log_info "Updated custom Caddyfile ${CADDYFILE_PATH} (backup: ${CADDY_BAK})."
fi

# 4. Recreate ONLY affected containers (ZERO docker build!)
build_compose_cmd
if [[ "$SKIP_RESTART" -eq 0 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    log_err "docker is required to recreate containers (or pass --skip-restart)."
    exit 1
  fi
  available_services=$("${COMPOSE_CMD[@]}" config --services 2>/dev/null || true)
  target_services=()
  for svc in keycloak api provisioner-worker billing-worker web mcp caddy-direct caddy; do
    if printf '%s\n' "$available_services" | grep -Fxq "$svc"; then
      # Only recreate caddy/caddy-direct if currently running or enabled in config
      if [[ "$svc" == "caddy" || "$svc" == "caddy-direct" || "$svc" == "billing-worker" ]]; then
        running_id=$("${COMPOSE_CMD[@]}" ps -q "$svc" 2>/dev/null || true)
        [[ -n "$running_id" ]] || continue
      fi
      target_services+=("$svc")
    fi
  done
  if [[ ${#target_services[@]} -gt 0 ]]; then
    log_info "Recreating affected containers with ZERO rebuild: ${target_services[*]}"
    "${COMPOSE_CMD[@]}" up -d --no-build --no-deps --force-recreate "${target_services[@]}"
  else
    log_warn "No matching running Compose services found to recreate."
  fi
fi

# 5. Reconcile live Keycloak realm & OIDC client URIs
if [[ "$SKIP_KEYCLOAK_SYNC" -eq 0 ]]; then
  if [[ ! -x "$SYNC_KC_SCRIPT" ]]; then
    log_err "Keycloak sync script not found or not executable: ${SYNC_KC_SCRIPT}"
    exit 1
  fi
  kc_args=(--public-url "$PUBLIC_URL" --env-file "$ENV_FILE" --compose-dir "$COMPOSE_DIR" --realm "$REALM")
  [[ -n "$PROJECT_NAME" ]] && kc_args+=(--project "$PROJECT_NAME")
  for cf in "${COMPOSE_FILES[@]+"${COMPOSE_FILES[@]}"}"; do
    kc_args+=(--compose-file "$cf")
  done
  for ko in "${KEEP_ORIGINS[@]+"${KEEP_ORIGINS[@]}"}"; do
    kc_args+=(--keep-origin "$ko")
  done
  for cid in "${CLIENT_IDS[@]+"${CLIENT_IDS[@]}"}"; do
    kc_args+=(--client-id "$cid")
  done
  "$SYNC_KC_SCRIPT" "${kc_args[@]}"
fi

# 6. Atomic parameterized Postgres migration for stored issuer / ingress / noVNC URLs
if [[ "$SKIP_DB_SYNC" -eq 0 && -n "$OLD_PUBLIC_URL" && "$OLD_PUBLIC_URL" != "$PUBLIC_URL" ]]; then
  PG_USER=$(read_env_value "$ENV_FILE" "POSTGRES_USER" || true)
  PG_USER="${PG_USER:-postgres}"
  PG_DB=$(read_env_value "$ENV_FILE" "POSTGRES_DB" || true)
  PG_DB="${PG_DB:-cyber_range}"

  PG_CID=$("${COMPOSE_CMD[@]}" ps -q postgres 2>/dev/null | head -n 1 || true)
  if [[ -z "$PG_CID" ]]; then
    log_warn "Postgres container is not running in this Compose project; skipping DB issuer/URL migration."
  else
    if [[ "$SKIP_DB_BACKUP" -eq 0 ]]; then
      BACKUP_DIR="${COMPOSE_DIR%/}/.rebind-backups"
      (
        umask 077
        mkdir -p "$BACKUP_DIR"
        chmod 0700 "$BACKUP_DIR"
        BACKUP_FILE="${BACKUP_DIR}/${PG_DB}.${TIMESTAMP}.dump"
        docker exec -i "$PG_CID" pg_dump -U "$PG_USER" -Fc "$PG_DB" > "$BACKUP_FILE"
        chmod 0600 "$BACKUP_FILE"
        log_info "Saved pre-rebind Postgres snapshot: ${BACKUP_FILE} (mode 0600)."
      )
    fi

    log_info "Running atomic parameterized DB migration (${OLD_ISSUER} -> ${NEW_ISSUER})..."
    docker exec -i "$PG_CID" psql \
      -U "$PG_USER" \
      -d "$PG_DB" \
      -v ON_ERROR_STOP=1 \
      -v old_issuer="$OLD_ISSUER" \
      -v new_issuer="$NEW_ISSUER" \
      -v old_host="$OLD_HOST" \
      -v new_host="$NEW_HOST" \
      -v old_origin="$OLD_PUBLIC_URL" \
      -v new_origin="$PUBLIC_URL" \
      -v old_novnc="$OLD_NOVNC" \
      -v new_novnc="$NEW_NOVNC" \
      -v sync_ingress="$SYNC_WORKSPACE_INGRESS" <<'SQL'
BEGIN;

UPDATE "PlatformUser"
SET "oidcIssuer" = :'new_issuer'
WHERE "oidcIssuer" = :'old_issuer';

DO $$
BEGIN
  IF to_regclass('"IdentityOperation"') IS NOT NULL THEN
    EXECUTE 'UPDATE "IdentityOperation" SET "issuer" = $1 WHERE "issuer" = $2'
      USING :'new_issuer', :'old_issuer';
  END IF;
  IF to_regclass('"ClassIdentityOperation"') IS NOT NULL THEN
    EXECUTE 'UPDATE "ClassIdentityOperation" SET "issuer" = $1 WHERE "issuer" = $2'
      USING :'new_issuer', :'old_issuer';
  END IF;
  IF to_regclass('"LearnerLoginContext"') IS NOT NULL THEN
    EXECUTE 'UPDATE "LearnerLoginContext" SET "issuer" = $1 WHERE "issuer" = $2'
      USING :'new_issuer', :'old_issuer';
  END IF;
END
$$;

UPDATE "CloudAccountContext"
SET "providerConfig" = jsonb_set(
  "providerConfig",
  '{novncPublicBaseUrl}',
  to_jsonb(:'new_novnc'::text),
  false
)
WHERE "providerConfig" IS NOT NULL
  AND jsonb_typeof("providerConfig") = 'object'
  AND ("providerConfig"->>'novncPublicBaseUrl' = :'old_novnc'
       OR "providerConfig"->>'novncPublicBaseUrl' = :'old_novnc' || '/');

DO $$
BEGIN
  IF :'sync_ingress' = '1' AND :'old_host' <> '' AND :'old_host' <> :'new_host' THEN
    UPDATE "CloudAccountContext"
    SET "providerConfig" = jsonb_set(
      "providerConfig",
      '{platformIngressHost}',
      to_jsonb(:'new_host'::text),
      false
    )
    WHERE "providerConfig" IS NOT NULL
      AND jsonb_typeof("providerConfig") = 'object'
      AND "providerConfig"->>'platformIngressHost' = :'old_host';

    IF to_regclass('"PlatformPortMapping"') IS NOT NULL THEN
      EXECUTE 'UPDATE "PlatformPortMapping" SET "publicHost" = $1 WHERE "status" = ''active'' AND "publicHost" = $2'
        USING :'new_host', :'old_host';
    END IF;
  END IF;
END
$$;

COMMIT;
SQL
    log_info "Database issuer/URL migration committed successfully."
  fi
fi

# 7. Post-rebind live verification
if [[ "$SKIP_VERIFY" -eq 0 ]]; then
  CURL_TLS_ARGS=()
  if [[ "$NEW_SCHEME" == "https" ]]; then
    if [[ -n "$TLS_DIR" && -r "${TLS_DIR}/ca.crt" ]]; then
      CURL_TLS_ARGS=(--cacert "${TLS_DIR}/ca.crt")
    else
      CURL_TLS_ARGS=(-k)
    fi
  fi

  wait_verify() {
    local label="$1"
    local url="$2"
    local attempts=25
    local i=1
    while [[ "$i" -le "$attempts" ]]; do
      if curl -fsS --max-time 5 "${CURL_TLS_ARGS[@]+"${CURL_TLS_ARGS[@]}"}" "$url" >/dev/null 2>&1; then
        log_info "Verified ${label}: ${url}"
        return 0
      fi
      sleep 2
      i=$((i + 1))
    done
    log_err "Verification failed for ${label}: ${url}"
    return 1
  }

  wait_verify "API health" "${PUBLIC_URL}/api/health"
  wait_verify "Web runtime config" "${PUBLIC_URL}/runtime-config.json"

  DISCOVERY_URL="${PUBLIC_URL}/realms/${REALM}/.well-known/openid-configuration"
  wait_verify "Keycloak OIDC discovery" "$DISCOVERY_URL"
  DISCOVERY_JSON=$(curl -fsS --max-time 5 "${CURL_TLS_ARGS[@]+"${CURL_TLS_ARGS[@]}"}" "$DISCOVERY_URL")
  if printf '%s' "$DISCOVERY_JSON" | grep -Fq "\"issuer\":\"${NEW_ISSUER}\""; then
    log_info "Verified OIDC discovery issuer matches ${NEW_ISSUER}."
  elif printf '%s' "$DISCOVERY_JSON" | grep -Fq "\"issuer\": \"${NEW_ISSUER}\""; then
    log_info "Verified OIDC discovery issuer matches ${NEW_ISSUER}."
  else
    log_err "OIDC discovery issuer mismatch at ${DISCOVERY_URL} (expected ${NEW_ISSUER})."
    exit 1
  fi
fi

log_info "Rebind complete: ${PUBLIC_URL} (ZERO Docker images rebuilt)."
