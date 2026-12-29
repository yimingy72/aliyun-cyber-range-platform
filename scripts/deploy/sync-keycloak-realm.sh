#!/usr/bin/env bash
set -euo pipefail

# Idempotent live Keycloak realm & OIDC client reconciler (upgrades and IP/domain migrations).
# Guarantees: ensures editUsernameAllowed=true and loginTheme, updates client redirectUris/webOrigins/
# post.logout.redirect.uris, and NEVER deletes users, resets passwords, or touches client secrets/mappers.
# Credentials are piped strictly via stdin JSON (never in argv or logs).

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
LOG_PREFIX="keycloak-sync"
for _c in "${SCRIPT_DIR}/lib/common.sh" "${SCRIPT_DIR}/../lib/common.sh"; do
  [[ -r "$_c" ]] && { # shellcheck source=../lib/common.sh
    source "$_c"; break; }
done
declare -F log_info >/dev/null || { printf '[keycloak-sync] ERROR: missing scripts/lib/common.sh\n' >&2; exit 1; }

PUBLIC_URL="" ENV_FILE="" COMPOSE_DIR="" PROJECT_NAME="" KEYCLOAK_URL="" EXEC_CONTAINER=""
REALM="" LOGIN_THEME="cyber-range" PLATFORM_API_URL="" SYNC_BROWSER_FLOW="" DRY_RUN=0
WAIT_SECONDS=90
COMPOSE_FILES=() CLIENT_IDS=() KEEP_ORIGINS=()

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

validate_safe_slug() {
  [[ "$2" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || { log_err "${1} contains invalid characters: ${2}"; exit 2; }
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url)       require_opt_arg "$1" $#; PUBLIC_URL="$2"; shift 2 ;;
    --env-file)         require_opt_arg "$1" $#; ENV_FILE="$2"; shift 2 ;;
    --compose-dir)      require_opt_arg "$1" $#; COMPOSE_DIR="$2"; shift 2 ;;
    --compose-file)     require_opt_arg "$1" $#; COMPOSE_FILES+=("$2"); shift 2 ;;
    --project)          require_opt_arg "$1" $#; PROJECT_NAME="$2"; shift 2 ;;
    --keycloak-url)     require_opt_arg "$1" $#; KEYCLOAK_URL="$2"; shift 2 ;;
    --container)        require_opt_arg "$1" $#; EXEC_CONTAINER="$2"; shift 2 ;;
    --realm)            require_opt_arg "$1" $#; REALM="$2"; shift 2 ;;
    --client-id)        require_opt_arg "$1" $#; CLIENT_IDS+=("$2"); shift 2 ;;
    --keep-origin)      require_opt_arg "$1" $#; KEEP_ORIGINS+=("$2"); shift 2 ;;
    --login-theme)      require_opt_arg "$1" $#; LOGIN_THEME="$2"; shift 2 ;;
    --platform-api-url) require_opt_arg "$1" $#; PLATFORM_API_URL="$2"; shift 2 ;;
    --sync-browser-flow) SYNC_BROWSER_FLOW=1; shift ;;
    --wait-seconds)     require_opt_arg "$1" $#; WAIT_SECONDS="$2"; shift 2 ;;
    --dry-run)          DRY_RUN=1; shift ;;
    -h|--help)          usage; exit 0 ;;
    *)                  log_err "Unknown argument: $1"; usage >&2; exit 2 ;;
  esac
done

[[ "$WAIT_SECONDS" =~ ^[0-9]+$ ]] || { log_err "--wait-seconds must be a non-negative integer."; exit 2; }
[[ -z "$ENV_FILE" || -r "$ENV_FILE" ]] || { log_err "Cannot read --env-file: ${ENV_FILE}"; exit 1; }
[[ -z "$COMPOSE_DIR" && -n "$ENV_FILE" ]] && COMPOSE_DIR=$(CDPATH='' cd -- "$(dirname -- "$ENV_FILE")" && pwd)

