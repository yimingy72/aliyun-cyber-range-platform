#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# deploy-harbor-on-openstack.sh
#
# Idempotent deployment helper for Harbor v2.x on an OpenStack-side infra/gateway
# VM, pre-wired with OpenStack Swift storage backend (or local/Cinder filesystem),
# HTTPS TLS (internal CA or customer CA with proper DNS/IP SANs), default
# `cyber-range` project creation, optional platform robot account provisioning,
# and `/api/v2.0/health` verification.
#
# Security guarantees:
#   - Zero secrets in process argv (all secrets passed via env / 0600 files / stdin).
#   - Strict input validation against shell/YAML injection.
#   - Generated `harbor.yml` and TLS keys enforced at mode 0600.
# ==============================================================================

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
TEMPLATE_PATH="${SCRIPT_DIR}/harbor.yml.tmpl"
TLS_HELPER="${SCRIPT_DIR}/../generate-internal-tls.sh"

HARBOR_HOSTNAME=""
HARBOR_HTTP_PORT="80"
HARBOR_HTTPS_PORT="443"
HARBOR_VERSION="v2.11.1"
OFFLINE_INSTALLER=""
INSTALL_DIR="/opt/harbor"
DATA_VOLUME="/data/harbor"
TLS_DIR="/data/harbor/tls"
TLS_SAN=""
CUSTOM_CA_CERT=""
CUSTOM_SERVER_CERT=""
CUSTOM_SERVER_KEY=""
STORAGE_BACKEND="swift"
SWIFT_ENV_FILE=""
DEFAULT_PROJECT="cyber-range"
CREATE_ROBOT=1
ROBOT_NAME="cyber-range-platform"
ENV_SECRETS_FILE=""
WITH_TRIVY=0
DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} --hostname <fqdn-or-ip> [OPTIONS]

Deploy Harbor v2.x on an OpenStack-side infra/gateway VM backed by OpenStack Swift.

Required:
  --hostname <fqdn-or-ip>             Harbor public/intranet hostname or IP (e.g. harbor.school.edu.cn or 10.37.129.10)

Installer Source (choose offline tarball OR online version):
  --offline-installer <path.tgz>      Path to harbor-offline-installer-v2.x.y.tgz (air-gapped recommended)
  --harbor-version <v2.x.y>           Harbor release tag to download online (default: ${HARBOR_VERSION})

Paths & Ports:
  --install-dir <dir>                 Harbor installation directory (default: ${INSTALL_DIR})
  --data-volume <dir>                 Harbor persistent data volume (default: ${DATA_VOLUME})
  --http-port <port>                  Harbor HTTP port (default: ${HARBOR_HTTP_PORT})
  --https-port <port>                 Harbor HTTPS port (default: ${HARBOR_HTTPS_PORT})

TLS & Internal CA:
  --tls-dir <dir>                     Directory for Harbor TLS cert/key/ca.crt (default: ${TLS_DIR})
  --tls-san <san-list>                Extra TLS SANs (e.g. "DNS:harbor.internal,IP:10.37.129.10")
  --custom-ca-cert <path>             Optional custom CA cert PEM (trusted by Harbor for Swift HTTPS)
  --custom-server-cert <path>         Optional pre-issued Harbor TLS fullchain cert PEM
  --custom-server-key <path>          Optional pre-issued Harbor TLS private key PEM

Storage Backend:
  --storage <swift|filesystem>        Harbor image layer storage backend (default: ${STORAGE_BACKEND})
  --swift-env-file <path>             Mode-0600 env file containing SWIFT_AUTHURL, SWIFT_USERNAME,
                                      SWIFT_PASSWORD, SWIFT_TENANT/SWIFT_TENANTID, SWIFT_DOMAIN,
                                      SWIFT_REGION, SWIFT_CONTAINER, SWIFT_INSECURE_SKIP_VERIFY
  --secrets-file <path>               Optional mode-0600 env file for HARBOR_ADMIN_PASSWORD & HARBOR_DB_PASSWORD
                                      (auto-generated and persisted at <data-volume>/.harbor-secrets.env if omitted)

