# 班级考核任务与学员实训实例（2 工具）

本页说明班级考核/练习任务及教学实训实例的只读查询契约与运维分流规则。

## 工具清单

| 工具 | 作用 | 风险/确认 | 关键参数与边界 |
|---|---|---|---|
| `teaching_task_list` | 查询所管班级的考核（`exam`）与练习（`practice`）任务列表及发布状态 | read / low | 可按 `classId`、`kind=exam\|practice`、`search` 与分页筛选 |
| `teaching_instance_list` | 查询所管班级的学员实训环境列表（单机或编排） | read / low | `mode=single`（默认单机）或 `mode=range`（编排）；支持 `classId`、`search` 与分页；绝不返回密码或 VNC 凭据 |

## 排查与运维分流

1. **全面盘点学员实例**：要完整核对某班级的全部实训环境，必须分别查询 `mode=single` 与 `mode=range` 两次，并核对每页 `total` 与 `hasMore`。
2. **受托运维分流**：`teaching_instance_list` 仅提供只读视角；若平台管理员或靶场管理员需对班级编排实例执行节点启停或整套回收，应记录真实 `rangeInstanceId` 后切换至 [`cyber-range-topology`](../../cyber-range-topology/SKILL.md) 的 `range_instance_delegated_nodes` / `range_instance_delegated_node_power` / `range_instance_delegated_release`（严格四阶段确认）。
3. **Web 控制台写操作边界**：考核排期、发布/中止考试、成绩批改、作答记录导出与实训实例时间延长，均在平台 Web 教学控制台执行。
