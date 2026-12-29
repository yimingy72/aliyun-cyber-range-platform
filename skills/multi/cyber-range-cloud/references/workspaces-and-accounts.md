# 云工作空间与账号配置（11 工具）

本页覆盖工作空间隔离、阿里云与 OpenStack 账号绑定/解绑、连通性诊断、资源发现及基础配置工具。所有写与破坏操作仅限平台管理员。

## 工具清单

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `cloud_workspace_list` | 查询当前可选云工作空间与 `capabilities` | read / low | 不返回凭据；多空间操作前必先确认 `cloudWorkspaceId` |
| `cloud_workspace_switch` | 切换当前登录账号默认工作空间 | write / medium / not_required | 不影响已受理任务的冻结账号；无法覆盖显式请求头 |
| `cloud_account_context_list` | 查询已验证云账号上下文、厂商和地域 | read / low | `includeInactive=true` 可含未启用账号，不返回凭据 |
| `cloud_account_bind` | 验证并绑定/更新阿里云或 OpenStack 账号 | write / high / **user_required** | 编辑时传目标 `cloudWorkspaceId`；禁止复用脱敏占位符 `********` |
| `cloud_account_remove` | 删除非当前云账号绑定并清除凭据 | destructive / high / **user_required** | 保留业务与账单历史；存在活动/失败实例或清理任务时拒绝删除 |
| `openstack_account_save` | 验证并加密保存 OpenStack Keystone v3 账号 | write / high / **user_required** | 支持 `application_credential` / `password`、`providerConfig`（含 noVNC、Swift、Harbor/OCI、容器宿主机池、端口映射模式） |
| `openstack_connection_test` | 只读测试 OpenStack 连通性、服务目录与时钟偏差 | read / low | 支持已保存 `cloudAccountContextId` 或临时凭据；不保存凭据 |
| `openstack_resource_discover` | 只读发现 OpenStack 区域、可用区、外网与 Flavor | read / low | 返回 `regions`、`availabilityZones`、`externalNetworks`、`flavors` |
| `cloud_account_instance_type_availability` | 查询指定云账号可用区可售机型 | read / low | 传 `cloudAccountContextId`、`cpu`、`memory`；可售不等于预留库存 |
| `cloud_config_get` | 查询当前工作空间默认地域、可用区与配置状态 | read / low | 密钥字段一律返回 `********`，严禁回写 |
| `cloud_config_update` | 更新默认地域、可用区、导入桶或云凭据 | write / high / **user_required** | 跨地域修改须同传 `defaultZoneId`；配置导入桶不等于专用费用归属 |

## OpenStack 工作空间关键配置边界

- **隔离原则**：厂商（`alibaba_cloud` / `openstack`）与主账号 UID 共同决定独立 `cloudWorkspaceId`，跨空间资源 ID 不可混用。
- **外部入口模式**：`providerConfig.targetAccessMode` 支持 `direct_fip`（浮动 IP 直连）或 `platform_port_mapping`（经 `platformIngressHost` 端口映射/HTTP 代理接入），配置变更前须先通过 `openstack_resource_discover` 核对外部网络。
- **容器与 Harbor 集成**：`providerConfig.containerRegistry`（`harbor`/`oci_registry`）与 `providerConfig.containerHostPool` 在保存前由服务端校验；响应仅返回 `hasPassword`，绝不回显明文密码。
- **解绑前置检查**：执行 `cloud_account_remove` 前必须先核对工作空间不是当前活跃空间且无未回收实例或残留告警。
