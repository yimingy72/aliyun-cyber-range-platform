#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# build-offline-bundle.sh
#
# Run on an internet-connected build host to assemble a single transferable
# air-gapped OpenStack delivery bundle (.tar.gz + .sha256 or directory).
#
# Bundle contents:
#   1. Platform service container image tars:
#      - postgres:16-alpine
#      - cyber-range-keycloak:<keycloak-tag> (also serves keycloak-bootstrap offline)
#      - cyber-range-api:<image-tag> (also serves provisioner-worker & billing-worker)
#      - cyber-range-web:<image-tag>
#      - cyber-range-mcp:<image-tag>
#      - caddy:2.10-alpine
#      (Container image registry / Harbor lives on the OpenStack side; see scripts/openstack/harbor/)
#   2. OpenTofu terraform-provider-openstack/openstack v3.5.1 (linux_amd64)
#      offline provider mirror zip + .sha256
#   3. Optional container-host golden image (.qcow2) + .sha256 (embedded or external ref)
#   4. Optional private Registry seed challenge images tar + manifest
#   5. Deployment templates (.env.openstack.example), TLS generator,
#      host one-click installer, bundle-manifest.json, and SHA256SUMS
# ==============================================================================

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "${SCRIPT_DIR}/../.." && pwd)

OUTPUT_DIR=""
IMAGE_TAG="${CYBER_RANGE_IMAGE_TAG:-openstack-release}"
PLATFORM_VERSION=""
KEYCLOAK_TAG="${KEYCLOAK_TAG:-26.8.2}"
INCLUDE_GOLDEN_IMAGE=""
EXTERNAL_GOLDEN_IMAGE=0
SEED_CHALLENGE_IMAGES=""
PROVIDER_MIRROR_DIR=""
OPENSTACK_PROVIDER_VERSION="${OPENSTACK_PROVIDER_VERSION:-3.5.1}"
OPENSTACK_PROVIDER_SHA256="${OPENSTACK_PROVIDER_SHA256:-}"
DOWNLOAD_PROVIDER=0
IMAGES_DIR=""
INCLUDE_UPSTREAM_KEYCLOAK=0
NO_ARCHIVE=0
DRY_RUN=0

usage() {
  cat <<EOF
Usage: ${SCRIPT_NAME} [OPTIONS]

Build an air-gapped OpenStack delivery bundle on a connected build machine.

Required:
  --output-dir <dir>                  Output directory for the bundle and .tar.gz archive

Optional:
  --image-tag <tag>                   Platform app image tag (default: ${IMAGE_TAG})
  --platform-version <version>        Platform release version (default: git commit / 1.0.0)
  --keycloak-tag <tag>                Keycloak image tag (default: ${KEYCLOAK_TAG})
  --provider-mirror-dir <dir>         Directory containing OpenStack OpenTofu provider zip
                                      (flat or registry.opentofu.org/... layout)
  --openstack-provider-version <ver>  OpenStack provider version (default: ${OPENSTACK_PROVIDER_VERSION})
  --openstack-provider-sha256 <hex>   Expected SHA-256 of OpenStack provider zip (optional pin)
  --download-provider                 Download OpenStack provider zip from GitHub if missing
  --include-golden-image <qcow2>      Path to container-host golden image (.qcow2)
  --external-golden-image             Record golden image SHA-256/reference without embedding bytes
  --seed-challenge-images <file>      Pre-saved .tar/.tar.gz OR text file listing image refs
  --images-dir <dir>                  Directory of pre-saved platform service image .tar/.tar.gz files
                                      (skips 'docker save' when provided)
  --include-upstream-keycloak         Also bundle quay.io/keycloak/keycloak:<keycloak-tag>
  --no-archive                        Keep unpacked bundle directory only (skip .tar.gz)
  --dry-run                           Validate inputs and print packaging plan without writing files
  -h, --help                          Show this help message
EOF
}

log_info() {
  printf '[bundle-build] %s\n' "$*"
}

log_warn() {
  printf '[bundle-build] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[bundle-build] ERROR: %s\n' "$*" >&2
}

require_opt_arg() {
  local opt="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    log_err "Option ${opt} requires a value."
    exit 2
  fi
}

