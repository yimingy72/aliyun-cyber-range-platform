# 四阶段写操作与确认门禁协议

所有 `effect=write` / `effect=destructive` 且 `confirmation=user_required` 的工具，以及服务端返回 `CONFIRMATION_REQUIRED` 的操作，必须严格遵循本协议。

## 四阶段标准流程

```text
阶段 1：只读核对 → 用只读查询/预览工具核实真实目标 ID、工作空间、当前 revision/状态与影响清单
阶段 2：展示计划 → 向用户清晰列出：操作类型、目标名称与真实 ID、所属工作空间、影响范围、是否不可逆、是否产生云费用
阶段 3：明确确认后执行 → 等待用户明确同意后才调用写/破坏工具；服务端要求二阶段确认时，保留原业务参数并回传 confirmationId 与 idempotencyKey
阶段 4：逐项回读验收 → 写后用只读工具或 provision_job_get 核实真实终态，不凭接口 200 或任务受理即宣称成功
```

## `CONFIRMATION_REQUIRED` 挑战处理

平台写/破坏接口在缺少确认凭据时会返回 `isError: true` 且 `error.code === "CONFIRMATION_REQUIRED"`（同时 `_meta.errorClassification.category === "confirmation_required"`），并附带 `confirmationId`、`idempotencyKey` 与影响摘要 `summary`。

正确处理步骤：

1. **不要当普通错误重试或放弃**：把 `summary` 中的目标对象、云资源影响和风险等级完整呈现给用户。
2. **用户明确同意后**：保持原始业务参数完全不变，附加返回的 `confirmationId` 与 `idempotencyKey` 重新提交一次。
3. **用户拒绝或修改目标**：立即终止；若目标或参数改变，必须重新走阶段 1 核对与预览，严禁复用旧 `confirmationId`、`planDigest` 或 `previewToken`。

## 强预览绑定工具（必须先预览再提交）

以下工具在提交前强制先调用对应预览工具取得服务端摘要/令牌：

| 预览工具（只读） | 提交工具（高风险） | 必须原样传递的绑定凭证 |
|---|---|---|
| `single_instance_timing_preview` | `single_instance_timing_submit` | `planDigest` + 原 `action`/`at` |
| `range_instance_topology_preview` | `range_instance_topology_apply` | `expectedDraftRevision` + `previewToken`（5 分钟有效） |
| `range_instance_node_reset_preview` | `range_instance_node_reset` | `planDigest` + 用户明确核对的 `confirmedNodeName` |
| `resource_alert_reclaim_preview` | `resource_alert_reclaim` | `planDigest` + 稳定 `idempotencyKey` |

## 严格禁止事项

- 禁止看到 `CONFIRMATION_REQUIRED` 后未经用户明确回复自动回传 `confirmationId` 静默执行。
- 禁止用低权限/弱确认工具绕过门禁，或将删除/重置伪装成普通状态更新。
- 禁止在未先调用 `single_instance_spec_check` 验证 `exactAvailable=true` 的情况下提交 `single_instance_batch_launch`。
- 禁止超时后更换新 `idempotencyKey` 盲目重放写操作；结果未知时先查原资源或 `provision_job_get`。
