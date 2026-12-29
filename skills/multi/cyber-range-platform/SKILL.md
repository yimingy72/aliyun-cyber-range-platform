---
name: cyber-range-platform
description: 综合靶场平台任务取证、后台资源巡检、残留云资源回收与 RBAC/MCP 治理边界 Skill。Use when 用户需要查询异步开通/更新/销毁/打包任务进度与平台/云审计证据（provision_job_get）、查看或设置后台资源巡检跟随超管、查看残留云资源告警并预览/确认回收，或咨询 OIDC/Keycloak 账号、自定义角色 RBAC、MCP 开关/工具禁用与审计日志边界。不做云账号/镜像/账单（走 cyber-range-cloud）、独立实例运维（走 cyber-range-instances）、拓扑编排（走 cyber-range-topology）或教学查询（走 cyber-range-teaching）。
metadata:
  category: product
  domain: platform
---

# 平台诊断、任务证据与巡检治理 Skill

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

## Golden Route

高频诊断与巡检回收直接按下方入口调用；参数不明仅查一次该工具 leaf 窄 Schema。

| 用户意图 | 唯一推荐工具 | 关键边界 |
|---|---|---|
| 跟踪异步开通/更新/销毁/打包任务进度与证据 | `provision_job_get` | `includeEvidence=true` 查平台库存与阶段；`includeCloudEvents=true` 查原冻结账号云审计事件（最多指定 20 个 `cloudResourceIds`） |
| 查看后台资源巡检跟随的超管与扫描状态 | `resource_patrol_get` | 仅管理员；检查失败不得解释为“无残留资源” |
| 指定后台定时巡检跟随的管理员账号 | `resource_patrol_manager_set` | 仅管理员；默认当前认证管理员，需确认；切换账号后旧扫描不代表新空间结论 |
| 查询当前工作空间的平台残留云资源告警 | `resource_alert_list` | 仅管理员；可按 `status=pending\|unverified\|reclaiming\|failed\|resolved` 筛选；不含无平台来源证明的外部资产 |
| 预览残留告警精确回收清单并提交回收 | `resource_alert_reclaim_preview` → `resource_alert_reclaim` | 必须先预览取 `planDigest` 并展示完整清单，经用户明确确认后原样携带 `planDigest` 与稳定 `idempotencyKey` 提交，再跟踪返回 `jobId` |

## 按需加载

Golden Route 已覆盖上述任务与巡检操作且参数齐全时禁止读取 reference；仅在需要治理边界细节时按需读一个：

| 触发条件 | Reference |
|---|---|
| OIDC/Keycloak 统一认证、平台账号、自定义角色与 RBAC 权限矩阵边界 | [accounts-and-rbac.md](references/accounts-and-rbac.md) |
| 异步任务取证细则、后台巡检与残留回收全流程、MCP 服务/工具治理与审计日志边界 | [mcp-and-audit.md](references/mcp-and-audit.md) |

## 领域边界

- 云账号绑定、镜像管理与账单对账 → [`cyber-range-cloud`](../cyber-range-cloud/SKILL.md)
- 独立实例操作与共享网络 → [`cyber-range-instances`](../cyber-range-instances/SKILL.md)
- 拓扑模板与编排实例运维 → [`cyber-range-topology`](../cyber-range-topology/SKILL.md)
- 教学班级与考核查询 → [`cyber-range-teaching`](../cyber-range-teaching/SKILL.md)
- 共享执行契约、Schema 发现与错误恢复 → [`cyber-range-shared`](../cyber-range-shared/SKILL.md)