validate_safe_tag() {
  local name="$1"
  local val="$2"
  if [[ -z "$val" ]]; then
    log_err "${name} cannot be empty."
    exit 2
  fi
  if [[ "$val" == *"/"* || "$val" == *".."* ]]; then
    log_err "${name} must not contain '/' or '..': ${val}"
    exit 2
  fi
  if ! [[ "$val" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]]; then
    log_err "${name} contains invalid characters (allowed: [A-Za-z0-9._-], must start with alphanumeric): ${val}"
    exit 2
  fi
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

file_size_bytes() {
  local target="$1"
  wc -c < "$target" | tr -d '[:space:]'
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  printf '%s' "$s"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir)
      require_opt_arg "$1" $#
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --image-tag)
      require_opt_arg "$1" $#
      IMAGE_TAG="$2"
      shift 2
      ;;
    --platform-version)
      require_opt_arg "$1" $#
      PLATFORM_VERSION="$2"
      shift 2
      ;;
    --keycloak-tag)
      require_opt_arg "$1" $#
      KEYCLOAK_TAG="$2"
      shift 2
      ;;
    --include-golden-image)
      require_opt_arg "$1" $#
      INCLUDE_GOLDEN_IMAGE="$2"
      shift 2
      ;;
    --external-golden-image)
      EXTERNAL_GOLDEN_IMAGE=1
      shift
      ;;
    --seed-challenge-images)
      require_opt_arg "$1" $#
      SEED_CHALLENGE_IMAGES="$2"
      shift 2
      ;;
    --provider-mirror-dir)
      require_opt_arg "$1" $#
      PROVIDER_MIRROR_DIR="$2"
      shift 2
      ;;
    --openstack-provider-version)
      require_opt_arg "$1" $#
      OPENSTACK_PROVIDER_VERSION="$2"
      shift 2
      ;;
    --openstack-provider-sha256)
      require_opt_arg "$1" $#
      OPENSTACK_PROVIDER_SHA256="$2"
      shift 2
      ;;
    --download-provider)
      DOWNLOAD_PROVIDER=1
      shift
      ;;
    --images-dir)
      require_opt_arg "$1" $#
      IMAGES_DIR="$2"
      shift 2
      ;;
    --include-upstream-keycloak)
      INCLUDE_UPSTREAM_KEYCLOAK=1
      shift
      ;;
    --no-archive)
      NO_ARCHIVE=1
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

if [[ -z "$OUTPUT_DIR" ]]; then
  log_err "--output-dir is required."
  exit 2
fi

if [[ -z "$PLATFORM_VERSION" ]]; then
  if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse --short HEAD >/dev/null 2>&1; then
    PLATFORM_VERSION="git-$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
  else
    PLATFORM_VERSION="1.0.0"
  fi
fi

validate_safe_tag "--platform-version" "$PLATFORM_VERSION"
validate_safe_tag "--image-tag" "$IMAGE_TAG"
validate_safe_tag "--keycloak-tag" "$KEYCLOAK_TAG"

if ! [[ "$OPENSTACK_PROVIDER_VERSION" =~ ^[0-9]+(\.[0-9]+)*([.-][0-9A-Za-z]+)*$ ]]; then
  log_err "Invalid --openstack-provider-version: ${OPENSTACK_PROVIDER_VERSION}"
  exit 2
fi

if [[ -n "$OPENSTACK_PROVIDER_SHA256" ]]; then
  if ! [[ "$OPENSTACK_PROVIDER_SHA256" =~ ^[0-9a-fA-F]{64}$ ]]; then
    log_err "--openstack-provider-sha256 must be a 64-character hex string."
    exit 2
  fi
  OPENSTACK_PROVIDER_SHA256=$(printf '%s' "$OPENSTACK_PROVIDER_SHA256" | tr '[:upper:]' '[:lower:]')
fi

# Verify companion scripts & templates exist in repo
TEMPLATE_ENV_SRC="${SCRIPT_DIR}/.env.openstack.example"
TLS_SCRIPT_SRC="${SCRIPT_DIR}/generate-internal-tls.sh"
INSTALL_SCRIPT_SRC="${SCRIPT_DIR}/install-offline-bundle.sh"
SYNC_KC_SCRIPT_SRC="${REPO_ROOT}/scripts/deploy/sync-keycloak-realm.sh"
REBIND_SCRIPT_SRC="${REPO_ROOT}/scripts/deploy/rebind-public-url.sh"
REENCRYPT_SCRIPT_SRC="${REPO_ROOT}/scripts/deploy/reencrypt-identity-passwords.mjs"
PREFLIGHT_SCRIPT_SRC="${REPO_ROOT}/scripts/deploy/preflight-check.sh"

