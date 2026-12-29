# 编排实例生命周期、草稿变更与节点运维（24 工具）

本页覆盖编排靶场实例的查询、启动、草稿编辑/预览/应用/回写模板、节点启停/重置/DNS/VNC/打包、受托运维与回收工具。

## 编排实例查询、启动与销毁（5 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `range_instance_list` | 查询当前或历史编排实例列表 | read / low | `view=active\|history`、`owner=mine\|all`、`source=all\|private\|class`；自动脱敏密码 |
| `range_instance_get` | 获取编排实例详情、拓扑、打包快照候选与可选网络诊断 | read / low | `includeNetworkDiagnostics=true` 仅做原冻结账号只读诊断，不返回密码 |
| `range_instance_get_access` | 获取编排实例公网入口与运行凭据 | read / medium / not_required | 敏感凭据，需 `instances:credentials:read`，仅在用户明确要求访问时调用 |
| `range_instance_launch` | 基于可见模板启动整套编排靶场 | write / high / **user_required** | 必传 `templateId`、`name`、`expiresAt`（带时区）；返回 `jobId` 须用 `provision_job_get` 跟踪 |
| `range_instance_destroy` | 提交整套编排靶场回收销毁任务 | destructive / high / **user_required** | 不可逆释放全部云资源；四阶段确认并回读任务终态 |

## 草稿编辑、预览应用与模板同步（6 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `range_instance_topology_save` | 编译并保存运行实例拓扑草稿（不立即改云资源） | write / medium / not_required | 必传准确 `expectedDraftRevision`（首次可为 0）；版本冲突拒绝覆盖 |
| `range_instance_topology_discard` | 放弃指定版本的已保存草稿 | destructive / high / **user_required** | 不改动运行云资源或来源模板；传准确 `expectedDraftRevision` |
| `range_instance_topology_preview` | 预览已保存草稿的主机/网络/NAT 差异并签发 `previewToken` | read / low | 令牌 5 分钟有效且绑定当前用户与工作空间；不调用云 API |
| `range_instance_topology_apply` | 将已保存且已预览的草稿变更应用到运行中云靶场 | destructive / high / **user_required** | 必传原 `expectedDraftRevision` 与 `previewToken`；不接受新拓扑图，令牌过期须重新预览 |
| `range_instance_save_as_template` | 将已保存草稿另存为当前空间的新私有模板 | write / medium / not_required | 必传 `expectedDraftRevision` 与稳定 `idempotencyKey`；不复制云资源 ID 或运行密码 |
| `range_instance_sync_template` | 将已保存草稿同步回写至来源靶场模板 | destructive / high / **user_required** | 必传 `expectedDraftRevision` 与 `expectedTemplateRevision`；任一版本变动即拒绝 |

## 节点控制、系统盘重置、DNS 与镜像打包（10 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `range_instance_retry` | 重试创建或销毁失败的编排靶场任务 | write / medium / **user_required** | 仅用于失败任务，先用 `provision_job_get` 排查原因 |
| `range_instance_node_start` | 启动编排实例中的指定主机节点 | write / medium / **user_required** | 需真实 `rangeInstanceId` 与 `nodeId` |
| `range_instance_node_stop` | 强制关闭编排实例中的指定主机节点 | destructive / high / **user_required** | 确认节点名称与影响后执行 |
| `range_instance_node_reboot` | 强制重启编排实例中的指定主机节点 | destructive / high / **user_required** | 确认节点名称与影响后执行 |
| `range_instance_node_reset_preview` | 只读核验节点（阿里云 ECS / OpenStack 云主机）系统盘重置范围并返回 `planDigest` | read / low | 不关机不抹盘；核对保留的数据盘、网络与到期时间 |
| `range_instance_node_reset` | 将节点系统盘恢复至原镜像初始状态（阿里云重装 / OpenStack rebuild） | destructive / high / **user_required** | 丢失系统盘数据；必传刚预览的 `planDigest` 与 `confirmedNodeName` |
| `range_instance_node_verify_dns` | 读取 Windows 节点实际 DNS 并核验域控 SRV 记录 | write / medium / **user_required** | 仅执行固定只读核验，不接受任意命令 |
| `range_instance_node_apply_dns` | 按已部署拓扑重新下发 DNS 到指定节点网卡并核验 SRV | destructive / high / **user_required** | 不接受任意命令或自定义 DNS 参数，不重建主机 |
| `range_instance_node_open_vnc` | 获取指定节点的临时 VNC 控制台地址 | write / medium / not_required | 敏感访问数据；仅用户明确请求时调用 |
| `range_instance_node_pack_image` | 将编排实例指定节点打包为新的私有平台镜像 | write / medium / **user_required** | 需 `ranges:control` + `images:write`；响应自动脱敏密码 |

## 受托运维与受托回收（3 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `range_instance_delegated_nodes` | 查询授权空间内受托编排实例节点状态与可执行动作 | read / low | 需受托读/控权限；操作前先核对 `canStart`/`canStop`/`canReboot` |
| `range_instance_delegated_node_power` | 按委派权限对受托节点执行 `start`/`stop`/`reboot` | destructive / high / **user_required** | 仅作用于原创建回执验证的主机 |
| `range_instance_delegated_release` | 按委派权限回收授权空间内的私人或班级编排实例 | destructive / high / **user_required** | 仅平台管理员/具备受托销毁权限角色；严格四阶段确认 |
