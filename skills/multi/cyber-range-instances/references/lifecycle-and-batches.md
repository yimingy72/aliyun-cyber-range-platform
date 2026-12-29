# 独立实例生命周期、批次与预约改期（15 工具）

本页覆盖独立单机/批次实例的查询、规格预检、创建、启停、预约与回收改期、重启、重试、云资源核验、打包镜像及销毁工具。

## 查询、预检与创建（5 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `single_instance_list` | 查询当前或历史独立实例及批次 | read / low | `owner=all` 仅管理员可用；自动脱敏密码与 SSH/VNC 字段 |
| `single_instance_get` | 获取指定独立实例详情 | read / low | 不包含运行凭据；保留公私网 IP 等网络事实 |
| `single_instance_cloud_resource_status` | 只读核验原冻结账号下关联云主机/资源状态 | read / low | 不接受任意云资源 ID；仅核验平台记录 ID，不代表全账号费用清空 |
| `single_instance_spec_check` | 校验默认可用区 CPU/内存规格是否精确可售 | read / low | `exactAvailable=false` 时禁止提交创建；成功不代表锁定库存 |
| `single_instance_batch_launch` | 基于平台镜像批量创建 1–99 台独立实例 | write / high / **user_required** | 须真实 `platformImageAssetId`、`expiresAt`（带时区 ISO-8601）；创建前先规格校验并经确认 |

## 启停、预约改期与生命周期控制（10 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `single_instance_power` | 立即执行节省停机（`economical_stop`）或恢复开机（`resume`） | destructive / high / **user_required** | OpenStack 受 `powerStopMode`（`os-stop`/`shelve`）控制；返回 `jobId` 须回读 |
| `single_instance_timing_status` | 查询单机启停预约（`kind=power`）或回收改期记录（`kind=expiry`） | read / low | 取消预约前须先读取当前 `scheduleId` 与 `revision` |
| `single_instance_timing_preview` | 预览定时启停或回收时间修改的影响并返回 `planDigest` | read / low | `action=economical_stop\|resume\|change_expiry`，`at` 须带时区 |
| `single_instance_timing_submit` | 提交已预览的定时启停或回收改期计划 | destructive / high / **user_required** | 必须传回同一次预览的 `planDigest`、原 `action` 与 `at` |
| `single_instance_schedule_cancel` | 按 `scheduleId` 与 `revision` 取消尚未执行的启停预约 | write / medium / **user_required** | 取消后回读 `single_instance_timing_status` 确认 |
| `single_instance_reboot` | 向运行中独立实例提交重启指令 | destructive / high / **user_required** | 仅对运行中目标；先核实实例 ID 并确认 |
| `single_instance_retry` | 重试创建或销毁失败的独立实例任务 | write / medium / **user_required** | 不可替代正常重启；重试前建议先用 `provision_job_get` 排查失败原因 |
| `single_instance_pack_image` | 将独立实例打包为新的私有平台镜像 | write / medium / **user_required** | 需同时具备 `instances:control` 与 `images:write`；返回自动脱敏密码 |
| `single_instance_destroy` | 提交单台独立实例回收销毁任务 | destructive / high / **user_required** | 不可逆释放云资源；受理后须用 `provision_job_get` 核验终态 |
| `single_instance_batch_destroy` | 回收指定 `batchId` 下的全部独立实例 | destructive / high / **user_required** | 影响整批实例，展示批次内数量与名称并明确确认后才可执行 |

## 密码策略与回读提醒

- 若用户显式指定 `password`（创建实例）或 `defaultPassword`（打包镜像），不得在总结或日志中回显。阿里云 ECS 密码须 8–30 位含三类字符且 Windows 镜像禁止以 `/` 开头。
- 返回 `jobId` 时仅代表任务已受理，必须切至 [`cyber-range-platform`](../../cyber-range-platform/SKILL.md) 的 `provision_job_get` 跟踪至终态，再回读 `single_instance_get`。
