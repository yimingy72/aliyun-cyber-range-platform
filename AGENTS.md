# Repository Instructions

## Workspace & Verification

- Monorepo (`pnpm`): `apps/{api,web,mcp}`, `packages/{database,scenario-runtime,platform-api-client,iac-runner}`, `infra/opentofu`.
- Before `apps/web` typecheck or `apps/api` tests on a fresh checkout, generate Prisma client and build workspace packages:
  ```bash
  DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cyber_range?schema=public pnpm --filter @aliyun-cyber-range/database prisma:generate
  pnpm --filter @aliyun-cyber-range/scenario-runtime --filter @aliyun-cyber-range/platform-api-client --filter @aliyun-cyber-range/iac-runner build
  ```
- Fast local checks: `pnpm lint:invariants`, `pnpm --filter @aliyun-cyber-range/web typecheck`, `NODE_OPTIONS="--no-experimental-webstorage" pnpm --filter @aliyun-cyber-range/web test` (Node 25+), `pnpm --filter @aliyun-cyber-range/api exec jest <spec>`, `pnpm --filter @aliyun-cyber-range/mcp test`. Full CI parity runs via `scripts/ci/verify-docker.sh`.

## Safety Boundaries

- Never connect to or mutate real Alibaba Cloud / Tencent Cloud accounts, production data, or public deployments without explicit user authorization. Use `RANGE_PROVISIONER_MODE=dry-run` or isolated test doubles by default; if an authorized smoke test creates cloud resources, destroy and verify final release immediately.
- Never commit `.env`, real cloud keys, tokens, or SSH/VNC credentials. Do not push or mutate remote PRs/issues unless asked.

## Domain & Architecture Judgment

- **Authorization & Tenancy**: Enforce actor identity, permission grants, workspace/class scope, and object state on the server across Web, API, and MCP. Never trust client-supplied `owner`, `workspaceId`, or `role`, and never fall back to legacy `admin` checks after RBAC rejects.
- **Secret Isolation**: Keep learner and admin DTOs separate. Never expose correct options, practical flags, teacher writeups (WP), cloud keys, SSH/VNC credentials, or saved passwords in learner responses, error messages, logs, or general list caches.
- **Assessment & Scoring**: Freeze exam deadlines from server time on start; schedule updates may only tighten an active attempt's deadline and never extend or resurrect it. Never collapse `in_progress`, `abandoned`, `grading`, `needs_review`, or pre-close exam results into `0` score. Practical flags match with exact case and whitespace sensitivity (never reuse username normalization); throw on unsupported scoring versions.
- **Shared Resources & Billing**: Teaching, learning, and range views share the single `RangeInstance`, `ProvisionJob`, OpenTofu state, and official cloud bill ledger—never create parallel ledgers. Count only platform-proven (`platform`/`user`) charges; never convert/sum across currencies, truncate valid decimal precision, or fabricate zero-cost bills for `unbilled`/`pending_verification` items.
- **Async Idempotency**: Accepted job != completed; on timeout or unknown state, inspect the original resource/job rather than blindly retrying creation.
- **Desktop Two-Theme UI**: Desktop-first with `cel` (default) and `data-dense` only. Reuse `components/ui/*` and `components/admin/shared/*` (`AdminPageHeader`, `AdminDataTable`, `ADMIN_TABLE_WIDTHS`, `AdminPaginationControls`, `AdminDialog`/`ConfirmActionDialog`). Keep header, toolbar, and table columns stable across loading, empty (no records), filtered-no-match, forbidden, and error (with retry) states. Put primary action inline and secondary/destructive actions in a `MoreHorizontal` dropdown with confirmation and focus return to the trigger. Right-align currency/numeric columns, left-align action headers, use monospace for IDs/timestamps/amounts, omit copy buttons when values are empty, and display missing creators honestly (never fabricate `'admin'`).