for req_file in "$TEMPLATE_ENV_SRC" "$TLS_SCRIPT_SRC" "$INSTALL_SCRIPT_SRC" "$SYNC_KC_SCRIPT_SRC" "$REBIND_SCRIPT_SRC" "$REENCRYPT_SCRIPT_SRC" "$PREFLIGHT_SCRIPT_SRC"; do
  if [[ ! -r "$req_file" ]]; then
    log_err "Required companion file missing: ${req_file}"
    exit 1
  fi
done

# Validate optional input files
if [[ -n "$INCLUDE_GOLDEN_IMAGE" && ! -r "$INCLUDE_GOLDEN_IMAGE" ]]; then
  log_err "Golden image file not readable: ${INCLUDE_GOLDEN_IMAGE}"
  exit 1
fi

if [[ -n "$SEED_CHALLENGE_IMAGES" && ! -r "$SEED_CHALLENGE_IMAGES" ]]; then
  log_err "Seed challenge images file not readable: ${SEED_CHALLENGE_IMAGES}"
  exit 1
fi

if [[ -n "$IMAGES_DIR" && ! -d "$IMAGES_DIR" ]]; then
  log_err "Pre-saved images directory does not exist: ${IMAGES_DIR}"
  exit 1
fi

# Define core platform service images (tar_name|image_ref)
CORE_IMAGES=(
  "postgres-16-alpine.tar|postgres:16-alpine"
  "cyber-range-keycloak.tar|cyber-range-keycloak:${KEYCLOAK_TAG}"
  "cyber-range-api.tar|cyber-range-api:${IMAGE_TAG}"
  "cyber-range-web.tar|cyber-range-web:${IMAGE_TAG}"
  "cyber-range-mcp.tar|cyber-range-mcp:${IMAGE_TAG}"
  "caddy-2.10-alpine.tar|caddy:2.10-alpine"
)

if [[ "$INCLUDE_UPSTREAM_KEYCLOAK" -eq 1 ]]; then
  CORE_IMAGES+=("keycloak-upstream.tar|quay.io/keycloak/keycloak:${KEYCLOAK_TAG}")
fi

PROVIDER_REL_DIR="registry.opentofu.org/terraform-provider-openstack/openstack"
PROVIDER_ZIP_NAME="terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip"
PROVIDER_DOWNLOAD_URL="https://github.com/terraform-provider-openstack/terraform-provider-openstack/releases/download/v${OPENSTACK_PROVIDER_VERSION}/${PROVIDER_ZIP_NAME}"

