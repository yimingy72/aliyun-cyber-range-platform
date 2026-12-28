#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# install-offline-bundle.sh
#
# One-click air-gapped installer for the Cyber Range Platform on an OpenStack
# intranet host.
#
# Responsibilities:
#   1. Safely validate archive entries (no absolute paths, '..', symlinks,
#      hardlinks, or device nodes) and strictly verify SHA256SUMS exact file-set
#      equality + mandatory bundle members (anti-tamper).
#   2. Load all platform service Docker images offline (`docker load`), verify
#      all required runtime images (including billing-worker via
#      docker-compose.openstack.yml), and keep KEYCLOAK_IMAGE offline-safe.
#   3. Deploy OpenTofu OpenStack Provider Mirror to ${CYBER_RANGE_DATA_DIR}/provider-mirror.
#   4. Atomically generate high-entropy .env (mode 0600, no weak passwords).
#   5. Configure internal-ca / custom-ca / http-lab TLS, Caddyfile (/vnc-proxy/*),
#      and Keycloak hostname.
#   6. Start pure control-plane platform containers (`docker-compose.yml` +
#      `docker-compose.images.yml` + `docker-compose.openstack.yml`), verify health
#      checks, and optionally push seed challenge images to an OpenStack-side Harbor/OCI
#      registry when --private-registry is explicitly supplied.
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
DOCKER_CERTS_BASE_DIR="${DOCKER_CERTS_BASE_DIR:-/etc/docker/certs.d}"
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
  --bundle-archive <tar.gz>           Path to offline bundle .tar.gz (pre-checked & extracted)

Configuration (interactive if omitted unless --non-interactive is set):
  --public-host <host[:port]>         Platform access hostname or IP (e.g. range.internal or 10.37.129.105)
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
  --private-registry <host:port>      Optional OpenStack-side Harbor/OCI registry endpoint for pushing
                                      bundled seed challenge images (e.g. harbor.openstack.internal)
  --docker-certs-dir <dir>            Docker CA trust base directory (default: ${DOCKER_CERTS_BASE_DIR})

Execution Controls:
  --non-interactive                   Fail instead of prompting for missing values
  --skip-docker-load                  Skip 'docker load' (useful on idempotent re-runs)
  --skip-seed-push                    Skip pushing seed challenge images to private registry
  --skip-start                        Prepare mirror, TLS, Caddyfile, and .env without starting Compose
  --force-env                         Regenerate .env and Caddyfile even if they already exist (backs up .env)
  --verify-only                       Only verify archive/SHA256SUMS integrity and exit
  --dry-run                           Verify SHA256SUMS and print planned steps without mutating system
  -h, --help                          Show this help message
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

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit 2
  fi
}

validate_no_config_injection() {
  local label="$1"
  local val="$2"
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* || "$val" == *$'\t'* || "$val" == *" "* ]]; then
    log_err "${label} must not contain whitespace or newlines: ${val}"
    exit 2
  fi
  case "$val" in
    *'{'*|*'}'*|*';'*|*'#'*|*'$'*|*'['*|*']'*)
      # Allow brackets ONLY when val is an IPv6 literal like [fd00::1] or [fd00::1]:8443 or http://[fd00::1]:6080
      if [[ "$val" =~ ^(https?://)?\[[0-9A-Fa-f:]+\](:[0-9]{1,5})?(/.*)?$ ]]; then
        case "$val" in
          *'{'*|*'}'*|*';'*|*'#'*|*'$'*)
            log_err "${label} contains forbidden configuration character: ${val}"
            exit 2
            ;;
        esac
      else
        log_err "${label} contains forbidden configuration character ({, }, ;, #, \$, [, ]): ${val}"
        exit 2
      fi
      ;;
  esac
}

sha256_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print tolower($1)}'
  else
    log_err "Neither sha256sum nor shasum is installed."
    exit 1
  fi
}

rand_hex_32() {
  openssl rand -hex 32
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
    --bundle-dir)
      require_opt_arg "$1" $#
      BUNDLE_DIR="$2"
      shift 2
      ;;
    --bundle-archive)
      require_opt_arg "$1" $#
      BUNDLE_ARCHIVE="$2"
      shift 2
      ;;
    --public-host)
      require_opt_arg "$1" $#
      PUBLIC_HOST="$2"
      shift 2
      ;;
    --keycloak-hostname)
      require_opt_arg "$1" $#
      KEYCLOAK_HOSTNAME_ARG="$2"
      shift 2
      ;;
    --data-dir)
      require_opt_arg "$1" $#
      DATA_DIR="$2"
      shift 2
      ;;
    --deploy-dir)
      require_opt_arg "$1" $#
      DEPLOY_DIR="$2"
      shift 2
      ;;
    --tls-mode)
      require_opt_arg "$1" $#
      TLS_MODE="$2"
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
    --custom-ca-key)
      require_opt_arg "$1" $#
      CUSTOM_CA_KEY="$2"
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
    --openstack-novnc-upstream)
      require_opt_arg "$1" $#
      OPENSTACK_NOVNC_UPSTREAM="$2"
      shift 2
      ;;
    --swift-enabled)
      require_opt_arg "$1" $#
      SWIFT_ENABLED="$2"
      shift 2
      ;;
    --private-registry)
      require_opt_arg "$1" $#
      PRIVATE_REGISTRY="$2"
      shift 2
      ;;
    --docker-certs-dir)
      require_opt_arg "$1" $#
      DOCKER_CERTS_BASE_DIR="$2"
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

TMP_WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-install.XXXXXX")
cleanup() {
  if [[ -n "${TMP_WORK_DIR:-}" && -d "$TMP_WORK_DIR" ]]; then
    rm -rf "$TMP_WORK_DIR"
  fi
}
trap cleanup EXIT HUP INT TERM

