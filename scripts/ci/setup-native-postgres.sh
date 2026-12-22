#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PGHOST_ADDR="${PGHOST_ADDR:-127.0.0.1}"
PGPORT_NUM="${PGPORT_NUM:-5432}"
PGUSER_NAME="${PGUSER_NAME:-postgres}"
PGPASSWORD="${PGPASSWORD:-postgres}"
export PGPASSWORD

HOST_ALIASES=(
  postgres
  teaching-ci-postgres
  billing-test-postgres
  cos-test-postgres
  oss-binding-test-postgres
  billing-v2-postgres
  eco-stop-db
  expiry-postgres
  packed-image-test-postgres
  image-tags-test-postgres
  worker-transaction-test-postgres
)

ensure_host_aliases() {
  local missing=()
  for alias_name in "${HOST_ALIASES[@]}"; do
    if ! grep -Eq "(^|[[:space:]])${alias_name}([[:space:]]|$)" /etc/hosts; then
      missing+=("$alias_name")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    local line="127.0.0.1 ${missing[*]}"
    if [ "$(id -u)" -eq 0 ]; then
      printf '\n%s\n' "$line" >> /etc/hosts
    else
      printf '\n%s\n' "$line" | sudo tee -a /etc/hosts >/dev/null
    fi
  fi
}

ensure_pg_client() {
  if command -v psql >/dev/null 2>&1 && command -v createdb >/dev/null 2>&1 && command -v pg_isready >/dev/null 2>&1; then
    return
  fi
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -qq
    sudo apt-get install -y -qq postgresql-client >/dev/null
    return
  fi
  echo "Missing postgresql-client tools (psql, createdb, pg_isready)." >&2
  exit 1
}

wait_for_postgres() {
  for attempt in $(seq 1 30); do
    if pg_isready -h "$PGHOST_ADDR" -p "$PGPORT_NUM" -U "$PGUSER_NAME" >/dev/null 2>&1; then
      return
    fi
    if [ "$attempt" -eq 30 ]; then
      echo "PostgreSQL at ${PGHOST_ADDR}:${PGPORT_NUM} did not become ready in time." >&2
      exit 1
    fi
    sleep 1
  done
}

emit_env() {
  local key="$1"
  local value="$2"
  if [ -n "${GITHUB_ENV:-}" ]; then
    printf '%s=%s\n' "$key" "$value" >> "$GITHUB_ENV"
  else
    printf 'export %s=%q\n' "$key" "$value"
  fi
}

cd "$REPO_ROOT"
ensure_host_aliases
ensure_pg_client
wait_for_postgres

TEMPLATE_DB="ci_migrated_template"
createdb -h "$PGHOST_ADDR" -p "$PGPORT_NUM" -U "$PGUSER_NAME" "$TEMPLATE_DB"
DATABASE_URL="postgresql://${PGUSER_NAME}:${PGPASSWORD}@${PGHOST_ADDR}:${PGPORT_NUM}/${TEMPLATE_DB}?schema=public" \
  pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy

# Migrate the default cyber_range database directly (already created by Postgres service).
DATABASE_URL="postgresql://${PGUSER_NAME}:${PGPASSWORD}@${PGHOST_ADDR}:${PGPORT_NUM}/cyber_range?schema=public" \
  pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy

# Clone all isolated migrated databases from the single pre-migrated template (~1-2s total).
MIGRATED_DBS=(
  cyber_range_settings_test
  billing_test
  cos_test
  oss_binding_test
  native_batch_test
  user_auth_test
  cyber_range_workspace_test
  cyber_range_account_removal_test
  cyber_range_dns_state_test
  cyber_range_runtime_topology_test
  billing_v2_test
  power_test
  expiry_test
  node_reset_test
  packed_image_test
  image_tags_test
  worker_transaction_test
  authorization_test
  learner_environment_test
  learner_identity_test
  teaching_workspace_test
  platform_accounts_test
  class_management_test
  class_management_http_test
  learner_lifecycle_test
  workbench_home_test
  async_provenance_test
  creator_provenance_test
  import_preview_test
  durable_import_test
  teaching_billing_test
  teaching_instances_test
  theory_assessment_test
  theory_content_test
  ui01_password_test
  ui01_bulk_password_test
)

for db_name in "${MIGRATED_DBS[@]}"; do
  createdb -h "$PGHOST_ADDR" -p "$PGPORT_NUM" -U "$PGUSER_NAME" --template="$TEMPLATE_DB" "$db_name"
done

# Unmigrated database dedicated to cloud-workspace-migration-smoke.mjs (starts from legacy baseline).
createdb -h "$PGHOST_ADDR" -p "$PGPORT_NUM" -U "$PGUSER_NAME" cyber_range_workspace_migration_test

