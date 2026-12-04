# 首份单班理论考核接口

2026-11-18。教师从本人所管班级选定一份可用的固定卷版本，创建并发布考核。学员只能从本人资格进入和续答，成绩经教师公布后可见。当前仅适用理论单选、多选、判断。

服务接线使用 `apps/api/src/assessment/theory-assessment.controller.ts` 的 `TeachingTheoryAssessmentController` 和 `LearningTheoryAssessmentController`，以及 `apps/api/src/assessment/theory-assessment.service.ts` 的 `TheoryAssessmentService`。后台入口为 `apps/api/src/assessment/theory-assessment-worker.service.ts` 的 `TheoryAssessmentWorkerService.runLoop()`。考核使用 `PrismaService`、`PlatformAccessService`、`TeachingClassService`，并通过 `TeachingTheoryContentService.getPublishablePaperVersion` 检查固定试卷及题目引用。管理端可沿用 `x-cloud-workspace-id`，学员从身份和当前班级推导范围。

| 请求 | 输入 | 成功响应 |
| --- | --- | --- |
| `GET /admin/teaching/theory/classes` | 当前空间 | `{items: [{id,name,code,expiresAt}],serverNow}`，只有具任务管理权且当前有效的班级 |
| `GET /admin/teaching/theory/tasks` | `classId?`、`page?`、`pageSize?`、`search?` | `{items: Task[],total,page,pageSize,serverNow}` |
| `GET /admin/teaching/theory/grades/tasks` | `classId?`、`page?`、`pageSize?`、`search?` | 同 `GET /tasks` 的响应，成绩读取权限可进入，仅返回已发布考核 |
| `POST /admin/teaching/theory/tasks` | `{operationId,classId,paperVersionId,title,description?,opensAt,closesAt,durationMinutes?,maxAttempts?,aggregation?}` | `Task`，创建草稿，默认一次、取最高分，可选 `latest` |
| `GET /admin/teaching/theory/tasks/:taskId` | 路径中的任务 ID | `Task`。草稿供任务读取或管理者使用，`eligibleParticipantCount` 为按当前资格计算的发布预估。已发布考核同样允许具成绩读取或发布权限者读取摘要和修订号 |
| `PATCH /admin/teaching/theory/tasks/:taskId` | `{expectedRevision,paperVersionId?,title?,description?,opensAt?,closesAt?,durationMinutes?,maxAttempts?,aggregation?}` | 更新草稿后返回 `Task`。草稿使用原班级。已发布或草稿版本冲突返回 409 |
| `POST /admin/teaching/theory/tasks/:taskId/publish` | `{expectedRevision}` | `Task`，固定许可卷版本和资格 |
| `GET /admin/teaching/theory/tasks/:taskId/participants` | `page?`、`pageSize?`、`search?` | `{items: Participant[],total,page,pageSize,serverNow}`，任务读取或管理者可查看冻结名单及当前进度 |
| `GET /admin/teaching/theory/tasks/:taskId/results` | `page?`、`pageSize?` | `{items: TeacherResult[],total,page,pageSize,serverNow}` |
| `GET /admin/teaching/theory/tasks/:taskId/results/:attemptId` | 路径中的任务及轮次 ID | `TeacherResult & {questions,answers,items}`，老师只读 |
| `POST /admin/teaching/theory/tasks/:taskId/publish-results` | `{expectedRevision}` | `Task`，考核结束且判分完成后公布 |
| `POST /admin/teaching/theory/tasks/:taskId/participants/:userId/revoke` | `{expectedRevision}` | `Task`，保留原资格记录和作答，进行中轮次标明异常终止 |
| `GET /admin/learning/theory/tasks` | `page?`、`pageSize?`、`search?` | `{items: LearnerTask[],total,page,pageSize,serverNow}` |
| `GET /admin/learning/theory/tasks/:taskId` | 路径中的任务 ID | `LearnerTask` |
| `POST /admin/learning/theory/tasks/:taskId/attempts` | `{operationId}` | `Attempt`，重复请求与新标签并发复用本轮 |
| `GET /admin/learning/theory/attempts/:attemptId` | 路径中的轮次 ID | `Attempt` |
| `PUT /admin/learning/theory/attempts/:attemptId/answers/:questionId` | `{expectedRevision,selectedOptionIds: string[]}` | `Attempt`，空数组清除此题答案 |
| `POST /admin/learning/theory/attempts/:attemptId/submit` | `{expectedRevision}` | `Attempt`，重复提交返回已确认状态 |
| `GET /admin/learning/theory/records` | `page?`、`pageSize?` | `{items: PublishedRecord[],total,page,pageSize,serverNow}` |

