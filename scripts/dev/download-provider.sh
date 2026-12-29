#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/../.." && pwd)
PROVIDER="${1:-}"

case "$PROVIDER" in
  alicloud)
    LABEL="Alibaba Cloud"
    VERSION="${ALICLOUD_PROVIDER_VERSION:-1.282.0}"
    SHA256="${ALICLOUD_PROVIDER_SHA256:-75cd138f29602271d79b4900f83bd5def4f2c16ebe19fdd97bd0439b74901807}"
    SOURCE_PATH="registry.opentofu.org/aliyun/alicloud"
    FILENAME="terraform-provider-alicloud_${VERSION}_linux_amd64.zip"
    DOWNLOAD_URL="${ALICLOUD_PROVIDER_DOWNLOAD_URL:-https://github.com/aliyun/terraform-provider-alicloud/releases/download/v${VERSION}/${FILENAME}}"
    MIRROR_ROOT="${OPENTOFU_PROVIDER_MIRROR_HOST_PATH:-${REPO_ROOT}/.local/provider-mirror}"
    ;;
  openstack)
    LABEL="OpenStack"
    VERSION="${OPENSTACK_PROVIDER_VERSION:-3.5.1}"
    SHA256="${OPENSTACK_PROVIDER_SHA256:-e31fae8fcdef7df26dd64a079f2436f67c53bf879b8ad53f324ec8251879267b}"
    SOURCE_PATH="registry.opentofu.org/terraform-provider-openstack/openstack"
    FILENAME="terraform-provider-openstack_${VERSION}_linux_amd64.zip"
    DOWNLOAD_URL="${OPENSTACK_PROVIDER_DOWNLOAD_URL:-https://github.com/terraform-provider-openstack/terraform-provider-openstack/releases/download/v${VERSION}/${FILENAME}}"
    MIRROR_ROOT="${OPENSTACK_PROVIDER_MIRROR_HOST_PATH:-${REPO_ROOT}/.local/openstack-provider/mirror}"
    ;;
  *)
    echo "Usage: $(basename -- "$0") <alicloud|openstack>" >&2
    exit 2
    ;;
esac

case "$VERSION" in
  *[!0-9A-Za-z.-]*|'') echo "Invalid ${LABEL} provider version." >&2; exit 1 ;;
esac
if ! printf '%s' "$SHA256" | awk 'length($0) == 64 && $0 !~ /[^0-9a-f]/ { valid = 1 } END { exit !valid }'; then
  echo "A pinned ${LABEL} provider SHA-256 is required." >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "Missing SHA-256 utility: install sha256sum or shasum." >&2
    exit 1
  fi
}

PROVIDER_DIR="${MIRROR_ROOT}/${SOURCE_PATH}"
PROVIDER_ZIP_PATH="${PROVIDER_DIR}/${FILENAME}"

if [ -f "$PROVIDER_ZIP_PATH" ]; then
  if [ "$(sha256_file "$PROVIDER_ZIP_PATH")" != "$SHA256" ]; then
    echo "${LABEL} provider cache checksum mismatch; refusing the archive." >&2
    exit 1
  fi
  echo "${LABEL} provider cache is ready: ${PROVIDER_ZIP_PATH}"
  exit 0
fi

mkdir -p "$PROVIDER_DIR"
TMP_PROVIDER_ZIP_PATH=$(mktemp "${PROVIDER_ZIP_PATH}.download.XXXXXX")
trap 'rm -f "${TMP_PROVIDER_ZIP_PATH}"' EXIT HUP INT TERM

echo "Downloading ${LABEL} provider ${VERSION} to host cache..."
curl --fail --silent --show-error --location --connect-timeout 15 --max-time 180 --retry 3 --retry-delay 2 \
  "$DOWNLOAD_URL" -o "$TMP_PROVIDER_ZIP_PATH"

ACTUAL_SHA256=$(sha256_file "$TMP_PROVIDER_ZIP_PATH")
if [ "$ACTUAL_SHA256" != "$SHA256" ]; then
  echo "${LABEL} provider checksum mismatch: expected ${SHA256}, got ${ACTUAL_SHA256}." >&2
  exit 1
fi

chmod 0644 "$TMP_PROVIDER_ZIP_PATH"
mv "$TMP_PROVIDER_ZIP_PATH" "$PROVIDER_ZIP_PATH"
trap - EXIT HUP INT TERM
echo "${LABEL} provider cache is ready: ${PROVIDER_ZIP_PATH}"
