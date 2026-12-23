#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# sync-keycloak-realm.sh
#
# Idempotent live Keycloak realm & OIDC client reconciler.
# Solves the "Keycloak only imports realm JSON on first boot" drift problem on
# upgrades and IP/domain migrations.
#
# Guarantees:
#   - Ensures editUsernameAllowed=true and loginTheme=cyber-range (configurable).
#   - Updates redirectUris, webOrigins, and post.logout.redirect.uris for target
#     OIDC client(s) (platform-web / cyber-range) to match PLATFORM_PUBLIC_URL
#     plus any --keep-origin entries.
#   - NEVER deletes users, NEVER resets user passwords, NEVER overwrites client
#     secrets or protocol mappers.
#   - NEVER passes passwords in command-line argv or logs (credentials are piped
#     exclusively over stdin to the Admin REST API runner).
# ==============================================================================

SCRIPT_NAME=$(basename "$0")

PUBLIC_URL=""
ENV_FILE=""
COMPOSE_DIR=""
PROJECT_NAME=""
COMPOSE_FILES=()
KEYCLOAK_URL=""
EXEC_CONTAINER=""
REALM=""
LOGIN_THEME="cyber-range"
CLIENT_IDS=()
KEEP_ORIGINS=()
PLATFORM_API_URL=""
SYNC_BROWSER_FLOW=""
WAIT_SECONDS=90
DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} [OPTIONS]

Idempotently reconcile live Keycloak realm settings and OIDC client redirect/CORS URIs.

Options:
  --public-url <url>        Target platform public URL (e.g. https://10.20.30.40:8443)
                            Defaults to PLATFORM_PUBLIC_URL or WEB_PUBLIC_URL from --env-file
  --env-file <path>         Path to deployment .env file (read safely without eval/source)
  --compose-dir <dir>       Compose directory (default: directory of --env-file)
  --compose-file <file>     Compose file (repeatable; used when exec fallback is needed)
  --project <name>          Compose project name override
  --keycloak-url <url>      Direct Keycloak base URL (e.g. http://127.0.0.1:8080)
  --container <name>        Container on Compose network with node/python3 for internal API call
  --realm <name>            Keycloak realm name (default: KEYCLOAK_REALM or cyber-range)
  --client-id <id>          OIDC clientId to reconcile (repeatable; default: active web clients)
  --keep-origin <origin>    Extra allowed origin to preserve (repeatable, e.g. https://old.example)
  --login-theme <theme>     Keycloak login theme (default: ${LOGIN_THEME})
  --platform-api-url <url>  Internal API URL for platform-browser-login SPI (default: http://api:3001)
  --sync-browser-flow       Ensure platform-browser-login flow is bound to unified cyber-range client
                            (auto-enabled when PLATFORM_AUTH_MODE=keycloak)
  --wait-seconds <sec>      Max seconds to wait for Keycloak readiness (default: ${WAIT_SECONDS})
  --dry-run                 Print planned reconciliation without mutating Keycloak
  -h, --help                Show this help message
EOF
}

log_info() {
  printf '[keycloak-sync] %s\n' "$*"
}

log_warn() {
  printf '[keycloak-sync] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[keycloak-sync] ERROR: %s\n' "$*" >&2
}

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit 2
  fi
}

# Safe .env value reader (no source / eval)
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

validate_http_origin() {
  local label="$1"
  local raw="$2"
  local cleaned="${raw%/}"
  if [[ -z "$cleaned" ]]; then
    log_err "${label} cannot be empty."
    exit 2
  fi
  if [[ "$cleaned" == *$'\n'* || "$cleaned" == *$'\r'* || "$cleaned" == *$'\t'* || "$cleaned" == *" "* ]]; then
    log_err "${label} must not contain whitespace or control characters."
    exit 2
  fi
  case "$cleaned" in
    *';'*|*'$'*|*'`'*|*'{'*|*'}'*|*'"'*|*"'"*|*'|'*|*'&'*|*'<'*|*'>'*|*'\\'*|*'('*|*')'*|*'*'*|*'?'*|*'#'*)
      log_err "${label} contains forbidden characters: ${raw}"
      exit 2
      ;;
  esac
  if ! [[ "$cleaned" =~ ^https?://(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$ ]]; then
    log_err "${label} must be a valid http(s)://host[:port] origin without path/query: ${raw}"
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

validate_safe_slug() {
  local label="$1"
  local val="$2"
  if ! [[ "$val" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
    log_err "${label} contains invalid characters: ${val}"
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url)
      require_opt_arg "$1" $#
      PUBLIC_URL="$2"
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
    --keycloak-url)
      require_opt_arg "$1" $#
      KEYCLOAK_URL="$2"
      shift 2
      ;;
    --container)
      require_opt_arg "$1" $#
      EXEC_CONTAINER="$2"
      shift 2
      ;;
    --realm)
      require_opt_arg "$1" $#
      REALM="$2"
      shift 2
      ;;
    --client-id)
      require_opt_arg "$1" $#
      CLIENT_IDS+=("$2")
      shift 2
      ;;
    --keep-origin)
      require_opt_arg "$1" $#
      KEEP_ORIGINS+=("$2")
      shift 2
      ;;
    --login-theme)
      require_opt_arg "$1" $#
      LOGIN_THEME="$2"
      shift 2
      ;;
    --platform-api-url)
      require_opt_arg "$1" $#
      PLATFORM_API_URL="$2"
      shift 2
      ;;
    --sync-browser-flow)
      SYNC_BROWSER_FLOW=1
      shift
      ;;
    --wait-seconds)
      require_opt_arg "$1" $#
      WAIT_SECONDS="$2"
      shift 2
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

if ! [[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]]; then
  log_err "--wait-seconds must be a non-negative integer."
  exit 2
fi

if [[ -n "$ENV_FILE" && ! -r "$ENV_FILE" ]]; then
  log_err "Cannot read --env-file: ${ENV_FILE}"
  exit 1
fi

if [[ -z "$COMPOSE_DIR" && -n "$ENV_FILE" ]]; then
  COMPOSE_DIR=$(CDPATH='' cd -- "$(dirname -- "$ENV_FILE")" && pwd)
fi

ENV_PUBLIC_URL=""
ENV_WEB_PUBLIC_URL=""
ENV_REALM=""
ENV_KC_PORT=""
ENV_KC_USER=""
ENV_KC_PASS=""
ENV_PROJECT=""
ENV_CLIENT_ID=""
ENV_AUTH_MODE=""

