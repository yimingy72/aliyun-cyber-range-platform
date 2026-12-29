---
name: cyber-range-topology
description: 综合靶场平台拓扑模板与编排实例 Skill。Use when 用户需要查询、创建、编辑、克隆、检测保存、发布/回退或删除多节点拓扑模板，或启动、查询详情/网络诊断、编辑草稿/预览/应用拓扑变更、另存或回写模板、节点启停/重启/系统盘重置/DNS 核验下发/VNC/打包镜像、受托编排运维或销毁整套编排靶场实例。不做独立单机靶机（走 cyber-range-instances）、云账号/镜像目录/账单（走 cyber-range-cloud）、教学查询（走 cyber-range-teaching）或异步任务证据/残留告警回收（走 cyber-range-platform）。
metadata:
  category: product
  domain: topology
---

# 拓扑模板与编排实例 Skill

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

高频操作直接按下方入口调用；参数或图结构不明仅查一次该工具 leaf 窄 Schema。

| 用户意图 | 唯一推荐工具 | 关键边界 |
|---|---|---|
| 查询平台模板或我的私有模板 | `range_template_list` / `range_template_get` | `view=platform\|mine`；详情中密码字段已脱敏，不可直接回传未修改的旧版本 |
| 创建或校验保存拓扑模板 | `range_template_create` / `range_template_topology_detect_and_save` | 严禁传 `slug`/`topologySpec`/`compiledProvisionSpec` 等派生字段；保存拓扑须带准确 `expectedRevision` |
| 发布模板到平台或回退私有 | `range_template_publish` / `range_template_return_to_private` | 发布固定快照；调用前须确认目标模板 |
| 查询编排实例列表或详情/网络诊断 | `range_instance_list` / `range_instance_get` | `includeNetworkDiagnostics=true` 仅做只读网络事实核验，不返回运行密码 |
| 从模板启动整套编排靶场 | `range_instance_launch` | 须 `templateId`、`name`、`expiresAt`（带时区）；创建云资源前必确认，随后跟踪 `jobId` |
| 修改运行中编排实例拓扑 | `range_instance_topology_save` → `range_instance_topology_preview` → `range_instance_topology_apply` | 必须三步串行：保存草稿取 `draftRevision` → 预览取 5 分钟 `previewToken` → 确认后原样应用 |
| 编排节点系统盘重置 | `range_instance_node_reset_preview` → `range_instance_node_reset` | 先预览取 `planDigest` 并展示给用户，传回准确 `confirmedNodeName` 与 `planDigest` |
| 编排节点启停、重启或 DNS 核验下发 | `range_instance_node_start` / `range_instance_node_stop` / `range_instance_node_reboot` / `range_instance_node_verify_dns` / `range_instance_node_apply_dns` | 严禁传任意命令；停止/重启/下发 DNS 属破坏性操作须先确认 |
| 销毁整套编排实例 | `range_instance_destroy` | 不可逆释放全套云资源；四阶段确认后跟踪 `provision_job_get` |

## 按需加载

Golden Route 已给出工具且参数齐全时禁止读取 reference；仅在需要图编译规则或低频节点/受托工具时按需读一个：

| 触发条件 | Reference |
|---|---|
| 拓扑图 `2.0.0` 结构约束、CIDR/DNAT/镜像解析、模板更新/复制/删除与乐观锁 `expectedRevision` | [templates-and-graph.md](references/templates-and-graph.md) |
| 编排草稿放弃/另存/回写来源模板、VNC/打包镜像、DNS 核验与下发、受托节点运维与受托回收 | [range-instances-and-nodes.md](references/range-instances-and-nodes.md) |

## 领域边界

- 独立单机/批次靶机操作 → [`cyber-range-instances`](../cyber-range-instances/SKILL.md)
- 云工作空间与平台镜像资产查询（`platform_image_list`）→ [`cyber-range-cloud`](../cyber-range-cloud/SKILL.md)
- 教学班级与考核实训列表只读查询 → [`cyber-range-teaching`](../cyber-range-teaching/SKILL.md)
- 异步任务 `jobId` 证据查询与残留云资源回收 → [`cyber-range-platform`](../cyber-range-platform/SKILL.md)
- 确认门禁与错误恢复 → [`cyber-range-shared`](../cyber-range-shared/SKILL.md)