Bootstrap Options:
  --project <name>                    Default Harbor project name to create (default: ${DEFAULT_PROJECT})
  --robot-name <name>                 Platform robot account name to create under project (default: ${ROBOT_NAME})
  --no-robot                          Skip automatic project robot account creation
  --with-trivy                        Enable Harbor Trivy vulnerability scanner during install
  --dry-run                           Validate inputs and print deployment plan without mutating host
  -h, --help                          Show this help message
EOF
}

log_info() {
  printf '[harbor-deploy] %s\n' "$*"
}

log_warn() {
  printf '[harbor-deploy] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[harbor-deploy] ERROR: %s\n' "$*" >&2
}

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit 2
  fi
}

validate_safe_scalar() {
  local label="$1"
  local val="$2"
  if [[ -z "$val" ]]; then
    log_err "${label} must not be empty."
    exit 2
  fi
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* || "$val" == *$'\t'* || "$val" == *" "* ]]; then
    log_err "${label} must not contain whitespace or control characters."
    exit 2
  fi
  case "$val" in
    *';'*|*'|'*|*'&'*|*'$'*|*'`'*|*'<'*|*'>'*|*'"'*|*"'"*|*'\\'*)
      log_err "${label} contains forbidden shell/YAML metacharacters: ${val}"
      exit 2
      ;;
  esac
}

validate_port() {
  local label="$1"
  local port="$2"
  if ! [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
    log_err "${label} must be an integer between 1 and 65535 (got '${port}')."
    exit 2
  fi
}

rand_password() {
  local raw=""
  while [[ ${#raw} -lt 24 ]]; do
    raw="${raw}$(openssl rand -base64 36 | tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${raw:0:24}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hostname)
      require_opt_arg "$1" $#
      HARBOR_HOSTNAME="$2"
      shift 2
      ;;
    --http-port)
      require_opt_arg "$1" $#
      HARBOR_HTTP_PORT="$2"
      shift 2
      ;;
    --https-port)
      require_opt_arg "$1" $#
      HARBOR_HTTPS_PORT="$2"
      shift 2
      ;;
    --harbor-version)
      require_opt_arg "$1" $#
      HARBOR_VERSION="$2"
      shift 2
      ;;
    --offline-installer)
      require_opt_arg "$1" $#
      OFFLINE_INSTALLER="$2"
      shift 2
      ;;
    --install-dir)
      require_opt_arg "$1" $#
      INSTALL_DIR="$2"
      shift 2
      ;;
    --data-volume)
      require_opt_arg "$1" $#
      DATA_VOLUME="$2"
      shift 2
      ;;
    --tls-dir)
      require_opt_arg "$1" $#
      TLS_DIR="$2"
      shift 2
      ;;
    --tls-san)
      require_opt_arg "$1" $#
      TLS_SAN="$2"
      shift 2
      ;;
    --custom-ca-cert)
      require_opt_arg "$1" $#
      CUSTOM_CA_CERT="$2"
      shift 2
      ;;
    --custom-server-cert)
      require_opt_arg "$1" $#
      CUSTOM_SERVER_CERT="$2"
      shift 2
      ;;
    --custom-server-key)
      require_opt_arg "$1" $#
      CUSTOM_SERVER_KEY="$2"
      shift 2
      ;;
    --storage)
      require_opt_arg "$1" $#
      STORAGE_BACKEND="$2"
      shift 2
      ;;
    --swift-env-file)
      require_opt_arg "$1" $#
      SWIFT_ENV_FILE="$2"
      shift 2
      ;;
    --secrets-file)
      require_opt_arg "$1" $#
      ENV_SECRETS_FILE="$2"
      shift 2
      ;;
    --project)
      require_opt_arg "$1" $#
      DEFAULT_PROJECT="$2"
      shift 2
      ;;
    --robot-name)
      require_opt_arg "$1" $#
      ROBOT_NAME="$2"
      shift 2
      ;;
    --no-robot)
      CREATE_ROBOT=0
      shift
      ;;
    --with-trivy)
      WITH_TRIVY=1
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
      log_err "Unknown option: $1"
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -r "$TEMPLATE_PATH" ]]; then
  log_err "Harbor config template missing: ${TEMPLATE_PATH}"
  exit 1
fi

