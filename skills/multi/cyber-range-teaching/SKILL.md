---
name: cyber-range-teaching
description: 综合靶场平台教学与考核查询 Skill。Use when 教师、教学管理员或平台管理员需要只读查询教学班级、班级学员名单与状态、教学题库（理论题与实操题）、教学试卷、班级考核与练习任务、以及班级学员的单机或编排实训实例列表。不做独立靶机运维（走 cyber-range-instances）、编排模板与节点运维（走 cyber-range-topology）、云账号/镜像/账单（走 cyber-range-cloud）或平台任务证据/巡检回收（走 cyber-range-platform）。
metadata:
  category: product
  domain: teaching
---

# 教学与考核查询 Skill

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

当前 MCP 教学域提供 6 个**严格只读**查询工具（覆盖教师、教学管理员、平台管理员权限范围），均不返回明文密码或 VNC 凭据：

| 用户意图 | 唯一推荐工具 | 关键边界 |
|---|---|---|
| 查询所管教学班级列表与到期状态 | `teaching_class_list` | 支持 `search`、`status=all\|active\|expired\|pending`、`page`/`pageSize`；先取真实 `classId` |
| 查询班级学员名单与账号状态 | `teaching_learner_list` | 支持按 `classId`、`search`、`status=all\|active\|disabled` 筛选；绝不返回明文密码 |
| 查询教学题库（理论题与实操题） | `teaching_question_list` | 支持 `type=single_choice\|multiple_choice\|true_false\|practical` 与 `visibility=all\|mine\|public` |
| 查询教学试卷与发布状态 | `teaching_paper_list` | 支持 `search`、`visibility=all\|mine\|public` 与分页 |
| 查询班级考核与练习任务 | `teaching_task_list` | 支持 `classId`、`kind=exam\|practice`、`search` 与分页 |
| 查询班级学员实训实例列表 | `teaching_instance_list` | `mode=single`（默认单机）或 `mode=range`（编排）；不返回密码或 VNC 凭据 |

## 按需加载

Golden Route 已覆盖上述 6 个只读查询且参数齐全时禁止读取 reference；仅在需要核对写操作 Web 边界或分页完整性细则时按需读一个：

| 触发条件 | Reference |
|---|---|
| 班级到期策略、学员批量 CSV 导入、跨班管理与重置密码边界 | [classes-and-learners.md](references/classes-and-learners.md) |
| 理论题/实操题（Flag、实训环境绑定、Writeup）与组卷发布边界 | [questions-and-papers.md](references/questions-and-papers.md) |
| 考核排期、交卷批改记录与教学学员实例管控边界 | [assessments-and-instances.md](references/assessments-and-instances.md) |

## 领域边界

- **教学写操作边界**：新建班级、学员 CSV 导入/密码重置、新建或编辑实操题（Flag/环境绑定/WP）、组卷、发布考核与人工阅卷当前仅在**平台 Web 教学控制台**执行；MCP 仅提供只读查询，严禁猜测不存在的教学写工具。
- 对受托班级编排实例执行节点启停或回收（需具备受托运维权限）→ 携带真实 `rangeInstanceId` 转 [`cyber-range-topology`](../cyber-range-topology/SKILL.md)。
- 查看独立实例/云资源状态 → [`cyber-range-instances`](../cyber-range-instances/SKILL.md)。
- 确认门禁与错误恢复 → [`cyber-range-shared`](../cyber-range-shared/SKILL.md)。