ENV_PUBLIC_URL="" ENV_WEB_PUBLIC_URL="" ENV_REALM="" ENV_KC_PORT=""
ENV_KC_USER="" ENV_KC_PASS="" ENV_PROJECT="" ENV_CLIENT_ID="" ENV_AUTH_MODE=""
if [[ -n "$ENV_FILE" ]]; then
  ENV_PUBLIC_URL=$(read_env_value "$ENV_FILE" "PLATFORM_PUBLIC_URL" || true)
  ENV_WEB_PUBLIC_URL=$(read_env_value "$ENV_FILE" "WEB_PUBLIC_URL" || true)
  ENV_REALM=$(read_env_value "$ENV_FILE" "KEYCLOAK_REALM" || true)
  ENV_KC_PORT=$(read_env_value "$ENV_FILE" "KEYCLOAK_PORT" || true)
  ENV_KC_USER=$(read_env_value "$ENV_FILE" "KEYCLOAK_ADMIN_USERNAME" || true)
  ENV_KC_PASS=$(read_env_value "$ENV_FILE" "KEYCLOAK_ADMIN_PASSWORD" || true)
  ENV_PROJECT=$(read_env_value "$ENV_FILE" "COMPOSE_PROJECT_NAME" || true)
  ENV_AUTH_MODE=$(read_env_value "$ENV_FILE" "PLATFORM_AUTH_MODE" || true)
  for _ck in PLATFORM_OIDC_CLIENT_ID OIDC_PUBLIC_CLIENT_ID NEXT_PUBLIC_OIDC_CLIENT_ID; do
    ENV_CLIENT_ID=$(read_env_value "$ENV_FILE" "$_ck" || true)
    [[ -n "$ENV_CLIENT_ID" ]] && break
  done
fi

PUBLIC_URL="${PUBLIC_URL:-${ENV_PUBLIC_URL:-${ENV_WEB_PUBLIC_URL:-${PLATFORM_PUBLIC_URL:-${WEB_PUBLIC_URL:-}}}}}"
[[ -n "$PUBLIC_URL" ]] || { log_err "--public-url is required (or set PLATFORM_PUBLIC_URL / WEB_PUBLIC_URL in --env-file)."; exit 2; }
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
  case "$EFFECTIVE_AUTH_MODE" in
    legacy)   SYNC_BROWSER_FLOW=0 ;;
    keycloak) SYNC_BROWSER_FLOW=1 ;;
    *)        SYNC_BROWSER_FLOW="auto" ;;
  esac
fi
PLATFORM_API_URL=$(validate_http_origin "--platform-api-url" "${PLATFORM_API_URL:-${PLATFORM_BROWSER_LOGIN_API_URL:-http://api:3001}}")

# Build deduplicated origin list (target + localhost/127.0.0.1 twin + --keep-origin)
ORIGINS=()
add_origin_unique() {
  local cand="$1" existing
  for existing in "${ORIGINS[@]+"${ORIGINS[@]}"}"; do [[ "$existing" == "$cand" ]] && return 0; done
  ORIGINS+=("$cand")
}
add_origin_unique "$PUBLIC_URL"

scheme="${PUBLIC_URL%%://*}"
authority=$(extract_url_authority "$PUBLIC_URL")
host_part="${authority%%:*}"
port_part="${authority#"$host_part"}"
[[ "$host_part" == "localhost" ]] && add_origin_unique "${scheme}://127.0.0.1${port_part}"
[[ "$host_part" == "127.0.0.1" ]] && add_origin_unique "${scheme}://localhost${port_part}"

for extra in "${KEEP_ORIGINS[@]+"${KEEP_ORIGINS[@]}"}"; do
  norm_extra=$(validate_http_origin "--keep-origin" "$extra")
  add_origin_unique "$norm_extra"
done

