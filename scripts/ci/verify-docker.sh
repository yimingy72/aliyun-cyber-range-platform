#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN_ID="${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
CI_IMAGE="${CI_IMAGE:-cyber-range-ci:$RUN_ID}"
CI_NETWORK="cyber-range-ci-$RUN_ID"
CI_DB="cyber-range-ci-postgres-$RUN_ID"
CI_PACKED_DB="cyber-range-ci-packed-postgres-$RUN_ID"
CI_TAG_DB="cyber-range-ci-image-tags-postgres-$RUN_ID"
CI_WORKER_DB="cyber-range-ci-worker-postgres-$RUN_ID"
CI_TENCENT_IMAGE="cyber-range-tencentcloud-iac:$RUN_ID"
CI_PROVIDER_MIRROR_ARGS=()
if [ -n "${OPENTOFU_PROVIDER_MIRROR_HOST_PATH:-}" ]; then
  CI_PROVIDER_MIRROR_HOST="$(cd "${OPENTOFU_PROVIDER_MIRROR_HOST_PATH}" && pwd)"
  CI_PROVIDER_MIRROR_ARGS=(-v "${CI_PROVIDER_MIRROR_HOST}:/app/.local/provider-mirror:ro")
fi
if [ -n "${TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH:-}" ]; then
  CI_TENCENT_MIRROR_HOST="$(cd "${TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH}" && pwd)"
  CI_TENCENT_MIRROR_ARGS=(-v "${CI_TENCENT_MIRROR_HOST}:/app/.local/tencentcloud-idempotency/mirror:ro")
else
  CI_TENCENT_MIRROR_HOST="$REPO_ROOT/.local/tencentcloud-idempotency/mirror"
  mkdir -p "$CI_TENCENT_MIRROR_HOST"
  CI_TENCENT_MIRROR_ARGS=(-v "${CI_TENCENT_MIRROR_HOST}:/app/.local/tencentcloud-idempotency/mirror")
fi
CONTEXT_DIR="$(mktemp -d)"
CONTEXT_IMAGE="cyber-range-ci-context:$RUN_ID"

