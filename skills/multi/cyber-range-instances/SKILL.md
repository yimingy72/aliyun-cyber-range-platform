---
name: cyber-range-instances
description: 综合靶场平台独立实例管理 Skill。Use when 用户需要查询、创建、批量启动、立即启停、预约定时启停/回收改期、重启、重试、打包镜像、核验云资源、获取访问凭据/VNC、导出批次凭据 CSV、管理独立实例共享网络或销毁独立单机靶机。不做多节点拓扑模板与编排靶场（走 cyber-range-topology）、镜像目录与云账号配置（走 cyber-range-cloud）、教学查询（走 cyber-range-teaching）或异步任务取证与残留告警回收（走 cyber-range-platform）。
metadata:
  category: product
  domain: instances
---

# 独立实例管理 Skill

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

高频操作直接按下方入口调用；参数不明仅查一次该工具 leaf 窄 Schema。

| 用户意图 | 唯一推荐工具 | 关键边界 |
|---|---|---|
| 查询独立实例及批次列表 | `single_instance_list` | `view=active\|history`、`owner=mine\|all`、`source=all\|private\|class`；不返回明文密码 |
| 查看单台独立实例详情 | `single_instance_get` | 返回状态与网络脱敏事实；需要密码/SSH 时改用 `single_instance_get_access` |
| 创建单台或批量独立靶机 | `single_instance_spec_check` → `single_instance_batch_launch` | 必须先核验 `exactAvailable=true` 并取真实 `platformImageAssetId`；产生云费用，执行前必确认 |
| 立即节省停机或恢复开机 | `single_instance_power` | `action=economical_stop\|resume`；破坏性/高影响，先确认目标实例 |
| 预约启停或修改回收时间 | `single_instance_timing_preview` → `single_instance_timing_submit` | 必须传回预览返回的原 `planDigest` 与同一 `action`/`at`；查询记录用 `single_instance_timing_status` |
| 获取访问入口/凭据或临时 VNC | `single_instance_get_access` / `single_instance_open_vnc` | 敏感访问数据，仅在用户明确请求访问时调用，严禁转发或持久化 |
| 重启、重试失败任务或打包为私有镜像 | `single_instance_reboot` / `single_instance_retry` / `single_instance_pack_image` | `retry` 仅用于失败任务，不替代正常重启；打包需确认并跟踪返回 `jobId` |
| 销毁单台实例或整批实例 | `single_instance_destroy` / `single_instance_batch_destroy` | 不可逆回收云资源；须四阶段确认并回读确认释放 |

## 按需加载

Golden Route 已给出工具且参数齐全时禁止读取 reference；仅在需要详细约束或低频操作时按需读一个：

| 触发条件 | Reference |
|---|---|
| 独立实例生命周期、定时预约/取消、核验云资源状态、批次创建与打包细节 | [lifecycle-and-batches.md](references/lifecycle-and-batches.md) |
| 访问凭据安全边界、批次凭据 CSV 导出、独立实例共享网络管理、端口映射与容器终端边界 | [access-and-port-mapping.md](references/access-and-port-mapping.md) |

## 领域边界

- 云工作空间切换、镜像资产查询与账单核对 → [`cyber-range-cloud`](../cyber-range-cloud/SKILL.md)
- 多节点拓扑模板与编排靶场实例 → [`cyber-range-topology`](../cyber-range-topology/SKILL.md)
- 按班级/考核视角查看学员实训实例 → [`cyber-range-teaching`](../cyber-range-teaching/SKILL.md)
- 跟踪异步 `jobId` 证据或清理残留云资源告警 → [`cyber-range-platform`](../cyber-range-platform/SKILL.md)
- 确认门禁与错误恢复 → [`cyber-range-shared`](../cyber-range-shared/SKILL.md)