locate_provider_zip() {
  local base="$1"
  if [[ -z "$base" ]]; then
    return 1
  fi
  local candidates=(
    "${base}/${PROVIDER_REL_DIR}/${PROVIDER_ZIP_NAME}"
    "${base}/${PROVIDER_ZIP_NAME}"
  )
  local c
  for c in "${candidates[@]}"; do
    if [[ -f "$c" && ! -L "$c" ]]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

PROVIDER_ZIP_SRC=""
if [[ -n "$PROVIDER_MIRROR_DIR" ]]; then
  if PROVIDER_ZIP_SRC=$(locate_provider_zip "$PROVIDER_MIRROR_DIR"); then
    :
  elif [[ "$DOWNLOAD_PROVIDER" -ne 1 && "$DRY_RUN" -ne 1 ]]; then
    log_err "OpenStack provider zip (${PROVIDER_ZIP_NAME}) not found under ${PROVIDER_MIRROR_DIR}."
    log_err "Place it at ${PROVIDER_MIRROR_DIR}/${PROVIDER_REL_DIR}/${PROVIDER_ZIP_NAME} or pass --download-provider."
    exit 1
  fi
elif [[ "$DOWNLOAD_PROVIDER" -ne 1 && "$DRY_RUN" -ne 1 ]]; then
  log_err "Specify --provider-mirror-dir <dir> or --download-provider to include terraform-provider-openstack v${OPENSTACK_PROVIDER_VERSION}."
  exit 2
fi

BUNDLE_BASENAME="cyber-range-openstack-offline-${PLATFORM_VERSION}-${IMAGE_TAG}"
BUNDLE_DIR="${OUTPUT_DIR%/}/${BUNDLE_BASENAME}"
ARCHIVE_PATH="${OUTPUT_DIR%/}/${BUNDLE_BASENAME}.tar.gz"

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] Bundle name: ${BUNDLE_BASENAME}"
  log_info "[dry-run] Output dir:  ${BUNDLE_DIR}"
  if [[ "$NO_ARCHIVE" -eq 0 ]]; then
    log_info "[dry-run] Archive:     ${ARCHIVE_PATH} (+ .sha256)"
  else
    log_info "[dry-run] Archive:     disabled (--no-archive)"
  fi
  log_info "[dry-run] Platform images (${#CORE_IMAGES[@]}):"
  for entry in "${CORE_IMAGES[@]}"; do
    tar_name="${entry%%|*}"
    img_ref="${entry#*|}"
    if [[ -n "$IMAGES_DIR" ]]; then
      log_info "  - ${img_ref} <- pre-saved from ${IMAGES_DIR}/${tar_name}"
    else
      log_info "  - ${img_ref} -> images/${tar_name} (via docker save)"
    fi
  done
  if [[ -n "$PROVIDER_ZIP_SRC" ]]; then
    log_info "[dry-run] OpenTofu provider: ${PROVIDER_ZIP_SRC} -> provider-mirror/${PROVIDER_REL_DIR}/${PROVIDER_ZIP_NAME}"
  elif [[ "$DOWNLOAD_PROVIDER" -eq 1 ]]; then
    log_info "[dry-run] OpenTofu provider: download from ${PROVIDER_DOWNLOAD_URL}"
  else
    log_info "[dry-run] OpenTofu provider: WARNING - neither --provider-mirror-dir nor --download-provider specified"
  fi
  if [[ -n "$INCLUDE_GOLDEN_IMAGE" ]]; then
    if [[ "$EXTERNAL_GOLDEN_IMAGE" -eq 1 ]]; then
      log_info "[dry-run] Golden image: external reference + sha256 for ${INCLUDE_GOLDEN_IMAGE}"
    else
      log_info "[dry-run] Golden image: embed ${INCLUDE_GOLDEN_IMAGE} -> golden-image/$(basename "$INCLUDE_GOLDEN_IMAGE")"
    fi
  else
    log_info "[dry-run] Golden image: omitted (optional)"
  fi
  if [[ -n "$SEED_CHALLENGE_IMAGES" ]]; then
    log_info "[dry-run] Seed challenge images: ${SEED_CHALLENGE_IMAGES}"
  else
    log_info "[dry-run] Seed challenge images: omitted (optional)"
  fi
  log_info "[dry-run] Templates & scripts: .env.openstack.example, generate-internal-tls.sh, install-offline-bundle.sh, sync-keycloak-realm.sh, rebind-public-url.sh, preflight-check.sh"
  log_info "[dry-run] Portable web image: cyber-range-web:${IMAGE_TAG} requires ZERO customer IP/domain at build time (runtime configured via PLATFORM_PUBLIC_URL)"
  log_info "[dry-run] Integrity manifest: bundle-manifest.json + SHA256SUMS"
  exit 0
fi

# Non-dry-run staging in temporary directory then atomic move into OUTPUT_DIR
mkdir -p "$OUTPUT_DIR"
TMP_STAGE=$(mktemp -d "${TMPDIR:-/tmp}/cyber-range-bundle-stage.XXXXXX")
cleanup() {
  rm -rf "$TMP_STAGE"
}
trap cleanup EXIT HUP INT TERM

STAGE_BUNDLE="${TMP_STAGE}/${BUNDLE_BASENAME}"
mkdir -p \
  "${STAGE_BUNDLE}/images" \
  "${STAGE_BUNDLE}/provider-mirror/${PROVIDER_REL_DIR}" \
  "${STAGE_BUNDLE}/templates" \
  "${STAGE_BUNDLE}/scripts"

# 1. Export or copy platform service container images
IMAGE_MANIFEST="${STAGE_BUNDLE}/images/image-manifest.txt"
{
  printf 'bundle=%s\n' "$BUNDLE_BASENAME"
  printf 'platform_version=%s\n' "$PLATFORM_VERSION"
  printf 'image_tag=%s\n' "$IMAGE_TAG"
  printf 'keycloak_tag=%s\n' "$KEYCLOAK_TAG"
  printf 'created_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'images:\n'
} > "$IMAGE_MANIFEST"