`Task` 含 `id,classId,className,paperVersionId,paperTitle,title,description,status,phase,opensAt,closesAt,durationMinutes,maxAttempts,aggregation,revision,questionCount,totalPoints,participantCount,eligibleParticipantCount,publishedAt,resultsPublishedAt,serverNow`。`status` 为 `draft | published`。`phase` 为 `draft | scheduled | open | ended`。`aggregation` 为 `highest | latest`。`eligibleParticipantCount` 仅在草稿详情有值，发布时重新检查当时的有效资格。

`Participant` 含 `userId,username,status,usedAttempts,latestAttemptId,latestEndedAt,revokedAt`。`status` 为 `not_started | in_progress | submitted | grading | needs_review | revoked`。用户名来自发布时的名单，同名账号仍以稳定身份区分。名单条目不含分数或答卷。

`LearnerTask` 自 `Task` 选取自身需要的标题、班级名、时间、时长、次数、聚合、题量、满分、公布时间及状态，另有 `usedAttempts,activeAttemptId,canStart,unavailableReason`。`Attempt` 含 `id,taskId,taskTitle,number,state,endReason,startedAt,deadline,endedAt,revision,serverNow,questions,answers,scoreStatus`。`questions` 每项为 `{id,type,title,stem,points,options:[{id,text}]}`，题型为 `single_choice | multiple_choice | true_false`。`answers` 每项为 `{questionId,selectedOptionIds,savedAt}`。轮次状态为 `in_progress | submitted | auto_submitted | interrupted`。分数状态为 `not_graded | scored | failed | needs_review`，学员按发布范围仅见 `not_graded | unpublished | published | needs_review`。

`TeacherResult` 含 `attemptId,taskId,userId,username,number,state,endReason,scoreStatus,totalPoints,score,startedAt,endedAt,publishedAt`。`PublishedRecord` 含 `attemptId,taskId,taskTitle,className,number,state,endReason,score,totalPoints,aggregation,aggregateScore,aggregateAttemptId,endedAt,publishedAt,items`，分项 `{questionId,title,score,possiblePoints}`，保留每一轮。学员接口的题目和成绩字段均显式投影。

写接口按服务端权限、当前班级和目标对象重新检查。管理端需 `module.teaching.access` 和相应对象权限 `teaching.task.read/manage` 或 `teaching.grade.read/publish`，学生入口需要 `module.assessment.access` 与 `learning.task.participate`。仅有成绩读取权限的页面通过 `/admin/teaching/theory/grades/tasks` 获取考核，查看答卷继续使用 `/admin/teaching/theory/tasks/:taskId/results`。不在范围内返回 404 或 403，时段、资格、版本冲突返回 409 并提示刷新对应任务或答卷。固定卷的当前可用性在创建和发布时复核。服务端固定发布时间和一份有效学员资格快照，后续调班保留原任务归属，作答以本人当前有效班资格与时间上限动态复核。

作答读取、保存和交卷都先按实际截止核验本轮。迁移把当前班期限缩短与调班造成的更早截止写入轮次，避免短期限在两次后台扫描之间被随后延期覆盖。后台每次优先处理最多 100 个到期轮次，另轮转最多 50 个进行中的轮次核验失权，按批次读取账号、角色和班级。异常结果待处置时成绩发布返回冲突。老师显式撤销参加资格后，其他已完成且获准的结果可按正常流程发布。

2026-11-18。迁移 `20261118020000_theory_assessment` 已在专用 PostgreSQL 16 从空库应用。API TypeScript 检查通过。隔离 HTTP 与 worker 验收六项通过，涵盖固定题卷、共管老师公开及私有版本、500 人资格快照、冻结名单与成绩读权、并发开始和交卷、调班收紧截止、班级到期后的自动收卷、撤销资格、判分失败及发布边界。HTTP 验收以测试守卫注入稳定身份，权限与数据检查由实际服务执行。真实 OAuth 与正式运行镜像的联调证据单独记录。 [隔离测试](../../../../apps/api/test/theory-assessment-postgres.e2e-spec.ts)

2026-11-18 草稿返修。老师可在发布前修改本班考核的试卷版本、名称、说明、时段、个人时长、次数和成绩规则。独立迁移 `20261118050000_theory_assessment_scoring_version` 为既有考核补上 `exact_set_v1`，发布时固定卷面和算法版本。未知规则保留为判分失败，成绩仍待处理。全新隔离库已应用迁移，另外核对 18 份既有已发布考核全部保留且补上已知版本。后端集成测试七项和前端工作流测试均通过。 [草稿并发和评分版本测试](../../../../apps/api/test/theory-assessment-postgres.e2e-spec.ts)