HARBOR_HOSTNAME="${HARBOR_HOSTNAME#https://}"
HARBOR_HOSTNAME="${HARBOR_HOSTNAME#http://}"
HARBOR_HOSTNAME="${HARBOR_HOSTNAME%/}"
validate_safe_scalar "--hostname" "$HARBOR_HOSTNAME"
if [[ "$HARBOR_HOSTNAME" == *"/"* || "$HARBOR_HOSTNAME" == *":"* ]]; then
  log_err "--hostname must be a bare FQDN or IPv4 without scheme, port, or path: ${HARBOR_HOSTNAME}"
  exit 2
fi

validate_port "--http-port" "$HARBOR_HTTP_PORT"
validate_port "--https-port" "$HARBOR_HTTPS_PORT"
validate_safe_scalar "--harbor-version" "$HARBOR_VERSION"
if ! [[ "$DEFAULT_PROJECT" =~ ^[a-z0-9][a-z0-9._-]{0,62}$ ]]; then
  log_err "--project must match ^[a-z0-9][a-z0-9._-]{0,62}$ (got '${DEFAULT_PROJECT}')."
  exit 2
fi
if ! [[ "$ROBOT_NAME" =~ ^[a-z0-9][a-z0-9._-]{0,62}$ ]]; then
  log_err "--robot-name must match ^[a-z0-9][a-z0-9._-]{0,62}$ (got '${ROBOT_NAME}')."
  exit 2
fi

case "$STORAGE_BACKEND" in
  swift|filesystem) ;;
  *)
    log_err "Invalid --storage '${STORAGE_BACKEND}'. Allowed: swift | filesystem"
    exit 2
    ;;
esac

if [[ -n "$TLS_SAN" ]]; then
  validate_safe_scalar "--tls-san" "$TLS_SAN"
fi

if [[ -n "$OFFLINE_INSTALLER" && ! -r "$OFFLINE_INSTALLER" ]]; then
  log_err "Offline Harbor installer tarball not readable: ${OFFLINE_INSTALLER}"
  exit 1
fi

if [[ -n "$CUSTOM_SERVER_CERT" || -n "$CUSTOM_SERVER_KEY" ]]; then
  if [[ ! -r "$CUSTOM_SERVER_CERT" || ! -r "$CUSTOM_SERVER_KEY" ]]; then
    log_err "Both --custom-server-cert and --custom-server-key must be readable files."
    exit 2
  fi
fi

if [[ -n "$CUSTOM_CA_CERT" && ! -r "$CUSTOM_CA_CERT" ]]; then
  log_err "--custom-ca-cert is not readable: ${CUSTOM_CA_CERT}"
  exit 2
fi

if [[ -n "$SWIFT_ENV_FILE" ]]; then
  if [[ ! -r "$SWIFT_ENV_FILE" || -L "$SWIFT_ENV_FILE" ]]; then
    log_err "--swift-env-file must be a readable regular file: ${SWIFT_ENV_FILE}"
    exit 2
  fi
  set -a
  # shellcheck disable=SC1090
  source "$SWIFT_ENV_FILE"
  set +a
fi

if [[ -n "$ENV_SECRETS_FILE" ]]; then
  if [[ ! -r "$ENV_SECRETS_FILE" || -L "$ENV_SECRETS_FILE" ]]; then
    log_err "--secrets-file must be a readable regular file: ${ENV_SECRETS_FILE}"
    exit 2
  fi
  set -a
  # shellcheck disable=SC1090
  source "$ENV_SECRETS_FILE"
  set +a
fi

if [[ "$HARBOR_HTTPS_PORT" == "443" ]]; then
  HARBOR_EXTERNAL_URL="https://${HARBOR_HOSTNAME}"
  HARBOR_PULL_HOST="${HARBOR_HOSTNAME}"
else
  HARBOR_EXTERNAL_URL="https://${HARBOR_HOSTNAME}:${HARBOR_HTTPS_PORT}"
  HARBOR_PULL_HOST="${HARBOR_HOSTNAME}:${HARBOR_HTTPS_PORT}"
fi

