---
name: cyber-range-cloud
description: 综合靶场平台云工作空间、镜像中心与账单计费 Skill。Use when 用户需要查询/切换/绑定/解绑阿里云或 OpenStack 云账号工作空间、测试 OpenStack 连通性与资源发现、同步/收录/发布/标签/删除平台镜像与容器镜像（ACR/Harbor）、或查询账单汇总/账目明细/月账诊断/专用 OSS 桶归属/OpenStack 估算单价。不做独立实例操作（走 cyber-range-instances）、拓扑编排（走 cyber-range-topology）、教学查询（走 cyber-range-teaching）或后台巡检残留回收（走 cyber-range-platform）。
metadata:
  category: product
  domain: cloud
---

# 云工作空间、镜像与账单 Skill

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
| 查看可选云工作空间与能力矩阵 | `cloud_workspace_list` | 仅管理员；先核对 `provider` 与 `capabilities` 再决定后续操作 |
| 切换当前默认云工作空间 | `cloud_workspace_switch` | 不改变已受理任务冻结账号；不能覆盖显式 `x-cloud-workspace-id` 头 |
| 绑定或更新阿里云/OpenStack 账号 | `cloud_account_bind` / `openstack_account_save` | 严禁回显密钥或复用 `********`；高风险需确认 |
| 只读测试 OpenStack 连通性与发现资源 | `openstack_connection_test` / `openstack_resource_discover` | 不保存凭据、不创建资源；返回区域、外网、Flavor 与时钟偏差 |
| 查看或更新当前工作空间云基础配置 | `cloud_config_get` / `cloud_config_update` | 跨地域变更须同时提供 `defaultZoneId`；更新需确认 |
| 查询平台可见镜像或我的私有镜像 | `platform_image_list` | `view=platform` 或 `view=mine`；用于取 `platformImageAssetId` 与 `imageId` |
| 同步并查看云镜像目录（公共/自定义） | `image_catalog_sync` → `image_catalog_list` | `scope=public` 或 `custom`；收录为平台资产用 `platform_image_collect` |
| 查询平台容器镜像或 ACR 企业版目录 | `platform_container_image_list` / `acr_image_catalog_list` | ACR 刷新用 `acr_image_catalog_sync`；不返回仓库明文密码 |
| 查询账单费用汇总与用户/平台账目 | `billing_summary_get` / `billing_entry_list` | 仅统计有平台来源证明的资源；`startAt`/`endAt` 须成对且不倒置 |
| 同步阿里云 BSS 账单或查看 OpenStack 单价 | `billing_sync` / `openstack_pricing_get` | 同步需确认；`provisional` 与待补账资源不等于免费 |

## 按需加载

Golden Route 已给出工具且参数齐全时禁止读取 reference；涉及低频操作、详细约束或边界排查时仅按需读一个：

| 触发条件 | Reference |
|---|---|
| 云工作空间切换、账号上下文、机型可售性、解绑删除、OpenStack 端点/容器宿主机池配置 | [workspaces-and-accounts.md](references/workspaces-and-accounts.md) |
| 镜像标签字典、发布/取消发布、重命名、移除/删除云镜像、导入任务重试、ACR/Harbor 边界 | [image-center-and-harbor.md](references/image-center-and-harbor.md) |
| 账目明细、月账核对、专用 OSS 导入桶归属管理、用户/平台费用分组与 CSV 导出、巡检边界 | [billing-and-patrol.md](references/billing-and-patrol.md) |

## 领域边界

- 独立靶机创建、启停、预约改期、共享网络与回收 → [`cyber-range-instances`](../cyber-range-instances/SKILL.md)
- 多节点拓扑模板与编排实例 → [`cyber-range-topology`](../cyber-range-topology/SKILL.md)
- 教学班级、题库、试卷与考核查询 → [`cyber-range-teaching`](../cyber-range-teaching/SKILL.md)
- 异步任务 `jobId` 证据、后台资源巡检目标与残留云资源告警回收 → [`cyber-range-platform`](../cyber-range-platform/SKILL.md)
- 确认门禁与错误恢复协议 → [`cyber-range-shared`](../cyber-range-shared/SKILL.md)
