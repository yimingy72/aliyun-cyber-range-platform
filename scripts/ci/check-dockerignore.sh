#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CONTEXT_DIR="$(mktemp -d)"
CONTEXT_IMAGE="cyber-range-ci-dockerignore:${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"

cleanup() {
  docker image rm -f "$CONTEXT_IMAGE" >/dev/null 2>&1 || true
  rm -rf "$CONTEXT_DIR"
}
trap cleanup EXIT

cp "${REPO_ROOT}/.dockerignore" "${CONTEXT_DIR}/.dockerignore"
mkdir -p "${CONTEXT_DIR}/deploy/current-system"
touch \
  "${CONTEXT_DIR}/.env" \
  "${CONTEXT_DIR}/.env.local" \
  "${CONTEXT_DIR}/.env.example" \
  "${CONTEXT_DIR}/deploy/current-system/.env" \
  "${CONTEXT_DIR}/deploy/current-system/.env.production" \
  "${CONTEXT_DIR}/deploy/current-system/.env.example" \
  "${CONTEXT_DIR}/deploy/current-system/.env.local.example"

docker build --network none -t "$CONTEXT_IMAGE" -f - "$CONTEXT_DIR" <<'DOCKERFILE'
FROM alpine:3.21
COPY . /context
RUN test ! -e /context/.env \
  && test ! -e /context/.env.local \
  && test ! -e /context/deploy/current-system/.env \
  && test ! -e /context/deploy/current-system/.env.production \
  && test -e /context/.env.example \
  && test -e /context/deploy/current-system/.env.example \
  && test -e /context/deploy/current-system/.env.local.example
DOCKERFILE

echo ".dockerignore secret-exclusion guard passed."
