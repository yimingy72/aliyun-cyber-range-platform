#!/usr/bin/env bash
set -euo pipefail

postgres_container="$1"
network="$2"
image="$3"
template="teaching_migrated_template"
base_url='postgresql://postgres:postgres@teaching-ci-postgres:5432'

docker exec "$postgres_container" createdb -U postgres "$template"
docker run --rm --network "$network" \
  -e "DATABASE_URL=$base_url/$template?schema=public" \
  "$image" pnpm --filter @aliyun-cyber-range/database prisma:migrate:deploy >&2

# Clone only the migrated schema. Each suite owns its fixture data.
while read -r suite database; do
  docker exec "$postgres_container" createdb -U postgres --template="$template" "$database"
  printf '%s_TEST_DATABASE_URL=%s/%s?schema=public\n' "$suite" "$base_url" "$database"
done <<'DATABASES'
RBAC authorization_test
LEARNER_ENVIRONMENT learner_environment_test
M01_IDENTITY learner_identity_test
M01_WORKSPACE teaching_workspace_test
M02_IDENTITY platform_accounts_test
M03 class_management_test
M03_HTTP class_management_http_test
R04 learner_lifecycle_test
R05 workbench_home_test
R05_ASYNC_PROVENANCE async_provenance_test
R05_CREATOR_PROVENANCE creator_provenance_test
R11 import_preview_test
R12 durable_import_test
TEACHING_BILLING teaching_billing_test
TEACHING_INSTANCES teaching_instances_test
THEORY_ASSESSMENT theory_assessment_test
THEORY_CONTENT theory_content_test
UI01 ui01_password_test
UI01_BULK ui01_bulk_password_test
DATABASES
