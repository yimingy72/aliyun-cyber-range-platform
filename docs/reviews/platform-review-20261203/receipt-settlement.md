# R6 MCP 单机停机外层回执结算复验

验收日期为 2026 年 12 月 3 日（北京时间）。定向用例 `single_instance_power / economical_stop` 通过。

## 候选与验收入口

- API 镜像 `unified-workbench-p0-p2-api:platform-review-receipts-20261203`，运行 ID `sha256:54ae965b1a283b29f5a4e34a5e091b6cb674e0ecfc80e64689f89c9a30f472a5`。
- MCP 镜像 `unified-workbench-p0-p2-mcp:platform-review-20261203`，ID `sha256:d9046a3ae2e82f01140b63c79968c68761e1990b1e79ceca7e79584da089e103`，与前次联验一致。本轮使用合成的已授权 MCP 请求上下文直接调用 API 控制器。
- 独占 PostgreSQL 16 空库应用 102 项镜像内迁移。API 控制器、真实 `OperationControlService`、`ProvisioningWorkerService` 和 `PrismaService` 从镜像内 Nest 应用加载，同一 API 容器内的 HTTPS 模拟器接收 STS/ECS 请求。worker 由原作业 ID 调用 `process`。

## 停机结算与重放

| 阶段 | 脱敏记录与计数 |
| --- | --- |
| 平台挑战 | 1 次 `CONFIRMATION_REQUIRED`，HTTP 409，匹配原单机及节省停机动作。新增停机作业和模拟器停机调用均为 0。 |
| 确认并核对受理状态 | 1 次确认，消费 1 条确认记录，持久化 1 条外层 `accepted` 记录与 1 条 `pending` 停机作业。`dispatched` 审计 1 条，关联同一操作和作业。 |
| worker 处理原作业 | 原 `economical_stop` 作业变为 `succeeded`，同一外层记录结算为 `succeeded`，错误码为空。实例状态为 `economical_stopped`，模拟器收到 1 次原目标停机并返回 `Stopped` 与 `StopCharging`。原开通作业和所有者关联仍在。 |
| 终态审计 | `succeeded` 事件 1 条，使用原操作、作业、目标及确认请求的关联，来源为 `mcp`。 |
| 终态后同键重放 | 1 次重放，返回 `succeeded`，操作 ID 和作业 ID 均与持久化受理记录一致。新增作业、外层记录、终态审计及模拟器写入均为 0。 |

审计计数为 `requested` 3、`confirmation_required` 1、`confirmed` 1、`dispatched` 1、`succeeded` 1、`failed` 0。重放计入一次请求审计。操作指纹 `1f9648d4078e`，作业指纹 `1bc30ec25e4c`，均为各自 ID 的 SHA-256 前 12 位。

首次脚本将业务受理回执的 `pending` 与外层记录的 `accepted` 混用。校正后从持久化受理记录继续核验同一笔停机，隔离库最终只有 1 条新增停机作业。

## 清理

按本轮专用标签和记录的 ID 清理 2 个容器、1 个内部网络及 1 个数据库卷，并删除独占临时目录。复查三类 Docker 资源均为 0，候选镜像仍可用。
