# 一级领域路由与边界消歧

仅在用户泛称靶场/MCP 操作或无法直接确定单一产品域时读取。已命中明确产品 Skill 时不要读取本文件。

## 一级领域选择

| 用户目标 | 读取目标 |
|---|---|
| 云账号工作空间切换/绑定/删除、OpenStack 连通性与资源发现、阿里云/OpenStack 镜像目录与平台镜像资产、容器镜像、账单汇总/对账/导出/OpenStack 估算单价 | [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md) |
| 独立单机靶机（含批次）创建/启停/重启/预约/改期/打包镜像/VNC/凭据导出/共享网络与销毁 | [`cyber-range-instances`](../../cyber-range-instances/SKILL.md) |
| 多节点拓扑模板创建/编辑/校验/发布/复制/删除；编排靶场启动/草稿保存预览应用/另存回写模板/节点启停重置/DNS 核验与下发/受托运维/整套销毁 | [`cyber-range-topology`](../../cyber-range-topology/SKILL.md) |
| 教学班级、学员名单、教学题库、试卷、班级考核与练习任务、学员实训实例只读查询 | [`cyber-range-teaching`](../../cyber-range-teaching/SKILL.md) |
| 异步开通/更新/销毁/打包任务证据与云审计事件查询、后台资源巡检跟随配置、平台残留云资源告警预览与回收、RBAC 与 MCP 治理边界 | [`cyber-range-platform`](../../cyber-range-platform/SKILL.md) |

## 查询能力与完整性规则

- 已知准确对象 ID 时优先直接查详情工具；未知 ID 时用对应领域列表工具精确筛选。
- 返回结果带 `total`/`page`/`pageSize` 或 `_meta.completeness` 时必须核对 `complete` 与 `hasMore`；要求“全部”时翻完分页，只查单页须在回复中声明范围。
- 失败、超时或权限受限不得解释为“列表为空”或“资源已释放”。

## 高频易混边界

1. **独立实例 vs 编排实例 vs 教学学员实例**
   - 独立单机/批次靶机（无自定义多网段拓扑图）→ [`cyber-range-instances`](../../cyber-range-instances/SKILL.md)
   - 基于多节点拓扑模板启动的整套编排靶场 → [`cyber-range-topology`](../../cyber-range-topology/SKILL.md)
   - 按班级/考核视角查看学员的实训环境列表 → [`cyber-range-teaching`](../../cyber-range-teaching/SKILL.md)（只读查询；若需对受托编排实例做运维/回收，按真实 `rangeInstanceId` 切至 `cyber-range-topology`）
2. **平台镜像资产 vs 云镜像快照目录 vs 容器镜像**
   - 创建实例或编排拓扑引用的平台镜像资产（`platformImageAssetId`）与标签 → [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)（`platform_image_*`）
   - 云厂商原生公共/自定义镜像快照目录同步与收录 → [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)（`image_catalog_*` / `platform_image_collect`）
   - 阿里云 ACR 企业版目录或平台收录容器镜像 → [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)（`acr_image_catalog_*` / `platform_container_image_list`）
3. **阿里云工作空间 vs OpenStack 工作空间**
   - 不同厂商与主账号严格隔离在独立 `cloudWorkspaceId`；调用前先通过 `cloud_workspace_list` 核对 `provider` 与 `capabilities`（如 `provisioning`、`billingSync`、`powerControl`、`nodeReset`、`guestDnsCommand`）。
   - OpenStack 计费为内部估算模型（`openstack_pricing_get`），阿里云使用 BSS 官方账单与专用 OSS 桶归属声明（`billing_*`）。
   - OpenStack 外部入口模式（`direct_fip` vs `platform_port_mapping`）由工作空间 `providerConfig` 决定，不通过实例参数私自改写。
4. **OIDC/Keycloak 平台账号 RBAC vs 教学学员生命周期**
   - 平台管理员/制作员/教师的账号、角色与权限由 Keycloak 统一认证与平台 Web 控制台 RBAC 管理，旧版 MCP 账号写工具已下线 → 边界见 [`cyber-range-platform`](../../cyber-range-platform/SKILL.md)。
   - 教学班级与学员名单只读查询走 [`cyber-range-teaching`](../../cyber-range-teaching/SKILL.md)；学员批量导入、密码重置、跨班调整等写操作目前在平台 Web 教学控制台完成。
5. **账单核对 vs 任务证据与残留巡检回收**
   - 费用汇总、账目明细、月账诊断与 CSV 导出 → [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)。
   - 异步任务 `jobId` 进度、云审计事件、后台巡检配置与残留云资源告警回收 → [`cyber-range-platform`](../../cyber-range-platform/SKILL.md)。