if [[ "$STORAGE_BACKEND" == "swift" ]]; then
  for req_swift in SWIFT_AUTHURL SWIFT_USERNAME SWIFT_PASSWORD; do
    if [[ -z "${!req_swift:-}" ]]; then
      if [[ "$DRY_RUN" -eq 1 ]]; then
        log_warn "[dry-run] ${req_swift} is not set (required for real --storage swift deployment)."
      else
        log_err "Missing required OpenStack Swift variable '${req_swift}' (set via env or --swift-env-file)."
        exit 2
      fi
    fi
  done
  SWIFT_DOMAIN="${SWIFT_DOMAIN:-Default}"
  SWIFT_REGION="${SWIFT_REGION:-RegionOne}"
  SWIFT_CONTAINER="${SWIFT_CONTAINER:-cyber-range-harbor}"
  SWIFT_AUTHVERSION="${SWIFT_AUTHVERSION:-3}"
  SWIFT_INSECURE_SKIP_VERIFY="${SWIFT_INSECURE_SKIP_VERIFY:-false}"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Harbor deployment plan:"
  log_info "  - Hostname / URL:     ${HARBOR_HOSTNAME} (${HARBOR_EXTERNAL_URL})"
  log_info "  - Pull host:          ${HARBOR_PULL_HOST}"
  log_info "  - Ports (HTTP/HTTPS): ${HARBOR_HTTP_PORT} / ${HARBOR_HTTPS_PORT}"
  log_info "  - Storage backend:    ${STORAGE_BACKEND}"
  if [[ "$STORAGE_BACKEND" == "swift" ]]; then
    log_info "  - Swift container:    ${SWIFT_CONTAINER:-cyber-range-harbor} (region=${SWIFT_REGION:-RegionOne}, redirect.disable=true)"
  fi
  if [[ -n "$OFFLINE_INSTALLER" ]]; then
    log_info "  - Installer source:   offline tarball (${OFFLINE_INSTALLER})"
  else
    log_info "  - Installer source:   online release (${HARBOR_VERSION})"
  fi
  log_info "  - Install / Data dir: ${INSTALL_DIR} / ${DATA_VOLUME}"
  log_info "  - TLS dir:            ${TLS_DIR}"
  log_info "  - Default project:    ${DEFAULT_PROJECT}"
  log_info "  - Robot account:      $([[ "$CREATE_ROBOT" -eq 1 ]] && printf '%s' "robot\$${DEFAULT_PROJECT}+${ROBOT_NAME}" || printf 'disabled')"
  exit 0
fi

for cmd in docker openssl python3 curl tar; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_err "Required command '${cmd}' is not installed on this host."
    exit 1
  fi
done

mkdir -p "$INSTALL_DIR" "$DATA_VOLUME" "$TLS_DIR"

# 1. Persist or load Harbor admin/DB secrets (mode 0600, idempotent across re-runs)
# Load persisted secrets first, then re-apply explicit --secrets-file so caller-supplied secrets always win.
PERSISTED_SECRETS_FILE="${DATA_VOLUME%/}/.harbor-secrets.env"
if [[ -L "$PERSISTED_SECRETS_FILE" ]]; then
  log_err "Refusing to read or write symlinked secrets file: ${PERSISTED_SECRETS_FILE}"
  exit 2
