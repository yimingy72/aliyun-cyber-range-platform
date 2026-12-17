#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/../.." && pwd)

OPENSTACK_PROVIDER_VERSION="${OPENSTACK_PROVIDER_VERSION:-3.5.1}"
OPENSTACK_PROVIDER_SHA256="${OPENSTACK_PROVIDER_SHA256:-e31fae8fcdef7df26dd64a079f2436f67c53bf879b8ad53f324ec8251879267b}"
PROVIDER_FILENAME="terraform-provider-openstack_${OPENSTACK_PROVIDER_VERSION}_linux_amd64.zip"
PROVIDER_PRIMARY_URL="${OPENSTACK_PROVIDER_DOWNLOAD_URL:-https://github.com/terraform-provider-openstack/terraform-provider-openstack/releases/download/v${OPENSTACK_PROVIDER_VERSION}/${PROVIDER_FILENAME}}"
MIRROR_ROOT="${OPENSTACK_PROVIDER_MIRROR_HOST_PATH:-${REPO_ROOT}/.local/openstack-provider/mirror}"
PROVIDER_DIR="${MIRROR_ROOT}/registry.opentofu.org/terraform-provider-openstack/openstack"
PROVIDER_ZIP_PATH="${PROVIDER_DIR}/${PROVIDER_FILENAME}"

case "${OPENSTACK_PROVIDER_VERSION}" in
  *[!0-9A-Za-z.-]*|'') echo "Invalid OpenStack provider version." >&2; exit 1 ;;
esac
if ! printf '%s' "${OPENSTACK_PROVIDER_SHA256}" | awk 'length($0) == 64 && $0 !~ /[^0-9a-f]/ { valid = 1 } END { exit !valid }'; then
  echo "A pinned OpenStack provider SHA-256 is required." >&2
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

if [ -f "${PROVIDER_ZIP_PATH}" ]; then
  if [ "$(sha256_file "${PROVIDER_ZIP_PATH}")" != "${OPENSTACK_PROVIDER_SHA256}" ]; then
    echo "OpenStack provider cache checksum mismatch; refusing the archive." >&2
    exit 1
  fi
  echo "OpenStack provider cache is ready: ${PROVIDER_ZIP_PATH}"
  exit 0
fi

mkdir -p "${PROVIDER_DIR}"
TMP_PROVIDER_ZIP_PATH=$(mktemp "${PROVIDER_ZIP_PATH}.download.XXXXXX")
trap 'rm -f "${TMP_PROVIDER_ZIP_PATH}"' EXIT HUP INT TERM

echo "Downloading OpenStack provider ${OPENSTACK_PROVIDER_VERSION} to host cache..."
curl --fail --silent --show-error --location --connect-timeout 15 --max-time 180 --retry 3 --retry-delay 2 \
  "${PROVIDER_PRIMARY_URL}" -o "${TMP_PROVIDER_ZIP_PATH}"

ACTUAL_SHA256=$(sha256_file "${TMP_PROVIDER_ZIP_PATH}")
if [ "${ACTUAL_SHA256}" != "${OPENSTACK_PROVIDER_SHA256}" ]; then
  echo "OpenStack provider checksum mismatch: expected ${OPENSTACK_PROVIDER_SHA256}, got ${ACTUAL_SHA256}." >&2
  exit 1
fi

chmod 0644 "${TMP_PROVIDER_ZIP_PATH}"
mv "${TMP_PROVIDER_ZIP_PATH}" "${PROVIDER_ZIP_PATH}"
trap - EXIT HUP INT TERM
echo "OpenStack provider cache is ready: ${PROVIDER_ZIP_PATH}"
