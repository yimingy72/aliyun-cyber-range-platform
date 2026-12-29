# 错误分类与恢复说明

MCP 运行时通过 `structuredContent.result.error` 返回脱敏后的平台错误，并在 `_meta.errorClassification` 中提供 DWS 风格结构化分类（`code`、`category`、`retryable`、`retryAfterSeconds`、`hint`、`suggestion`/`suggestions`、`actions`）。只查当前命中分类，禁止盲目轮询或连续试错。

## 结构化错误分类表

| `category` | 常见触发场景 | `retryable` | Agent 标准动作 |
|---|---|---|---|
| `validation` | 缺必填参数、传入未声明字段（strict schema）、日期窗口半填或倒置、格式错误 | `false` | 查一次该工具 leaf 窄 Schema 核对 `parameters`/`constraints`，修正后最多重试一次；不猜字段名 |
| `confirmation_required` | 平台返回 `CONFIRMATION_REQUIRED` 二阶段确认挑战 | `false` | 按 [confirmation.md](confirmation.md) 展示摘要并待用户确认，确认后原样携带 `confirmationId` 与 `idempotencyKey` 提交 |
| `auth` | HTTP 401、OIDC/OAuth token 过期或无效 | `false` | 停止所有调用，提示用户重新完成 OAuth/OIDC 登录；禁止索要密码或绕过认证 |
| `permission` | HTTP 403、缺少 scope/RBAC 权限、非管理员调用管理员工具、跨 `cloudWorkspaceId` 越权、MCP Server 或单工具被管理员禁用 | `false` | 如实报告缺失的权限或工作空间/禁用策略并停止；禁止切换账号、伪造参数或换工具绕过 |
| `not_found` | HTTP 404、`UNKNOWN_TOOL`、资源不在当前工作空间 | `false` | 若为 `UNKNOWN_TOOL` 先用 `suggestions` 或已加载 Skill 核对；资源不存在则用列表工具核对当前工作空间下的真实 ID，零命中即停 |
| `conflict` | HTTP 409、模板 `expectedRevision` / 草稿 `expectedDraftRevision` 过期、`previewToken` 失效、存在活动实例阻止删除 | `false` | 重新读取最新详情核对变更差异，向用户汇报后再决定是否重新保存/预览；禁止静默强制覆盖 |
| `rate_limit` | HTTP 429、云 API 或平台限流 | `true` | 严格遵守 `retryAfterSeconds` 后最多有界重试一次，保留原 `idempotencyKey` |
| `upstream` | HTTP 5xx、网络超时、下游云厂商瞬断 | 视状态而定 | 仅只读查询或明确未提交的操作可有界重试一次；**写操作结果未知时禁止自动重放**，必须先回读原资源或 `provision_job_get` |

## 关键停止条件（防死循环）

1. 同类 `validation` / `permission` / `not_found` 错误修正一次后仍失败 → 立即停止并向用户报告原始错误码与定位结果。
2. `MCP Server 已被平台管理员关闭` 或 `该 MCP 工具已被管理员禁用` → 属于平台管理策略，直接告知用户联系平台管理员，禁止重复尝试。
3. 凭据脱敏保护：错误信息中的密码、AK/SK、token 等敏感值会被运行时替换为 `[redacted]`；严禁要求用户贴出明文密钥到日志中排查。
4. 异步任务失败：通过 `provision_job_get`（`includeEvidence=true`）读取阶段与错误摘要；不要在未查明原因前反复调用 `single_instance_retry` 或 `range_instance_retry`。
