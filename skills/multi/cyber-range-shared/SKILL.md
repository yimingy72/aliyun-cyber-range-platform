---
name: cyber-range-shared
description: 综合靶场平台 MultiSkill 的轻量共享入口。Use when 用户泛称靶场平台/MCP 操作但未明确领域、请求跨领域多步骤编排、需要四层 Schema 发现、确认门禁协议或错误分类处理。清晰的单领域操作优先直接使用对应 cyber-range-* 产品 Skill；本 Skill 只提供共享最小执行契约与按需 reference 导航，不承载全量工具清单。
metadata:
  category: shared
  catalog_source: packages/scenario-runtime/src/mcp-tool-catalog.ts
---

# 综合靶场平台共享执行契约

本文件仅在泛称平台操作、跨领域编排、错误排障或领域边界不清时作为入口。明确单一领域请求时直接读取对应 `cyber-range-*` 产品 Skill；所有产品根 Skill 已内嵌相同的最小执行契约，无需先完整读取本文件。

<!-- CYBER_RANGE_RUNTIME_CONTRACT_START -->
## 最小综合靶场 MCP 执行契约

- 仅调用当前会话权限内真实注册的 MCP 工具；按 `structuredContent.result` 与 `_meta` 真实返回判断，不凭文本猜测结果。
- 已知工具直调；参数、约束或安全语义不明时查 leaf 窄 Schema（`cyber-range://schema/tools/<tool>` 或 `mcp schema <tool> --compact --fields ...`）。`unknown tool` 优先采用错误中的 `suggestion` 或已加载 Skill/reference 入口；无匹配则报漂移并停止，禁止常规任务拉取 `--all` 全量 Schema。
- 不猜工具名、参数、资源 ID、草稿/模板 `revision`、账号或业务事实；所有 ID 与版本号来自真实返回。零命中、多候选或类型不明先消歧；缺必需参数即停。
- 读、改、写保持同一云账号工作空间（`cloudWorkspaceId`），跨工作空间先核对 `cloud_workspace_list` 与 capabilities，ID 不可跨空间复用。
- 绝不回显、记录或转存密码、AK/SK、Keystone 凭据、OAuth token、SSH 或 VNC 临时地址；敏感访问工具仅在用户明确要求时调用。
- 写操作与破坏性操作遵循 `confirmation=user_required` 与四阶段协议（只读核对 → 展示计划 → 明确确认后执行 → 回读验收）；遇到 `CONFIRMATION_REQUIRED` 必须先确认再原样回传 `confirmationId` 与 `idempotencyKey`，禁止静默重试或绕过门禁。
- 异步任务（返回 `jobId`）受理不等于完成；必须通过 `provision_job_get` 或对应读工具回读核验终态。保留 `total`/`page`/`complete`/`hasMore` 等完整性证据，不把部分页或失败查询当成空集合。
- 认证、权限、工作空间冲突、确认门禁或未知错误仅按需读取 `cyber-range-shared` 对应 reference，禁止盲目轮询或连续试探替代工具。
<!-- CYBER_RANGE_RUNTIME_CONTRACT_END -->

## 渐进加载

仅按当前任务需要读取一个目标文件，禁止一次性预加载全部 references：

| 当前情况 | 必读内容 |
|---|---|
| 已明确单一产品领域 | 直接读取对应 `../cyber-range-*/SKILL.md`，不读路由 reference |
| 泛称靶场/MCP 操作，需要确定领域或边界消歧 | [routing.md](references/routing.md) |
| 跨领域多步骤编排（如纳管 OpenStack → 建模板 → 启动核验） | [workflow-routing.md](references/workflow-routing.md) |
| 需要按四层渐进查询工具 Schema 或字段投影 | [schema-usage.md](references/schema-usage.md) |
| 写操作、破坏性操作或收到 `CONFIRMATION_REQUIRED` | [confirmation.md](references/confirmation.md) |
| 调用返回结构化错误需要分类恢复 | [error-codes.md](references/error-codes.md) |

## 作为入口时的路由顺序

1. 先识别明确业务意图；单领域请求直接跳转对应 `cyber-range-*` 产品 Skill。
2. 涉及跨领域数据传递（如从镜像资产取 ID 再创建拓扑、或从实例取 `jobId` 做诊断与巡检回收）：先读 [workflow-routing.md](references/workflow-routing.md)，再按需加载涉及的产品 Skill。
3. 领域不清或易混淆（单机 vs 编排 vs 教学实例、平台镜像 vs 云镜像 vs 容器镜像、账单 vs 巡检回收）：读 [routing.md](references/routing.md)。
4. 仍无法唯一确定目标对象、工作空间或必填参数时向用户追问，禁止猜测工具或默认取列表第一项。

## 跨 Skill 执行规则

- 前一步返回的真实 ID、版本号（`revision`/`draftRevision`）、`planDigest` 或 `previewToken` 原样传给下一步。
- 独立只读查询可并行；所有写操作、破坏性操作与确认回读必须串行执行并逐步验收。
- 产品根 Skill 的 Golden Route 已明确给出工具且参数齐全时直接执行，禁止预读 reference 或全量 Schema。

## 错误最短路径

1. `UNKNOWN_TOOL` / `VALIDATION_ERROR`：优先使用错误中的 `suggestion` 或查一次 leaf 窄 Schema 修正参数，最多重试一次。
2. `CONFIRMATION_REQUIRED`：按 [confirmation.md](references/confirmation.md) 执行四阶段确认，禁止静默加 `confirmationId` 或换弱工具绕过。
3. `UNAUTHORIZED` / `FORBIDDEN`：按 [error-codes.md](references/error-codes.md) 报告权限或工作空间边界并停止，禁止越权或切账号绕过。
4. `RATE_LIMITED` / `UPSTREAM`：仅在 `retryable=true` 且状态明确未提交时按 `retryAfterSeconds` 有界重试一次；状态未知先用只读工具或 `provision_job_get` 回读。
