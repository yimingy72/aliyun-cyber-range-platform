# 任务取证、资源巡检回收与 MCP 治理（6 工具）

本页覆盖异步任务证据查询、后台资源巡检配置、平台残留云资源告警回收工具，以及 MCP 服务治理与审计边界。

## 工具清单（6 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `provision_job_get` | 查询异步开通/更新/销毁/打包任务进度、平台证据与云审计事件 | read / low | `includeEvidence=true` 返回同来源库存、阶段、相关作业与计费台账；`includeCloudEvents=true` 需配合最多 20 个来自原证据的 `cloudResourceIds`（只读，不传 `includeCloudEvents=true` 禁止传 `cloudResourceIds`）；空结果或删请求成功不单独证明云端已释放 |
| `resource_patrol_get` | 管理员查看后台巡检跟随的超管、当前账号与最近扫描完成度 | read / low | 仅管理员；浏览器关闭仍持续扫描；扫描失败不得解读为无残留 |
| `resource_patrol_manager_set` | 管理员指定后台定时巡检跟随的超管用户 | write / medium / **user_required** | 省略 `managerUserId` 使用当前认证管理员；不修改云资源或已受理作业 |
| `resource_alert_list` | 管理员查询当前工作空间内有完整平台创建证明的残留资源告警 | read / low | 仅认领可证明属平台创建的资产，外部/未知资产不展示不计费；已解决告警保留历史 |
| `resource_alert_reclaim_preview` | 重新核验告警关联库存、冻结账号与占用情况并返回 `planDigest` | read / low | 来源不足、共享池或活动实例占用时 `reclaimable=false` 并拒绝回收；不修改云资源 |
| `resource_alert_reclaim` | 按已预览清单提交原冻结账号残留资源回收作业 | destructive / high / **user_required** | 必传刚预览的 `planDigest` 与稳定 `idempotencyKey`；清单变化即拒绝并要求重预检；受理后必须用 `provision_job_get` 核验释放完成 |

## MCP 运行时治理、Schema 发现与审计边界

- **MCP 运行时开关与单工具禁用**：平台管理员在 Web 控制台“MCP 管理”页中可全局启停 MCP Server、按单工具或分组启用/禁用工具、或配置预设策略（如仅只读）。MCP Gateway 通过短 TTL 策略缓存动态生效（全局关闭时 `/healthz` 仍返回 200 且 `mcpEnabled: false`，`/mcp` 返回 503）。
- **渐进式 Schema 发现**：运行时暴露 `cyber-range://schema`、`cyber-range://schema/domains/{domain}`、`cyber-range://schema/groups/{group}`、`cyber-range://schema/tools/{toolName}` 四层 MCP Resources 与等价 `mcp schema` CLI，用于按需核对工具契约。
- **平台审计日志**：所有 MCP 写操作、配置变更、工具开关与二阶段确认均由平台 API 写入审计日志；完整审计日志检索与导出在平台 Web 审计控制台完成。