fi
if [[ -f "$PERSISTED_SECRETS_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$PERSISTED_SECRETS_FILE"
  set +a
fi
if [[ -n "$ENV_SECRETS_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_SECRETS_FILE"
  set +a
fi
HARBOR_ADMIN_PASSWORD="${HARBOR_ADMIN_PASSWORD:-$(rand_password)}"
HARBOR_DB_PASSWORD="${HARBOR_DB_PASSWORD:-$(rand_password)}"
(
  umask 077
  {
    printf 'HARBOR_ADMIN_PASSWORD=%q\n' "$HARBOR_ADMIN_PASSWORD"
    printf 'HARBOR_DB_PASSWORD=%q\n' "$HARBOR_DB_PASSWORD"
  } > "${PERSISTED_SECRETS_FILE}.tmp.$$"
  chmod 0600 "${PERSISTED_SECRETS_FILE}.tmp.$$"
  mv "${PERSISTED_SECRETS_FILE}.tmp.$$" "$PERSISTED_SECRETS_FILE"
)

# 2. Prepare TLS certificates (custom import OR idempotent internal CA with DNS/IP SANs)
TLS_CERT_FILE="${TLS_DIR%/}/fullchain.pem"
TLS_KEY_FILE="${TLS_DIR%/}/server.key"
TLS_CA_FILE="${TLS_DIR%/}/ca.crt"

if [[ -n "$CUSTOM_SERVER_CERT" && -n "$CUSTOM_SERVER_KEY" ]]; then
  install -m 0644 "$CUSTOM_SERVER_CERT" "$TLS_CERT_FILE"
  install -m 0600 "$CUSTOM_SERVER_KEY" "$TLS_KEY_FILE"
  if [[ -n "$CUSTOM_CA_CERT" ]]; then
    install -m 0644 "$CUSTOM_CA_CERT" "$TLS_CA_FILE"
  fi
  log_info "Imported custom TLS certificate and private key into ${TLS_DIR}."
elif [[ -f "$TLS_CERT_FILE" && -f "$TLS_KEY_FILE" ]]; then
  log_info "Reusing existing TLS certificates in ${TLS_DIR} (idempotent)."
elif [[ -x "$TLS_HELPER" ]]; then
  COMBINED_SAN="$HARBOR_HOSTNAME"
  if [[ -n "$TLS_SAN" ]]; then
    COMBINED_SAN="${COMBINED_SAN},${TLS_SAN}"
  fi
  "$TLS_HELPER" --output-dir "$TLS_DIR" --host "$HARBOR_HOSTNAME" --san "$COMBINED_SAN"
else
  log_info "Generating internal CA and leaf TLS certificate for ${HARBOR_HOSTNAME}..."
  (
    umask 077
    SAN_ENTRIES=()
    if [[ "$HARBOR_HOSTNAME" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      SAN_ENTRIES+=("IP:${HARBOR_HOSTNAME}")
    else
      SAN_ENTRIES+=("DNS:${HARBOR_HOSTNAME}")
    fi
    if [[ -n "$TLS_SAN" ]]; then
      IFS=',' read -r -a EXTRA_SANS <<< "$TLS_SAN"
      for item in "${EXTRA_SANS[@]}"; do
        [[ -n "$item" ]] && SAN_ENTRIES+=("$item")
      done
    fi
    SAN_JOINED=$(IFS=,; printf '%s' "${SAN_ENTRIES[*]}")
    if [[ ! -f "${TLS_DIR%/}/ca.key" || ! -f "$TLS_CA_FILE" ]]; then
      openssl genrsa -out "${TLS_DIR%/}/ca.key" 4096 2>/dev/null
      openssl req -x509 -new -nodes -key "${TLS_DIR%/}/ca.key" -sha256 -days 3650 \
        -subj "/CN=Cyber-Range-Harbor-Internal-CA" -out "$TLS_CA_FILE"
    fi
    openssl genrsa -out "$TLS_KEY_FILE" 2048 2>/dev/null
    openssl req -new -key "$TLS_KEY_FILE" -subj "/CN=${HARBOR_HOSTNAME}" -out "${TLS_DIR%/}/server.csr"
    cat > "${TLS_DIR%/}/ext.cnf" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=${SAN_JOINED}
EOF
    openssl x509 -req -in "${TLS_DIR%/}/server.csr" -CA "$TLS_CA_FILE" -CAkey "${TLS_DIR%/}/ca.key" \
      -CAcreateserial -out "${TLS_DIR%/}/server.crt" -days 825 -sha256 -extfile "${TLS_DIR%/}/ext.cnf" 2>/dev/null
    cat "${TLS_DIR%/}/server.crt" "$TLS_CA_FILE" > "$TLS_CERT_FILE"
    chmod 0644 "$TLS_CA_FILE" "${TLS_DIR%/}/server.crt" "$TLS_CERT_FILE"
    chmod 0600 "${TLS_DIR%/}/ca.key" "$TLS_KEY_FILE"
    rm -f "${TLS_DIR%/}/server.csr" "${TLS_DIR%/}/ext.cnf"
  )
fi

# 3. Extract Harbor installer (offline tarball or online download)
HARBOR_SRC_DIR="${INSTALL_DIR%/}/harbor"
if [[ ! -x "${HARBOR_SRC_DIR}/install.sh" ]]; then
  TMP_DL=$(mktemp -d "${TMPDIR:-/tmp}/harbor-dl.XXXXXX")
  trap 'rm -rf "$TMP_DL"' EXIT HUP INT TERM
  TARBALL_PATH="$OFFLINE_INSTALLER"
  if [[ -z "$TARBALL_PATH" ]]; then
    TARBALL_NAME="harbor-offline-installer-${HARBOR_VERSION}.tgz"
    DOWNLOAD_URL="https://github.com/goharbor/harbor/releases/download/${HARBOR_VERSION}/${TARBALL_NAME}"
    TARBALL_PATH="${TMP_DL}/${TARBALL_NAME}"
    log_info "Downloading Harbor ${HARBOR_VERSION} installer from ${DOWNLOAD_URL}..."
    curl --fail --location --silent --show-error --retry 3 "$DOWNLOAD_URL" -o "$TARBALL_PATH"
  fi
  log_info "Extracting Harbor installer to ${INSTALL_DIR}..."
  tar -xzf "$TARBALL_PATH" -C "$INSTALL_DIR"
fi

if [[ ! -x "${HARBOR_SRC_DIR}/install.sh" ]]; then
  log_err "Harbor install.sh not found under ${HARBOR_SRC_DIR} after extraction."
  exit 1
fi

# 4. Render harbor.yml safely via Python (zero secrets in argv, mode 0600)
HARBOR_YML_PATH="${HARBOR_SRC_DIR}/harbor.yml"
OFFLINE_BOOL="false"
[[ -n "$OFFLINE_INSTALLER" ]] && OFFLINE_BOOL="true"

CA_BUNDLE_PATH=""
if [[ -n "$CUSTOM_CA_CERT" ]]; then
  CA_BUNDLE_PATH="$CUSTOM_CA_CERT"
elif [[ -f "$TLS_CA_FILE" ]]; then
  CA_BUNDLE_PATH="$TLS_CA_FILE"
fi

log_info "Rendering ${HARBOR_YML_PATH} (storage=${STORAGE_BACKEND}, mode 0600)..."
(
  umask 077
  export TEMPLATE_PATH HARBOR_YML_PATH HARBOR_HOSTNAME HARBOR_HTTP_PORT HARBOR_HTTPS_PORT
  export HARBOR_EXTERNAL_URL TLS_CERT_FILE TLS_KEY_FILE HARBOR_ADMIN_PASSWORD HARBOR_DB_PASSWORD
  export DATA_VOLUME CA_BUNDLE_PATH STORAGE_BACKEND OFFLINE_BOOL
  export SWIFT_AUTHURL="${SWIFT_AUTHURL:-}"
  export SWIFT_USERNAME="${SWIFT_USERNAME:-}"
  export SWIFT_PASSWORD="${SWIFT_PASSWORD:-}"
  export SWIFT_TENANT="${SWIFT_TENANT:-}"
  export SWIFT_TENANTID="${SWIFT_TENANTID:-}"
  export SWIFT_DOMAIN="${SWIFT_DOMAIN:-Default}"
  export SWIFT_REGION="${SWIFT_REGION:-RegionOne}"
  export SWIFT_CONTAINER="${SWIFT_CONTAINER:-cyber-range-harbor}"
  export SWIFT_AUTHVERSION="${SWIFT_AUTHVERSION:-3}"
  export SWIFT_INSECURE_SKIP_VERIFY="${SWIFT_INSECURE_SKIP_VERIFY:-false}"

  python3 - <<'PY'
import json
import os

def yq(val: str) -> str:
    return json.dumps(val, ensure_ascii=False)

with open(os.environ["TEMPLATE_PATH"], "r", encoding="utf-8") as fh:
    tmpl = fh.read()

ca_bundle = os.environ.get("CA_BUNDLE_PATH", "").strip()

storage = os.environ["STORAGE_BACKEND"]
if storage == "swift":
    swift_lines = [
        "storage_service:",
        "  ca_bundle: " + yq(ca_bundle) if ca_bundle else "  # ca_bundle: /path/to/swift-ca.crt",
        "  swift:",
        f"    authurl: {yq(os.environ['SWIFT_AUTHURL'])}",
        f"    username: {yq(os.environ['SWIFT_USERNAME'])}",
        f"    password: {yq(os.environ['SWIFT_PASSWORD'])}",
        f"    container: {yq(os.environ['SWIFT_CONTAINER'])}",
        f"    region: {yq(os.environ['SWIFT_REGION'])}",
        f"    domain: {yq(os.environ['SWIFT_DOMAIN'])}",
        f"    authversion: {int(os.environ.get('SWIFT_AUTHVERSION', '3'))}",
        f"    insecureskipverify: {'true' if os.environ.get('SWIFT_INSECURE_SKIP_VERIFY', 'false').lower() == 'true' else 'false'}",
    ]
    if os.environ.get("SWIFT_TENANT"):
        swift_lines.append(f"    tenant: {yq(os.environ['SWIFT_TENANT'])}")
    if os.environ.get("SWIFT_TENANTID"):
        swift_lines.append(f"    tenantid: {yq(os.environ['SWIFT_TENANTID'])}")
    swift_lines.extend([
        "  redirect:",
        "    disable: true",
    ])
    storage_block = "\n".join(swift_lines)
else:
    storage_block = "\n".join([
        "storage_service:",
        "  filesystem:",
        "    maxthreads: 100",
    ])

replacements = {
    "__HARBOR_HOSTNAME__": yq(os.environ["HARBOR_HOSTNAME"]),
    "__HARBOR_HTTP_PORT__": os.environ["HARBOR_HTTP_PORT"],
    "__HARBOR_HTTPS_PORT__": os.environ["HARBOR_HTTPS_PORT"],
    "__HARBOR_TLS_CERT__": yq(os.environ["TLS_CERT_FILE"]),
    "__HARBOR_TLS_KEY__": yq(os.environ["TLS_KEY_FILE"]),
    "__HARBOR_EXTERNAL_URL__": yq(os.environ["HARBOR_EXTERNAL_URL"]),
    "__HARBOR_ADMIN_PASSWORD__": yq(os.environ["HARBOR_ADMIN_PASSWORD"]),
    "__HARBOR_DB_PASSWORD__": yq(os.environ["HARBOR_DB_PASSWORD"]),
    "__HARBOR_DATA_VOLUME__": yq(os.environ["DATA_VOLUME"]),
    "__HARBOR_STORAGE_SERVICE_BLOCK__": storage_block,
    "__HARBOR_OFFLINE_BOOL__": os.environ["OFFLINE_BOOL"],
}

rendered = tmpl
for k, v in replacements.items():
    rendered = rendered.replace(k, v)

out_path = os.environ["HARBOR_YML_PATH"]
tmp_path = f"{out_path}.tmp.{os.getpid()}"
with open(tmp_path, "w", encoding="utf-8") as out:
    out.write(rendered)
os.chmod(tmp_path, 0o600)
os.replace(tmp_path, out_path)
PY
)

# 5. Run Harbor installer
INSTALL_FLAGS=()
if [[ "$WITH_TRIVY" -eq 1 ]]; then
  INSTALL_FLAGS+=(--with-trivy)
fi
log_info "Running Harbor install.sh in ${HARBOR_SRC_DIR}..."
(
  cd "$HARBOR_SRC_DIR"
  ./install.sh "${INSTALL_FLAGS[@]}"
)

# 6. Wait for Harbor /api/v2.0/health and bootstrap default project + robot account (zero argv secrets)
log_info "Waiting for Harbor health endpoint (${HARBOR_EXTERNAL_URL}/api/v2.0/health)..."
export HARBOR_EXTERNAL_URL HARBOR_ADMIN_PASSWORD DEFAULT_PROJECT CREATE_ROBOT ROBOT_NAME
export HARBOR_CA_FILE="${TLS_CA_FILE}"
export ROBOT_CRED_FILE="${DATA_VOLUME%/}/.harbor-platform-robot.json"

python3 - <<'PY'
import base64
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

base_url = os.environ["HARBOR_EXTERNAL_URL"].rstrip("/")
admin_pass = os.environ["HARBOR_ADMIN_PASSWORD"]
project_name = os.environ["DEFAULT_PROJECT"]
create_robot = os.environ.get("CREATE_ROBOT", "1") == "1"
robot_name = os.environ["ROBOT_NAME"]
ca_file = os.environ.get("HARBOR_CA_FILE", "")
robot_cred_file = os.environ["ROBOT_CRED_FILE"]

ctx = ssl.create_default_context(cafile=ca_file) if ca_file and os.path.isfile(ca_file) else ssl.create_default_context()
auth_header = "Basic " + base64.b64encode(f"admin:{admin_pass}".encode("utf-8")).decode("ascii")

def request_json(method: str, path: str, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": auth_header, "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=15) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw.strip() else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        return exc.code, raw

healthy = False
for attempt in range(1, 61):
    try:
        status, payload = request_json("GET", "/api/v2.0/health")
        if status == 200 and isinstance(payload, dict) and payload.get("status") == "healthy":
            healthy = True
            break
    except Exception:
        pass
    time.sleep(2)

if not healthy:
    print("[harbor-deploy] ERROR: Harbor did not report healthy at /api/v2.0/health within 120s.", file=sys.stderr)
    sys.exit(1)

print(f"[harbor-deploy] Harbor health check PASSED ({base_url}/api/v2.0/health).")

# Ensure default project exists (idempotent)
proj_status, _ = request_json("GET", f"/api/v2.0/projects/{urllib.parse.quote(project_name, safe='')}")
if proj_status == 404:
    c_status, c_body = request_json(
        "POST",
        "/api/v2.0/projects",
        {"project_name": project_name, "metadata": {"public": "false"}},
    )
    if c_status not in (200, 201, 409):
        print(f"[harbor-deploy] ERROR: Failed to create project '{project_name}' (HTTP {c_status}): {c_body}", file=sys.stderr)
        sys.exit(1)
    print(f"[harbor-deploy] Created Harbor project '{project_name}'.")
elif proj_status == 200:
    print(f"[harbor-deploy] Harbor project '{project_name}' already exists (idempotent).")
else:
    print(f"[harbor-deploy] ERROR: Unexpected status checking project '{project_name}' (HTTP {proj_status}).", file=sys.stderr)
    sys.exit(1)

# Optionally create project-scoped robot account if not already created
if create_robot and not os.path.exists(robot_cred_file):
    r_status, r_body = request_json(
        "POST",
        "/api/v2.0/robots",
        {
            "name": robot_name,
            "description": "Cyber Range Platform OpenStack workspace robot",
            "duration": -1,
            "level": "project",
            "permissions": [
                {
                    "kind": "project",
                    "namespace": project_name,
                    "access": [
                        {"resource": "repository", "action": "pull"},
                        {"resource": "repository", "action": "push"},
                        {"resource": "repository", "action": "list"},
                        {"resource": "artifact", "action": "read"},
                        {"resource": "artifact", "action": "list"},
                        {"resource": "artifact", "action": "delete"},
                        {"resource": "tag", "action": "list"},
                        {"resource": "tag", "action": "delete"},
                    ],
                }
            ],
        },
    )
    if r_status in (200, 201) and isinstance(r_body, dict) and r_body.get("name") and r_body.get("secret"):
        tmp_robot = f"{robot_cred_file}.tmp.{os.getpid()}"
        with open(tmp_robot, "w", encoding="utf-8") as rf:
            json.dump({"name": r_body["name"], "secret": r_body["secret"], "project": project_name}, rf, indent=2)
        os.chmod(tmp_robot, 0o600)
        os.replace(tmp_robot, robot_cred_file)
        print(f"[harbor-deploy] Created Harbor robot account '{r_body['name']}' (credentials saved mode 0600 to {robot_cred_file}).")
    elif r_status == 409:
        print(f"[harbor-deploy] Harbor robot account '{robot_name}' already exists.")
    else:
        print(f"[harbor-deploy] WARN: Could not auto-create robot account (HTTP {r_status}); you can create one in Harbor Web UI.", file=sys.stderr)
PY

log_info "Harbor deployment complete! Configure these values in Platform -> 基础配置 -> OpenStack 云账号 -> 容器镜像仓库:"
log_info "  - 仓库类型:     Harbor"
log_info "  - 仓库地址:     ${HARBOR_EXTERNAL_URL}"
log_info "  - 宿主机拉取地址: ${HARBOR_PULL_HOST} (留空自动提取)"
log_info "  - 默认项目名:   ${DEFAULT_PROJECT}"
log_info "  - 凭据保存位置: ${PERSISTED_SECRETS_FILE} (admin) / ${DATA_VOLUME%/}/.harbor-platform-robot.json (robot, mode 0600)"
if [[ -f "$TLS_CA_FILE" ]]; then
  log_info "  - CA 证书 PEM:  ${TLS_CA_FILE} (粘贴至平台「仓库 CA 证书 PEM」字段，容器宿主机将自动信任)"
fi
