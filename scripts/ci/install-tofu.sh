#!/usr/bin/env bash
set -euo pipefail

TOFU_VERSION="${TOFU_VERSION:-1.13.1}"
TOFU_INSTALL_DIR="${TOFU_INSTALL_DIR:-$HOME/.local/bin}"
TOFU_BIN="${TOFU_INSTALL_DIR}/tofu"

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

pinned_sha256() {
  local version="$1"
  local os="$2"
  local arch="$3"
  if [ -n "${TOFU_SHA256:-}" ]; then
    printf '%s' "$TOFU_SHA256"
    return
  fi
  case "${version}:${os}:${arch}" in
    1.13.1:linux:amd64)  printf '%s' "378ada19d4bc70c43732004e8159be771b23b9a5afdf059e5f8a2b3fa2c70a69" ;;
    1.13.1:linux:arm64)  printf '%s' "9c1ef375aa1852db0b2888aa921b640c71f8140d4682aa4fec99378a64fa7dc3" ;;
    1.13.1:darwin:amd64) printf '%s' "a73720443ba38712d7d96dc1e857add02c15a790919c653ad07492e9952f8c27" ;;
    1.13.1:darwin:arm64) printf '%s' "be78f659f04ef06a9dbd9b3934d46af95d787a3aa38396d459dea395261816a9" ;;
    *)
      echo "No pinned SHA-256 for OpenTofu ${version} (${os}/${arch}); set TOFU_SHA256 to override." >&2
      exit 1
      ;;
  esac
}

mkdir -p "$TOFU_INSTALL_DIR"

escaped_version="${TOFU_VERSION//./\\.}"
if [ -x "$TOFU_BIN" ] && "$TOFU_BIN" version 2>/dev/null | grep -Eq "^OpenTofu v${escaped_version}([[:space:]]|$)"; then
  echo "Reusing cached OpenTofu v${TOFU_VERSION} at ${TOFU_BIN}"
else
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch="amd64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac

  expected_sha="$(pinned_sha256 "$TOFU_VERSION" "$os" "$arch")"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  asset="tofu_${TOFU_VERSION}_${os}_${arch}.tar.gz"
  url="https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/${asset}"
  curl -fsSL --retry 3 --retry-delay 2 "$url" -o "${tmp_dir}/${asset}"
  actual_sha="$(sha256_file "${tmp_dir}/${asset}")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "OpenTofu archive SHA-256 mismatch for ${asset}: expected ${expected_sha}, got ${actual_sha}." >&2
    exit 1
  fi
  tar -xzf "${tmp_dir}/${asset}" -C "$tmp_dir" tofu
  install -m 0755 "${tmp_dir}/tofu" "$TOFU_BIN"
  "$TOFU_BIN" version
fi

# Ensure /usr/local/bin/tofu (or TOFU_SYMLINK_PATH) resolves for tests checking canonical container path.
TOFU_SYMLINK_PATH="${TOFU_SYMLINK_PATH:-/usr/local/bin/tofu}"
if [ -n "$TOFU_SYMLINK_PATH" ] && [ "$TOFU_BIN" != "$TOFU_SYMLINK_PATH" ]; then
  symlink_dir="$(dirname "$TOFU_SYMLINK_PATH")"
  if [ "$(id -u)" -eq 0 ] || [ -w "$symlink_dir" ] 2>/dev/null || { [ ! -e "$symlink_dir" ] && mkdir -p "$symlink_dir" 2>/dev/null; }; then
    mkdir -p "$symlink_dir"
    ln -sf "$TOFU_BIN" "$TOFU_SYMLINK_PATH"
  elif [ "$(uname -s)" = "Linux" ] && command -v sudo >/dev/null 2>&1; then
    sudo mkdir -p "$symlink_dir"
    sudo ln -sf "$TOFU_BIN" "$TOFU_SYMLINK_PATH"
  else
    ln -sf "$TOFU_BIN" "$TOFU_SYMLINK_PATH" 2>/dev/null || true
  fi
fi

if [ -n "${GITHUB_PATH:-}" ]; then
  printf '%s\n' "$TOFU_INSTALL_DIR" >> "$GITHUB_PATH"
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  printf 'TOFU_BIN=%s\n' "$TOFU_BIN" >> "$GITHUB_ENV"
fi
