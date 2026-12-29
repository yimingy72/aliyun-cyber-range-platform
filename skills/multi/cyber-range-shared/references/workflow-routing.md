# 跨领域多步骤编排手册

仅在请求跨多个领域、需要顺序传递真实返回值或串联核验时读取。按需加载涉及的产品 Skill，不要预加载无关产品。

## 通用传递原则

- 只读采集步骤可并行；涉及创建、修改、发布或回收的步骤必须串行并逐步核验。
- 每一步必须使用上一步真实返回的 ID、`revision`/`draftRevision`、`planDigest`、`previewToken` 或 `jobId`。
- 任何需要确认的写步骤均遵循 [confirmation.md](confirmation.md) 四阶段协议。

## 场景 1：接入 OpenStack 工作空间并完成镜像与能力核验

1. 加载 [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)：
   - 先用 `openstack_connection_test` 测试 Keystone v3 连通性与时钟偏差。
   - 再用 `openstack_resource_discover` 获取可用 `regions`、`availabilityZones`、`externalNetworks` 与 `flavors`。
2. 展示账号绑定摘要并经用户明确确认后，调用 `openstack_account_save`（若触发 `CONFIRMATION_REQUIRED`，回传 `confirmationId` 与 `idempotencyKey`）。
3. 核验工作空间与镜像：
   - 调用 `cloud_workspace_list` 取得真实 `cloudWorkspaceId` 与 `capabilities`；如需切换默认空间调用 `cloud_workspace_switch`。
   - 调用 `image_catalog_sync` 与 `image_catalog_list` 刷新镜像快照，再经确认调用 `platform_image_collect` 收录为平台镜像资产；容器镜像资产用 `platform_container_image_list` 核查。
   - 如需核查 OpenStack 计费单价，调用 `openstack_pricing_get`。

## 场景 2：制作、校验、发布拓扑模板并启动编排靶场

1. 加载 [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)：
   - 调用 `platform_image_list` 获取目标主机镜像的真实 `platformImageAssetId` 与 `imageId`（严禁仅填展示名）。
2. 加载 [`cyber-range-topology`](../../cyber-range-topology/SKILL.md)：
   - 调用 `range_template_create` 创建私有模板；若需迭代拓扑先 `range_template_get` 拿到最新 `revision`，再调用 `range_template_topology_detect_and_save`。
   - 向用户确认发布范围后，调用 `range_template_publish` 固定发布快照。
   - 展示实例名称、来源模板 ID 与到期时间并经确认后，调用 `range_instance_launch` 启动编排靶场，记录返回的 `rangeInstanceId` 与 `jobId`。
3. 加载 [`cyber-range-platform`](../../cyber-range-platform/SKILL.md)：
   - 调用 `provision_job_get`（需要证据时加 `includeEvidence=true`）跟踪开通任务直至终态，再回读 `range_instance_get` 验证运行状态。

## 场景 3：教学班级与考核实训巡检

1. 加载 [`cyber-range-teaching`](../../cyber-range-teaching/SKILL.md)：
   - 并行只读查询 `teaching_class_list` 确认目标 `classId`，按需查 `teaching_learner_list`、`teaching_task_list`、`teaching_paper_list`、`teaching_question_list`。
   - 用 `teaching_instance_list`（分别按 `mode=single` 与 `mode=range`）核查班级学员实训实例分布。
2. 如需排查具体编排实例网络或执行受托运维（须具备对应受托权限），携带真实 `rangeInstanceId` 切换至 [`cyber-range-topology`](../../cyber-range-topology/SKILL.md) 执行 `range_instance_get` / `range_instance_delegated_nodes`。
3. 写操作边界提醒：新增/编辑题目、组卷、发布考核任务、批改或学员批量导入目前仅在平台 Web 教学控制台操作，不通过 MCP 伪造写调用。

## 场景 4：故障实例诊断、任务取证与残留云资源安全清理

1. 加载 [`cyber-range-instances`](../../cyber-range-instances/SKILL.md) 或 [`cyber-range-topology`](../../cyber-range-topology/SKILL.md)：
   - 独立实例调用 `single_instance_get` 与 `single_instance_cloud_resource_status`；编排实例调用 `range_instance_get`（必要时 `includeNetworkDiagnostics=true`）。
   - 记录关联的 `jobId`。
2. 加载 [`cyber-range-platform`](../../cyber-range-platform/SKILL.md)：
   - 调用 `provision_job_get`（`includeEvidence=true`，必要时对最多 20 个原库存 ID 开启 `includeCloudEvents=true`）核实平台台账与云端审计事件。
   - 调用 `resource_alert_list` 排查是否已生成残留告警；若需回收，先 `resource_alert_reclaim_preview` 取得完整清单与 `planDigest`，向用户展示并明确确认后调用 `resource_alert_reclaim`，最后继续用 `provision_job_get` 回读确认清理完成。
