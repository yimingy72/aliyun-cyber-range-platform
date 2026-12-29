# 访问入口、凭据导出与独立实例共享网络（7 工具）

本页覆盖独立实例敏感访问凭据、VNC 控制台、批次凭据 CSV 导出，以及管理员级独立实例共享网络生命周期与端口映射/容器终端边界。

## 敏感访问与凭据导出（3 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `single_instance_get_access` | 获取独立实例公网/私网地址与登录凭据 | read / medium / not_required | 需 `instances:credentials:read`；仅在用户明确要求获取访问信息时调用，禁止转发或落盘 |
| `single_instance_open_vnc` | 获取独立实例临时 VNC 控制台访问地址 | write / medium / not_required | 临时敏感链接，不接受打包参数；仅在用户明确请求控制台时调用 |
| `single_instance_batch_export_csv` | 导出指定批次的实例名、公网 IP、账号、密码 CSV | read / medium / **user_required** | 仅在用户明确授权导出时调用；服务端自动对 CSV 公式注入（`=`, `+`, `-`, `@`）做转义 |

## 独立实例共享网络治理（4 工具，仅平台管理员）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `single_instance_network_list` | 查询当前云账号绑定的独立实例共享网络 profile | read / low | 仅管理员；用于核查网络状态与筛选空闲测试网络 |
| `single_instance_network_create` | 在当前云账号地域创建或复用独立实例共享网络 | write / high / **user_required** | 仅创建 VPC/交换机/安全组，不创建云主机 |
| `single_instance_network_cleanup_register` | 登记指定新建共享网络的本轮回收许可范围 | write / medium / not_required | 绑定 `networkProfileId`、`runId`、`createdAfter` 与 `ownerUserIds`（1–99） |
| `single_instance_network_destroy` | 回收无实例引用、无作业且云端为空的共享网络 | destructive / high / **user_required** | 需匹配 `cleanupRunId` 与原绑定账号地域；旧未绑定或仍有占用的网络会被拒绝 |

## 平台端口映射、VNC 与容器终端边界

- **平台端口映射（`platform_port_mapping`）**：当 OpenStack 工作空间采用 `platform_port_mapping` 模式时，实例的 HTTP 代理入口与 TCP 转发端口由平台统一分配并反映在 `single_instance_get` / `single_instance_get_access` 返回的访问信息中，不通过手改防火墙或直接暴露内网地址绕过。
- **容器单机与 Exec 终端**：容器单机/容器组终端（WebSocket Exec）及在线文件传输由平台 Web 控制台提供交互式连接；MCP 不提供任意 shell 命令注入工具，所有操作严格限定在受管工具边界内。
- **最小暴露原则**：普通状态排查一律只调用 `single_instance_list` / `single_instance_get`，不要为了确认实例是否运行而顺带调用 `single_instance_get_access` 或 `single_instance_open_vnc`。