if [[ -n "$ENV_FILE" ]]; then
  ENV_PUBLIC_URL=$(read_env_value "$ENV_FILE" "PLATFORM_PUBLIC_URL" || true)
  ENV_WEB_PUBLIC_URL=$(read_env_value "$ENV_FILE" "WEB_PUBLIC_URL" || true)
  ENV_REALM=$(read_env_value "$ENV_FILE" "KEYCLOAK_REALM" || true)
  ENV_KC_PORT=$(read_env_value "$ENV_FILE" "KEYCLOAK_PORT" || true)
  ENV_KC_USER=$(read_env_value "$ENV_FILE" "KEYCLOAK_ADMIN_USERNAME" || true)
  ENV_KC_PASS=$(read_env_value "$ENV_FILE" "KEYCLOAK_ADMIN_PASSWORD" || true)
  ENV_PROJECT=$(read_env_value "$ENV_FILE" "COMPOSE_PROJECT_NAME" || true)
  ENV_CLIENT_ID=$(read_env_value "$ENV_FILE" "PLATFORM_OIDC_CLIENT_ID" || true)
  if [[ -z "$ENV_CLIENT_ID" ]]; then
    ENV_CLIENT_ID=$(read_env_value "$ENV_FILE" "OIDC_PUBLIC_CLIENT_ID" || true)
  fi
  if [[ -z "$ENV_CLIENT_ID" ]]; then
    ENV_CLIENT_ID=$(read_env_value "$ENV_FILE" "NEXT_PUBLIC_OIDC_CLIENT_ID" || true)
  fi
  ENV_AUTH_MODE=$(read_env_value "$ENV_FILE" "PLATFORM_AUTH_MODE" || true)
fi

if [[ -z "$PUBLIC_URL" ]]; then
  PUBLIC_URL="${ENV_PUBLIC_URL:-${ENV_WEB_PUBLIC_URL:-${PLATFORM_PUBLIC_URL:-${WEB_PUBLIC_URL:-}}}}"
fi
if [[ -z "$PUBLIC_URL" ]]; then
  log_err "--public-url is required (or set PLATFORM_PUBLIC_URL / WEB_PUBLIC_URL in --env-file)."
  exit 2
fi
PUBLIC_URL=$(validate_http_origin "--public-url" "$PUBLIC_URL")

REALM="${REALM:-${ENV_REALM:-${KEYCLOAK_REALM:-cyber-range}}}"
validate_safe_slug "--realm" "$REALM"
validate_safe_slug "--login-theme" "$LOGIN_THEME"

KC_PORT="${ENV_KC_PORT:-${KEYCLOAK_PORT:-8080}}"
KC_USER="${KEYCLOAK_ADMIN_USERNAME:-${ENV_KC_USER:-admin}}"
KC_PASS="${KEYCLOAK_ADMIN_PASSWORD:-${ENV_KC_PASS:-}}"
PROJECT_NAME="${PROJECT_NAME:-${ENV_PROJECT:-}}"
EFFECTIVE_AUTH_MODE="${ENV_AUTH_MODE:-${PLATFORM_AUTH_MODE:-}}"
if [[ -z "$SYNC_BROWSER_FLOW" ]]; then
  if [[ "$EFFECTIVE_AUTH_MODE" == "legacy" ]]; then
    SYNC_BROWSER_FLOW=0
  elif [[ "$EFFECTIVE_AUTH_MODE" == "keycloak" ]]; then
    SYNC_BROWSER_FLOW=1
  else
    SYNC_BROWSER_FLOW="auto"
  fi
fi
PLATFORM_API_URL="${PLATFORM_API_URL:-${PLATFORM_BROWSER_LOGIN_API_URL:-http://api:3001}}"
PLATFORM_API_URL=$(validate_http_origin "--platform-api-url" "$PLATFORM_API_URL")

# Build target origin list (target origin + loopback alias if localhost/127.0.0.1 + --keep-origin)
ORIGINS=()
add_origin_unique() {
  local cand="$1"
  local existing
  for existing in "${ORIGINS[@]+"${ORIGINS[@]}"}"; do
    if [[ "$existing" == "$cand" ]]; then
      return 0
    fi
  done
  ORIGINS+=("$cand")
}

add_origin_unique "$PUBLIC_URL"

# Preserve loopback twin (localhost <-> 127.0.0.1) just like bootstrap-keycloak.sh
scheme="${PUBLIC_URL%%://*}"
authority="${PUBLIC_URL#*://}"
host_part="${authority%%:*}"
port_part="${authority#"$host_part"}"
if [[ "$host_part" == "localhost" ]]; then
  add_origin_unique "${scheme}://127.0.0.1${port_part}"
elif [[ "$host_part" == "127.0.0.1" ]]; then
  add_origin_unique "${scheme}://localhost${port_part}"
fi

for extra in "${KEEP_ORIGINS[@]+"${KEEP_ORIGINS[@]}"}"; do
  norm_extra=$(validate_http_origin "--keep-origin" "$extra")
  add_origin_unique "$norm_extra"
done