emit_env DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range?schema=public"
emit_env BILLING_V2_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@billing-v2-postgres:${PGPORT_NUM}/billing_v2_test?schema=public"
emit_env POWER_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@eco-stop-db:${PGPORT_NUM}/power_test?schema=public"
emit_env EXPIRY_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@expiry-postgres:${PGPORT_NUM}/expiry_test?schema=public"
emit_env NODE_RESET_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/node_reset_test?schema=public"
emit_env SETTINGS_SWITCH_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_settings_test?schema=public"
emit_env BILLING_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/billing_test?schema=public"
emit_env TENCENT_BILLING_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@billing-test-postgres:${PGPORT_NUM}/billing_test?schema=public"
emit_env TENCENT_COS_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@cos-test-postgres:${PGPORT_NUM}/cos_test?schema=public"
emit_env OSS_BINDING_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@oss-binding-test-postgres:${PGPORT_NUM}/oss_binding_test?schema=public"
emit_env NATIVE_BATCH_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/native_batch_test?schema=public"
emit_env USER_AUTH_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/user_auth_test?schema=public"
emit_env WORKSPACE_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_workspace_test?schema=public"
emit_env CLOUD_ACCOUNT_REMOVAL_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_account_removal_test?schema=public"
emit_env RUNTIME_PREVIEW_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_runtime_topology_test?schema=public"
emit_env TEMPLATE_COPY_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_runtime_topology_test?schema=public"
emit_env DNS_STATE_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_dns_state_test?schema=public"
emit_env CLOUD_WORKSPACE_MIGRATION_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@postgres:${PGPORT_NUM}/cyber_range_workspace_migration_test?schema=public"
emit_env PACKED_IMAGE_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@packed-image-test-postgres:${PGPORT_NUM}/packed_image_test?schema=public"
emit_env IMAGE_TAG_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@image-tags-test-postgres:${PGPORT_NUM}/image_tags_test?schema=public"
emit_env WORKER_TRANSACTION_TEST_DATABASE_URL "postgresql://${PGUSER_NAME}:${PGPASSWORD}@worker-transaction-test-postgres:${PGPORT_NUM}/worker_transaction_test?schema=public"

TEACHING_BASE="postgresql://${PGUSER_NAME}:${PGPASSWORD}@teaching-ci-postgres:${PGPORT_NUM}"
emit_env RBAC_TEST_DATABASE_URL "${TEACHING_BASE}/authorization_test?schema=public"
emit_env LEARNER_ENVIRONMENT_TEST_DATABASE_URL "${TEACHING_BASE}/learner_environment_test?schema=public"
emit_env M01_IDENTITY_TEST_DATABASE_URL "${TEACHING_BASE}/learner_identity_test?schema=public"
emit_env M01_WORKSPACE_TEST_DATABASE_URL "${TEACHING_BASE}/teaching_workspace_test?schema=public"
emit_env M02_IDENTITY_TEST_DATABASE_URL "${TEACHING_BASE}/platform_accounts_test?schema=public"
emit_env M03_TEST_DATABASE_URL "${TEACHING_BASE}/class_management_test?schema=public"
emit_env M03_HTTP_TEST_DATABASE_URL "${TEACHING_BASE}/class_management_http_test?schema=public"
emit_env R04_TEST_DATABASE_URL "${TEACHING_BASE}/learner_lifecycle_test?schema=public"
emit_env R05_TEST_DATABASE_URL "${TEACHING_BASE}/workbench_home_test?schema=public"
emit_env R05_ASYNC_PROVENANCE_TEST_DATABASE_URL "${TEACHING_BASE}/async_provenance_test?schema=public"
emit_env R05_CREATOR_PROVENANCE_TEST_DATABASE_URL "${TEACHING_BASE}/creator_provenance_test?schema=public"
emit_env R11_TEST_DATABASE_URL "${TEACHING_BASE}/import_preview_test?schema=public"
emit_env R12_TEST_DATABASE_URL "${TEACHING_BASE}/durable_import_test?schema=public"
emit_env TEACHING_BILLING_TEST_DATABASE_URL "${TEACHING_BASE}/teaching_billing_test?schema=public"
emit_env TEACHING_INSTANCES_TEST_DATABASE_URL "${TEACHING_BASE}/teaching_instances_test?schema=public"
emit_env THEORY_ASSESSMENT_TEST_DATABASE_URL "${TEACHING_BASE}/theory_assessment_test?schema=public"
emit_env THEORY_CONTENT_TEST_DATABASE_URL "${TEACHING_BASE}/theory_content_test?schema=public"
emit_env UI01_TEST_DATABASE_URL "${TEACHING_BASE}/ui01_password_test?schema=public"
emit_env UI01_BULK_TEST_DATABASE_URL "${TEACHING_BASE}/ui01_bulk_password_test?schema=public"

echo "Prepared ${#MIGRATED_DBS[@]} cloned databases + cyber_range + cyber_range_workspace_migration_test."