cleanup() {
  docker rm -f "$CI_DB" >/dev/null 2>&1 || true
  docker rm -f "$CI_PACKED_DB" >/dev/null 2>&1 || true
  docker rm -f "$CI_TAG_DB" >/dev/null 2>&1 || true
  docker rm -f "$CI_WORKER_DB" >/dev/null 2>&1 || true
  docker network rm "$CI_NETWORK" >/dev/null 2>&1 || true
  docker image rm "$CONTEXT_IMAGE" >/dev/null 2>&1 || true
  docker image rm "$CI_TENCENT_IMAGE" >/dev/null 2>&1 || true
  rm -rf "$CONTEXT_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$REPO_ROOT"
cp .dockerignore "$CONTEXT_DIR/.dockerignore"
mkdir -p "$CONTEXT_DIR/deploy/current-system"
touch "$CONTEXT_DIR/.env" "$CONTEXT_DIR/.env.local" "$CONTEXT_DIR/.env.example" \
  "$CONTEXT_DIR/deploy/current-system/.env" "$CONTEXT_DIR/deploy/current-system/.env.production" \
  "$CONTEXT_DIR/deploy/current-system/.env.example" "$CONTEXT_DIR/deploy/current-system/.env.local.example"
docker build --network none -t "$CONTEXT_IMAGE" -f - "$CONTEXT_DIR" <<'DOCKERFILE'
FROM node:22-alpine
COPY . /context
RUN test ! -e /context/.env && test ! -e /context/.env.local \
  && test ! -e /context/deploy/current-system/.env && test ! -e /context/deploy/current-system/.env.production \
  && test -e /context/.env.example && test -e /context/deploy/current-system/.env.example \
  && test -e /context/deploy/current-system/.env.local.example
DOCKERFILE
if [ -n "${CI_BASE_IMAGE:-}" ]; then
  # Local final verification can reuse a prepared dependency runtime without fetching packages again.
  docker build -t "$CI_IMAGE" -f - . <<DOCKERFILE
FROM ${OPENTOFU_IMAGE:-ghcr.io/opentofu/opentofu:1.13.1-minimal} AS tofu
FROM ${CI_BASE_IMAGE}
COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu
WORKDIR /app
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm --filter @aliyun-cyber-range/database prisma:generate
DOCKERFILE
else
  docker build --build-arg "OPENTOFU_IMAGE=${OPENTOFU_IMAGE:-ghcr.io/opentofu/opentofu:1.13.1-minimal}" \
    --build-arg "PNPM_REGISTRY=${PNPM_REGISTRY:-https://registry.npmjs.org}" \
    -f scripts/ci/Dockerfile -t "$CI_IMAGE" .
fi
for compose_file in docker-compose.yml deploy/current-system/docker-compose.yml deploy/current-system/docker-compose.images.yml; do
  docker compose --env-file /dev/null -f "$compose_file" config --quiet
done

# Build/verify the pinned source patch in Docker; offline IaC must expose durable CVM intent and atomic expiry.
TENCENTCLOUD_PROVIDER_BUILD_OUTPUT="$REPO_ROOT/.local/tencentcloud-idempotency" sh scripts/provider/tencentcloud-idempotency/build.sh
if [ "$CI_TENCENT_MIRROR_HOST" != "$REPO_ROOT/.local/tencentcloud-idempotency/mirror" ]; then
  echo "A custom Tencent mirror must contain the audited patched provider and checksum." >&2
fi
TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH="$CI_TENCENT_MIRROR_HOST" \
  TENCENTCLOUD_IAC_IMAGE="$CI_TENCENT_IMAGE" TENCENTCLOUD_RUN_ID="$RUN_ID" \
  sh scripts/dev/validate-tencentcloud-opentofu.sh

if [ "${#CI_PROVIDER_MIRROR_ARGS[@]}" = 0 ]; then
  # Build the pinned source patch in Docker before isolated tests use its read-only mirror.
  ALICLOUD_PROVIDER_BUILD_OUTPUT="$REPO_ROOT/.local/provider-fast-wait" sh scripts/provider/alicloud-fast-wait/build.sh
  CI_PROVIDER_MIRROR_ARGS=(-v "$REPO_ROOT/.local/provider-fast-wait/mirror:/app/.local/provider-mirror:ro")
fi

# Exercise the runtime's pinned checksum and unpacking path with the real custom archive.
docker run --rm --network none "${CI_PROVIDER_MIRROR_ARGS[@]}" \
  -e OPENTOFU_PROVIDER_MIRROR_ROOT=/app/.local/provider-mirror \
  -e OPENTOFU_WORKSPACES_ROOT=/tmp/provider-seed-check \
  "$CI_IMAGE" sh scripts/docker/seed-provider-mirror.sh tofu version -json

docker network create --internal "$CI_NETWORK" >/dev/null
docker run -d --name "$CI_DB" --network "$CI_NETWORK" --network-alias postgres --network-alias teaching-ci-postgres \
  --network-alias billing-test-postgres --network-alias cos-test-postgres \
  --network-alias oss-binding-test-postgres --network-alias billing-v2-postgres \
  --network-alias eco-stop-db --network-alias expiry-postgres \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_DB=cyber_range -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d cyber_range' --health-interval 1s --health-retries 30 \
  postgres:16-alpine >/dev/null
docker run -d --name "$CI_PACKED_DB" --network "$CI_NETWORK" --network-alias packed-image-test-postgres \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_DB=packed_image_test -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d packed_image_test' --health-interval 1s --health-retries 30 \
  postgres:16-alpine >/dev/null
docker run -d --name "$CI_TAG_DB" --network "$CI_NETWORK" --network-alias image-tags-test-postgres \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_DB=image_tags_test -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d image_tags_test' --health-interval 1s --health-retries 30 \
  postgres:16-alpine >/dev/null
docker run -d --name "$CI_WORKER_DB" --network "$CI_NETWORK" --network-alias worker-transaction-test-postgres \
  --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_DB=worker_transaction_test -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d worker_transaction_test' --health-interval 1s --health-retries 30 \
  postgres:16-alpine >/dev/null
for task_db in "$CI_DB" "$CI_PACKED_DB" "$CI_TAG_DB" "$CI_WORKER_DB"; do
  for attempt in $(seq 1 40); do
    if [ "$(docker inspect --format '{{.State.Health.Status}}' "$task_db")" = healthy ]; then
      break
    fi
    if [ "$attempt" = 40 ]; then
      docker logs "$task_db"
      exit 1
    fi
    sleep 1
  done
done

docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_settings_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE billing_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cos_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE oss_binding_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE native_batch_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE user_auth_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_workspace_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_account_removal_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_dns_state_test' >/dev/null
docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_workspace_migration_test' >/dev/null

docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE cyber_range_runtime_topology_test' >/dev/null

docker exec "$CI_DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE billing_v2_test" -c "CREATE DATABASE power_test" \
  -c "CREATE DATABASE expiry_test" -c "CREATE DATABASE node_reset_test" >/dev/null

bash scripts/ci/prepare-teaching-postgres.sh "$CI_DB" "$CI_NETWORK" "$CI_IMAGE" > "$CONTEXT_DIR/teaching-postgres.env"

docker run --rm --network "$CI_NETWORK" --env-file "$CONTEXT_DIR/teaching-postgres.env" \
  "${CI_PROVIDER_MIRROR_ARGS[@]}" \
  -e DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range?schema=public' \
  -e BILLING_V2_TEST_DATABASE_URL='postgresql://postgres:postgres@billing-v2-postgres:5432/billing_v2_test?schema=public' \
  -e POWER_TEST_DATABASE_URL='postgresql://postgres:postgres@eco-stop-db:5432/power_test?schema=public' \
  -e EXPIRY_TEST_DATABASE_URL='postgresql://postgres:postgres@expiry-postgres:5432/expiry_test?schema=public' \
  -e NODE_RESET_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/node_reset_test?schema=public' \
  -e SETTINGS_SWITCH_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_settings_test?schema=public' \
  -e BILLING_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/billing_test?schema=public' \
  -e TENCENT_BILLING_TEST_DATABASE_URL='postgresql://postgres:postgres@billing-test-postgres:5432/billing_test?schema=public' \
  -e TENCENT_COS_TEST_DATABASE_URL='postgresql://postgres:postgres@cos-test-postgres:5432/cos_test?schema=public' \
  -e OSS_BINDING_TEST_DATABASE_URL='postgresql://postgres:postgres@oss-binding-test-postgres:5432/oss_binding_test?schema=public' \
  -e NATIVE_BATCH_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/native_batch_test?schema=public' \
  -e USER_AUTH_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/user_auth_test?schema=public' \
  -e WORKSPACE_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_workspace_test?schema=public' \
  -e CLOUD_ACCOUNT_REMOVAL_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_account_removal_test?schema=public' \
  -e RUNTIME_PREVIEW_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_runtime_topology_test?schema=public' \
  -e TEMPLATE_COPY_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_runtime_topology_test?schema=public' \
  -e DNS_STATE_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_dns_state_test?schema=public' \
  -e CLOUD_WORKSPACE_MIGRATION_TEST_DATABASE_URL='postgresql://postgres:postgres@postgres:5432/cyber_range_workspace_migration_test?schema=public' \
  -e PACKED_IMAGE_TEST_DATABASE_URL='postgresql://postgres:postgres@packed-image-test-postgres:5432/packed_image_test?schema=public' \
  -e IMAGE_TAG_TEST_DATABASE_URL='postgresql://postgres:postgres@image-tags-test-postgres:5432/image_tags_test?schema=public' \
  -e WORKER_TRANSACTION_TEST_DATABASE_URL='postgresql://postgres:postgres@worker-transaction-test-postgres:5432/worker_transaction_test?schema=public' \
  -e SINGLE_TOFU_OFFLINE_VALIDATION=1 -e SINGLE_TOFU_PROVIDER_MIRROR_PATH=/app/.local/provider-mirror \
  -e NODE_ENV=test -e ADMIN_USERNAME=admin -e ADMIN_TOKEN=dev-admin-token \
  -e OIDC_ISSUER=https://test-issuer.example/realms/cyber-range \
  -e OIDC_JWKS_URL=https://test-issuer.example/realms/cyber-range/certs \
  -e OIDC_TOKEN_ENDPOINT=https://test-issuer.example/realms/cyber-range/token \
  -e RANGE_PROVISIONER_MODE=dry-run -e ALICLOUD_ACCESS_KEY= -e ALICLOUD_SECRET_KEY= \
  "$CI_IMAGE" sh -ec '
    pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$SETTINGS_SWITCH_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$BILLING_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$TENCENT_COS_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$OSS_BINDING_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$NATIVE_BATCH_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$USER_AUTH_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$WORKSPACE_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$CLOUD_ACCOUNT_REMOVAL_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$RUNTIME_PREVIEW_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$DNS_STATE_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$PACKED_IMAGE_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$IMAGE_TAG_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    DATABASE_URL="$WORKER_TRANSACTION_TEST_DATABASE_URL" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    for fixture_db_url in "$BILLING_V2_TEST_DATABASE_URL" "$POWER_TEST_DATABASE_URL" "$EXPIRY_TEST_DATABASE_URL" "$NODE_RESET_TEST_DATABASE_URL"; do
      DATABASE_URL="$fixture_db_url" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy
    done
    pnpm --filter @aliyun-cyber-range/api build
    pnpm lint:invariants
    pnpm test
    NODE_ENV=production pnpm build
    pnpm --filter @aliyun-cyber-range/web typecheck
    ALICLOUD_PROVIDER_ZIP_PATH=/app/.local/provider-mirror/registry.opentofu.org/aliyun/alicloud/terraform-provider-alicloud_1.282.0-range.1_linux_amd64.zip pnpm iac:validate
    pnpm --filter @aliyun-cyber-range/database smoke:workspace-migration
  '