# Default client IDs: reconcile both platform-web and cyber-range (skipping whichever does not exist in the realm)
if [[ ${#CLIENT_IDS[@]} -eq 0 ]]; then
  if [[ -n "$ENV_CLIENT_ID" ]]; then
    validate_safe_slug "clientId" "$ENV_CLIENT_ID"
    CLIENT_IDS+=("$ENV_CLIENT_ID")
  fi
  for default_cid in "platform-web" "cyber-range"; do
    found=0
    for existing_cid in "${CLIENT_IDS[@]+"${CLIENT_IDS[@]}"}"; do
      if [[ "$existing_cid" == "$default_cid" ]]; then
        found=1
        break
      fi
    done
    if [[ "$found" -eq 0 ]]; then
      CLIENT_IDS+=("$default_cid")
    fi
  done
else
  for cid in "${CLIENT_IDS[@]}"; do
    validate_safe_slug "--client-id" "$cid"
  done
fi

if [[ -n "$KEYCLOAK_URL" ]]; then
  KEYCLOAK_URL=$(validate_http_origin "--keycloak-url" "$KEYCLOAK_URL")
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Realm:              ${REALM}"
  log_info "[dry-run] Target origin:      ${PUBLIC_URL}"
  log_info "[dry-run] Allowed origins:    ${ORIGINS[*]}"
  log_info "[dry-run] Realm updates:      editUsernameAllowed=true, loginTheme=${LOGIN_THEME}"
  log_info "[dry-run] Target clientIds:   ${CLIENT_IDS[*]} (existing clients only; secrets untouched)"
  log_info "[dry-run] Redirect URIs:      $(printf '%s/admin/callback ' "${ORIGINS[@]}")"
  log_info "[dry-run] Post-logout URIs:   $(printf '%s/admin/login ' "${ORIGINS[@]}")"
  if [[ "$SYNC_BROWSER_FLOW" == "1" ]]; then
    log_info "[dry-run] Browser SPI flow:   ensure 'platform browser' (platform-browser-login -> ${PLATFORM_API_URL}) bound to confidential cyber-range client"
  elif [[ "$SYNC_BROWSER_FLOW" == "auto" ]]; then
    log_info "[dry-run] Browser SPI flow:   auto (bind 'platform browser' if confidential cyber-range client and platform-browser-login SPI are present -> ${PLATFORM_API_URL})"
  fi
  log_info "[dry-run] Non-destructive:    users, passwords, secrets, and mappers are NEVER modified."
  exit 0
fi

if [[ -z "$KC_PASS" ]]; then
  log_err "KEYCLOAK_ADMIN_PASSWORD is required (set in --env-file or environment)."
  exit 1
fi

# Build JSON payload safely via node or python3 (never puts password in argv)
choose_host_runtime() {
  if command -v node >/dev/null 2>&1; then
    printf 'node'
  elif command -v python3 >/dev/null 2>&1; then
    printf 'python3'
  else
    printf ''
  fi
}

HOST_RUNTIME=$(choose_host_runtime)

# Determine transport: direct host URL vs docker exec into Compose network container
USE_DOCKER_EXEC=0
TARGET_KC_URL=""

if [[ -n "$KEYCLOAK_URL" ]]; then
  TARGET_KC_URL="$KEYCLOAK_URL"
else
  HOST_CANDIDATE="http://127.0.0.1:${KC_PORT}"
  if [[ -z "$EXEC_CONTAINER" ]] && command -v curl >/dev/null 2>&1 && curl -fsS --max-time 3 "${HOST_CANDIDATE}/realms/${REALM}/.well-known/openid-configuration" >/dev/null 2>&1; then
    TARGET_KC_URL="$HOST_CANDIDATE"
  elif [[ -n "$EXEC_CONTAINER" ]]; then
    USE_DOCKER_EXEC=1
    TARGET_KC_URL="http://keycloak:8080"
  else
    # Try to discover api or web container on Compose network
    if command -v docker >/dev/null 2>&1; then
      compose_cmd=(docker compose)
      [[ -n "$PROJECT_NAME" ]] && compose_cmd+=(-p "$PROJECT_NAME")
      [[ -n "$ENV_FILE" ]] && compose_cmd+=(--env-file "$ENV_FILE")
      for cf in "${COMPOSE_FILES[@]+"${COMPOSE_FILES[@]}"}"; do
        compose_cmd+=(-f "$cf")
      done
      if [[ ${#COMPOSE_FILES[@]} -eq 0 && -n "$COMPOSE_DIR" && -f "${COMPOSE_DIR}/docker-compose.yml" ]]; then
        compose_cmd+=(-f "${COMPOSE_DIR}/docker-compose.yml")
      fi
      for svc in api web; do
        cid=$("${compose_cmd[@]}" ps -q "$svc" 2>/dev/null | head -n 1 || true)
        if [[ -n "$cid" ]]; then
          EXEC_CONTAINER="$cid"
          USE_DOCKER_EXEC=1
          TARGET_KC_URL="http://keycloak:8080"
          break
        fi
      done
    fi
    if [[ -z "$TARGET_KC_URL" ]]; then
      TARGET_KC_URL="$HOST_CANDIDATE"
    fi
  fi
fi

# Inline Node.js reconciler (reads ALL config + password strictly from stdin JSON)
read -r -d '' NODE_RECONCILER <<'JS' || true
const fs = require('node:fs');

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, options) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...options });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

async function main() {
  const rawInput = fs.readFileSync(0, 'utf8');
  const cfg = JSON.parse(rawInput);
  const base = cfg.keycloakUrl.replace(/\/+$/, '');
  const deadline = Date.now() + Math.max(0, Number(cfg.waitSeconds || 0)) * 1000;

  let token = null;
  let lastErr = '';
  while (true) {
    try {
      const form = new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: cfg.adminUsername,
        password: cfg.adminPassword,
      });
      const res = await fetchJson(`${base}/realms/master/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      if (res.ok && res.json && typeof res.json.access_token === 'string') {
        token = res.json.access_token;
        break;
      }
      lastErr = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 400) {
        throw new Error(`Keycloak admin authentication failed (${lastErr}). Check KEYCLOAK_ADMIN_USERNAME / KEYCLOAK_ADMIN_PASSWORD.`);
      }
    } catch (err) {
      if (err && String(err.message || '').includes('Keycloak admin authentication failed')) {
        throw err;
      }
      lastErr = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for Keycloak Admin API at ${base} (${lastErr}).`);
    }
    await sleep(2000);
  }

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // 1. Reconcile realm settings non-destructively (GET -> merge -> PUT)
  const realmUrl = `${base}/admin/realms/${encodeURIComponent(cfg.realm)}`;
  const realmRes = await fetchJson(realmUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  if (!realmRes.ok || !realmRes.json) {
    throw new Error(`Failed to fetch realm '${cfg.realm}' (HTTP ${realmRes.status}).`);
  }
  const realmRep = realmRes.json;
  const realmChanges = [];
  if (realmRep.editUsernameAllowed !== true) {
    realmRep.editUsernameAllowed = true;
    realmChanges.push('editUsernameAllowed=true');
  }
  if (realmRep.loginTheme !== cfg.loginTheme) {
    realmRep.loginTheme = cfg.loginTheme;
    realmChanges.push(`loginTheme=${cfg.loginTheme}`);
  }
  if (realmChanges.length > 0) {
    const putRealm = await fetchJson(realmUrl, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify(realmRep),
    });
    if (!putRealm.ok) {
      throw new Error(`Failed to update realm '${cfg.realm}' (HTTP ${putRealm.status}).`);
    }
    console.log(`[keycloak-sync] Updated realm '${cfg.realm}': ${realmChanges.join(', ')}`);
  } else {
    console.log(`[keycloak-sync] Realm '${cfg.realm}' already up to date (editUsernameAllowed=true, loginTheme=${cfg.loginTheme}).`);
  }

  // 2. Reconcile target OIDC client(s) non-destructively (NEVER touch secret/mappers/users)
  const desiredRedirects = cfg.origins.map((o) => `${o}/admin/callback`);
  const desiredOrigins = [...cfg.origins];
  const desiredPostLogout = cfg.origins.map((o) => `${o}/admin/login`).join('##');

  let updatedClients = 0;
  for (const clientId of cfg.clientIds) {
    const listUrl = `${base}/admin/realms/${encodeURIComponent(cfg.realm)}/clients?clientId=${encodeURIComponent(clientId)}`;
    const listRes = await fetchJson(listUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    if (!listRes.ok || !Array.isArray(listRes.json)) {
      throw new Error(`Failed to query client '${clientId}' (HTTP ${listRes.status}).`);
    }
    const found = listRes.json.find((c) => c && c.clientId === clientId);
    if (!found || !found.id) {
      console.log(`[keycloak-sync] Client '${clientId}' not present in realm '${cfg.realm}'; skipping.`);
      continue;
    }

    const clientUrl = `${base}/admin/realms/${encodeURIComponent(cfg.realm)}/clients/${encodeURIComponent(found.id)}`;
    const detailRes = await fetchJson(clientUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    if (!detailRes.ok || !detailRes.json) {
      throw new Error(`Failed to fetch client '${clientId}' representation (HTTP ${detailRes.status}).`);
    }
    const clientRep = detailRes.json;
    // Never overwrite or re-send client secret field.
    delete clientRep.secret;

    const currentRedirects = Array.isArray(clientRep.redirectUris) ? clientRep.redirectUris : [];
    const currentOrigins = Array.isArray(clientRep.webOrigins) ? clientRep.webOrigins : [];
    const attrs = clientRep.attributes && typeof clientRep.attributes === 'object' ? { ...clientRep.attributes } : {};
    const currentPostLogout = String(attrs['post.logout.redirect.uris'] || '');

    // Preserve non-admin callback URIs (e.g. MCP /mcp/oauth/callback on unified 'cyber-range' client)
    const nonAdminRedirects = currentRedirects.filter((uri) => {
      if (typeof uri !== 'string') return false;
      return !/\/admin\/callback$/.test(uri);
    });
    const nextRedirects = [...new Set([...desiredRedirects, ...nonAdminRedirects])];
    // For unified client with MCP callback, rewrite old origin's /mcp/oauth/callback if present
    const mcpCallbacks = [];
    for (const uri of nextRedirects) {
      if (/\/mcp\/oauth\/callback$/.test(uri)) {
        for (const o of cfg.origins) {
          mcpCallbacks.push(`${o}/mcp/oauth/callback`);
        }
        break;
      }
    }
    const finalRedirects = [...new Set([...desiredRedirects, ...mcpCallbacks, ...nonAdminRedirects.filter((u) => !/\/mcp\/oauth\/callback$/.test(u))])];

    const sameRedirects = JSON.stringify(currentRedirects) === JSON.stringify(finalRedirects);
    const sameOrigins = JSON.stringify(currentOrigins) === JSON.stringify(desiredOrigins);
    const samePostLogout = currentPostLogout === desiredPostLogout;

    if (sameRedirects && sameOrigins && samePostLogout) {
      console.log(`[keycloak-sync] Client '${clientId}' already up to date.`);
      updatedClients += 1;
      continue;
    }

    clientRep.redirectUris = finalRedirects;
    clientRep.webOrigins = desiredOrigins;
    attrs['post.logout.redirect.uris'] = desiredPostLogout;
    clientRep.attributes = attrs;

    const putClient = await fetchJson(clientUrl, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify(clientRep),
    });
    if (!putClient.ok) {
      throw new Error(`Failed to update client '${clientId}' (HTTP ${putClient.status}).`);
    }
    console.log(`[keycloak-sync] Reconciled client '${clientId}' (redirectUris=${finalRedirects.length}, webOrigins=${desiredOrigins.length}).`);
    updatedClients += 1;
  }

  if (updatedClients === 0) {
    throw new Error(`None of the target OIDC clients (${cfg.clientIds.join(', ')}) were found in realm '${cfg.realm}'.`);
  }

  // 3. Reconcile platform-browser-login flow for unified confidential client (idempotent, non-destructive)
  if (cfg.syncBrowserFlow === true || cfg.syncBrowserFlow === 'auto') {
    const unifiedRes = await fetchJson(`${realmUrl}/clients?clientId=cyber-range`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const unifiedClient = unifiedRes.ok && Array.isArray(unifiedRes.json)
      ? unifiedRes.json.find((c) => c && c.clientId === 'cyber-range')
      : null;
    if (unifiedClient && !unifiedClient.publicClient && !unifiedClient.directAccessGrantsEnabled) {
      const providersRes = await fetchJson(`${realmUrl}/authentication/authenticator-providers`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const hasProvider = providersRes.ok && Array.isArray(providersRes.json)
        && providersRes.json.some((p) => p && p.id === 'platform-browser-login');
      if (!hasProvider) {
        if (cfg.syncBrowserFlow === true) {
          console.warn('[keycloak-sync] WARN: platform-browser-login authenticator not loaded in Keycloak image; skipping browser flow binding.');
        }
      } else {
        const flowAlias = 'platform browser';
        const providerId = 'platform-browser-login';
        const stockProviderId = 'auth-username-password-form';
        const apiUrl = String(cfg.platformApiUrl || 'http://api:3001').replace(/\/+$/, '');

        const flowsRes = await fetchJson(`${realmUrl}/authentication/flows`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!flowsRes.ok || !Array.isArray(flowsRes.json)) {
          throw new Error(`Failed to list authentication flows (HTTP ${flowsRes.status}).`);
        }
        let flows = flowsRes.json;
        let targetFlow = flows.find((f) => f && f.alias === flowAlias);
        const configuredBrowser = unifiedClient.authenticationFlowBindingOverrides?.browser;
        if (!targetFlow) {
          const sourceAlias = configuredBrowser
            ? flows.find((f) => f && f.id === configuredBrowser)?.alias
            : realmRep.browserFlow;
          if (!sourceAlias) {
            throw new Error('No source browser flow found to copy for platform-browser-login.');
          }
          const copyRes = await fetchJson(`${realmUrl}/authentication/flows/${encodeURIComponent(sourceAlias)}/copy`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ newName: flowAlias }),
          });
          if (!copyRes.ok) {
            throw new Error(`Failed to copy browser flow '${sourceAlias}' (HTTP ${copyRes.status}).`);
          }
          const refreshedFlows = await fetchJson(`${realmUrl}/authentication/flows`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          flows = Array.isArray(refreshedFlows.json) ? refreshedFlows.json : [];
          targetFlow = flows.find((f) => f && f.alias === flowAlias);
          if (!targetFlow) {
            throw new Error('Copied platform browser flow was not found.');
          }
          console.log(`[keycloak-sync] Created authentication flow '${flowAlias}' from '${sourceAlias}'.`);
        }

        const execUrl = `${realmUrl}/authentication/flows/${encodeURIComponent(flowAlias)}/executions`;
        const getExecs = async () => {
          const r = await fetchJson(execUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
          if (!r.ok || !Array.isArray(r.json)) throw new Error(`Failed to list executions for '${flowAlias}' (HTTP ${r.status}).`);
          return r.json;
        };
        let executions = await getExecs();
        const original = executions.find((e) => e && e.providerId === stockProviderId);
        let replacement = executions.find((e) => e && e.providerId === providerId);
        if (original) {
          const parent = executions.slice(0, executions.indexOf(original)).reverse().find((e) => e && e.flowId && e.level === original.level - 1);
          const parentFlowRes = parent?.flowId
            ? await fetchJson(`${realmUrl}/authentication/flows/${encodeURIComponent(parent.flowId)}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
              })
            : null;
          const parentFlow = parentFlowRes?.ok ? parentFlowRes.json : null;
          if (!parentFlow || original.requirement !== 'REQUIRED') {
            throw new Error('Expected a REQUIRED username/password execution inside browser forms flow.');
          }
          const parentExecUrl = `${realmUrl}/authentication/flows/${encodeURIComponent(parentFlow.alias)}/executions`;
          if (!replacement) {
            const addRes = await fetchJson(`${parentExecUrl}/execution`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ provider: providerId }),
            });
            if (!addRes.ok) throw new Error(`Failed to add '${providerId}' execution (HTTP ${addRes.status}).`);
            executions = await getExecs();
            replacement = executions.find((e) => e && e.providerId === providerId);
          }
          if (!replacement) throw new Error('Added platform-browser-login execution was not found.');
          const reqRes = await fetchJson(execUrl, {
            method: 'PUT',
            headers: authHeaders,
            body: JSON.stringify({ ...replacement, requirement: original.requirement }),
          });
          if (!reqRes.ok) throw new Error(`Failed to set '${providerId}' requirement (HTTP ${reqRes.status}).`);
          while (true) {
            const sibRes = await fetchJson(parentExecUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
            const siblings = (Array.isArray(sibRes.json) ? sibRes.json : []).filter((e) => e && e.level === 0);
            const repPos = siblings.findIndex((e) => e.id === replacement.id);
            const origPos = siblings.findIndex((e) => e.id === original.id);
            if (repPos <= origPos + 1) break;
            const raiseRes = await fetchJson(`${realmUrl}/authentication/executions/${encodeURIComponent(replacement.id)}/raise-priority`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}` },
            });
            if (!raiseRes.ok) throw new Error(`Failed to raise '${providerId}' priority (HTTP ${raiseRes.status}).`);
            const nextSibRes = await fetchJson(parentExecUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
            const nextSiblings = (Array.isArray(nextSibRes.json) ? nextSibRes.json : []).filter((e) => e && e.level === 0);
            if (nextSiblings[repPos]?.id === replacement.id) {
              throw new Error('Could not preserve platform-browser-login execution position.');
            }
          }
          const delRes = await fetchJson(`${realmUrl}/authentication/executions/${encodeURIComponent(original.id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!delRes.ok) throw new Error(`Failed to remove stock password execution (HTTP ${delRes.status}).`);
          console.log(`[keycloak-sync] Replaced '${stockProviderId}' with '${providerId}' in '${flowAlias}'.`);
        }

        const updatedExecs = (await getExecs()).filter((e) => e && e.providerId === providerId);
        if (updatedExecs.length !== 1 || updatedExecs[0].requirement !== 'REQUIRED') {
          throw new Error('Expected platform-browser-login execution to be REQUIRED exactly once.');
        }
        const desiredConfig = { alias: 'platform internal API', config: { 'platform-api-url': apiUrl } };
        if (updatedExecs[0].authenticationConfig) {
          const curCfgRes = await fetchJson(`${realmUrl}/authentication/config/${encodeURIComponent(updatedExecs[0].authenticationConfig)}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          const curUrl = curCfgRes.ok ? curCfgRes.json?.config?.['platform-api-url'] : null;
          if (curUrl !== apiUrl) {
            const putCfg = await fetchJson(`${realmUrl}/authentication/config/${encodeURIComponent(updatedExecs[0].authenticationConfig)}`, {
              method: 'PUT',
              headers: authHeaders,
              body: JSON.stringify(desiredConfig),
            });
            if (!putCfg.ok) throw new Error(`Failed to update platform-browser-login config (HTTP ${putCfg.status}).`);
            console.log(`[keycloak-sync] Updated '${providerId}' API URL to ${apiUrl}.`);
          }
        } else {
          const postCfg = await fetchJson(`${realmUrl}/authentication/executions/${encodeURIComponent(updatedExecs[0].id)}/config`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(desiredConfig),
          });
          if (!postCfg.ok) throw new Error(`Failed to configure platform-browser-login API URL (HTTP ${postCfg.status}).`);
          console.log(`[keycloak-sync] Configured '${providerId}' API URL to ${apiUrl}.`);
        }

        if (configuredBrowser !== targetFlow.id) {
          const clientDetailUrl = `${realmUrl}/clients/${encodeURIComponent(unifiedClient.id)}`;
          const latestClientRes = await fetchJson(clientDetailUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
          if (!latestClientRes.ok || !latestClientRes.json) {
            throw new Error(`Failed to reload cyber-range client for flow binding (HTTP ${latestClientRes.status}).`);
          }
          const latestClient = latestClientRes.json;
          delete latestClient.secret;
          latestClient.authenticationFlowBindingOverrides = {
            ...(latestClient.authenticationFlowBindingOverrides || {}),
            browser: targetFlow.id,
          };
          const bindRes = await fetchJson(clientDetailUrl, {
            method: 'PUT',
            headers: authHeaders,
            body: JSON.stringify(latestClient),
          });
          if (!bindRes.ok) throw new Error(`Failed to bind '${flowAlias}' to cyber-range client (HTTP ${bindRes.status}).`);
          console.log(`[keycloak-sync] Bound authentication flow '${flowAlias}' to client 'cyber-range'.`);
        } else {
          console.log(`[keycloak-sync] Client 'cyber-range' browser flow '${flowAlias}' already up to date.`);
        }
      }
    }
  }
}

main().catch((err) => {
  console.error(`[keycloak-sync] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
JS

# Build JSON payload without exposing KC_PASS in argv (read from env in local helper)
build_payload_json() {
  local origins_csv client_ids_csv
  origins_csv=$(printf '%s\n' "${ORIGINS[@]}")
  client_ids_csv=$(printf '%s\n' "${CLIENT_IDS[@]}")
  if [[ "$HOST_RUNTIME" == "node" ]]; then
    KC_SYNC_URL="$TARGET_KC_URL" \
    KC_SYNC_REALM="$REALM" \
    KC_SYNC_THEME="$LOGIN_THEME" \
    KC_SYNC_USER="$KC_USER" \
    KC_SYNC_PASS="$KC_PASS" \
    KC_SYNC_WAIT="$WAIT_SECONDS" \
    KC_SYNC_ORIGINS="$origins_csv" \
    KC_SYNC_CLIENTS="$client_ids_csv" \
    KC_SYNC_BROWSER_FLOW="$SYNC_BROWSER_FLOW" \
    KC_SYNC_API_URL="$PLATFORM_API_URL" \
    node -e '
      process.stdout.write(JSON.stringify({
        keycloakUrl: process.env.KC_SYNC_URL,
        realm: process.env.KC_SYNC_REALM,
        loginTheme: process.env.KC_SYNC_THEME,
        adminUsername: process.env.KC_SYNC_USER,
        adminPassword: process.env.KC_SYNC_PASS,
        waitSeconds: Number(process.env.KC_SYNC_WAIT || "90"),
        origins: (process.env.KC_SYNC_ORIGINS || "").split("\n").filter(Boolean),
        clientIds: (process.env.KC_SYNC_CLIENTS || "").split("\n").filter(Boolean),
        syncBrowserFlow: process.env.KC_SYNC_BROWSER_FLOW === "1" ? true : process.env.KC_SYNC_BROWSER_FLOW === "auto" ? "auto" : false,
        platformApiUrl: process.env.KC_SYNC_API_URL || "http://api:3001",
      }));
    '
  elif [[ "$HOST_RUNTIME" == "python3" ]]; then
    KC_SYNC_URL="$TARGET_KC_URL" \
    KC_SYNC_REALM="$REALM" \
    KC_SYNC_THEME="$LOGIN_THEME" \
    KC_SYNC_USER="$KC_USER" \
    KC_SYNC_PASS="$KC_PASS" \
    KC_SYNC_WAIT="$WAIT_SECONDS" \
    KC_SYNC_ORIGINS="$origins_csv" \
    KC_SYNC_CLIENTS="$client_ids_csv" \
    KC_SYNC_BROWSER_FLOW="$SYNC_BROWSER_FLOW" \
    KC_SYNC_API_URL="$PLATFORM_API_URL" \
    python3 -c '
import json, os, sys
raw_sync = os.environ.get("KC_SYNC_BROWSER_FLOW", "0")
sync_mode = True if raw_sync == "1" else ("auto" if raw_sync == "auto" else False)
sys.stdout.write(json.dumps({
  "keycloakUrl": os.environ["KC_SYNC_URL"],
  "realm": os.environ["KC_SYNC_REALM"],
  "loginTheme": os.environ["KC_SYNC_THEME"],
  "adminUsername": os.environ["KC_SYNC_USER"],
  "adminPassword": os.environ["KC_SYNC_PASS"],
  "waitSeconds": int(os.environ.get("KC_SYNC_WAIT", "90")),
  "origins": [x for x in os.environ.get("KC_SYNC_ORIGINS", "").split("\n") if x],
  "clientIds": [x for x in os.environ.get("KC_SYNC_CLIENTS", "").split("\n") if x],
  "syncBrowserFlow": sync_mode,
  "platformApiUrl": os.environ.get("KC_SYNC_API_URL", "http://api:3001"),
}))
'
  else
    log_err "Either node or python3 is required to serialize Keycloak Admin API requests safely."
    exit 1
  fi
}

log_info "Reconciling Keycloak realm '${REALM}' for ${PUBLIC_URL} via ${TARGET_KC_URL}..."

if [[ "$USE_DOCKER_EXEC" -eq 1 ]]; then
  build_payload_json | docker exec -i "$EXEC_CONTAINER" node -e "$NODE_RECONCILER"
else
  if [[ "$HOST_RUNTIME" == "node" ]]; then
    build_payload_json | node -e "$NODE_RECONCILER"
  elif [[ "$HOST_RUNTIME" == "python3" ]]; then
    build_payload_json | python3 -c '
import json, sys, time, urllib.error, urllib.parse, urllib.request

cfg = json.loads(sys.stdin.read())
base = cfg["keycloakUrl"].rstrip("/")
deadline = time.time() + max(0, int(cfg.get("waitSeconds", 90)))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req_obj, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req_obj.full_url, code, f"Unexpected HTTP redirect ({code})", headers, fp)

opener = urllib.request.build_opener(NoRedirect)

def req(url, method="GET", headers=None, data=None):
    r = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with opener.open(r, timeout=10) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, (json.loads(body) if body else None)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body) if body else None
        except Exception:
            parsed = None
        return e.code, parsed

token = None
last_err = ""
while True:
    try:
        form = urllib.parse.urlencode({
            "grant_type": "password",
            "client_id": "admin-cli",
            "username": cfg["adminUsername"],
            "password": cfg["adminPassword"],
        }).encode("utf-8")
        status, payload = req(f"{base}/realms/master/protocol/openid-connect/token", "POST",
                              {"Content-Type": "application/x-www-form-urlencoded"}, form)
        if 200 <= status < 300 and isinstance(payload, dict) and payload.get("access_token"):
            token = payload["access_token"]
            break
        last_err = f"HTTP {status}"
        if status in (400, 401):
            raise RuntimeError(f"Keycloak admin authentication failed ({last_err}).")
    except RuntimeError:
        raise
    except Exception as ex:
        last_err = str(ex)
    if time.time() >= deadline:
        raise RuntimeError(f"Timed out waiting for Keycloak Admin API at {base} ({last_err}).")
    time.sleep(2)

auth = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
realm = cfg["realm"]
login_theme = cfg["loginTheme"]
realm_q = urllib.parse.quote(realm, safe="")
realm_url = f"{base}/admin/realms/{realm_q}"
status, realm_rep = req(realm_url, "GET", {"Authorization": f"Bearer {token}"})
if not (200 <= status < 300) or not isinstance(realm_rep, dict):
    raise RuntimeError(f"Failed to fetch realm (HTTP {status}).")

changes = []
if realm_rep.get("editUsernameAllowed") is not True:
    realm_rep["editUsernameAllowed"] = True
    changes.append("editUsernameAllowed=true")
if realm_rep.get("loginTheme") != login_theme:
    realm_rep["loginTheme"] = login_theme
    changes.append(f"loginTheme={login_theme}")
if changes:
    status, _ = req(realm_url, "PUT", auth, json.dumps(realm_rep).encode("utf-8"))
    if not (200 <= status < 300):
        raise RuntimeError(f"Failed to update realm (HTTP {status}).")
    print(f"[keycloak-sync] Updated realm \x27{realm}\x27: " + ", ".join(changes))
else:
    print(f"[keycloak-sync] Realm \x27{realm}\x27 already up to date.")

origins = cfg["origins"]
desired_redirects = [f"{o}/admin/callback" for o in origins]
desired_post_logout = "##".join(f"{o}/admin/login" for o in origins)
updated = 0
for cid in cfg["clientIds"]:
    q = urllib.parse.urlencode({"clientId": cid})
    status, clist = req(f"{realm_url}/clients?{q}", "GET", {"Authorization": f"Bearer {token}"})
    if not (200 <= status < 300) or not isinstance(clist, list):
        raise RuntimeError(f"Failed to query client {cid} (HTTP {status}).")
    match = next((c for c in clist if isinstance(c, dict) and c.get("clientId") == cid), None)
    if not match or not match.get("id"):
        print(f"[keycloak-sync] Client \x27{cid}\x27 not present in realm; skipping.")
        continue
    match_id_q = urllib.parse.quote(match["id"], safe="")
    curl = f"{realm_url}/clients/{match_id_q}"
    status, crep = req(curl, "GET", {"Authorization": f"Bearer {token}"})
    if not (200 <= status < 300) or not isinstance(crep, dict):
        raise RuntimeError(f"Failed to fetch client {cid} (HTTP {status}).")
    crep.pop("secret", None)
    cur_redirects = crep.get("redirectUris") or []
    non_admin = [u for u in cur_redirects if isinstance(u, str) and not u.endswith("/admin/callback")]
    has_mcp = any(u.endswith("/mcp/oauth/callback") for u in non_admin)
    mcp_uris = [f"{o}/mcp/oauth/callback" for o in origins] if has_mcp else []
    final_redirects = list(dict.fromkeys(desired_redirects + mcp_uris + [u for u in non_admin if not u.endswith("/mcp/oauth/callback")]))
    attrs = dict(crep.get("attributes") or {})
    if cur_redirects == final_redirects and (crep.get("webOrigins") or []) == origins and attrs.get("post.logout.redirect.uris") == desired_post_logout:
        print(f"[keycloak-sync] Client \x27{cid}\x27 already up to date.")
        updated += 1
        continue
    crep["redirectUris"] = final_redirects
    crep["webOrigins"] = origins
    attrs["post.logout.redirect.uris"] = desired_post_logout
    crep["attributes"] = attrs
    status, _ = req(curl, "PUT", auth, json.dumps(crep).encode("utf-8"))
    if not (200 <= status < 300):
        raise RuntimeError(f"Failed to update client {cid} (HTTP {status}).")
    print(f"[keycloak-sync] Reconciled client \x27{cid}\x27.")
    updated += 1

if updated == 0:
    raise RuntimeError("No target OIDC clients found in realm.")

if cfg.get("syncBrowserFlow") in (True, "auto"):
    q_u = urllib.parse.urlencode({"clientId": "cyber-range"})
    status, ulist = req(f"{realm_url}/clients?{q_u}", "GET", {"Authorization": f"Bearer {token}"})
    uclient = next((c for c in (ulist or []) if isinstance(c, dict) and c.get("clientId") == "cyber-range"), None) if 200 <= status < 300 else None
    if uclient and not uclient.get("publicClient") and not uclient.get("directAccessGrantsEnabled"):
        status, providers = req(f"{realm_url}/authentication/authenticator-providers", "GET", {"Authorization": f"Bearer {token}"})
        has_provider = 200 <= status < 300 and isinstance(providers, list) and any(isinstance(p, dict) and p.get("id") == "platform-browser-login" for p in providers)
        if not has_provider:
            if cfg.get("syncBrowserFlow") is True:
                print("[keycloak-sync] WARN: platform-browser-login authenticator not loaded; skipping browser flow binding.", file=sys.stderr)
        else:
            flow_alias = "platform browser"
            provider_id = "platform-browser-login"
            stock_id = "auth-username-password-form"
            api_url = str(cfg.get("platformApiUrl") or "http://api:3001").rstrip("/")
            status, flows = req(f"{realm_url}/authentication/flows", "GET", {"Authorization": f"Bearer {token}"})
            if not (200 <= status < 300) or not isinstance(flows, list):
                raise RuntimeError(f"Failed to list authentication flows (HTTP {status}).")
            target_flow = next((f for f in flows if isinstance(f, dict) and f.get("alias") == flow_alias), None)
            configured_browser = (uclient.get("authenticationFlowBindingOverrides") or {}).get("browser")
            if not target_flow:
                source_alias = next((f.get("alias") for f in flows if isinstance(f, dict) and f.get("id") == configured_browser), None) if configured_browser else realm_rep.get("browserFlow")
                if not source_alias:
                    raise RuntimeError("No source browser flow found to copy.")
                src_q = urllib.parse.quote(source_alias, safe="")
                status, _ = req(f"{realm_url}/authentication/flows/{src_q}/copy", "POST", auth, json.dumps({"newName": flow_alias}).encode("utf-8"))
                if not (200 <= status < 300):
                    raise RuntimeError(f"Failed to copy browser flow (HTTP {status}).")
                _, flows = req(f"{realm_url}/authentication/flows", "GET", {"Authorization": f"Bearer {token}"})
                target_flow = next((f for f in (flows or []) if isinstance(f, dict) and f.get("alias") == flow_alias), None)
                if not target_flow:
                    raise RuntimeError("Copied platform browser flow not found.")
            alias_q = urllib.parse.quote(flow_alias, safe="")
            exec_url = f"{realm_url}/authentication/flows/{alias_q}/executions"
            status, execs = req(exec_url, "GET", {"Authorization": f"Bearer {token}"})
            if not (200 <= status < 300) or not isinstance(execs, list):
                raise RuntimeError(f"Failed to list flow executions (HTTP {status}).")
            orig = next((e for e in execs if isinstance(e, dict) and e.get("providerId") == stock_id), None)
            repl = next((e for e in execs if isinstance(e, dict) and e.get("providerId") == provider_id), None)
            if orig:
                orig_idx = execs.index(orig)
                parent = next((e for e in reversed(execs[:orig_idx]) if isinstance(e, dict) and e.get("flowId") and e.get("level") == orig.get("level", 0) - 1), None)
                pflow = None
                if parent and parent.get("flowId"):
                    pf_q = urllib.parse.quote(parent["flowId"], safe="")
                    st, pflow = req(f"{realm_url}/authentication/flows/{pf_q}", "GET", {"Authorization": f"Bearer {token}"})
                    if not (200 <= st < 300):
                        pflow = None
                if not pflow or orig.get("requirement") != "REQUIRED":
                    raise RuntimeError("Expected REQUIRED username/password execution inside browser forms flow.")
                p_alias_q = urllib.parse.quote(pflow["alias"], safe="")
                p_exec_url = f"{realm_url}/authentication/flows/{p_alias_q}/executions"
                if not repl:
                    st, _ = req(f"{p_exec_url}/execution", "POST", auth, json.dumps({"provider": provider_id}).encode("utf-8"))
                    if not (200 <= st < 300):
                        raise RuntimeError(f"Failed to add platform-browser-login execution (HTTP {st}).")
                    _, execs = req(exec_url, "GET", {"Authorization": f"Bearer {token}"})
                    repl = next((e for e in (execs or []) if isinstance(e, dict) and e.get("providerId") == provider_id), None)
                if not repl:
                    raise RuntimeError("Added platform-browser-login execution not found.")
                repl_upd = dict(repl)
                repl_upd["requirement"] = orig["requirement"]
                st, _ = req(exec_url, "PUT", auth, json.dumps(repl_upd).encode("utf-8"))
                if not (200 <= st < 300):
                    raise RuntimeError(f"Failed to update execution requirement (HTTP {st}).")
                while True:
                    _, sibs_raw = req(p_exec_url, "GET", {"Authorization": f"Bearer {token}"})
                    sibs = [e for e in (sibs_raw or []) if isinstance(e, dict) and e.get("level") == 0]
                    rpos = next((i for i, e in enumerate(sibs) if e.get("id") == repl["id"]), -1)
                    opos = next((i for i, e in enumerate(sibs) if e.get("id") == orig["id"]), -1)
                    if rpos <= opos + 1:
                        break
                    rid_q = urllib.parse.quote(repl["id"], safe="")
                    st, _ = req(f"{realm_url}/authentication/executions/{rid_q}/raise-priority", "POST", {"Authorization": f"Bearer {token}"})
                    if not (200 <= st < 300):
                        raise RuntimeError(f"Failed to raise execution priority (HTTP {st}).")
                    _, next_raw = req(p_exec_url, "GET", {"Authorization": f"Bearer {token}"})
                    next_sibs = [e for e in (next_raw or []) if isinstance(e, dict) and e.get("level") == 0]
                    if rpos < len(next_sibs) and next_sibs[rpos].get("id") == repl["id"]:
                        raise RuntimeError("Could not preserve execution position.")
                oid_q = urllib.parse.quote(orig["id"], safe="")
                st, _ = req(f"{realm_url}/authentication/executions/{oid_q}", "DELETE", {"Authorization": f"Bearer {token}"})
                if not (200 <= st < 300):
                    raise RuntimeError(f"Failed to delete stock password execution (HTTP {st}).")
            _, execs = req(exec_url, "GET", {"Authorization": f"Bearer {token}"})
            upd = [e for e in (execs or []) if isinstance(e, dict) and e.get("providerId") == provider_id]
            if len(upd) != 1 or upd[0].get("requirement") != "REQUIRED":
                raise RuntimeError("platform-browser-login execution must be REQUIRED exactly once.")
            cfg_body = {"alias": "platform internal API", "config": {"platform-api-url": api_url}}
            if upd[0].get("authenticationConfig"):
                cfg_q = urllib.parse.quote(upd[0]["authenticationConfig"], safe="")
                st, cur_cfg = req(f"{realm_url}/authentication/config/{cfg_q}", "GET", {"Authorization": f"Bearer {token}"})
                cur_url = (cur_cfg.get("config") or {}).get("platform-api-url") if 200 <= st < 300 and isinstance(cur_cfg, dict) else None
                if cur_url != api_url:
                    st, _ = req(f"{realm_url}/authentication/config/{cfg_q}", "PUT", auth, json.dumps(cfg_body).encode("utf-8"))
                    if not (200 <= st < 300):
                        raise RuntimeError(f"Failed to update authenticator config (HTTP {st}).")
            else:
                uid_q = urllib.parse.quote(upd[0]["id"], safe="")
                st, _ = req(f"{realm_url}/authentication/executions/{uid_q}/config", "POST", auth, json.dumps(cfg_body).encode("utf-8"))
                if not (200 <= st < 300):
                    raise RuntimeError(f"Failed to create authenticator config (HTTP {st}).")
            if configured_browser != target_flow["id"]:
                ucid_q = urllib.parse.quote(uclient["id"], safe="")
                uclient_url = f"{realm_url}/clients/{ucid_q}"
                st, urep = req(uclient_url, "GET", {"Authorization": f"Bearer {token}"})
                if not (200 <= st < 300) or not isinstance(urep, dict):
                    raise RuntimeError(f"Failed to reload cyber-range client (HTTP {st}).")
                urep.pop("secret", None)
                overrides = dict(urep.get("authenticationFlowBindingOverrides") or {})
                overrides["browser"] = target_flow["id"]
                urep["authenticationFlowBindingOverrides"] = overrides
                st, _ = req(uclient_url, "PUT", auth, json.dumps(urep).encode("utf-8"))
                if not (200 <= st < 300):
                    raise RuntimeError(f"Failed to bind platform browser flow (HTTP {st}).")
'
  else
    log_err "Neither node nor python3 is available."
    exit 1
  fi
fi

log_info "Keycloak realm reconciliation complete."
