# Repository Instructions

## Workspace & Verification

- Monorepo (`pnpm`): `apps/{api,web,mcp}`, `packages/{database,scenario-runtime,platform-api-client,iac-runner}`, `infra/opentofu`.
- Before `apps/web` typecheck or `apps/api` tests on a fresh checkout, generate Prisma client and build workspace packages:
  ```bash
  DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cyber_range?schema=public pnpm --filter @aliyun-cyber-range/database prisma:generate
  pnpm --filter @aliyun-cyber-range/scenario-runtime --filter @aliyun-cyber-range/platform-api-client --filter @aliyun-cyber-range/iac-runner build
  ```
- Fast local checks: `pnpm lint:invariants`, `node --test test/*.test.mjs`, `pnpm --filter @aliyun-cyber-range/web typecheck`, `NODE_OPTIONS="--no-experimental-webstorage" pnpm --filter @aliyun-cyber-range/web test` (Node 25+), `pnpm --filter @aliyun-cyber-range/api exec jest <spec>`, `pnpm --filter @aliyun-cyber-range/mcp test`. Full CI parity runs via `.github/workflows/ci.yml`.

## Safety Boundaries

- Never connect to or mutate real Alibaba Cloud / Tencent Cloud accounts, production data, or public deployments without explicit user authorization. Use `RANGE_PROVISIONER_MODE=dry-run` or isolated test doubles by default; if an authorized smoke test creates cloud resources, destroy and verify final release immediately.
- Never commit `.env`, real cloud keys, tokens, or SSH/VNC credentials. Do not push or mutate remote PRs/issues unless asked.
