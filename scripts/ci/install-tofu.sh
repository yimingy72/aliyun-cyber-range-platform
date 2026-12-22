#!/usr/bin/env bash
set -euo pipefail

TOFU_VERSION="${TOFU_VERSION:-1.13.1}"
TOFU_INSTALL_DIR="${TOFU_INSTALL_DIR:-$HOME/.local/bin}"
TOFU_BIN="${TOFU_INSTALL_DIR}/tofu"

mkdir -p "$TOFU_INSTALL_DIR"

if [ -x "$TOFU_BIN" ] && "$TOFU_BIN" version 2>/dev/null | grep -Fq "OpenTofu v${TOFU_VERSION}"; then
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

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT
  asset="tofu_${TOFU_VERSION}_${os}_${arch}.tar.gz"
  url="https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/${asset}"
  curl -fsSL --retry 3 --retry-delay 2 "$url" -o "${tmp_dir}/${asset}"
  tar -xzf "${tmp_dir}/${asset}" -C "$tmp_dir" tofu
  install -m 0755 "${tmp_dir}/tofu" "$TOFU_BIN"
  "$TOFU_BIN" version
fi

if [ -n "${GITHUB_PATH:-}" ]; then
  printf '%s\n' "$TOFU_INSTALL_DIR" >> "$GITHUB_PATH"
fi