if [[ -z "$IMAGES_DIR" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    log_err "docker is required to export container images (or pass --images-dir with pre-saved tar files)."
    exit 1
  fi
fi

for entry in "${CORE_IMAGES[@]}"; do
  tar_name="${entry%%|*}"
  img_ref="${entry#*|}"
  dest_tar="${STAGE_BUNDLE}/images/${tar_name}"

  if [[ -n "$IMAGES_DIR" ]]; then
    if [[ -f "${IMAGES_DIR}/${tar_name}" ]]; then
      cp "${IMAGES_DIR}/${tar_name}" "$dest_tar"
    elif [[ -f "${IMAGES_DIR}/${tar_name}.gz" ]]; then
      dest_tar="${dest_tar}.gz"
      tar_name="${tar_name}.gz"
      cp "${IMAGES_DIR}/${tar_name}" "$dest_tar"
    else
      log_err "Missing pre-saved image archive in ${IMAGES_DIR}: expected ${tar_name} (or ${tar_name}.gz)"
      exit 1
    fi
  else
    log_info "Exporting Docker image: ${img_ref} -> images/${tar_name}"
    if ! docker image inspect "$img_ref" >/dev/null 2>&1; then
      log_err "Local Docker image not found: ${img_ref}. Build or pull it before bundling."
      exit 1
    fi
    docker save -o "$dest_tar" "$img_ref"
  fi

  chmod 0644 "$dest_tar"
  img_sha=$(sha256_file "$dest_tar")
  img_size=$(file_size_bytes "$dest_tar")
  printf '  - file=images/%s | ref=%s | sha256=%s | bytes=%s\n' \
    "$tar_name" "$img_ref" "$img_sha" "$img_size" >> "$IMAGE_MANIFEST"
done

# 2. Stage OpenTofu OpenStack provider mirror zip + checksum
DEST_PROVIDER_ZIP="${STAGE_BUNDLE}/provider-mirror/${PROVIDER_REL_DIR}/${PROVIDER_ZIP_NAME}"
if [[ -n "$PROVIDER_ZIP_SRC" ]]; then
  log_info "Copying OpenStack OpenTofu provider mirror: ${PROVIDER_ZIP_SRC}"
  cp "$PROVIDER_ZIP_SRC" "$DEST_PROVIDER_ZIP"
elif [[ "$DOWNLOAD_PROVIDER" -eq 1 ]]; then
  if ! command -v curl >/dev/null 2>&1; then
    log_err "curl is required when --download-provider is used."
    exit 1
  fi
  log_info "Downloading OpenStack OpenTofu provider v${OPENSTACK_PROVIDER_VERSION}..."
  curl --fail --silent --show-error --location --connect-timeout 15 --retry 3 --retry-delay 2 \
    "$PROVIDER_DOWNLOAD_URL" -o "$DEST_PROVIDER_ZIP"
fi

chmod 0644 "$DEST_PROVIDER_ZIP"
ACTUAL_PROVIDER_SHA256=$(sha256_file "$DEST_PROVIDER_ZIP")
if [[ -n "$OPENSTACK_PROVIDER_SHA256" && "$ACTUAL_PROVIDER_SHA256" != "$OPENSTACK_PROVIDER_SHA256" ]]; then
  log_err "OpenStack provider SHA-256 mismatch: expected ${OPENSTACK_PROVIDER_SHA256}, got ${ACTUAL_PROVIDER_SHA256}"
  exit 1
fi
printf '%s  %s\n' "$ACTUAL_PROVIDER_SHA256" "$PROVIDER_ZIP_NAME" > "${DEST_PROVIDER_ZIP}.sha256"
chmod 0644 "${DEST_PROVIDER_ZIP}.sha256"

# 3. Optional container-host golden image (.qcow2)
GOLDEN_FILENAME=""
GOLDEN_SHA256=""
GOLDEN_BYTES=""
GOLDEN_MODE="omitted"
if [[ -n "$INCLUDE_GOLDEN_IMAGE" ]]; then
  mkdir -p "${STAGE_BUNDLE}/golden-image"
  GOLDEN_FILENAME=$(basename "$INCLUDE_GOLDEN_IMAGE")
  GOLDEN_SHA256=$(sha256_file "$INCLUDE_GOLDEN_IMAGE")
  GOLDEN_BYTES=$(file_size_bytes "$INCLUDE_GOLDEN_IMAGE")
  if [[ "$EXTERNAL_GOLDEN_IMAGE" -eq 1 ]]; then
    GOLDEN_MODE="external"
    log_info "Recording external golden image reference: ${GOLDEN_FILENAME} (sha256=${GOLDEN_SHA256})"
    printf '%s  %s\n' "$GOLDEN_SHA256" "$GOLDEN_FILENAME" \
      > "${STAGE_BUNDLE}/golden-image/${GOLDEN_FILENAME}.sha256"
    cat > "${STAGE_BUNDLE}/golden-image/EXTERNAL-IMAGE.txt" <<EOF
filename=${GOLDEN_FILENAME}
sha256=${GOLDEN_SHA256}
bytes=${GOLDEN_BYTES}
note=Ship this qcow2 alongside the offline bundle and verify against ${GOLDEN_FILENAME}.sha256 before Glance import.
EOF
  else
    GOLDEN_MODE="embedded"
    log_info "Embedding golden image: ${GOLDEN_FILENAME} (${GOLDEN_BYTES} bytes)"
    cp "$INCLUDE_GOLDEN_IMAGE" "${STAGE_BUNDLE}/golden-image/${GOLDEN_FILENAME}"
    chmod 0644 "${STAGE_BUNDLE}/golden-image/${GOLDEN_FILENAME}"
    printf '%s  %s\n' "$GOLDEN_SHA256" "$GOLDEN_FILENAME" \
      > "${STAGE_BUNDLE}/golden-image/${GOLDEN_FILENAME}.sha256"
  fi
fi

# 4. Optional private Registry seed challenge images
SEED_ARCHIVE_REL=""
SEED_SHA256=""
SEED_MODE="omitted"
if [[ -n "$SEED_CHALLENGE_IMAGES" ]]; then
  mkdir -p "${STAGE_BUNDLE}/seed-images"
  seed_base=$(basename "$SEED_CHALLENGE_IMAGES")
  case "$seed_base" in
    *.tar|*.tar.gz|*.tgz)
      SEED_MODE="archive"
      SEED_ARCHIVE_REL="seed-images/${seed_base}"
      log_info "Copying seed challenge image archive: ${SEED_CHALLENGE_IMAGES}"
      cp "$SEED_CHALLENGE_IMAGES" "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}"
      chmod 0644 "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}"
      SEED_SHA256=$(sha256_file "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}")
      printf '%s  %s\n' "$SEED_SHA256" "$seed_base" > "${STAGE_BUNDLE}/seed-images/${seed_base}.sha256"
      ;;
    *)
      SEED_MODE="list"
      if ! command -v docker >/dev/null 2>&1; then
        log_err "docker is required to export seed challenge images from a list file."
        exit 1
      fi
      SEED_REFS=()
      while IFS= read -r line || [[ -n "$line" ]]; do
        line=$(printf '%s' "$line" | sed -e 's/#.*$//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
        [[ -n "$line" ]] || continue
        SEED_REFS+=("$line")
      done < "$SEED_CHALLENGE_IMAGES"
      if [[ ${#SEED_REFS[@]} -eq 0 ]]; then
        log_err "Seed challenge images list file is empty: ${SEED_CHALLENGE_IMAGES}"
        exit 1
      fi
      SEED_ARCHIVE_REL="seed-images/seed-challenge-images.tar"
      log_info "Exporting ${#SEED_REFS[@]} seed challenge image(s) to ${SEED_ARCHIVE_REL}..."
      for ref in "${SEED_REFS[@]}"; do
        if ! docker image inspect "$ref" >/dev/null 2>&1; then
          log_err "Local seed challenge Docker image not found: ${ref}"
          exit 1
        fi
      done
      docker save -o "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}" "${SEED_REFS[@]}"
      chmod 0644 "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}"
      printf '%s\n' "${SEED_REFS[@]}" > "${STAGE_BUNDLE}/seed-images/seed-images.list"
      SEED_SHA256=$(sha256_file "${STAGE_BUNDLE}/${SEED_ARCHIVE_REL}")
      printf '%s  seed-challenge-images.tar\n' "$SEED_SHA256" \
        > "${STAGE_BUNDLE}/seed-images/seed-challenge-images.tar.sha256"
      ;;
  esac
fi

# 5. Copy templates & installer scripts
cp "$TEMPLATE_ENV_SRC" "${STAGE_BUNDLE}/templates/.env.openstack.example"
chmod 0644 "${STAGE_BUNDLE}/templates/.env.openstack.example"

install -m 0755 "$TLS_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/generate-internal-tls.sh"
install -m 0755 "$INSTALL_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/install-offline-bundle.sh"
install -m 0755 "$SYNC_KC_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/sync-keycloak-realm.sh"
install -m 0755 "$REBIND_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/rebind-public-url.sh"
install -m 0755 "$REENCRYPT_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/reencrypt-identity-passwords.mjs"
install -m 0755 "$PREFLIGHT_SCRIPT_SRC" "${STAGE_BUNDLE}/scripts/preflight-check.sh"

# 6. Write bundle-manifest.json
GIT_COMMIT="unknown"
if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse HEAD >/dev/null 2>&1; then
  GIT_COMMIT=$(git -C "$REPO_ROOT" rev-parse HEAD)
fi

cat > "${STAGE_BUNDLE}/bundle-manifest.json" <<EOF
{
  "schemaVersion": 1,
  "webImagePortable": true,
  "bundleName": "$(json_escape "$BUNDLE_BASENAME")",
  "platformVersion": "$(json_escape "$PLATFORM_VERSION")",
  "imageTag": "$(json_escape "$IMAGE_TAG")",
  "keycloakTag": "$(json_escape "$KEYCLOAK_TAG")",
  "gitCommit": "$(json_escape "$GIT_COMMIT")",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "openstackProvider": {
    "source": "registry.opentofu.org/terraform-provider-openstack/openstack",
    "version": "$(json_escape "$OPENSTACK_PROVIDER_VERSION")",
    "filename": "$(json_escape "$PROVIDER_ZIP_NAME")",
    "sha256": "$(json_escape "$ACTUAL_PROVIDER_SHA256")"
  },
  "goldenImage": {
    "mode": "$(json_escape "$GOLDEN_MODE")",
    "filename": "$(json_escape "$GOLDEN_FILENAME")",
    "sha256": "$(json_escape "$GOLDEN_SHA256")",
    "bytes": "${GOLDEN_BYTES:-0}"
  },
  "seedChallengeImages": {
    "mode": "$(json_escape "$SEED_MODE")",
    "archive": "$(json_escape "$SEED_ARCHIVE_REL")",
    "sha256": "$(json_escape "$SEED_SHA256")"
  }
}
EOF
chmod 0644 "${STAGE_BUNDLE}/bundle-manifest.json"

# 7. Generate SHA256SUMS for every file in bundle (sorted lexicographically)
log_info "Generating SHA256SUMS integrity manifest..."
(
  cd "$STAGE_BUNDLE"
  LC_ALL=C find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r relpath; do
    sum=$(sha256_file "$relpath")
    printf '%s  %s\n' "$sum" "$relpath"
  done > SHA256SUMS
)
chmod 0644 "${STAGE_BUNDLE}/SHA256SUMS"

# Move staged bundle directory into OUTPUT_DIR
rm -rf "$BUNDLE_DIR"
mv "$STAGE_BUNDLE" "$BUNDLE_DIR"

if [[ "$NO_ARCHIVE" -eq 0 ]]; then
  log_info "Creating compressed delivery archive: ${ARCHIVE_PATH}"
  tar -C "$OUTPUT_DIR" -czf "${ARCHIVE_PATH}.tmp" "$BUNDLE_BASENAME"
  mv "${ARCHIVE_PATH}.tmp" "$ARCHIVE_PATH"
  chmod 0644 "$ARCHIVE_PATH"
  ARCHIVE_SHA256=$(sha256_file "$ARCHIVE_PATH")
  printf '%s  %s\n' "$ARCHIVE_SHA256" "$(basename "$ARCHIVE_PATH")" > "${ARCHIVE_PATH}.sha256"
  chmod 0644 "${ARCHIVE_PATH}.sha256"
  log_info "Delivery archive ready: ${ARCHIVE_PATH} (sha256=${ARCHIVE_SHA256})"
fi

log_info "Offline bundle directory ready: ${BUNDLE_DIR}"
log_info "Integrity manifest: ${BUNDLE_DIR}/SHA256SUMS ($(wc -l < "${BUNDLE_DIR}/SHA256SUMS" | tr -d '[:space:]') files)"