# Default client IDs: reconcile both platform-web and cyber-range (skipping absent clients)
if [[ ${#CLIENT_IDS[@]} -eq 0 ]]; then
  if [[ -n "$ENV_CLIENT_ID" ]]; then
    validate_safe_slug "clientId" "$ENV_CLIENT_ID"
    CLIENT_IDS+=("$ENV_CLIENT_ID")
  fi
  for default_cid in "platform-web" "cyber-range"; do
    found=0
    for existing_cid in "${CLIENT_IDS[@]+"${CLIENT_IDS[@]}"}"; do
      [[ "$existing_cid" == "$default_cid" ]] && { found=1; break; }
    done
    [[ "$found" -eq 0 ]] && CLIENT_IDS+=("$default_cid")
  done
else
  for cid in "${CLIENT_IDS[@]}"; do validate_safe_slug "--client-id" "$cid"; done
fi

[[ -n "$KEYCLOAK_URL" ]] && KEYCLOAK_URL=$(validate_http_origin "--keycloak-url" "$KEYCLOAK_URL")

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

[[ -n "$KC_PASS" ]] || { log_err "KEYCLOAK_ADMIN_PASSWORD is required (set in --env-file or environment)."; exit 1; }

HOST_RUNTIME=""
if command -v node >/dev/null 2>&1; then HOST_RUNTIME="node"
elif command -v python3 >/dev/null 2>&1; then HOST_RUNTIME="python3"; fi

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
    if command -v docker >/dev/null 2>&1; then
      if [[ ${#COMPOSE_FILES[@]} -gt 0 ]]; then
        compose_cmd "${COMPOSE_DIR:-.}" "$ENV_FILE" "$PROJECT_NAME" "${COMPOSE_FILES[@]}"
      elif [[ -n "$COMPOSE_DIR" && -f "${COMPOSE_DIR}/docker-compose.yml" ]]; then
        compose_cmd "$COMPOSE_DIR" "$ENV_FILE" "$PROJECT_NAME" "${COMPOSE_DIR}/docker-compose.yml"
      else
        compose_cmd "${COMPOSE_DIR:-.}" "$ENV_FILE" "$PROJECT_NAME"
      fi
      for svc in api web; do
        cid=$("${COMPOSE_CMD[@]}" ps -q "$svc" 2>/dev/null | head -n 1 || true)
        if [[ -n "$cid" ]]; then
          EXEC_CONTAINER="$cid"
          USE_DOCKER_EXEC=1
          TARGET_KC_URL="http://keycloak:8080"
          break
        fi
      done
    fi
    [[ -n "$TARGET_KC_URL" ]] || TARGET_KC_URL="$HOST_CANDIDATE"
  fi
fi

# Inline Node.js reconciler (reads ALL config + password strictly from stdin JSON)
read -r -d '' NODE_RECONCILER <<'JS' || true
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (s) => encodeURIComponent(s);

async function fetchJson(url, options) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...options });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
  const base = cfg.keycloakUrl.replace(/\/+$/, '');
  const deadline = Date.now() + Math.max(0, Number(cfg.waitSeconds || 0)) * 1000;

  let token = null;
  let lastErr = '';
  while (true) {
    try {
      const res = await fetchJson(`${base}/realms/master/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'password', client_id: 'admin-cli',
          username: cfg.adminUsername, password: cfg.adminPassword,
        }),
      });
      if (res.ok && typeof res.json?.access_token === 'string') { token = res.json.access_token; break; }
      lastErr = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 400) {
        throw new Error(`Keycloak admin authentication failed (${lastErr}). Check KEYCLOAK_ADMIN_USERNAME / KEYCLOAK_ADMIN_PASSWORD.`);
      }
    } catch (err) {
      if (String(err?.message || '').includes('Keycloak admin authentication failed')) throw err;
      lastErr = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for Keycloak Admin API at ${base} (${lastErr}).`);
    await sleep(2000);
  }

  const realmUrl = `${base}/admin/realms/${enc(cfg.realm)}`;
  const kc = (path, method = 'GET', body) => fetchJson(`${realmUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const kcOk = async (path, method, body, errMsg, expect) => {
    const res = await kc(path, method, body);
    const valid = res.ok && (!expect || (expect === 'array' ? Array.isArray(res.json) : Boolean(res.json)));
    if (!valid) throw new Error(`${errMsg} (HTTP ${res.status}).`);
    return res.json;
  };

  // 1. Reconcile realm settings non-destructively
  const realmRep = await kcOk('', 'GET', undefined, `Failed to fetch realm '${cfg.realm}'`, 'object');
  const realmChanges = [];
  if (realmRep.editUsernameAllowed !== true) { realmRep.editUsernameAllowed = true; realmChanges.push('editUsernameAllowed=true'); }
  if (realmRep.loginTheme !== cfg.loginTheme) { realmRep.loginTheme = cfg.loginTheme; realmChanges.push(`loginTheme=${cfg.loginTheme}`); }
  if (realmChanges.length > 0) {
    await kcOk('', 'PUT', realmRep, `Failed to update realm '${cfg.realm}'`);
    console.log(`[keycloak-sync] Updated realm '${cfg.realm}': ${realmChanges.join(', ')}`);
  } else {
    console.log(`[keycloak-sync] Realm '${cfg.realm}' already up to date (editUsernameAllowed=true, loginTheme=${cfg.loginTheme}).`);
  }

  // 2. Reconcile target OIDC clients non-destructively (NEVER touch secret/mappers/users)
  const desiredRedirects = cfg.origins.map((o) => `${o}/admin/callback`);
  const desiredOrigins = [...cfg.origins];
  const desiredPostLogout = cfg.origins.map((o) => `${o}/admin/login`).join('##');

  let updatedClients = 0;
  for (const clientId of cfg.clientIds) {
    const list = await kcOk(`/clients?clientId=${enc(clientId)}`, 'GET', undefined, `Failed to query client '${clientId}'`, 'array');
    const found = list.find((c) => c?.clientId === clientId);
    if (!found?.id) { console.log(`[keycloak-sync] Client '${clientId}' not present in realm '${cfg.realm}'; skipping.`); continue; }

    const clientPath = `/clients/${enc(found.id)}`;
    const clientRep = await kcOk(clientPath, 'GET', undefined, `Failed to fetch client '${clientId}' representation`, 'object');
    delete clientRep.secret;

    const currentRedirects = Array.isArray(clientRep.redirectUris) ? clientRep.redirectUris : [];
    const currentOrigins = Array.isArray(clientRep.webOrigins) ? clientRep.webOrigins : [];
    const attrs = clientRep.attributes && typeof clientRep.attributes === 'object' ? { ...clientRep.attributes } : {};
    const nonAdmin = currentRedirects.filter((u) => typeof u === 'string' && !/\/admin\/callback$/.test(u));
    const mcpCallbacks = nonAdmin.some((u) => /\/mcp\/oauth\/callback$/.test(u))
      ? cfg.origins.map((o) => `${o}/mcp/oauth/callback`) : [];
    const finalRedirects = [...new Set([...desiredRedirects, ...mcpCallbacks, ...nonAdmin.filter((u) => !/\/mcp\/oauth\/callback$/.test(u))])];

    if (JSON.stringify(currentRedirects) === JSON.stringify(finalRedirects)
        && JSON.stringify(currentOrigins) === JSON.stringify(desiredOrigins)
        && String(attrs['post.logout.redirect.uris'] || '') === desiredPostLogout) {
      console.log(`[keycloak-sync] Client '${clientId}' already up to date.`);
      updatedClients += 1;
      continue;
    }

    clientRep.redirectUris = finalRedirects;
    clientRep.webOrigins = desiredOrigins;
    attrs['post.logout.redirect.uris'] = desiredPostLogout;
    clientRep.attributes = attrs;
    await kcOk(clientPath, 'PUT', clientRep, `Failed to update client '${clientId}'`);
    console.log(`[keycloak-sync] Reconciled client '${clientId}' (redirectUris=${finalRedirects.length}, webOrigins=${desiredOrigins.length}).`);
    updatedClients += 1;
  }

  if (updatedClients === 0) {
    throw new Error(`None of the target OIDC clients (${cfg.clientIds.join(', ')}) were found in realm '${cfg.realm}'.`);
  }

  // 3. Reconcile platform-browser-login flow for unified confidential client
  if (cfg.syncBrowserFlow === true || cfg.syncBrowserFlow === 'auto') {
    const uRes = await kc('/clients?clientId=cyber-range');
    const unifiedClient = uRes.ok && Array.isArray(uRes.json) ? uRes.json.find((c) => c?.clientId === 'cyber-range') : null;
    if (unifiedClient && !unifiedClient.publicClient && !unifiedClient.directAccessGrantsEnabled) {
      const pRes = await kc('/authentication/authenticator-providers');
      const hasProvider = pRes.ok && Array.isArray(pRes.json) && pRes.json.some((p) => p?.id === 'platform-browser-login');
      if (!hasProvider) {
        if (cfg.syncBrowserFlow === true) {
          console.warn('[keycloak-sync] WARN: platform-browser-login authenticator not loaded in Keycloak image; skipping browser flow binding.');
        }
      } else {
        const flowAlias = 'platform browser';
        const providerId = 'platform-browser-login';
        const stockProviderId = 'auth-username-password-form';
        const apiUrl = String(cfg.platformApiUrl || 'http://api:3001').replace(/\/+$/, '');

        let flows = await kcOk('/authentication/flows', 'GET', undefined, 'Failed to list authentication flows', 'array');
        let targetFlow = flows.find((f) => f?.alias === flowAlias);
        const configuredBrowser = unifiedClient.authenticationFlowBindingOverrides?.browser;
        if (!targetFlow) {
          const sourceAlias = configuredBrowser ? flows.find((f) => f?.id === configuredBrowser)?.alias : realmRep.browserFlow;
          if (!sourceAlias) throw new Error('No source browser flow found to copy for platform-browser-login.');
          await kcOk(`/authentication/flows/${enc(sourceAlias)}/copy`, 'POST', { newName: flowAlias }, `Failed to copy browser flow '${sourceAlias}'`);
          flows = (await kc('/authentication/flows')).json || [];
          targetFlow = flows.find((f) => f?.alias === flowAlias);
          if (!targetFlow) throw new Error('Copied platform browser flow was not found.');
          console.log(`[keycloak-sync] Created authentication flow '${flowAlias}' from '${sourceAlias}'.`);
        }

        const execPath = `/authentication/flows/${enc(flowAlias)}/executions`;
        const getExecs = () => kcOk(execPath, 'GET', undefined, `Failed to list executions for '${flowAlias}'`, 'array');
        let executions = await getExecs();
        const original = executions.find((e) => e?.providerId === stockProviderId);
        let replacement = executions.find((e) => e?.providerId === providerId);
        if (original) {
          const parent = executions.slice(0, executions.indexOf(original)).reverse().find((e) => e?.flowId && e.level === original.level - 1);
          const parentFlowRes = parent?.flowId ? await kc(`/authentication/flows/${enc(parent.flowId)}`) : null;
          const parentFlow = parentFlowRes?.ok ? parentFlowRes.json : null;
          if (!parentFlow || original.requirement !== 'REQUIRED') {
            throw new Error('Expected a REQUIRED username/password execution inside browser forms flow.');
          }
          const parentExecPath = `/authentication/flows/${enc(parentFlow.alias)}/executions`;
          if (!replacement) {
            await kcOk(`${parentExecPath}/execution`, 'POST', { provider: providerId }, `Failed to add '${providerId}' execution`);
            executions = await getExecs();
            replacement = executions.find((e) => e?.providerId === providerId);
          }
          if (!replacement) throw new Error('Added platform-browser-login execution was not found.');
          await kcOk(execPath, 'PUT', { ...replacement, requirement: original.requirement }, `Failed to set '${providerId}' requirement`);
          while (true) {
            const siblings = ((await kc(parentExecPath)).json || []).filter((e) => e?.level === 0);
            const repPos = siblings.findIndex((e) => e.id === replacement.id);
            const origPos = siblings.findIndex((e) => e.id === original.id);
            if (repPos <= origPos + 1) break;
            await kcOk(`/authentication/executions/${enc(replacement.id)}/raise-priority`, 'POST', undefined, `Failed to raise '${providerId}' priority`);
            const nextSiblings = ((await kc(parentExecPath)).json || []).filter((e) => e?.level === 0);
            if (nextSiblings[repPos]?.id === replacement.id) throw new Error('Could not preserve platform-browser-login execution position.');
          }
          await kcOk(`/authentication/executions/${enc(original.id)}`, 'DELETE', undefined, 'Failed to remove stock password execution');
          console.log(`[keycloak-sync] Replaced '${stockProviderId}' with '${providerId}' in '${flowAlias}'.`);
        }

        const updatedExecs = (await getExecs()).filter((e) => e?.providerId === providerId);
        if (updatedExecs.length !== 1 || updatedExecs[0].requirement !== 'REQUIRED') {
          throw new Error('Expected platform-browser-login execution to be REQUIRED exactly once.');
        }
        const desiredConfig = { alias: 'platform internal API', config: { 'platform-api-url': apiUrl } };
        if (updatedExecs[0].authenticationConfig) {
          const cfgPath = `/authentication/config/${enc(updatedExecs[0].authenticationConfig)}`;
          const curCfg = await kc(cfgPath);
          if ((curCfg.ok ? curCfg.json?.config?.['platform-api-url'] : null) !== apiUrl) {
            await kcOk(cfgPath, 'PUT', desiredConfig, 'Failed to update platform-browser-login config');
            console.log(`[keycloak-sync] Updated '${providerId}' API URL to ${apiUrl}.`);
          }
        } else {
          await kcOk(`/authentication/executions/${enc(updatedExecs[0].id)}/config`, 'POST', desiredConfig, 'Failed to configure platform-browser-login API URL');
          console.log(`[keycloak-sync] Configured '${providerId}' API URL to ${apiUrl}.`);
        }

        if (configuredBrowser !== targetFlow.id) {
          const clientDetailPath = `/clients/${enc(unifiedClient.id)}`;
          const latestClient = await kcOk(clientDetailPath, 'GET', undefined, 'Failed to reload cyber-range client for flow binding', 'object');
          delete latestClient.secret;
          latestClient.authenticationFlowBindingOverrides = { ...(latestClient.authenticationFlowBindingOverrides || {}), browser: targetFlow.id };
          await kcOk(clientDetailPath, 'PUT', latestClient, `Failed to bind '${flowAlias}' to cyber-range client`);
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

# Build JSON payload without exposing KC_PASS in argv
build_payload_json() {
  (
    export KC_SYNC_URL="$TARGET_KC_URL" KC_SYNC_REALM="$REALM" KC_SYNC_THEME="$LOGIN_THEME" \
           KC_SYNC_USER="$KC_USER" KC_SYNC_PASS="$KC_PASS" KC_SYNC_WAIT="$WAIT_SECONDS" \
           KC_SYNC_BROWSER_FLOW="$SYNC_BROWSER_FLOW" KC_SYNC_API_URL="$PLATFORM_API_URL"
    KC_SYNC_ORIGINS=$(printf '%s\n' "${ORIGINS[@]}")
    KC_SYNC_CLIENTS=$(printf '%s\n' "${CLIENT_IDS[@]}")
    export KC_SYNC_ORIGINS KC_SYNC_CLIENTS
    if [[ "$HOST_RUNTIME" == "node" ]]; then
      node -e 'process.stdout.write(JSON.stringify({
        keycloakUrl: process.env.KC_SYNC_URL, realm: process.env.KC_SYNC_REALM,
        loginTheme: process.env.KC_SYNC_THEME, adminUsername: process.env.KC_SYNC_USER,
        adminPassword: process.env.KC_SYNC_PASS, waitSeconds: Number(process.env.KC_SYNC_WAIT || "90"),
        origins: (process.env.KC_SYNC_ORIGINS || "").split("\n").filter(Boolean),
        clientIds: (process.env.KC_SYNC_CLIENTS || "").split("\n").filter(Boolean),
        syncBrowserFlow: process.env.KC_SYNC_BROWSER_FLOW === "1" ? true : process.env.KC_SYNC_BROWSER_FLOW === "auto" ? "auto" : false,
        platformApiUrl: process.env.KC_SYNC_API_URL || "http://api:3001",
      }));'
    elif [[ "$HOST_RUNTIME" == "python3" ]]; then
      python3 -c '
import json, os, sys
raw = os.environ.get("KC_SYNC_BROWSER_FLOW", "0")
sys.stdout.write(json.dumps({
  "keycloakUrl": os.environ["KC_SYNC_URL"], "realm": os.environ["KC_SYNC_REALM"],
  "loginTheme": os.environ["KC_SYNC_THEME"], "adminUsername": os.environ["KC_SYNC_USER"],
  "adminPassword": os.environ["KC_SYNC_PASS"], "waitSeconds": int(os.environ.get("KC_SYNC_WAIT", "90")),
  "origins": [x for x in os.environ.get("KC_SYNC_ORIGINS", "").split("\n") if x],
  "clientIds": [x for x in os.environ.get("KC_SYNC_CLIENTS", "").split("\n") if x],
  "syncBrowserFlow": True if raw == "1" else ("auto" if raw == "auto" else False),
  "platformApiUrl": os.environ.get("KC_SYNC_API_URL", "http://api:3001"),
}))'
    else
      log_err "Either node or python3 is required to serialize Keycloak Admin API requests safely."
      exit 1
    fi
  )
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
qseg = lambda s: urllib.parse.quote(s, safe="")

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
            "grant_type": "password", "client_id": "admin-cli",
            "username": cfg["adminUsername"], "password": cfg["adminPassword"],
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

realm = cfg["realm"]
login_theme = cfg["loginTheme"]
realm_url = f"{base}/admin/realms/{qseg(realm)}"

def kc(path, method="GET", body=None):
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    return req(f"{realm_url}{path}", method, headers, data)

def kc_ok(path, method="GET", body=None, err="Keycloak API failed", expect=None):
    st, data = kc(path, method, body)
    if not (200 <= st < 300) or (expect is not None and not isinstance(data, expect)):
        raise RuntimeError(f"{err} (HTTP {st}).")
    return data

realm_rep = kc_ok("", "GET", None, "Failed to fetch realm", dict)
changes = []
if realm_rep.get("editUsernameAllowed") is not True:
    realm_rep["editUsernameAllowed"] = True
    changes.append("editUsernameAllowed=true")
if realm_rep.get("loginTheme") != login_theme:
    realm_rep["loginTheme"] = login_theme
    changes.append(f"loginTheme={login_theme}")
if changes:
    kc_ok("", "PUT", realm_rep, "Failed to update realm")
    print(f"[keycloak-sync] Updated realm \x27{realm}\x27: " + ", ".join(changes))
else:
    print(f"[keycloak-sync] Realm \x27{realm}\x27 already up to date.")

origins = cfg["origins"]
desired_redirects = [f"{o}/admin/callback" for o in origins]
desired_post_logout = "##".join(f"{o}/admin/login" for o in origins)
updated = 0
for cid in cfg["clientIds"]:
    q = urllib.parse.urlencode({"clientId": cid})
    clist = kc_ok(f"/clients?{q}", "GET", None, f"Failed to query client {cid}", list)
    match = next((c for c in clist if isinstance(c, dict) and c.get("clientId") == cid), None)
    if not match or not match.get("id"):
        print(f"[keycloak-sync] Client \x27{cid}\x27 not present in realm; skipping.")
        continue
    cpath = "/clients/" + qseg(match["id"])
    crep = kc_ok(cpath, "GET", None, f"Failed to fetch client {cid}", dict)
    crep.pop("secret", None)
    cur_redirects = crep.get("redirectUris") or []
    non_admin = [u for u in cur_redirects if isinstance(u, str) and not u.endswith("/admin/callback")]
    mcp_uris = [f"{o}/mcp/oauth/callback" for o in origins] if any(u.endswith("/mcp/oauth/callback") for u in non_admin) else []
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
    kc_ok(cpath, "PUT", crep, f"Failed to update client {cid}")
    print(f"[keycloak-sync] Reconciled client \x27{cid}\x27.")
    updated += 1

if updated == 0:
    raise RuntimeError("No target OIDC clients found in realm.")

if cfg.get("syncBrowserFlow") in (True, "auto"):
    st, ulist = kc("/clients?" + urllib.parse.urlencode({"clientId": "cyber-range"}))
    uclient = next((c for c in (ulist or []) if isinstance(c, dict) and c.get("clientId") == "cyber-range"), None) if 200 <= st < 300 else None
    if uclient and not uclient.get("publicClient") and not uclient.get("directAccessGrantsEnabled"):
        st, providers = kc("/authentication/authenticator-providers")
        has_provider = 200 <= st < 300 and isinstance(providers, list) and any(isinstance(p, dict) and p.get("id") == "platform-browser-login" for p in providers)
        if not has_provider:
            if cfg.get("syncBrowserFlow") is True:
                print("[keycloak-sync] WARN: platform-browser-login authenticator not loaded; skipping browser flow binding.", file=sys.stderr)
        else:
            flow_alias, provider_id, stock_id = "platform browser", "platform-browser-login", "auth-username-password-form"
            api_url = str(cfg.get("platformApiUrl") or "http://api:3001").rstrip("/")
            flows = kc_ok("/authentication/flows", "GET", None, "Failed to list authentication flows", list)
            target_flow = next((f for f in flows if isinstance(f, dict) and f.get("alias") == flow_alias), None)
            configured_browser = (uclient.get("authenticationFlowBindingOverrides") or {}).get("browser")
            if not target_flow:
                source_alias = next((f.get("alias") for f in flows if isinstance(f, dict) and f.get("id") == configured_browser), None) if configured_browser else realm_rep.get("browserFlow")
                if not source_alias:
                    raise RuntimeError("No source browser flow found to copy.")
                kc_ok("/authentication/flows/" + qseg(source_alias) + "/copy", "POST", {"newName": flow_alias}, "Failed to copy browser flow")
                _, flows = kc("/authentication/flows")
                target_flow = next((f for f in (flows or []) if isinstance(f, dict) and f.get("alias") == flow_alias), None)
                if not target_flow:
                    raise RuntimeError("Copied platform browser flow not found.")
            exec_path = "/authentication/flows/" + qseg(flow_alias) + "/executions"
            execs = kc_ok(exec_path, "GET", None, "Failed to list flow executions", list)
            orig = next((e for e in execs if isinstance(e, dict) and e.get("providerId") == stock_id), None)
            repl = next((e for e in execs if isinstance(e, dict) and e.get("providerId") == provider_id), None)
            if orig:
                parent = next((e for e in reversed(execs[:execs.index(orig)]) if isinstance(e, dict) and e.get("flowId") and e.get("level") == orig.get("level", 0) - 1), None)
                pflow = None
                if parent and parent.get("flowId"):
                    st, pf = kc("/authentication/flows/" + qseg(parent["flowId"]))
                    if 200 <= st < 300:
                        pflow = pf
                if not pflow or orig.get("requirement") != "REQUIRED":
                    raise RuntimeError("Expected REQUIRED username/password execution inside browser forms flow.")
                p_exec_path = "/authentication/flows/" + qseg(pflow["alias"]) + "/executions"
                if not repl:
                    kc_ok(p_exec_path + "/execution", "POST", {"provider": provider_id}, "Failed to add platform-browser-login execution")
                    _, execs = kc(exec_path)
                    repl = next((e for e in (execs or []) if isinstance(e, dict) and e.get("providerId") == provider_id), None)
                if not repl:
                    raise RuntimeError("Added platform-browser-login execution not found.")
                kc_ok(exec_path, "PUT", {**repl, "requirement": orig["requirement"]}, "Failed to update execution requirement")
                while True:
                    _, sibs_raw = kc(p_exec_path)
                    sibs = [e for e in (sibs_raw or []) if isinstance(e, dict) and e.get("level") == 0]
                    rpos = next((i for i, e in enumerate(sibs) if e.get("id") == repl["id"]), -1)
                    opos = next((i for i, e in enumerate(sibs) if e.get("id") == orig["id"]), -1)
                    if rpos <= opos + 1:
                        break
                    kc_ok("/authentication/executions/" + qseg(repl["id"]) + "/raise-priority", "POST", None, "Failed to raise execution priority")
                    _, next_raw = kc(p_exec_path)
                    next_sibs = [e for e in (next_raw or []) if isinstance(e, dict) and e.get("level") == 0]
                    if rpos < len(next_sibs) and next_sibs[rpos].get("id") == repl["id"]:
                        raise RuntimeError("Could not preserve execution position.")
                kc_ok("/authentication/executions/" + qseg(orig["id"]), "DELETE", None, "Failed to delete stock password execution")
            _, execs = kc(exec_path)
            upd = [e for e in (execs or []) if isinstance(e, dict) and e.get("providerId") == provider_id]
            if len(upd) != 1 or upd[0].get("requirement") != "REQUIRED":
                raise RuntimeError("platform-browser-login execution must be REQUIRED exactly once.")
            cfg_body = {"alias": "platform internal API", "config": {"platform-api-url": api_url}}
            if upd[0].get("authenticationConfig"):
                cfg_path = "/authentication/config/" + qseg(upd[0]["authenticationConfig"])
                st, cur_cfg = kc(cfg_path)
                cur_url = (cur_cfg.get("config") or {}).get("platform-api-url") if 200 <= st < 300 and isinstance(cur_cfg, dict) else None
                if cur_url != api_url:
                    kc_ok(cfg_path, "PUT", cfg_body, "Failed to update authenticator config")
            else:
                kc_ok("/authentication/executions/" + qseg(upd[0]["id"]) + "/config", "POST", cfg_body, "Failed to create authenticator config")
            if configured_browser != target_flow["id"]:
                uclient_path = "/clients/" + qseg(uclient["id"])
                urep = kc_ok(uclient_path, "GET", None, "Failed to reload cyber-range client", dict)
                urep.pop("secret", None)
                urep["authenticationFlowBindingOverrides"] = {**(urep.get("authenticationFlowBindingOverrides") or {}), "browser": target_flow["id"]}
                kc_ok(uclient_path, "PUT", urep, "Failed to bind platform browser flow")
'
  else
    log_err "Neither node nor python3 is available."
    exit 1
  fi
fi

log_info "Keycloak realm reconciliation complete."
