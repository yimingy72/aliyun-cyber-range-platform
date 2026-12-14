#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# install-offline-bundle.sh
#
# One-click air-gapped installer for the Cyber Range Platform on an OpenStack
# intranet host.
#
# Responsibilities:
#   1. Verify SHA256SUMS integrity of the offline delivery bundle (anti-tamper).
#   2. Load all platform service Docker images offline (`docker load`).
#   3. Deploy OpenTofu OpenStack Provider Mirror to ${CYBER_RANGE_DATA_DIR}/provider-mirror.
#   4. Generate high-entropy .env interactively or non-interactively (no weak passwords).
#   5. Configure internal-ca / custom-ca / http-lab TLS, Caddyfile, and Keycloak hostname.
#   6. Start platform containers (`docker-compose.yml` + `docker-compose.images.yml`
#      + `docker-compose.openstack.yml`), wait for health checks, and idempotently
#      push seed challenge images to the built-in private Registry.
# ==============================================================================

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

BUNDLE_DIR=""
BUNDLE_ARCHIVE=""
PUBLIC_HOST=""
KEYCLOAK_HOSTNAME_ARG=""
DATA_DIR="${CYBER_RANGE_DATA_DIR:-/data/cyber-range}"
DEPLOY_DIR=""
TLS_MODE="internal-ca"
TLS_SAN=""
CUSTOM_CA_CERT=""
CUSTOM_CA_KEY=""
CUSTOM_SERVER_CERT=""
CUSTOM_SERVER_KEY=""
OPENSTACK_NOVNC_UPSTREAM=""
SWIFT_ENABLED="false"
PRIVATE_REGISTRY=""
NON_INTERACTIVE=0
SKIP_DOCKER_LOAD=0
SKIP_SEED_PUSH=0
SKIP_START=0
FORCE_ENV=0
VERIFY_ONLY=0
DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} [OPTIONS]

Install the Cyber Range Platform from an offline OpenStack delivery bundle.

Bundle Source:
  --bundle-dir <dir>                  Path to extracted offline bundle directory
                                      (auto-detected if run from <bundle>/scripts/)
  --bundle-archive <tar.gz>           Path to offline bundle .tar.gz (extracted & verified)

Configuration (interactive if omitted unless --non-interactive is set):
  --public-host <host-or-ip>          Platform access hostname or IP (e.g. range.internal or 10.37.129.105)
  --keycloak-hostname <url-or-host>   Keycloak external URL/hostname (default: <scheme>://<public-host>)
  --data-dir <dir>                    Persistent host data directory (default: ${DATA_DIR})
  --deploy-dir <dir>                  Directory containing docker-compose.yml, docker-compose.images.yml,
                                      and docker-compose.openstack.yml (default: <repo>/deploy/current-system)
  --tls-mode <mode>                   TLS mode: internal-ca | custom-ca | http-lab (default: ${TLS_MODE})
  --tls-san <san-list>                Extra TLS SANs (e.g. "DNS:range.internal,IP:10.37.129.105")
  --custom-ca-cert <path>             Customer internal CA cert (for --tls-mode custom-ca)
  --custom-ca-key <path>              Customer internal CA key (for --tls-mode custom-ca signing)
  --custom-server-cert <path>         Pre-issued server cert (for --tls-mode custom-ca import)
  --custom-server-key <path>          Pre-issued server key (for --tls-mode custom-ca import)
  --openstack-novnc-upstream <url>    OpenStack noVNC proxy upstream URL (e.g. http://10.37.129.20:6080)
  --swift-enabled <true|false>        Enable OpenStack Swift storage mode (default: ${SWIFT_ENABLED})
  --private-registry <host:port>      Built-in private registry push target (default: 127.0.0.1:5000)

Execution Controls:
  --non-interactive                   Fail instead of prompting for missing values
  --skip-docker-load                  Skip 'docker load' (useful on idempotent re-runs)
  --skip-seed-push                    Skip pushing seed challenge images to private registry
  --skip-start                        Prepare mirror, TLS, Caddyfile, and .env without starting Compose
  --force-env                         Regenerate .env even if it already exists (backs up existing file)
  --verify-only                       Only verify SHA256SUMS integrity and exit
  --dry-run                           Verify SHA256SUMS and print planned steps without mutating system
  -h, --help                          Show this help message

Example (Non-Interactive Production Install):
  ${SCRIPT_NAME} \\
    --bundle-dir /opt/bundles/cyber-range-openstack-offline-v2.5.0-2026-12-14 \\
    --deploy-dir /opt/cyber-range/deploy/current-system \\
    --public-host range.internal \\
    --tls-mode internal-ca \\
    --tls-san "DNS:range.internal,IP:10.37.129.105" \\
    --openstack-novnc-upstream http://10.37.129.20:6080 \\
    --swift-enabled false \\
    --non-interactive
EOF
}

log_info() {
  printf '[install] %s\n' "$*"
}

log_warn() {
  printf '[install] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[install] ERROR: %s\n' "$*" >&2
}

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  else
    log_err "Neither sha256sum nor shasum is installed."
    exit 1
  fi
}

rand_hex_32() {
  openssl rand -hex 32
}