# Safe pre-extraction validation of .tar.gz archive (P0-1)
validate_tar_archive_safety() {
  local archive="$1"
  log_info "Inspecting bundle archive entries before extraction: ${archive}"
  local listing="${TMP_WORK_DIR}/tar-verbose.txt"
  local paths="${TMP_WORK_DIR}/tar-paths.txt"
  if ! tar -tvzf "$archive" > "$listing" 2>"${TMP_WORK_DIR}/tar.err"; then
    log_err "Failed to list tar archive ${archive}:"
    cat "${TMP_WORK_DIR}/tar.err" >&2
    exit 1
  fi
  if ! tar -tzf "$archive" > "$paths" 2>"${TMP_WORK_DIR}/tar.err"; then
    log_err "Failed to read paths from tar archive ${archive}:"
    cat "${TMP_WORK_DIR}/tar.err" >&2
    exit 1
  fi

  # 1. Check member types: only regular files ('-') and directories ('d') allowed
  while IFS= read -r vline || [[ -n "$vline" ]]; do
    [[ -n "$vline" ]] || continue
    local ftype="${vline:0:1}"
    case "$ftype" in
      -|d) ;;
      *)
        log_err "Unsafe tar archive member type '${ftype}' (symlinks, hardlinks, and device nodes are forbidden): ${vline}"
        exit 1
        ;;
    esac
  done < "$listing"

  # 2. Check paths: no absolute paths, no '..' traversal, single top-level root
  local top_root=""
  local entry_count=0
  while IFS= read -r mpath || [[ -n "$mpath" ]]; do
    [[ -n "$mpath" ]] || continue
    entry_count=$((entry_count + 1))
    case "$mpath" in
      /*|*\\*)
        log_err "Unsafe tar archive path (absolute or backslash): ${mpath}"
        exit 1
        ;;
      ..|../*|*/..|*/../*)
        log_err "Unsafe tar archive path traversal ('..'): ${mpath}"
        exit 1
        ;;
    esac
    local clean_path="${mpath#./}"
    [[ -n "$clean_path" ]] || continue
    local first_seg="${clean_path%%/*}"
    if [[ -z "$top_root" ]]; then
      top_root="$first_seg"
    elif [[ "$first_seg" != "$top_root" ]]; then
      log_err "Tar archive must contain a single top-level bundle directory (found '${top_root}' and '${first_seg}')."
      exit 1
    fi
  done < "$paths"

  if [[ "$entry_count" -eq 0 || -z "$top_root" ]]; then
    log_err "Tar archive is empty: ${archive}"
    exit 1
  fi
}

# Resolve bundle directory (from archive, explicit flag, or parent of script)
if [[ -n "$BUNDLE_ARCHIVE" ]]; then
  if [[ ! -r "$BUNDLE_ARCHIVE" || -L "$BUNDLE_ARCHIVE" ]]; then
    log_err "Bundle archive must be a readable regular file (not a symlink): ${BUNDLE_ARCHIVE}"
    exit 1
  fi
  if [[ -r "${BUNDLE_ARCHIVE}.sha256" ]]; then
    expected_arc_sha=$(awk '{print tolower($1)}' "${BUNDLE_ARCHIVE}.sha256")
    if ! [[ "$expected_arc_sha" =~ ^[0-9a-f]{64}$ ]]; then
      log_err "Malformed archive checksum file: ${BUNDLE_ARCHIVE}.sha256"
      exit 1
    fi
    actual_arc_sha=$(sha256_file "$BUNDLE_ARCHIVE")
    if [[ "$expected_arc_sha" != "$actual_arc_sha" ]]; then
      log_err "Archive SHA-256 mismatch! Expected ${expected_arc_sha}, got ${actual_arc_sha}."
      exit 1
    fi
    log_info "Verified archive checksum: ${BUNDLE_ARCHIVE}"
  fi
  validate_tar_archive_safety "$BUNDLE_ARCHIVE"
  EXTRACT_DIR="${TMP_WORK_DIR}/extracted"
  mkdir -p "$EXTRACT_DIR"
  tar -xzf "$BUNDLE_ARCHIVE" -C "$EXTRACT_DIR"
  BUNDLE_DIR=$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)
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

if [[ ! -d "$BUNDLE_DIR" || -L "$BUNDLE_DIR" ]]; then
  log_err "Bundle directory does not exist or is a symlink: ${BUNDLE_DIR}"
  exit 1
fi

# 1. Strict SHA256SUMS integrity & set-equality verification (P0-1)
verify_bundle_checksums() {
  local dir="$1"
  local sums_file="${dir}/SHA256SUMS"
  if [[ ! -r "$sums_file" || -L "$sums_file" ]]; then
    log_err "Missing or unsafe SHA256SUMS integrity manifest in bundle: ${sums_file}"
    exit 1
  fi
  log_info "Verifying bundle integrity via ${sums_file}..."

  # Reject ANY symlink anywhere inside the bundle directory
  local symlinks_found
  symlinks_found=$(find "$dir" -type l 2>/dev/null || true)
  if [[ -n "$symlinks_found" ]]; then
    log_err "Symlinks are forbidden inside an offline delivery bundle:"
    printf '%s\n' "$symlinks_found" >&2
    exit 1
  fi

  local manifest_paths_raw="${TMP_WORK_DIR}/manifest-paths.raw"
  local manifest_paths_sorted="${TMP_WORK_DIR}/manifest-paths.sorted"
  local disk_paths_sorted="${TMP_WORK_DIR}/disk-paths.sorted"
  : > "$manifest_paths_raw"

  local checked=0
  local failed=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" ]] || continue
    local raw_hash expected rel actual fullpath
    if ! [[ "$line" =~ ^([0-9a-fA-F]{64})[[:space:]]+\*?(.+)$ ]]; then
      log_err "Malformed SHA256SUMS entry (must be 64-hex SHA-256 + path): ${line}"
      failed=$((failed + 1))
      continue
    fi
    raw_hash="${BASH_REMATCH[1]}"
    rel="${BASH_REMATCH[2]}"
    expected=$(printf '%s' "$raw_hash" | tr '[:upper:]' '[:lower:]')

    case "$rel" in
      ""|/*|./*|*\\*|..|../*|*/..|*/../*|SHA256SUMS)
        log_err "Unsafe or invalid relative path in SHA256SUMS: ${rel}"
        failed=$((failed + 1))
        continue
        ;;
    esac

    printf '%s\n' "$rel" >> "$manifest_paths_raw"
    fullpath="${dir}/${rel}"
    if [[ -L "$fullpath" ]]; then
      log_err "Symlink rejected in SHA256SUMS: ${rel}"
      failed=$((failed + 1))
      continue
    fi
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

  # Check for duplicate paths in SHA256SUMS
  LC_ALL=C sort "$manifest_paths_raw" > "$manifest_paths_sorted"
  local dupes
  dupes=$(LC_ALL=C uniq -d "$manifest_paths_sorted" || true)
  if [[ -n "$dupes" ]]; then
    log_err "Duplicate path entries detected in SHA256SUMS:"
    printf '%s\n' "$dupes" >&2
    exit 1
  fi

  # Exact set equality: every file on disk (excluding SHA256SUMS) MUST be in SHA256SUMS
  (
    cd "$dir"
    LC_ALL=C find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort
  ) > "$disk_paths_sorted"

  if ! diff -u "$manifest_paths_sorted" "$disk_paths_sorted" > "${TMP_WORK_DIR}/set-diff.txt"; then
    log_err "Bundle file set mismatch between SHA256SUMS and files on disk (unregistered extra files or deleted entries detected):"
    cat "${TMP_WORK_DIR}/set-diff.txt" >&2
    exit 1
  fi

  # Verify mandatory core bundle entries are present (prevents stripping entries from both disk & SHA256SUMS)
  local req_exact
  for req_exact in \
    "bundle-manifest.json" \
    "scripts/generate-internal-tls.sh" \
    "templates/.env.openstack.example"; do
    if ! grep -Fxq "$req_exact" "$manifest_paths_sorted"; then
      log_err "Mandatory bundle entry missing from verified SHA256SUMS: ${req_exact}"
      exit 1
    fi
  done

  if ! grep -Eq '^images/[^/]+\.tar(\.gz)?$' "$manifest_paths_sorted"; then
    log_err "Mandatory platform container image archive (images/*.tar) missing from verified SHA256SUMS."
    exit 1
  fi

  if ! grep -Eq '^provider-mirror/registry\.opentofu\.org/terraform-provider-openstack/openstack/terraform-provider-openstack_[^/]+_linux_amd64\.zip$' "$manifest_paths_sorted"; then
    log_err "Mandatory OpenStack OpenTofu provider archive missing from verified SHA256SUMS."
    exit 1
  fi

  log_info "Bundle integrity verified: ${checked} file(s) matched SHA256SUMS (exact set equality + mandatory entries OK)."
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
  validate_no_config_injection "--openstack-novnc-upstream" "$OPENSTACK_NOVNC_UPSTREAM"
  case "$OPENSTACK_NOVNC_UPSTREAM" in
    http://*|https://*) ;;
    *)
      log_err "--openstack-novnc-upstream must start with http:// or https://, got: ${OPENSTACK_NOVNC_UPSTREAM}"
      exit 2
      ;;
  esac
fi

if [[ -n "$KEYCLOAK_HOSTNAME_ARG" ]]; then
  validate_no_config_injection "--keycloak-hostname" "$KEYCLOAK_HOSTNAME_ARG"
fi

if [[ -n "$TLS_SAN" ]]; then
  validate_no_config_injection "--tls-san" "$TLS_SAN"
fi

if [[ -n "$PRIVATE_REGISTRY" ]]; then
  validate_no_config_injection "--private-registry" "$PRIVATE_REGISTRY"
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

# Strip accidental scheme or trailing slash and validate strictly (P1-1)
PUBLIC_HOST="${PUBLIC_HOST#https://}"
PUBLIC_HOST="${PUBLIC_HOST#http://}"
PUBLIC_HOST="${PUBLIC_HOST%/}"
validate_no_config_injection "--public-host" "$PUBLIC_HOST"
if [[ "$PUBLIC_HOST" == *"/"* ]]; then
  log_err "--public-host must be host or host:port without path: ${PUBLIC_HOST}"
  exit 2
fi

# Separate host and optional port so default_sni and PRIVATE_REGISTRY never carry double ports
PUBLIC_HOST_ONLY=""
PUBLIC_PORT=""
if [[ "$PUBLIC_HOST" =~ ^\[([0-9A-Fa-f:]+)\](:([0-9]{1,5}))?$ ]]; then
  PUBLIC_HOST_ONLY="${BASH_REMATCH[1]}"
  PUBLIC_PORT="${BASH_REMATCH[3]:-}"
elif [[ "$PUBLIC_HOST" =~ ^([^:]+):([0-9]{1,5})$ ]]; then
  PUBLIC_HOST_ONLY="${BASH_REMATCH[1]}"
  PUBLIC_PORT="${BASH_REMATCH[2]}"
else
  PUBLIC_HOST_ONLY="$PUBLIC_HOST"
fi

if [[ -n "$PUBLIC_PORT" ]]; then
  if (( 10#$PUBLIC_PORT < 1 || 10#$PUBLIC_PORT > 65535 )); then
    log_err "Port in --public-host out of range (1-65535): ${PUBLIC_PORT}"
    exit 2
  fi
fi

if [[ "$TLS_MODE" == "http-lab" ]]; then
  PUBLIC_SCHEME="http"
  PRIVATE_REGISTRY_SCHEME="http"
  PRIVATE_REGISTRY_BIND_ADDR="127.0.0.1"
else
  PUBLIC_SCHEME="https"
  PRIVATE_REGISTRY_SCHEME="https"
  PRIVATE_REGISTRY_BIND_ADDR="0.0.0.0"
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

# Optional external/OpenStack-side Harbor/OCI registry target for seed pushes (no built-in platform registry)
PRIVATE_REGISTRY_HOST=""
if [[ -n "$PRIVATE_REGISTRY" ]]; then
  if [[ "$PRIVATE_REGISTRY" =~ ^\[([0-9A-Fa-f:]+)\]:([0-9]{1,5})$ ]]; then
    PRIVATE_REGISTRY_HOST="${BASH_REMATCH[1]}"
  elif [[ "$PRIVATE_REGISTRY" =~ ^([^:]+):([0-9]{1,5})$ ]]; then
    PRIVATE_REGISTRY_HOST="${BASH_REMATCH[1]}"
  else
    PRIVATE_REGISTRY_HOST="$PRIVATE_REGISTRY"
  fi
fi

# Build combined TLS SAN list (include PUBLIC_HOST_ONLY + optional --tls-san)
COMBINED_TLS_SAN="$PUBLIC_HOST_ONLY"
if [[ -n "$TLS_SAN" ]]; then
  COMBINED_TLS_SAN="${COMBINED_TLS_SAN},${TLS_SAN}"
fi

# Read metadata from bundle-manifest.json if present (no jq required)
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

read_manifest_section_field() {
  local section="$1"
  local key="$2"
  local default_val="$3"
  local manifest="${BUNDLE_DIR}/bundle-manifest.json"
  if [[ -r "$manifest" ]]; then
    local val
    val=$(awk -F'"' -v sec="$section" -v k="$key" '
      $2 == sec && $0 ~ /\{/ { in_sec = 1; next }
      in_sec && $0 ~ /\}/ { in_sec = 0; next }
      in_sec && $2 == k { print $4; exit }
    ' "$manifest" 2>/dev/null || true)
    if [[ -n "$val" ]]; then
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$default_val"
}

IMAGE_TAG=$(read_manifest_field "imageTag" "openstack-release")
KEYCLOAK_TAG=$(read_manifest_field "keycloakTag" "26.8.2")
OPENSTACK_PROVIDER_VERSION=$(read_manifest_section_field "openstackProvider" "version" "3.5.1")
OPENSTACK_PROVIDER_SHA256=$(read_manifest_section_field "openstackProvider" "sha256" "")

# Offline-safe KEYCLOAK_IMAGE selection (P0-2):
# cyber-range-keycloak:<tag> extends quay.io/keycloak/keycloak:<tag> and includes kcadm.sh,
# so keycloak-bootstrap works 100% offline without pulling from quay.io.
KEYCLOAK_IMAGE_REF="cyber-range-keycloak:${KEYCLOAK_TAG}"
if [[ -f "${BUNDLE_DIR}/images/keycloak-upstream.tar" || -f "${BUNDLE_DIR}/images/keycloak-upstream.tar.gz" ]]; then
  KEYCLOAK_IMAGE_REF="quay.io/keycloak/keycloak:${KEYCLOAK_TAG}"
fi

# Locate TLS script (prefer bundle's verified copy)
TLS_SCRIPT="${BUNDLE_DIR}/scripts/generate-internal-tls.sh"
if [[ ! -x "$TLS_SCRIPT" ]]; then
  TLS_SCRIPT="${SCRIPT_DIR}/generate-internal-tls.sh"
fi

BUNDLE_PROVIDER_MIRROR="${BUNDLE_DIR}/provider-mirror"
TARGET_PROVIDER_MIRROR="${DATA_DIR%/}/provider-mirror"
TARGET_TLS_DIR="${DATA_DIR%/}/tls"
TARGET_CADDY_DIR="${DATA_DIR%/}/caddy"
if [[ "$TLS_MODE" == "http-lab" ]]; then
  TARGET_CADDYFILE="${TARGET_CADDY_DIR}/Caddyfile.http-lab"
else
  TARGET_CADDYFILE="${TARGET_CADDY_DIR}/Caddyfile.internal-tls"
fi
TARGET_ENV_FILE="${DEPLOY_DIR%/}/.env"

COMPOSE_FILES=(
  "${DEPLOY_DIR%/}/docker-compose.yml"
  "${DEPLOY_DIR%/}/docker-compose.images.yml"
  "${DEPLOY_DIR%/}/docker-compose.openstack.yml"
)

# Helper to build Caddyfile content for chosen TLS mode
# Keeps 100% route & security parity with canonical Caddyfile.openstack / Caddyfile.openstack.http.
render_caddyfile() {
  local out_file="$1"

  if [[ "$TLS_MODE" == "http-lab" ]]; then
    cat > "$out_file" <<EOF
# Generated by ${SCRIPT_NAME} (tls-mode=http-lab — ISOLATED LAB ONLY)
# Exposes :80 via caddy-direct (COMPOSE_PROFILES=direct-tls); never starts cloudflared.
{
	auto_https off
}

:80 {
EOF
    cat >> "$out_file" <<'EOF'
	encode zstd gzip

	# Allow container-host one-time TLS bootstrap callback strictly from allowed source IPs
	# (case-insensitive match for path /api/internal/openstack/container-hosts/bootstrap-tls).
	@bootstrap_tls {
		path_regexp (?i)^/api/internal/openstack/container-hosts/bootstrap-tls$
		remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}
	}

	# Block external access to internal-only API routes, case-insensitively.
	@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)

	@container_proxy path_regexp container_proxy ^/container-proxy/([A-Za-z0-9_.-]+)(/.*)?$

	route {
		# Streaming image import uploads (large qcow2/raw/vmdk bodies and extended timeouts).
		handle /api/admin/image-imports/* {
			request_body {
				max_size {$CADDY_IMAGE_IMPORT_MAX_BODY:50GB}
			}
			uri strip_prefix /api
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 30s
					read_timeout 2h
					write_timeout 2h
					response_header_timeout 2h
				}
			}
		}

		handle @bootstrap_tls {
			rewrite * /internal/openstack/container-hosts/bootstrap-tls
			reverse_proxy api:3001 {
				header_up X-Real-IP {remote_host}
				header_up X-Forwarded-Proto http
			}
		}

		handle @internal_block {
			respond "Forbidden" 403
		}

		handle_path /api/* {
			reverse_proxy api:3001
		}

		# OpenStack container interactive WebSocket exec terminal (single-use HMAC exec token).
		handle /ws/openstack/containers/* {
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 15s
					read_timeout 0
					write_timeout 0
				}
			}
		}

		# Authenticated single-container HTTP/WebSocket reverse proxy.
		handle @container_proxy {
		route {
			request_header -X-Container-Upstream
			request_header -X-Container-Owner-Id
			forward_auth api:3001 {
				uri /internal/openstack/containers/proxy-auth
				header_up -Upgrade
				header_up -Connection
				header_up X-Forwarded-Uri {http.request.orig_uri}
				copy_headers X-Container-Upstream X-Container-Owner-Id
			}
			request_header -Authorization
			request_header Cookie `(?:^|;\s*)(?:cr_cproxy|cr_vproxy)=[^;]*` ""
			request_header Cookie `^;\s*` ""
			@empty_cookie header_regexp Cookie `^\s*$`
			request_header @empty_cookie -Cookie
			@container_proxy_root expression `{re.container_proxy.2} == ""`
			rewrite @container_proxy_root /
			@container_proxy_sub expression `{re.container_proxy.2} != ""`
			rewrite @container_proxy_sub {re.container_proxy.2}
			reverse_proxy {http.request.header.X-Container-Upstream} {
				flush_interval -1
				header_up -Authorization
				header_up -X-Container-Upstream
				header_up -X-Container-Owner-Id
				header_up X-Real-IP {remote_host}
				header_up X-Forwarded-Proto http
				header_up X-Forwarded-For {remote_host}
				transport http {
					dial_timeout 15s
					read_timeout 0
					write_timeout 0
				}
			}
		}
	}

	# OpenStack Nova noVNC dynamic multi-cloud proxy (WebSocket Upgrade + prefix strip + forward_auth).
	handle_path /vnc-proxy/* {
		route {
			request_header -X-Vnc-Upstream
			request_header -X-Vnc-Upstream-Scheme
			forward_auth api:3001 {
				uri /internal/openstack/vnc-proxy-auth
				header_up -Upgrade
				header_up -Connection
				header_up X-Forwarded-Uri {http.request.orig_uri}
				copy_headers X-Vnc-Upstream X-Vnc-Upstream-Scheme
			}
			@vnc_https {
				header X-Vnc-Upstream *
				header X-Vnc-Upstream-Scheme https
			}
			handle @vnc_https {
				reverse_proxy {http.request.header.X-Vnc-Upstream} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin https://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto https
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						tls
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
			@vnc_http header X-Vnc-Upstream *
			handle @vnc_http {
				reverse_proxy {http.request.header.X-Vnc-Upstream} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin http://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto http
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
			handle {
				reverse_proxy {$OPENSTACK_NOVNC_UPSTREAM:host.docker.internal:6080} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin http://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto http
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
		}
	}

	handle /realms/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto http
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

	handle /resources/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto http
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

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
}
EOF
  else
    local https_redir_target="https://{host}{uri}"
    if [[ -n "$PUBLIC_PORT" && "$PUBLIC_PORT" != "443" ]]; then
      https_redir_target="https://${PUBLIC_HOST_ONLY}:${PUBLIC_PORT}{uri}"
    fi
    cat > "$out_file" <<EOF
# Generated by ${SCRIPT_NAME} (tls-mode=${TLS_MODE})
{
	auto_https disable_redirects
	default_sni ${PUBLIC_HOST_ONLY}
}

http://${PUBLIC_HOST_ONLY} {
	redir ${https_redir_target} 308
}

https://${PUBLIC_HOST_ONLY} {
	tls /etc/caddy/tls/fullchain.pem /etc/caddy/tls/server.key
EOF
    cat >> "$out_file" <<'EOF'
	encode zstd gzip

	# Allow container-host one-time TLS bootstrap callback strictly from allowed source IPs
	# (case-insensitive match for path /api/internal/openstack/container-hosts/bootstrap-tls).
	@bootstrap_tls {
		path_regexp (?i)^/api/internal/openstack/container-hosts/bootstrap-tls$
		remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}
	}

	# Block external access to internal-only API routes, case-insensitively.
	@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)

	@container_proxy path_regexp container_proxy ^/container-proxy/([A-Za-z0-9_.-]+)(/.*)?$

	route {
		# Streaming image import uploads (large qcow2/raw/vmdk bodies and extended timeouts).
		handle /api/admin/image-imports/* {
			request_body {
				max_size {$CADDY_IMAGE_IMPORT_MAX_BODY:50GB}
			}
			uri strip_prefix /api
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 30s
					read_timeout 2h
					write_timeout 2h
					response_header_timeout 2h
				}
			}
		}

		handle @bootstrap_tls {
			rewrite * /internal/openstack/container-hosts/bootstrap-tls
			reverse_proxy api:3001 {
				header_up X-Real-IP {remote_host}
				header_up X-Forwarded-Proto {http.request.scheme}
			}
		}

		handle @internal_block {
			respond "Forbidden" 403
		}

		handle_path /api/* {
			reverse_proxy api:3001
		}

		# OpenStack container interactive WebSocket exec terminal (single-use HMAC exec token).
		handle /ws/openstack/containers/* {
			reverse_proxy api:3001 {
				flush_interval -1
				transport http {
					dial_timeout 15s
					read_timeout 0
					write_timeout 0
				}
			}
		}

		# Authenticated single-container HTTP/WebSocket reverse proxy.
		handle @container_proxy {
		route {
			request_header -X-Container-Upstream
			request_header -X-Container-Owner-Id
			forward_auth api:3001 {
				uri /internal/openstack/containers/proxy-auth
				header_up -Upgrade
				header_up -Connection
				header_up X-Forwarded-Uri {http.request.orig_uri}
				copy_headers X-Container-Upstream X-Container-Owner-Id
			}
			request_header -Authorization
			request_header Cookie `(?:^|;\s*)(?:cr_cproxy|cr_vproxy)=[^;]*` ""
			request_header Cookie `^;\s*` ""
			@empty_cookie header_regexp Cookie `^\s*$`
			request_header @empty_cookie -Cookie
			@container_proxy_root expression `{re.container_proxy.2} == ""`
			rewrite @container_proxy_root /
			@container_proxy_sub expression `{re.container_proxy.2} != ""`
			rewrite @container_proxy_sub {re.container_proxy.2}
			reverse_proxy {http.request.header.X-Container-Upstream} {
				flush_interval -1
				header_up -Authorization
				header_up -X-Container-Upstream
				header_up -X-Container-Owner-Id
				header_up X-Real-IP {remote_host}
				header_up X-Forwarded-Proto {http.request.scheme}
				header_up X-Forwarded-For {remote_host}
				transport http {
					dial_timeout 15s
					read_timeout 0
					write_timeout 0
				}
			}
		}
	}

	# OpenStack Nova noVNC dynamic multi-cloud proxy (WebSocket Upgrade + prefix strip + forward_auth).
	handle_path /vnc-proxy/* {
		route {
			request_header -X-Vnc-Upstream
			request_header -X-Vnc-Upstream-Scheme
			forward_auth api:3001 {
				uri /internal/openstack/vnc-proxy-auth
				header_up -Upgrade
				header_up -Connection
				header_up X-Forwarded-Uri {http.request.orig_uri}
				copy_headers X-Vnc-Upstream X-Vnc-Upstream-Scheme
			}
			@vnc_https {
				header X-Vnc-Upstream *
				header X-Vnc-Upstream-Scheme https
			}
			handle @vnc_https {
				reverse_proxy {http.request.header.X-Vnc-Upstream} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin https://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto https
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						tls
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
			@vnc_http header X-Vnc-Upstream *
			handle @vnc_http {
				reverse_proxy {http.request.header.X-Vnc-Upstream} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin http://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto http
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
			handle {
				reverse_proxy {$OPENSTACK_NOVNC_UPSTREAM:host.docker.internal:6080} {
					flush_interval -1
					header_up -X-Vnc-Upstream
					header_up -X-Vnc-Upstream-Scheme
					header_up Host {http.request.hostport}
					header_up Origin http://{http.request.hostport}
					header_up X-Real-IP {remote_host}
					header_up X-Forwarded-Host {http.request.hostport}
					header_up X-Forwarded-Proto http
					header_up X-Forwarded-For {remote_host}
					header_up X-Forwarded-Prefix /vnc-proxy
					transport http {
						dial_timeout 15s
						read_timeout 0
						write_timeout 0
					}
				}
			}
		}
	}

	handle /realms/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto {http.request.scheme}
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

	handle /resources/* {
		reverse_proxy keycloak:8080 {
			header_up X-Forwarded-Proto {http.request.scheme}
			header_up X-Forwarded-Host {http.request.hostport}
		}
	}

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
}
EOF
  fi
}

# Print dry-run plan and exit cleanly
if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] All SHA256SUMS checks passed."
  log_info "[dry-run] Installation plan:"
  log_info "  - Bundle dir:               ${BUNDLE_DIR}"
  log_info "  - Image tag / Keycloak:     ${IMAGE_TAG} / ${KEYCLOAK_IMAGE_REF}"
  log_info "  - Public host / Origin:     ${PUBLIC_HOST} (${PUBLIC_ORIGIN}, SNI=${PUBLIC_HOST_ONLY})"
  log_info "  - Auth / RBAC default:      PLATFORM_AUTH_MODE=keycloak (cyber-range + platform-browser-login + keycloak-provisioner + first-admin bootstrap), PLATFORM_RBAC_MODE=enforce"
  log_info "  - Keycloak hostname:        ${KEYCLOAK_ORIGIN} (OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range)"
  log_info "  - Data directory:           ${DATA_DIR}"
  log_info "  - Deploy directory:         ${DEPLOY_DIR}"
  log_info "  - Compose profile:          direct-tls (never activates quick-tunnel/cloudflared)"
  log_info "  - TLS mode:                 ${TLS_MODE}"
  log_info "  - TLS SANs:                 ${COMBINED_TLS_SAN}"
  log_info "  - TLS cert directory:       ${TARGET_TLS_DIR}"
  log_info "  - Caddyfile target:         ${TARGET_CADDYFILE}"
  log_info "  - OpenStack noVNC upstream: ${OPENSTACK_NOVNC_UPSTREAM:-<disabled>} (route: /vnc-proxy/*)"
  log_info "  - Swift storage enabled:    ${SWIFT_ENABLED} (teaching attachments: TEACHING_ATTACHMENT_STORAGE=local, container path=/var/lib/cyber-range/teaching-attachments)"
  log_info "  - Container registry:       ${PRIVATE_REGISTRY:-<configured per OpenStack cloud account (Harbor on OpenStack side)>}"
  log_info "  - Provider mirror target:   ${TARGET_PROVIDER_MIRROR}"
  log_info "  - Platform image tarballs:"
  if [[ -d "${BUNDLE_DIR}/images" ]]; then
    find "${BUNDLE_DIR}/images" -maxdepth 1 -type f \( -name '*.tar' -o -name '*.tar.gz' \) | sort | while IFS= read -r img_tar; do
      log_info "      * $(basename "$img_tar")"
    done
  fi
  log_info "  - High-entropy secrets to generate in ${TARGET_ENV_FILE} (mode 0600, atomic write):"
  log_info "      POSTGRES_PASSWORD, KEYCLOAK_DB_PASSWORD, KEYCLOAK_ADMIN_PASSWORD, ADMIN_PASSWORD,"
  log_info "      ADMIN_TOKEN, PLATFORM_IMAGE_SECRET_KEY, CLOUD_CREDENTIALS_ENCRYPTION_KEY,"
  log_info "      IDENTITY_CREDENTIAL_ENCRYPTION_KEY, KEYCLOAK_ADMIN_CLIENT_SECRET, MCP_OIDC_CLIENT_SECRET,"
  log_info "      MCP_SMOKE_CLIENT_SECRET, MCP_SMOKE_OIDC_CLIENT_SECRET, OIDC_UNIFIED_CLIENT_SECRET,"
  log_info "      KEYCLOAK_PROVISIONER_CLIENT_SECRET, OIDC_MCP_DELEGATION_KEY, OIDC_MCP_BROKER_KEY"
  log_info "  - Compose stack files (docker-compose.openstack.yml pins offline billing-worker; pure control-plane without built-in registry):"
  for cf in "${COMPOSE_FILES[@]}"; do
    if [[ -f "$cf" ]]; then
      log_info "      * ${cf} [present]"
    else
      log_info "      * ${cf} [missing - ensure OpenStack overlay branch is merged in deploy-dir]"
    fi
  done
  if [[ "$SKIP_SEED_PUSH" -eq 0 && -n "$PRIVATE_REGISTRY" && -d "${BUNDLE_DIR}/seed-images" ]]; then
    log_info "  - Seed challenge images would be loaded and pushed to ${PRIVATE_REGISTRY_SCHEME}://${PRIVATE_REGISTRY}"
  else
    log_info "  - Seed challenge images push: skipped (deploy Harbor on OpenStack side or pass --private-registry)"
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
  "${DATA_DIR%/}/teaching-attachments" \
  "${DATA_DIR%/}/backups" \
  "${DATA_DIR%/}/opentofu-workspaces" \
  "${DATA_DIR%/}/postgres" \
  "${DATA_DIR%/}/keycloak-postgres" \
  "${DATA_DIR%/}/caddy-data" \
  "${DATA_DIR%/}/caddy-config" \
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

  # Fallback KEYCLOAK_IMAGE_REF to cyber-range-keycloak:<tag> if upstream image is not loaded (P0-2)
  if [[ "$KEYCLOAK_IMAGE_REF" != "cyber-range-keycloak:${KEYCLOAK_TAG}" ]] \
     && ! docker image inspect "$KEYCLOAK_IMAGE_REF" >/dev/null 2>&1; then
    KEYCLOAK_IMAGE_REF="cyber-range-keycloak:${KEYCLOAK_TAG}"
    log_info "Upstream Keycloak image not loaded; using offline ${KEYCLOAK_IMAGE_REF} for keycloak-bootstrap."
  fi
else
  log_info "Skipping docker load (--skip-docker-load)."
fi

# 5. Configure TLS certificates, host Docker CA trust, and Caddyfile
if [[ "$TLS_MODE" == "internal-ca" ]]; then
  if [[ -f "${TARGET_TLS_DIR}/server.crt" && -f "${TARGET_TLS_DIR}/server.key" ]]; then
    log_info "Reusing existing TLS certificates in ${TARGET_TLS_DIR} (idempotent)."
  else
    "$TLS_SCRIPT" \
      --output-dir "$TARGET_TLS_DIR" \
      --host "$PUBLIC_HOST_ONLY" \
      --san "$COMBINED_TLS_SAN"
  fi
elif [[ "$TLS_MODE" == "custom-ca" ]]; then
  tls_args=(--output-dir "$TARGET_TLS_DIR" --force)
  if [[ -n "$CUSTOM_SERVER_CERT" && -n "$CUSTOM_SERVER_KEY" ]]; then
    tls_args+=(--import-server-cert "$CUSTOM_SERVER_CERT" --import-server-key "$CUSTOM_SERVER_KEY")
    if [[ -n "$CUSTOM_CA_CERT" ]]; then
      tls_args+=(--import-ca-cert "$CUSTOM_CA_CERT")
    fi
  else
    tls_args+=(--host "$PUBLIC_HOST_ONLY" --san "$COMBINED_TLS_SAN" --import-ca-cert "$CUSTOM_CA_CERT" --import-ca-key "$CUSTOM_CA_KEY")
  fi
  "$TLS_SCRIPT" "${tls_args[@]}"
else
  log_warn "TLS mode is 'http-lab'. Plain HTTP is intended ONLY for isolated lab testing."
fi

# Install ca.crt into host Docker trust store only when an external registry endpoint is explicitly targeted
if [[ -n "$PRIVATE_REGISTRY" && "$TLS_MODE" != "http-lab" && -f "${TARGET_TLS_DIR}/ca.crt" ]]; then
  HOST_DOCKER_CERT_DIR="${DOCKER_CERTS_BASE_DIR%/}/${PRIVATE_REGISTRY}"
  if mkdir -p "$HOST_DOCKER_CERT_DIR" 2>/dev/null && install -m 0644 "${TARGET_TLS_DIR}/ca.crt" "${HOST_DOCKER_CERT_DIR}/ca.crt" 2>/dev/null; then
    log_info "Installed internal CA into Docker trust store: ${HOST_DOCKER_CERT_DIR}/ca.crt"
  else
    log_warn "Could not write ${HOST_DOCKER_CERT_DIR}/ca.crt (run as root or pass --docker-certs-dir)."
    log_warn "Manual command: sudo install -D -m 0644 ${TARGET_TLS_DIR}/ca.crt ${HOST_DOCKER_CERT_DIR}/ca.crt"
  fi
fi

# Preserve existing customized Caddyfile when preserving existing .env (P1-1)
if [[ -f "$TARGET_ENV_FILE" && -f "$TARGET_CADDYFILE" && "$FORCE_ENV" -ne 1 ]]; then
  log_info "Existing ${TARGET_CADDYFILE} found alongside preserved .env; keeping existing Caddyfile (pass --force-env to regenerate)."
else
  render_caddyfile "$TARGET_CADDYFILE"
  chmod 0644 "$TARGET_CADDYFILE"
  log_info "Wrote Caddy configuration: ${TARGET_CADDYFILE}"
fi

# 6. Atomically generate .env with high-entropy random secrets (mode 0600)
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
  KC_PROVISIONER_SEC=$(rand_hex_32)
  MCP_DELEGATION_KEY=$(rand_hex_32)
  MCP_BROKER_KEY=$(rand_hex_32)

  # practical-attachment-store.ts only supports local / local-preview / oss (never swift);
  # keep TEACHING_ATTACHMENT_STORAGE=local even when OPENSTACK_SWIFT_ENABLED=true.
  ATTACHMENT_STORAGE="local"

  if [[ "$TLS_MODE" == "http-lab" ]]; then
    CADDY_HTTP_PORT_VAL="${PUBLIC_PORT:-80}"
    CADDY_HTTPS_PORT_VAL="443"
  else
    CADDY_HTTP_PORT_VAL="80"
    CADDY_HTTPS_PORT_VAL="${PUBLIC_PORT:-443}"
  fi

  NOVNC_PUBLIC_BASE_URL=""
  if [[ -n "$OPENSTACK_NOVNC_UPSTREAM" ]]; then
    NOVNC_PUBLIC_BASE_URL="${PUBLIC_ORIGIN}/vnc-proxy"
  fi

  # Never activate quick-tunnel (cloudflared) in offline deployments (P0-3)
  COMPOSE_PROFILES_VAL="direct-tls"

  ENV_TMP="${DEPLOY_DIR%/}/.env.tmp.$$"
  (
    umask 077
    cat > "$ENV_TMP" <<EOF
# Generated by ${SCRIPT_NAME} at $(date -u +%Y-%m-%dT%H:%M:%SZ)
# File permissions MUST remain 0600. Do NOT commit to Git.

NODE_ENV=production
COMPOSE_PROJECT_NAME=cyber_range_openstack
COMPOSE_PROFILES=${COMPOSE_PROFILES_VAL}

CYBER_RANGE_IMAGE_TAG=${IMAGE_TAG}
KEYCLOAK_IMAGE=${KEYCLOAK_IMAGE_REF}
KEYCLOAK_THEME_IMAGE=cyber-range-keycloak:${KEYCLOAK_TAG}
OPENTOFU_IMAGE=ghcr.io/opentofu/opentofu:1.13.1-minimal

CYBER_RANGE_DATA_DIR=${DATA_DIR%/}
OPENSTACK_PROVIDER_MIRROR_HOST_PATH=${TARGET_PROVIDER_MIRROR}
OPENSTACK_PROVIDER_VERSION=${OPENSTACK_PROVIDER_VERSION}
OPENSTACK_PROVIDER_SHA256=${OPENSTACK_PROVIDER_SHA256}
OPENSTACK_PROVIDER_ZIP_PATH=/var/lib/cyber-range/provider-mirror/registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip
OPENTOFU_WORKSPACES_ROOT=/var/lib/cyber-range/workspaces

CADDY_PUBLIC_HOST=${PUBLIC_HOST_ONLY}
CADDY_HTTP_PORT=${CADDY_HTTP_PORT_VAL}
CADDY_HTTPS_PORT=${CADDY_HTTPS_PORT_VAL}
TLS_MODE=${TLS_MODE}
TLS_CERT_DIR=${TARGET_TLS_DIR}
CADDY_OPENSTACK_CONFIG=${TARGET_CADDYFILE}

WEB_PORT=3000
WEB_BIND_ADDRESS=127.0.0.1
API_PORT=3001
API_BIND_ADDRESS=127.0.0.1
MCP_PORT=8787
MCP_BIND_ADDRESS=127.0.0.1
KEYCLOAK_PORT=8080
KEYCLOAK_BIND_ADDRESS=127.0.0.1

PLATFORM_PUBLIC_URL=${PUBLIC_ORIGIN}
WEB_PUBLIC_URL=${PUBLIC_ORIGIN}
NEXT_PUBLIC_API_BASE_URL=/api
PLATFORM_API_BASE_URL=http://api:3001
IMAGE_IMPORT_ALLOWED_ORIGINS=${PUBLIC_ORIGIN}

KEYCLOAK_REALM=cyber-range
KEYCLOAK_HOSTNAME=${KEYCLOAK_ORIGIN}
KC_PROXY_HEADERS=xforwarded
KEYCLOAK_FEATURES=token-exchange:v1,admin-fine-grained-authz:v1
KEYCLOAK_ADMIN_USERNAME=kc-admin
KEYCLOAK_ADMIN_PASSWORD=${KC_ADMIN_PASS}
KEYCLOAK_DB_NAME=keycloak
KEYCLOAK_DB_USER=keycloak
KEYCLOAK_DB_PASSWORD=${KC_DB_PASS}

OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range
NEXT_PUBLIC_OIDC_ISSUER=${KEYCLOAK_ORIGIN}/realms/cyber-range
PLATFORM_OIDC_CLIENT_ID=cyber-range
OIDC_PUBLIC_CLIENT_ID=cyber-range
NEXT_PUBLIC_OIDC_CLIENT_ID=cyber-range
OIDC_JWKS_URL=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/certs
OIDC_TOKEN_ENDPOINT=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/token
KEYCLOAK_ADMIN_BASE_URL=http://keycloak:8080
KEYCLOAK_ADMIN_CLIENT_ID=platform-admin
KEYCLOAK_ADMIN_CLIENT_SECRET=${KC_ADMIN_CLIENT_SEC}

PLATFORM_AUTH_MODE=keycloak
NEXT_PUBLIC_PLATFORM_AUTH_MODE=keycloak
PLATFORM_RBAC_MODE=enforce
OIDC_UNIFIED_CLIENT_ID=cyber-range
OIDC_UNIFIED_CLIENT_UUID=bc0e793f-4d21-4c8c-8d49-16d664b2ec50
OIDC_UNIFIED_CLIENT_SECRET=${UNIFIED_CLIENT_SEC}
OIDC_UNIFIED_WEB_ORIGIN=${PUBLIC_ORIGIN}
OIDC_UNIFIED_WEB_REDIRECT_URI=${PUBLIC_ORIGIN}/admin/callback
OIDC_MCP_PUBLIC_ORIGIN=${PUBLIC_ORIGIN}
OIDC_MCP_DELEGATION_KEY=${MCP_DELEGATION_KEY}
OIDC_MCP_BROKER_KEY=${MCP_BROKER_KEY}
KEYCLOAK_PROVISIONER_CLIENT_ID=keycloak-provisioner
KEYCLOAK_PROVISIONER_CLIENT_SECRET=${KC_PROVISIONER_SEC}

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
OPENSTACK_NOVNC_PUBLIC_BASE_URL=${NOVNC_PUBLIC_BASE_URL}

# Container registries (Harbor + Swift / OCI) live on the OpenStack side and are configured per OpenStack cloud account.
OPENSTACK_REGISTRY_URL=
OPENSTACK_PRIVATE_REGISTRY_PULL_HOST=
OPENSTACK_REGISTRY_USERNAME=
OPENSTACK_REGISTRY_PASSWORD=

OPENSTACK_SWIFT_ENABLED=${SWIFT_ENABLED}
TEACHING_ATTACHMENT_STORAGE=${ATTACHMENT_STORAGE}
TEACHING_ATTACHMENT_ENVIRONMENT=production
TEACHING_ATTACHMENT_LOCAL_ROOT=/var/lib/cyber-range/teaching-attachments
PLATFORM_BACKUP_LOCAL_DIR=/var/lib/cyber-range/backups
EOF
    chmod 0600 "$ENV_TMP"
  )
  mv "$ENV_TMP" "$TARGET_ENV_FILE"
  log_info "Atomically generated ${TARGET_ENV_FILE} with high-entropy secrets (mode 0600)."
fi

# 7. Verify loaded offline images, start platform stack & verify health checks (P1-2)
wait_http_ok() {
  local label="$1"
  local url="$2"
  local retries="${3:-30}"
  local delay="${4:-2}"
  local cacert="${5:-}"
  local attempt=1
  while [[ "$attempt" -le "$retries" ]]; do
    if [[ -n "$cacert" ]]; then
      if curl -fsS --max-time 5 --cacert "$cacert" "$url" >/dev/null 2>&1; then
        log_info "Health check passed: ${label} (${url})"
        return 0
      fi
    else
      if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
        log_info "Health check passed: ${label} (${url})"
        return 0
      fi
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
  log_err "Health check timed out: ${label} (${url})"
  return 1
}

verify_required_docker_images() {
  local required_images=(
    "postgres:16-alpine"
    "${KEYCLOAK_IMAGE_REF}"
    "cyber-range-keycloak:${KEYCLOAK_TAG}"
    "cyber-range-api:${IMAGE_TAG}"
    "cyber-range-provisioner-worker:${IMAGE_TAG}"
    "cyber-range-web:${IMAGE_TAG}"
    "cyber-range-mcp:${IMAGE_TAG}"
    "caddy:2.10-alpine"
  )
  local missing=0
  local img
  for img in "${required_images[@]}"; do
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      log_err "Required offline Docker image is not loaded locally: ${img}"
      missing=$((missing + 1))
    fi
  done
  if [[ "$missing" -gt 0 ]]; then
    log_err "${missing} required offline image(s) missing. Run without --skip-docker-load or load them before startup."
    exit 1
  fi
  log_info "All required offline runtime Docker images verified (including API image used by billing-worker via docker-compose.openstack.yml)."
}

if [[ "$SKIP_START" -eq 0 ]]; then
  for cf in "${COMPOSE_FILES[@]}"; do
    if [[ ! -f "$cf" ]]; then
      log_err "Required compose file missing: ${cf}"
      log_err "Ensure --deploy-dir points to deploy/current-system with docker-compose.openstack.yml (which pins billing-worker offline)."
      exit 1
    fi
  done

  verify_required_docker_images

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
  wait_http_ok "Web UI" "http://127.0.0.1:3000/runtime-config.json" 30 2

  log_info "Verifying idempotent Prisma database migrations (prisma migrate deploy)..."
  docker compose \
    --env-file "$TARGET_ENV_FILE" \
    -f "${COMPOSE_FILES[0]}" \
    -f "${COMPOSE_FILES[1]}" \
    -f "${COMPOSE_FILES[2]}" \
    exec -T api pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy

  SYNC_KC_SCRIPT="${BUNDLE_DIR}/scripts/sync-keycloak-realm.sh"
  if [[ ! -x "$SYNC_KC_SCRIPT" && -x "${SCRIPT_DIR}/../deploy/sync-keycloak-realm.sh" ]]; then
    SYNC_KC_SCRIPT="${SCRIPT_DIR}/../deploy/sync-keycloak-realm.sh"
  fi
  if [[ -x "$SYNC_KC_SCRIPT" ]]; then
    log_info "Reconciling live Keycloak realm & OIDC client settings (fresh install & upgrade safe)..."
    "$SYNC_KC_SCRIPT" \
      --public-url "$PUBLIC_ORIGIN" \
      --env-file "$TARGET_ENV_FILE" \
      --compose-dir "$DEPLOY_DIR" \
      --compose-file "${COMPOSE_FILES[0]}" \
      --compose-file "${COMPOSE_FILES[1]}" \
      --compose-file "${COMPOSE_FILES[2]}"
  else
    log_warn "sync-keycloak-realm.sh not found; skipping live Keycloak realm reconciliation."
  fi

  # Idempotent unified-mode first-boot bootstrap:
  #   1) Ensures dedicated keycloak-provisioner service-account client (for creating class learners)
  #   2) On a brand-new installation (single unbound/pending admin seed in Postgres + 0 human users
  #      in Keycloak), creates ADMIN_USERNAME with ADMIN_PASSWORD + cyber-range admin role, binds
  #      PlatformUser(id='admin') to (oidcIssuer, oidcSubject), and activates legacy-admin-admin.
  #   All secrets are streamed via stdin (.env file) to the api container — never passed in argv.
  read_target_env_val() {
    local k="$1"
    awk -v key="$k" '
      /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
      {
        line = $0
        sub(/^[[:space:]]*export[[:space:]]+/, "", line)
        idx = index(line, "=")
        if (idx == 0) next
        name = substr(line, 1, idx - 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
        if (name != key) next
        val = substr(line, idx + 1)
        sub(/\r$/, "", val)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        if ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") ||
            (substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'")) {
          val = substr(val, 2, length(val) - 2)
        }
        res = val
      }
      END { if (res != "") print res }
    ' "$TARGET_ENV_FILE"
  }

  EFFECTIVE_AUTH_MODE=$(read_target_env_val "PLATFORM_AUTH_MODE" || true)
  if [[ "$EFFECTIVE_AUTH_MODE" == "keycloak" ]]; then
    PG_USER_BOOT=$(read_target_env_val "POSTGRES_USER" || true); PG_USER_BOOT="${PG_USER_BOOT:-postgres}"
    PG_DB_BOOT=$(read_target_env_val "POSTGRES_DB" || true); PG_DB_BOOT="${PG_DB_BOOT:-cyber_range}"
    BOOT_OIDC_ISSUER=$(read_target_env_val "OIDC_ISSUER" || true)
    BOOT_OIDC_ISSUER="${BOOT_OIDC_ISSUER:-${KEYCLOAK_ORIGIN}/realms/cyber-range}"
    BOOT_ADMIN_USER=$(read_target_env_val "ADMIN_USERNAME" || true); BOOT_ADMIN_USER="${BOOT_ADMIN_USER:-admin}"

    NEED_FIRST_ADMIN=$(docker compose \
      --env-file "$TARGET_ENV_FILE" \
      -f "${COMPOSE_FILES[0]}" \
      -f "${COMPOSE_FILES[1]}" \
      -f "${COMPOSE_FILES[2]}" \
      exec -T postgres psql -U "$PG_USER_BOOT" -d "$PG_DB_BOOT" -tA -v issuer="$BOOT_OIDC_ISSUER" <<'SQL'
SELECT CASE
  WHEN (SELECT COUNT(*) FROM "PlatformUser") = 1
   AND EXISTS (
     SELECT 1 FROM "PlatformUser" u
     JOIN "UserRoleAssignment" g
       ON g."userId" = u.id
      AND g.id = 'legacy-admin-admin'
      AND g."roleId" = 'role-platform-admin'
      AND g."scopeType" = 'platform'
      AND g."scopeId" = ''
      AND g."grantedByUserId" IS NULL
      AND g."revokedAt" IS NULL
     WHERE u.id = 'admin'
       AND u."isPlatformManager" = true
       AND u.status = 'active'
       AND g.status IN ('pending', 'active')
       AND (u."oidcSubject" IS NULL OR (g.status = 'pending' AND u."oidcIssuer" = :'issuer'))
   )
  THEN '1' ELSE '0'
END;
SQL
    )
    NEED_FIRST_ADMIN=$(printf '%s' "$NEED_FIRST_ADMIN" | tr -d '[:space:]')

    log_info "Ensuring unified Keycloak provisioner client & initial admin identity (idempotent, zero argv secrets)..."
    BOOT_SUBJECT=$(docker compose \
      --env-file "$TARGET_ENV_FILE" \
      -f "${COMPOSE_FILES[0]}" \
      -f "${COMPOSE_FILES[1]}" \
      -f "${COMPOSE_FILES[2]}" \
      exec -T api node -e '
const fs = require("node:fs");
const needFirstAdmin = process.argv[1] === "1";

function parseEnv(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cleaned = trimmed.replace(/^export\s+/, "");
    const idx = cleaned.indexOf("=");
    if (idx <= 0) continue;
    const k = cleaned.slice(0, idx).trim();
    let v = cleaned.slice(idx + 1).trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

async function fetchJson(url, options) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000), ...options });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, json, headers: res.headers };
}

async function main() {
  const env = parseEnv(fs.readFileSync(0, "utf8"));
  const base = (env.KEYCLOAK_ADMIN_BASE_URL || "http://keycloak:8080").replace(/\/+$/, "");
  const realm = env.KEYCLOAK_REALM || "cyber-range";
  const kcUser = env.KEYCLOAK_ADMIN_USERNAME || "admin";
  const kcPass = env.KEYCLOAK_ADMIN_PASSWORD || "";
  if (!kcPass) throw new Error("KEYCLOAK_ADMIN_PASSWORD missing in .env");

  const tokenRes = await fetchJson(`${base}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: kcUser, password: kcPass }),
  });
  if (!tokenRes.ok || !tokenRes.json?.access_token) {
    throw new Error(`Keycloak admin auth failed (HTTP ${tokenRes.status}).`);
  }
  const token = tokenRes.json.access_token;
  const authGet = { Authorization: `Bearer ${token}` };
  const authJson = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const realmUrl = `${base}/admin/realms/${encodeURIComponent(realm)}`;

  // 1. Ensure dedicated keycloak-provisioner service-account client (never overwrites existing secret)
  const unifiedClientId = env.OIDC_UNIFIED_CLIENT_ID || "cyber-range";
  const provClientId = (env.KEYCLOAK_PROVISIONER_CLIENT_ID || "").trim();
  const provSecret = (env.KEYCLOAK_PROVISIONER_CLIENT_SECRET || "").trim();
  const provMappers = [
    {
      name: "identity-subject",
      protocol: "openid-connect",
      protocolMapper: "oidc-usermodel-property-mapper",
      config: {
        "access.token.claim": "true",
        "user.attribute": "id",
        "claim.name": "sub",
        "jsonType.label": "String",
        "id.token.claim": "true",
        "introspection.token.claim": "true",
      },
    },
    {
      name: "realm-management-roles",
      protocol: "openid-connect",
      protocolMapper: "oidc-usermodel-client-role-mapper",
      config: {
        "access.token.claim": "true",
        "usermodel.clientRoleMapping.clientId": "realm-management",
        "claim.name": "resource_access.realm-management.roles",
        "jsonType.label": "String",
        "multivalued": "true",
      },
    },
  ];
  if (provClientId && provSecret && provClientId !== unifiedClientId) {
    const provList = await fetchJson(`${realmUrl}/clients?clientId=${encodeURIComponent(provClientId)}`, { method: "GET", headers: authGet });
    if (!provList.ok || !Array.isArray(provList.json)) {
      throw new Error(`Failed to query provisioner client "${provClientId}" (HTTP ${provList.status}).`);
    }
    let prov = provList.json.find((c) => c && c.clientId === provClientId) || null;
    if (!prov) {
      const createProv = await fetchJson(`${realmUrl}/clients`, {
        method: "POST",
        headers: authJson,
        body: JSON.stringify({
          clientId: provClientId,
          name: "Platform Identity Provisioner",
          enabled: true,
          protocol: "openid-connect",
          publicClient: false,
          secret: provSecret,
          standardFlowEnabled: false,
          directAccessGrantsEnabled: false,
          serviceAccountsEnabled: true,
          redirectUris: [],
          webOrigins: [],
          protocolMappers: provMappers,
        }),
      });
      if (!createProv.ok) throw new Error(`Failed to create provisioner client (HTTP ${createProv.status}).`);
      const reloadProv = await fetchJson(`${realmUrl}/clients?clientId=${encodeURIComponent(provClientId)}`, { method: "GET", headers: authGet });
      if (!reloadProv.ok || !Array.isArray(reloadProv.json)) {
        throw new Error(`Failed to reload provisioner client "${provClientId}" (HTTP ${reloadProv.status}).`);
      }
      prov = reloadProv.json.find((c) => c && c.clientId === provClientId) || null;
      console.error(`[install] Provisioned Keycloak client "${provClientId}".`);
    }
    if (!prov?.id) throw new Error(`Provisioner client "${provClientId}" ID could not be resolved.`);

    const scopesRes = await fetchJson(`${realmUrl}/client-scopes`, { method: "GET", headers: authGet });
    if (!scopesRes.ok || !Array.isArray(scopesRes.json)) {
      throw new Error(`Failed to list client scopes (HTTP ${scopesRes.status}).`);
    }
    const kcAdminScope = scopesRes.json.find((s) => s && s.name === "kc-admin-api");
    if (!kcAdminScope?.id) throw new Error("Required client scope kc-admin-api not found in realm.");
    const curOpt = await fetchJson(`${realmUrl}/clients/${encodeURIComponent(prov.id)}/optional-client-scopes`, { method: "GET", headers: authGet });
    if (!curOpt.ok || !Array.isArray(curOpt.json)) {
      throw new Error(`Failed to read provisioner optional client scopes (HTTP ${curOpt.status}).`);
    }
    if (!curOpt.json.some((s) => s && s.name === "kc-admin-api")) {
      const putScope = await fetchJson(`${realmUrl}/clients/${encodeURIComponent(prov.id)}/optional-client-scopes/${encodeURIComponent(kcAdminScope.id)}`, { method: "PUT", headers: authGet });
      if (!putScope.ok) throw new Error(`Failed to attach kc-admin-api optional scope to provisioner client (HTTP ${putScope.status}).`);
    }

    const mappersUrl = `${realmUrl}/clients/${encodeURIComponent(prov.id)}/protocol-mappers/models`;
    const curMappers = await fetchJson(mappersUrl, { method: "GET", headers: authGet });
    if (!curMappers.ok || !Array.isArray(curMappers.json)) {
      throw new Error(`Failed to list provisioner protocol mappers (HTTP ${curMappers.status}).`);
    }
    for (const mapper of provMappers) {
      if (!curMappers.json.some((m) => m && m.name === mapper.name)) {
        const addMapper = await fetchJson(mappersUrl, { method: "POST", headers: authJson, body: JSON.stringify(mapper) });
        if (!addMapper.ok) throw new Error(`Failed to add provisioner protocol mapper "${mapper.name}" (HTTP ${addMapper.status}).`);
      }
    }

    const saRes = await fetchJson(`${realmUrl}/clients/${encodeURIComponent(prov.id)}/service-account-user`, { method: "GET", headers: authGet });
    if (!saRes.ok || !saRes.json?.id) throw new Error(`Failed to resolve provisioner service account user (HTTP ${saRes.status}).`);
    const rmList = await fetchJson(`${realmUrl}/clients?clientId=realm-management`, { method: "GET", headers: authGet });
    const rmClient = rmList.ok && Array.isArray(rmList.json) ? rmList.json.find((c) => c && c.clientId === "realm-management") : null;
    if (!rmClient?.id) throw new Error(`Failed to resolve realm-management client (HTTP ${rmList.status}).`);
    const rmRolesRes = await fetchJson(`${realmUrl}/clients/${encodeURIComponent(rmClient.id)}/roles`, { method: "GET", headers: authGet });
    if (!rmRolesRes.ok || !Array.isArray(rmRolesRes.json)) {
      throw new Error(`Failed to list realm-management roles (HTTP ${rmRolesRes.status}).`);
    }
    const desired = new Set(["view-users", "query-users", "manage-users", "query-clients", "view-clients", "view-realm"]);
    const toGrant = rmRolesRes.json.filter((r) => r && desired.has(r.name));
    if (toGrant.length !== desired.size) throw new Error("Missing expected realm-management roles for provisioner service account.");
    const grantProvRoles = await fetchJson(`${realmUrl}/users/${encodeURIComponent(saRes.json.id)}/role-mappings/clients/${encodeURIComponent(rmClient.id)}`, {
      method: "POST",
      headers: authJson,
      body: JSON.stringify(toGrant),
    });
    if (!grantProvRoles.ok) throw new Error(`Failed to grant realm-management roles to provisioner service account (HTTP ${grantProvRoles.status}).`);
  }

  // 2. Bootstrap initial admin user ONLY on a fresh installation with unbound/pending admin seed
  if (!needFirstAdmin) {
    return;
  }
  const adminUsername = (env.ADMIN_USERNAME || "admin").trim();
  const adminPassword = env.ADMIN_PASSWORD || "";
  const usersRes = await fetchJson(`${realmUrl}/users?max=100`, { method: "GET", headers: authGet });
  if (!usersRes.ok || !Array.isArray(usersRes.json)) {
    throw new Error(`Failed to query Keycloak users (HTTP ${usersRes.status}).`);
  }
  const humans = usersRes.json.filter((u) => u && !u.serviceAccountClientId && !String(u.username || "").startsWith("service-account-"));
  if (humans.length > 1 || (humans.length === 1 && humans[0].username !== adminUsername)) {
    console.error("[install] Existing human Keycloak users detected; skipping automatic first-admin bootstrap.");
    return;
  }
  const unifiedList = await fetchJson(`${realmUrl}/clients?clientId=${encodeURIComponent(unifiedClientId)}`, { method: "GET", headers: authGet });
  const unifiedClient = Array.isArray(unifiedList.json) ? unifiedList.json.find((c) => c && c.clientId === unifiedClientId) : null;
  if (!unifiedClient?.id) throw new Error(`Unified client "${unifiedClientId}" not found in realm "${realm}".`);
  const adminRoleRes = await fetchJson(`${realmUrl}/clients/${encodeURIComponent(unifiedClient.id)}/roles/admin`, { method: "GET", headers: authGet });
  if (!adminRoleRes.ok || !adminRoleRes.json?.id) throw new Error("Unified client admin role not found.");

  let subjectId = "";
  if (humans.length === 0) {
    if (!adminPassword || adminPassword === "change-me") {
      throw new Error("ADMIN_PASSWORD must be set to a strong password for initial admin bootstrap.");
    }
    const createRes = await fetchJson(`${realmUrl}/users`, {
      method: "POST",
      headers: authJson,
      body: JSON.stringify({
        username: adminUsername,
        enabled: true,
        email: `${adminUsername}@bootstrap.invalid`,
        emailVerified: true,
        firstName: "Platform",
        lastName: "Admin",
        requiredActions: [],
        credentials: [{ type: "password", value: adminPassword, temporary: false }],
      }),
    });
    if (!createRes.ok) throw new Error(`Failed to create initial admin user (HTTP ${createRes.status}).`);
    const loc = createRes.headers.get("location") || "";
    subjectId = loc.replace(/\/+$/, "").split("/").pop() || "";
    console.error(`[install] Created initial Keycloak admin user "${adminUsername}".`);
  } else {
    subjectId = humans[0].id || "";
  }
  if (!subjectId) {
    const matchRes = await fetchJson(`${realmUrl}/users?username=${encodeURIComponent(adminUsername)}&exact=true`, { method: "GET", headers: authGet });
    const match = Array.isArray(matchRes.json) ? matchRes.json.find((u) => u && u.username === adminUsername && u.enabled) : null;
    subjectId = match?.id || "";
  }
  if (!subjectId) throw new Error("Could not resolve initial admin subject in Keycloak.");

  const rolePath = `${realmUrl}/users/${encodeURIComponent(subjectId)}/role-mappings/clients/${encodeURIComponent(unifiedClient.id)}`;
  const compRes = await fetchJson(`${rolePath}/composite`, { method: "GET", headers: authGet });
  const hasAdminRole = Array.isArray(compRes.json) && compRes.json.some((r) => r && r.id === adminRoleRes.json.id);
  if (!hasAdminRole) {
    const grantRes = await fetchJson(rolePath, { method: "POST", headers: authJson, body: JSON.stringify([adminRoleRes.json]) });
    if (!grantRes.ok) throw new Error(`Failed to grant admin role to initial admin (HTTP ${grantRes.status}).`);
  }
  process.stdout.write(subjectId);
}

main().catch((err) => {
  console.error(`[install] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
' "$NEED_FIRST_ADMIN" < "$TARGET_ENV_FILE")

    BOOT_SUBJECT=$(printf '%s' "$BOOT_SUBJECT" | tr -d '[:space:]')
    if [[ "$NEED_FIRST_ADMIN" == "1" && -n "$BOOT_SUBJECT" ]]; then
      log_info "Binding initial PlatformUser(id='admin') to Keycloak subject and activating platform_admin grant..."
      docker compose \
        --env-file "$TARGET_ENV_FILE" \
        -f "${COMPOSE_FILES[0]}" \
        -f "${COMPOSE_FILES[1]}" \
        -f "${COMPOSE_FILES[2]}" \
        exec -T postgres psql -U "$PG_USER_BOOT" -d "$PG_DB_BOOT" \
        -v ON_ERROR_STOP=1 \
        -v admin_user="$BOOT_ADMIN_USER" \
        -v oidc_issuer="$BOOT_OIDC_ISSUER" \
        -v admin_subject="$BOOT_SUBJECT" <<'SQL'
BEGIN;
LOCK TABLE "PlatformUser" IN SHARE ROW EXCLUSIVE MODE;
UPDATE "PlatformUser"
SET username = :'admin_user',
    "loginUsername" = :'admin_user',
    "oidcIssuer" = :'oidc_issuer',
    "oidcSubject" = :'admin_subject'
WHERE id = 'admin'
  AND "oidcSubject" IS NULL
  AND "oidcIssuer" IS NULL;
UPDATE "UserRoleAssignment"
SET status = 'active'
WHERE id = 'legacy-admin-admin'
  AND "userId" = 'admin'
  AND status = 'pending';
COMMIT;
SQL
      log_info "Initial unified admin identity bound and activated."
    fi
  fi
else
  log_info "Skipping Docker Compose startup (--skip-start)."
fi

# 8. Optional seed challenge image push when --private-registry targets an OpenStack-side Harbor/OCI registry
if [[ "$SKIP_SEED_PUSH" -eq 0 && -n "$PRIVATE_REGISTRY" && -d "${BUNDLE_DIR}/seed-images" ]]; then
  seed_archives=()
  while IFS= read -r sa; do
    [[ -n "$sa" ]] && seed_archives+=("$sa")
  done < <(find "${BUNDLE_DIR}/seed-images" -maxdepth 1 -type f \( -name '*.tar' -o -name '*.tar.gz' -o -name '*.tgz' \) | sort)

  if [[ ${#seed_archives[@]} -gt 0 ]]; then
    REG_URL="${PRIVATE_REGISTRY_SCHEME}://${PRIVATE_REGISTRY}/v2/"
    REG_CACERT=""
    if [[ "$PRIVATE_REGISTRY_SCHEME" == "https" ]]; then
      REG_CACERT="${TARGET_TLS_DIR}/ca.crt"
    fi
    log_info "Loading and pushing seed challenge images to private registry (${REG_URL})..."
    wait_http_ok "Private Registry" "$REG_URL" 20 2 "$REG_CACERT" || {
      log_warn "Private registry at ${REG_URL} is not reachable; skipping seed push (re-run once registry is up)."
      seed_archives=()
    }
    for archive in "${seed_archives[@]+"${seed_archives[@]}"}"; do
      load_output=$(docker load -i "$archive")
      printf '%s\n' "$load_output"
      loaded_refs=$(printf '%s\n' "$load_output" | sed -n 's/^Loaded image: //p')
      while IFS= read -r src_ref; do
        [[ -n "$src_ref" ]] || continue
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
log_info "  - Platform URL:       ${PUBLIC_ORIGIN}"
log_info "  - Keycloak Issuer:    ${KEYCLOAK_ORIGIN}/realms/cyber-range"
if [[ -n "$PRIVATE_REGISTRY" ]]; then
  log_info "  - Seed Registry:      ${PRIVATE_REGISTRY_SCHEME}://${PRIVATE_REGISTRY}"
else
  log_info "  - Container Registry: Configure OpenStack-side Harbor per cloud account in Platform Settings"
fi
log_info "  - Environment:        ${TARGET_ENV_FILE} (mode 0600)"
if [[ "$TLS_MODE" != "http-lab" && -f "${TARGET_TLS_DIR}/ca.crt" ]]; then
  log_info "  - Internal Root CA: ${TARGET_TLS_DIR}/ca.crt (distribute to client browsers and container hosts)"
fi