rand_password() {
  # 24 alphanumeric chars (>= 142 bits entropy), shell/URL/Postgres safe without special-char escaping pitfalls
  local raw=""
  while [[ ${#raw} -lt 24 ]]; do
    raw="${raw}$(openssl rand -base64 36 | tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${raw:0:24}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-dir)
      BUNDLE_DIR="${2:-}"
      shift 2
      ;;
    --bundle-archive)
      BUNDLE_ARCHIVE="${2:-}"
      shift 2
      ;;
    --public-host)
      PUBLIC_HOST="${2:-}"
      shift 2
      ;;
    --keycloak-hostname)
      KEYCLOAK_HOSTNAME_ARG="${2:-}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --deploy-dir)
      DEPLOY_DIR="${2:-}"
      shift 2
      ;;
    --tls-mode)
      TLS_MODE="${2:-}"
      shift 2
      ;;
    --tls-san)
      TLS_SAN="${2:-}"
      shift 2
      ;;
    --custom-ca-cert)
      CUSTOM_CA_CERT="${2:-}"
      shift 2
      ;;
    --custom-ca-key)
      CUSTOM_CA_KEY="${2:-}"
      shift 2
      ;;
    --custom-server-cert)
      CUSTOM_SERVER_CERT="${2:-}"
      shift 2
      ;;
    --custom-server-key)
      CUSTOM_SERVER_KEY="${2:-}"
      shift 2
      ;;
    --openstack-novnc-upstream)
      OPENSTACK_NOVNC_UPSTREAM="${2:-}"
      shift 2
      ;;
    --swift-enabled)
      SWIFT_ENABLED="${2:-}"
      shift 2
      ;;
    --private-registry)
      PRIVATE_REGISTRY="${2:-}"
      shift 2
      ;;
    --non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --skip-docker-load)
      SKIP_DOCKER_LOAD=1
      shift
      ;;
    --skip-seed-push)
      SKIP_SEED_PUSH=1
      shift
      ;;
    --skip-start)
      SKIP_START=1
      shift
      ;;
    --force-env)
      FORCE_ENV=1
      shift
      ;;
    --verify-only)
      VERIFY_ONLY=1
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

TMP_EXTRACT_DIR=""
cleanup() {
  if [[ -n "$TMP_EXTRACT_DIR" && -d "$TMP_EXTRACT_DIR" ]]; then
    rm -rf "$TMP_EXTRACT_DIR"
  fi
}
trap cleanup EXIT HUP INT TERM

# Resolve bundle directory (from archive, explicit flag, or parent of script)
if [[ -n "$BUNDLE_ARCHIVE" ]]; then
  if [[ ! -r "$BUNDLE_ARCHIVE" ]]; then
    log_err "Bundle archive not readable: ${BUNDLE_ARCHIVE}"
    exit 1
  fi
  if [[ -r "${BUNDLE_ARCHIVE}.sha256" ]]; then
    expected_arc_sha=$(awk '{print $1}' "${BUNDLE_ARCHIVE}.sha256")
    actual_arc_sha=$(sha256_file "$BUNDLE_ARCHIVE")
    if [[ "$expected_arc_sha" != "$actual_arc_sha" ]]; then
      log_err "Archive SHA-256 mismatch! Expected ${expected_arc_sha}, got ${actual_arc_sha}."
      exit 1
    fi
    log_info "Verified archive checksum: ${BUNDLE_ARCHIVE}"
  fi
  TMP_EXTRACT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-bundle-extract.XXXXXX")
  tar -xzf "$BUNDLE_ARCHIVE" -C "$TMP_EXTRACT_DIR"
  BUNDLE_DIR=$(find "$TMP_EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  if [[ -z "$BUNDLE_DIR" ]]; then
    log_err "Could not find extracted bundle root inside ${BUNDLE_ARCHIVE}"
    exit 1
  fi
elif [[ -z "$BUNDLE_DIR" ]]; then
  candidate_parent=$(CDPATH='' cd -- "${SCRIPT_DIR}/.." && pwd)
  if [[ -f "${candidate_parent}/SHA256SUMS" ]]; then
    BUNDLE_DIR="$candidate_parent"
  else
    log_err "Specify --bundle-dir <dir> or --bundle-archive <tar.gz>."
    exit 2
  fi
fi

if [[ ! -d "$BUNDLE_DIR" ]]; then
  log_err "Bundle directory does not exist: ${BUNDLE_DIR}"
  exit 1
fi

# 1. Verify SHA256SUMS integrity (strict anti-tamper check even in --dry-run!)
verify_bundle_checksums() {
  local dir="$1"
  local sums_file="${dir}/SHA256SUMS"
  if [[ ! -r "$sums_file" ]]; then
    log_err "Missing SHA256SUMS integrity manifest in bundle: ${sums_file}"
    exit 1
  fi
  log_info "Verifying bundle integrity via ${sums_file}..."
  local checked=0
  local failed=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" ]] || continue
    local expected rel actual fullpath
    expected=$(printf '%s' "$line" | awk '{print $1}')
    rel=$(printf '%s' "$line" | sed -E 's/^[0-9a-fA-F]{64}[[:space:]]+\*?//')
    if [[ -z "$expected" || -z "$rel" ]]; then
      log_err "Malformed SHA256SUMS entry: ${line}"
      failed=$((failed + 1))
      continue
    fi
    case "$rel" in
      /*|*..*)
        log_err "Unsafe path in SHA256SUMS: ${rel}"
        failed=$((failed + 1))
        continue
        ;;
    esac
    fullpath="${dir}/${rel}"
    if [[ ! -f "$fullpath" ]]; then
      log_err "Missing file listed in SHA256SUMS: ${rel}"
      failed=$((failed + 1))
      continue
    fi
    actual=$(sha256_file "$fullpath")
    if [[ "$actual" != "$expected" ]]; then
      log_err "Checksum mismatch (file tampered or corrupted): ${rel} (expected ${expected}, got ${actual})"
      failed=$((failed + 1))
      continue
    fi
    checked=$((checked + 1))
  done < "$sums_file"

  if [[ "$failed" -gt 0 || "$checked" -eq 0 ]]; then
    log_err "Bundle integrity verification FAILED (${failed} error(s), ${checked} valid file(s)). Refusing to install."
    exit 1
  fi
  log_info "Bundle integrity verified: ${checked} file(s) matched SHA256SUMS."
}

verify_bundle_checksums "$BUNDLE_DIR"

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
  exit 0
fi

# Validate TLS mode & boolean options
case "$TLS_MODE" in
  internal-ca|custom-ca|http-lab) ;;
  *)
    log_err "Invalid --tls-mode '${TLS_MODE}'. Allowed values: internal-ca | custom-ca | http-lab"
    exit 2
    ;;
esac

SWIFT_ENABLED=$(printf '%s' "$SWIFT_ENABLED" | tr '[:upper:]' '[:lower:]')
case "$SWIFT_ENABLED" in
  true|false) ;;
  *)
    log_err "Invalid --swift-enabled '${SWIFT_ENABLED}'. Allowed values: true | false"
    exit 2
    ;;
esac

if [[ -n "$OPENSTACK_NOVNC_UPSTREAM" ]]; then
  case "$OPENSTACK_NOVNC_UPSTREAM" in
    http://*|https://*) ;;
    *)
      log_err "--openstack-novnc-upstream must start with http:// or https://, got: ${OPENSTACK_NOVNC_UPSTREAM}"
      exit 2
      ;;
  esac
fi

if [[ "$TLS_MODE" == "custom-ca" ]]; then
  if [[ -z "$CUSTOM_SERVER_CERT" && -z "$CUSTOM_CA_CERT" ]]; then
    log_err "--tls-mode custom-ca requires either (--custom-ca-cert + --custom-ca-key) or (--custom-server-cert + --custom-server-key)."
    exit 2
  fi
fi

# Resolve deploy directory (defaults to repo's deploy/current-system if run from repo checkout)
if [[ -z "$DEPLOY_DIR" ]]; then
  if [[ -d "${SCRIPT_DIR}/../../deploy/current-system" ]]; then
    DEPLOY_DIR=$(CDPATH='' cd -- "${SCRIPT_DIR}/../../deploy/current-system" && pwd)
  elif [[ -d "./deploy/current-system" ]]; then
    DEPLOY_DIR=$(CDPATH='' cd -- "./deploy/current-system" && pwd)
  else
    DEPLOY_DIR="${DATA_DIR}/deploy"
  fi
fi

# Interactive prompts when values missing
if [[ -z "$PUBLIC_HOST" ]]; then
  if [[ "$NON_INTERACTIVE" -eq 1 || ! -t 0 ]]; then
    log_err "--public-host is required in non-interactive mode (e.g. --public-host range.internal or --public-host 10.37.129.105)."
    exit 2
  fi
  read -r -p "Platform public hostname or IP (e.g. range.internal or 10.37.129.105): " PUBLIC_HOST
  if [[ -z "$PUBLIC_HOST" ]]; then
    log_err "Public host cannot be empty."
    exit 2
  fi
fi

# Strip accidental scheme or trailing slash from PUBLIC_HOST
PUBLIC_HOST="${PUBLIC_HOST#https://}"
PUBLIC_HOST="${PUBLIC_HOST#http://}"
PUBLIC_HOST="${PUBLIC_HOST%/}"

if [[ "$TLS_MODE" == "http-lab" ]]; then
  PUBLIC_SCHEME="http"
else
  PUBLIC_SCHEME="https"
fi

PUBLIC_ORIGIN="${PUBLIC_SCHEME}://${PUBLIC_HOST}"
if [[ -n "$KEYCLOAK_HOSTNAME_ARG" ]]; then
  KEYCLOAK_HOSTNAME_VAL="$KEYCLOAK_HOSTNAME_ARG"
else
  KEYCLOAK_HOSTNAME_VAL="$PUBLIC_ORIGIN"
fi

case "$KEYCLOAK_HOSTNAME_VAL" in
  http://*|https://*)
    KEYCLOAK_ORIGIN="${KEYCLOAK_HOSTNAME_VAL%/}"
    ;;
  *)
    KEYCLOAK_ORIGIN="${PUBLIC_SCHEME}://${KEYCLOAK_HOSTNAME_VAL%/}"
    ;;
esac

if [[ -z "$PRIVATE_REGISTRY" ]]; then
  PRIVATE_REGISTRY="127.0.0.1:5000"
fi

# Read metadata from bundle-manifest.json if present (pure POSIX awk/sed, no jq required)
read_manifest_field() {
  local key="$1"
  local default_val="$2"
  local manifest="${BUNDLE_DIR}/bundle-manifest.json"
  if [[ -r "$manifest" ]]; then
    local val
    val=$(awk -F'"' -v k="$key" '$2 == k { print $4; exit }' "$manifest" 2>/dev/null || true)
    if [[ -n "$val" ]]; then
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$default_val"
}

IMAGE_TAG=$(read_manifest_field "imageTag" "openstack-release")
KEYCLOAK_TAG=$(read_manifest_field "keycloakTag" "26.8.2")
OPENSTACK_PROVIDER_VERSION=$(read_manifest_field "version" "3.5.1")

# Locate TLS script (prefer bundle's verified copy)
TLS_SCRIPT="${BUNDLE_DIR}/scripts/generate-internal-tls.sh"
if [[ ! -x "$TLS_SCRIPT" ]]; then
  TLS_SCRIPT="${SCRIPT_DIR}/generate-internal-tls.sh"
fi

# Locate provider mirror source inside bundle
BUNDLE_PROVIDER_MIRROR="${BUNDLE_DIR}/provider-mirror"
TARGET_PROVIDER_MIRROR="${DATA_DIR%/}/provider-mirror"
TARGET_TLS_DIR="${DATA_DIR%/}/tls"
TARGET_CADDY_DIR="${DATA_DIR%/}/caddy"
TARGET_CADDYFILE="${TARGET_CADDY_DIR}/Caddyfile.internal-tls"
TARGET_ENV_FILE="${DEPLOY_DIR%/}/.env"

# Detect compose file stack
COMPOSE_FILES=(
  "${DEPLOY_DIR%/}/docker-compose.yml"
  "${DEPLOY_DIR%/}/docker-compose.images.yml"
  "${DEPLOY_DIR%/}/docker-compose.openstack.yml"
)

# Helper to build Caddyfile content for chosen TLS mode
render_caddyfile() {
  local out_file="$1"
  local novnc_block=""
  if [[ -n "$OPENSTACK_NOVNC_UPSTREAM" ]]; then
    novnc_block=$(cat <<NOVNC
  handle_path /novnc/* {
    reverse_proxy ${OPENSTACK_NOVNC_UPSTREAM}
  }
NOVNC
)
  fi

  if [[ "$TLS_MODE" == "http-lab" ]]; then
    cat > "$out_file" <<EOF
# Generated by ${SCRIPT_NAME} (tls-mode=http-lab — ISOLATED LAB ONLY)
:80 {
  encode zstd gzip

  handle_path /api/* {
    reverse_proxy api:3001
  }

  handle /realms/* {
    reverse_proxy keycloak:8080 {
      header_up X-Forwarded-Proto http
    }
  }

  handle /resources/* {
    reverse_proxy keycloak:8080 {
      header_up X-Forwarded-Proto http
    }
  }

${novnc_block}
  handle /.well-known/oauth-protected-resource/mcp {
    reverse_proxy mcp:8787
  }

  handle /mcp/oauth/* {
    reverse_proxy mcp:8787
  }

  handle /.well-known/oauth-authorization-server {
    reverse_proxy mcp:8787
  }

  handle /mcp {
    reverse_proxy mcp:8787
  }

  handle /healthz {
    reverse_proxy mcp:8787
  }

  handle {
    reverse_proxy web:3000
  }
}
EOF
  else
    cat > "$out_file" <<EOF
# Generated by ${SCRIPT_NAME} (tls-mode=${TLS_MODE})
{
  auto_https disable_redirects
  default_sni ${PUBLIC_HOST}
}

http://${PUBLIC_HOST} {
  redir https://{host}{uri} 308
}

https://${PUBLIC_HOST} {
  tls /etc/caddy/tls/fullchain.pem /etc/caddy/tls/server.key
  encode zstd gzip

  handle_path /api/* {
    reverse_proxy api:3001
  }

  handle /realms/* {
    reverse_proxy keycloak:8080 {
      header_up X-Forwarded-Proto https
    }
  }

  handle /resources/* {
    reverse_proxy keycloak:8080 {
      header_up X-Forwarded-Proto https
    }
  }

${novnc_block}
  handle /.well-known/oauth-protected-resource/mcp {
    reverse_proxy mcp:8787
  }

  handle /mcp/oauth/* {
    reverse_proxy mcp:8787
  }

  handle /.well-known/oauth-authorization-server {
    reverse_proxy mcp:8787
  }

  handle /mcp {
    reverse_proxy mcp:8787
  }

  handle /healthz {
    reverse_proxy mcp:8787
  }

  handle {
    reverse_proxy web:3000
  }
}
EOF
  fi
}

# Print dry-run plan and exit cleanly
if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] All SHA256SUMS checks passed."
  log_info "[dry-run] Installation plan:"
  log_info "  - Bundle dir:               ${BUNDLE_DIR}"
  log_info "  - Image tag / Keycloak tag: ${IMAGE_TAG} / ${KEYCLOAK_TAG}"
  log_info "  - Public host / Origin:     ${PUBLIC_HOST} (${PUBLIC_ORIGIN})"
  log_info "  - Keycloak hostname:        ${KEYCLOAK_HOSTNAME_VAL} (OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range)"
  log_info "  - Data directory:           ${DATA_DIR}"
  log_info "  - Deploy directory:         ${DEPLOY_DIR}"
  log_info "  - TLS mode:                 ${TLS_MODE}"
  log_info "  - TLS cert directory:       ${TARGET_TLS_DIR}"
  log_info "  - Caddyfile target:         ${TARGET_CADDYFILE}"
  log_info "  - OpenStack noVNC upstream: ${OPENSTACK_NOVNC_UPSTREAM:-<disabled>}"
  log_info "  - Swift storage enabled:    ${SWIFT_ENABLED}"
  log_info "  - Private registry target:  ${PRIVATE_REGISTRY}"
  log_info "  - Provider mirror target:   ${TARGET_PROVIDER_MIRROR}"
  log_info "  - Platform image tarballs:"
  if [[ -d "${BUNDLE_DIR}/images" ]]; then
    find "${BUNDLE_DIR}/images" -maxdepth 1 -type f \( -name '*.tar' -o -name '*.tar.gz' \) | sort | while IFS= read -r img_tar; do
      log_info "      * $(basename "$img_tar")"
    done
  fi
  log_info "  - High-entropy secrets to generate in ${TARGET_ENV_FILE} (mode 0600):"
  log_info "      POSTGRES_PASSWORD, KEYCLOAK_DB_PASSWORD, KEYCLOAK_ADMIN_PASSWORD, ADMIN_PASSWORD,"
  log_info "      ADMIN_TOKEN, PLATFORM_IMAGE_SECRET_KEY, CLOUD_CREDENTIALS_ENCRYPTION_KEY,"
  log_info "      IDENTITY_CREDENTIAL_ENCRYPTION_KEY, KEYCLOAK_ADMIN_CLIENT_SECRET, MCP_OIDC_CLIENT_SECRET,"
  log_info "      MCP_SMOKE_CLIENT_SECRET, MCP_SMOKE_OIDC_CLIENT_SECRET, OIDC_UNIFIED_CLIENT_SECRET,"
  log_info "      OIDC_MCP_DELEGATION_KEY, OIDC_MCP_BROKER_KEY"
  log_info "  - Compose stack files:"
  for cf in "${COMPOSE_FILES[@]}"; do
    if [[ -f "$cf" ]]; then
      log_info "      * ${cf} [present]"
    else
      log_info "      * ${cf} [missing - ensure OpenStack overlay branch is merged in deploy-dir]"
    fi
  done
  if [[ "$SKIP_SEED_PUSH" -eq 0 && -d "${BUNDLE_DIR}/seed-images" ]]; then
    log_info "  - Seed challenge images would be loaded and pushed to ${PRIVATE_REGISTRY}"
  else
    log_info "  - Seed challenge images push: skipped or none bundled"
  fi
  exit 0
fi

# Real execution checks
if ! command -v openssl >/dev/null 2>&1; then
  log_err "openssl is required to generate high-entropy secrets and TLS certificates."
  exit 1
fi

if [[ "$SKIP_DOCKER_LOAD" -eq 0 || "$SKIP_START" -eq 0 || "$SKIP_SEED_PUSH" -eq 0 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    log_err "docker is required for image load / container startup / registry push."
    exit 1
  fi
fi

# 2. Prepare host data directories
log_info "Preparing persistent data directories under ${DATA_DIR}..."
mkdir -p \
  "$TARGET_PROVIDER_MIRROR" \
  "$TARGET_TLS_DIR" \
  "$TARGET_CADDY_DIR" \
  "${DATA_DIR%/}/registry" \
  "${DATA_DIR%/}/attachments" \
  "${DATA_DIR%/}/backups" \
  "${DATA_DIR%/}/golden-images" \
  "$DEPLOY_DIR"

# 3. Deploy OpenTofu OpenStack Provider Mirror
if [[ -d "$BUNDLE_PROVIDER_MIRROR" ]]; then
  log_info "Deploying OpenTofu OpenStack Provider Mirror to ${TARGET_PROVIDER_MIRROR}..."
  cp -R "${BUNDLE_PROVIDER_MIRROR}/." "${TARGET_PROVIDER_MIRROR}/"
  find "$TARGET_PROVIDER_MIRROR" -type d -exec chmod 0755 {} +
  find "$TARGET_PROVIDER_MIRROR" -type f -exec chmod 0644 {} +
else
  log_warn "No provider-mirror directory found inside bundle."
fi

# Copy golden image if embedded
if [[ -d "${BUNDLE_DIR}/golden-image" ]]; then
  log_info "Copying golden image artifacts to ${DATA_DIR%/}/golden-images..."
  cp -R "${BUNDLE_DIR}/golden-image/." "${DATA_DIR%/}/golden-images/"
fi

# 4. Offline docker load of platform images
if [[ "$SKIP_DOCKER_LOAD" -eq 0 ]]; then
  log_info "Loading platform Docker images from ${BUNDLE_DIR}/images..."
  loaded_count=0
  while IFS= read -r img_tar; do
    [[ -n "$img_tar" ]] || continue
    log_info "  docker load -i $(basename "$img_tar")"
    docker load -i "$img_tar"
    loaded_count=$((loaded_count + 1))
  done < <(find "${BUNDLE_DIR}/images" -maxdepth 1 -type f \( -name '*.tar' -o -name '*.tar.gz' \) | sort)
  log_info "Loaded ${loaded_count} platform image archive(s)."

  # Ensure cyber-range-provisioner-worker:<tag> exists for docker-compose.images.yml compatibility
  if docker image inspect "cyber-range-api:${IMAGE_TAG}" >/dev/null 2>&1 \
     && ! docker image inspect "cyber-range-provisioner-worker:${IMAGE_TAG}" >/dev/null 2>&1; then
    docker tag "cyber-range-api:${IMAGE_TAG}" "cyber-range-provisioner-worker:${IMAGE_TAG}"
    log_info "Tagged cyber-range-provisioner-worker:${IMAGE_TAG} from cyber-range-api:${IMAGE_TAG}."
  fi
else
  log_info "Skipping docker load (--skip-docker-load)."
fi

# 5. Configure TLS certificates & Caddyfile
if [[ "$TLS_MODE" == "internal-ca" ]]; then
  if [[ -f "${TARGET_TLS_DIR}/server.crt" && -f "${TARGET_TLS_DIR}/server.key" ]]; then
    log_info "Reusing existing TLS certificates in ${TARGET_TLS_DIR} (idempotent)."
  else
    tls_args=(
      --output-dir "$TARGET_TLS_DIR"
      --host "$PUBLIC_HOST"
    )
    if [[ -n "$TLS_SAN" ]]; then
      tls_args+=(--san "$TLS_SAN")
    fi
    "$TLS_SCRIPT" "${tls_args[@]}"
  fi
elif [[ "$TLS_MODE" == "custom-ca" ]]; then
  tls_args=(--output-dir "$TARGET_TLS_DIR" --force)
  if [[ -n "$CUSTOM_SERVER_CERT" && -n "$CUSTOM_SERVER_KEY" ]]; then
    tls_args+=(--import-server-cert "$CUSTOM_SERVER_CERT" --import-server-key "$CUSTOM_SERVER_KEY")
    if [[ -n "$CUSTOM_CA_CERT" ]]; then
      tls_args+=(--import-ca-cert "$CUSTOM_CA_CERT")
    fi
  else
    tls_args+=(--host "$PUBLIC_HOST" --import-ca-cert "$CUSTOM_CA_CERT" --import-ca-key "$CUSTOM_CA_KEY")
    if [[ -n "$TLS_SAN" ]]; then
      tls_args+=(--san "$TLS_SAN")
    fi
  fi
  "$TLS_SCRIPT" "${tls_args[@]}"
else
  log_warn "TLS mode is 'http-lab'. Plain HTTP is intended ONLY for isolated lab testing, not production!"
fi

render_caddyfile "$TARGET_CADDYFILE"
chmod 0644 "$TARGET_CADDYFILE"
log_info "Wrote Caddy configuration: ${TARGET_CADDYFILE}"

# 6. Securely generate .env with high-entropy random secrets (mode 0600)
if [[ -f "$TARGET_ENV_FILE" && "$FORCE_ENV" -ne 1 ]]; then
  log_info "Existing ${TARGET_ENV_FILE} found; preserving secrets (pass --force-env to regenerate)."
else
  if [[ -f "$TARGET_ENV_FILE" ]]; then
    backup_env="${TARGET_ENV_FILE}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
    cp "$TARGET_ENV_FILE" "$backup_env"
    chmod 0600 "$backup_env"
    log_info "Backed up previous .env to ${backup_env}"
  fi

  PG_PASS=$(rand_password)
  KC_DB_PASS=$(rand_password)
  KC_ADMIN_PASS=$(rand_password)
  ADMIN_PASS=$(rand_password)
  ADMIN_TOK=$(rand_hex_32)
  IMG_SECRET=$(rand_hex_32)
  CLOUD_CRED_KEY=$(rand_hex_32)
  ID_CRED_KEY=$(rand_hex_32)
  KC_ADMIN_CLIENT_SEC=$(rand_hex_32)
  MCP_CLIENT_SEC=$(rand_hex_32)
  MCP_SMOKE_SEC=$(rand_hex_32)
  MCP_SMOKE_OIDC_SEC=$(rand_hex_32)
  UNIFIED_CLIENT_SEC=$(rand_hex_32)
  MCP_DELEGATION_KEY=$(rand_hex_32)
  MCP_BROKER_KEY=$(rand_hex_32)

  ATTACHMENT_STORAGE="local"
  if [[ "$SWIFT_ENABLED" == "true" ]]; then
    ATTACHMENT_STORAGE="swift"
  fi

  COMPOSE_PROFILES_VAL="direct-tls"
  if [[ "$TLS_MODE" == "http-lab" ]]; then
    COMPOSE_PROFILES_VAL="quick-tunnel"
  fi

  umask 077
  cat > "$TARGET_ENV_FILE" <<EOF
# Generated by ${SCRIPT_NAME} at $(date -u +%Y-%m-%dT%H:%M:%SZ)
# File permissions MUST remain 0600. Do NOT commit to Git.

NODE_ENV=production
COMPOSE_PROJECT_NAME=cyber_range_openstack
COMPOSE_PROFILES=${COMPOSE_PROFILES_VAL}

CYBER_RANGE_IMAGE_TAG=${IMAGE_TAG}
KEYCLOAK_IMAGE=quay.io/keycloak/keycloak:${KEYCLOAK_TAG}
KEYCLOAK_THEME_IMAGE=cyber-range-keycloak:${KEYCLOAK_TAG}
OPENTOFU_IMAGE=ghcr.io/opentofu/opentofu:1.13.1-minimal

CYBER_RANGE_DATA_DIR=${DATA_DIR%/}
OPENTOFU_PROVIDER_MIRROR_HOST_PATH=${TARGET_PROVIDER_MIRROR}
OPENTOFU_OPENSTACK_PROVIDER_VERSION=${OPENSTACK_PROVIDER_VERSION}
OPENTOFU_OPENSTACK_PROVIDER_ZIP_PATH=/var/lib/cyber-range/provider-mirror/registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip
OPENTOFU_WORKSPACES_ROOT=/var/lib/cyber-range/workspaces

CADDY_PUBLIC_HOST=${PUBLIC_HOST}
CADDY_HTTP_PORT=80
CADDY_HTTPS_PORT=443
TLS_MODE=${TLS_MODE}
TLS_CERT_DIR=${TARGET_TLS_DIR}
CADDY_CONFIG_PATH=${TARGET_CADDYFILE}

WEB_PORT=3000
WEB_BIND_ADDRESS=127.0.0.1
API_PORT=3001
API_BIND_ADDRESS=127.0.0.1
MCP_PORT=8787
MCP_BIND_ADDRESS=127.0.0.1
KEYCLOAK_PORT=8080
KEYCLOAK_BIND_ADDRESS=127.0.0.1

WEB_PUBLIC_URL=${PUBLIC_ORIGIN}
NEXT_PUBLIC_API_BASE_URL=${PUBLIC_ORIGIN}/api
PLATFORM_API_BASE_URL=http://api:3001
IMAGE_IMPORT_ALLOWED_ORIGINS=${PUBLIC_ORIGIN}

KEYCLOAK_REALM=cyber-range
KEYCLOAK_HOSTNAME=${KEYCLOAK_HOSTNAME_VAL}
KC_PROXY_HEADERS=xforwarded
KEYCLOAK_FEATURES=token-exchange:v1,admin-fine-grained-authz:v1
KEYCLOAK_ADMIN_USERNAME=kc-admin
KEYCLOAK_ADMIN_PASSWORD=${KC_ADMIN_PASS}
KEYCLOAK_DB_NAME=keycloak
KEYCLOAK_DB_USER=keycloak
KEYCLOAK_DB_PASSWORD=${KC_DB_PASS}

OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range
NEXT_PUBLIC_OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range
NEXT_PUBLIC_OIDC_CLIENT_ID=platform-web
OIDC_JWKS_URL=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/certs
OIDC_TOKEN_ENDPOINT=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/token
KEYCLOAK_ADMIN_BASE_URL=http://keycloak:8080
KEYCLOAK_ADMIN_CLIENT_ID=platform-admin
KEYCLOAK_ADMIN_CLIENT_SECRET=${KC_ADMIN_CLIENT_SEC}

PLATFORM_AUTH_MODE=legacy
PLATFORM_RBAC_MODE=off
OIDC_UNIFIED_CLIENT_ID=cyber-range
OIDC_UNIFIED_CLIENT_SECRET=${UNIFIED_CLIENT_SEC}
OIDC_UNIFIED_WEB_ORIGIN=${PUBLIC_ORIGIN}
OIDC_MCP_PUBLIC_ORIGIN=${PUBLIC_ORIGIN}
OIDC_MCP_DELEGATION_KEY=${MCP_DELEGATION_KEY}
OIDC_MCP_BROKER_KEY=${MCP_BROKER_KEY}

MCP_OIDC_CLIENT_ID=mcp-gateway
MCP_OIDC_CLIENT_SECRET=${MCP_CLIENT_SEC}
MCP_OIDC_AUDIENCE=mcp-gateway
PLATFORM_API_AUDIENCE=platform-api
MCP_PUBLIC_URL=${PUBLIC_ORIGIN}/mcp
MCP_ALLOWED_HOSTS=mcp:8787,${PUBLIC_HOST}
MCP_ALLOWED_ORIGINS=${PUBLIC_ORIGIN}
MCP_SMOKE_CLIENT_ID=smoke-conf
MCP_SMOKE_CLIENT_SECRET=${MCP_SMOKE_SEC}
MCP_SMOKE_OIDC_CLIENT_ID=mcp-smoke-sa
MCP_SMOKE_OIDC_CLIENT_SECRET=${MCP_SMOKE_OIDC_SEC}

POSTGRES_DB=cyber_range
POSTGRES_USER=postgres
POSTGRES_PASSWORD=${PG_PASS}
POSTGRES_PORT=5432
DATABASE_URL=postgresql://postgres:${PG_PASS}@postgres:5432/cyber_range?schema=public

ADMIN_USERNAME=admin
ADMIN_PASSWORD=${ADMIN_PASS}
ADMIN_TOKEN=${ADMIN_TOK}
PLATFORM_IMAGE_SECRET_KEY=${IMG_SECRET}
CLOUD_CREDENTIALS_ENCRYPTION_KEY=${CLOUD_CRED_KEY}
IDENTITY_CREDENTIAL_ENCRYPTION_KEY=${ID_CRED_KEY}
IDENTITY_CREDENTIAL_TTL_SECONDS=900

RANGE_PROVISIONER_MODE=opentofu
PROVISIONING_WORKER_RANGE_CONCURRENCY=10
PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY=3
OPENTOFU_BINARY=tofu
OPENTOFU_PARALLELISM=10
OPENTOFU_SINGLE_INSTANCE_PARALLELISM=20
RANGE_CIDR_POOL=10.80.0.0/16,10.81.0.0/16
BILLING_SYNC_INTERVAL_MS=21600000

OPENSTACK_NOVNC_UPSTREAM=${OPENSTACK_NOVNC_UPSTREAM}

PRIVATE_REGISTRY_BIND_ADDRESS=0.0.0.0
PRIVATE_REGISTRY_PORT=5000
PRIVATE_REGISTRY_DATA_DIR=${DATA_DIR%/}/registry
PRIVATE_REGISTRY_ENDPOINT=${PUBLIC_HOST}:5000

OPENSTACK_SWIFT_ENABLED=${SWIFT_ENABLED}
TEACHING_ATTACHMENT_STORAGE=${ATTACHMENT_STORAGE}
TEACHING_ATTACHMENT_LOCAL_DIR=${DATA_DIR%/}/attachments
PLATFORM_BACKUP_LOCAL_DIR=${DATA_DIR%/}/backups
EOF
  chmod 0600 "$TARGET_ENV_FILE"
  log_info "Generated ${TARGET_ENV_FILE} with high-entropy secrets (mode 0600)."
fi

# 7. Start platform stack & verify health checks
wait_http_ok() {
  local label="$1"
  local url="$2"
  local retries="${3:-30}"
  local delay="${4:-2}"
  local attempt=1
  while [[ "$attempt" -le "$retries" ]]; do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
      log_info "Health check passed: ${label} (${url})"
      return 0
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
  log_err "Health check timed out: ${label} (${url})"
  return 1
}

if [[ "$SKIP_START" -eq 0 ]]; then
  for cf in "${COMPOSE_FILES[@]}"; do
    if [[ ! -f "$cf" ]]; then
      log_err "Required compose file missing: ${cf}"
      log_err "Ensure --deploy-dir points to deploy/current-system with docker-compose.openstack.yml present."
      exit 1
    fi
  done

  log_info "Starting Cyber Range platform stack with Docker Compose..."
  docker compose \
    --env-file "$TARGET_ENV_FILE" \
    -f "${COMPOSE_FILES[0]}" \
    -f "${COMPOSE_FILES[1]}" \
    -f "${COMPOSE_FILES[2]}" \
    up -d --no-build

  log_info "Waiting for service health checks..."
  wait_http_ok "API" "http://127.0.0.1:3001/health" 45 2
  wait_http_ok "MCP Gateway" "http://127.0.0.1:8787/healthz" 30 2
  wait_http_ok "Web UI" "http://127.0.0.1:3000" 30 2
else
  log_info "Skipping Docker Compose startup (--skip-start)."
fi

# 8. Idempotently load and push seed challenge images to built-in private Registry
if [[ "$SKIP_SEED_PUSH" -eq 0 && -d "${BUNDLE_DIR}/seed-images" ]]; then
  seed_archives=()
  while IFS= read -r sa; do
    [[ -n "$sa" ]] && seed_archives+=("$sa")
  done < <(find "${BUNDLE_DIR}/seed-images" -maxdepth 1 -type f \( -name '*.tar' -o -name '*.tar.gz' -o -name '*.tgz' \) | sort)

  if [[ ${#seed_archives[@]} -gt 0 ]]; then
    log_info "Loading and pushing seed challenge images to private registry (${PRIVATE_REGISTRY})..."
    wait_http_ok "Private Registry" "http://${PRIVATE_REGISTRY}/v2/" 20 2 || {
      log_warn "Private registry at http://${PRIVATE_REGISTRY}/v2/ is not reachable; skipping seed push (re-run once registry is up)."
      seed_archives=()
    }
    for archive in "${seed_archives[@]+"${seed_archives[@]}"}"; do
      load_output=$(docker load -i "$archive")
      printf '%s\n' "$load_output"
      loaded_refs=$(printf '%s\n' "$load_output" | sed -n 's/^Loaded image: //p')
      while IFS= read -r src_ref; do
        [[ -n "$src_ref" ]] || continue
        # Strip any existing registry host prefix if present, then re-tag under PRIVATE_REGISTRY
        first_seg="${src_ref%%/*}"
        if [[ "$src_ref" == */* && ( "$first_seg" == *.* || "$first_seg" == *:* || "$first_seg" == "localhost" ) ]]; then
          repo_path="${src_ref#*/}"
        else
          repo_path="$src_ref"
        fi
        target_ref="${PRIVATE_REGISTRY%/}/${repo_path}"
        log_info "  Tag & push: ${src_ref} -> ${target_ref}"
        docker tag "$src_ref" "$target_ref"
        docker push "$target_ref"
      done <<< "$loaded_refs"
    done
  fi
else
  log_info "Skipping seed challenge image push."
fi

log_info "Installation complete."
log_info "  - Platform URL:    ${PUBLIC_ORIGIN}"
log_info "  - Keycloak Issuer: ${KEYCLOAK_ORIGIN}/realms/cyber-range"
log_info "  - Environment:     ${TARGET_ENV_FILE} (mode 0600)"
if [[ "$TLS_MODE" != "http-lab" && -f "${TARGET_TLS_DIR}/ca.crt" ]]; then
  log_info "  - Internal Root CA: ${TARGET_TLS_DIR}/ca.crt (distribute to client browsers and container hosts)"
fi
