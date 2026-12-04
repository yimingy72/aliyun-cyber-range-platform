# UI01 主动批量重置启动盘点

2026-11-17。下文保留开工前只读盘点；当前代码、分层验证和最后实页已完成，本地收口见第二步汇总（本机留档）<!-- ../../../reviews/2026-11-17-ui01-bulk-reset-repair.md -->。目标用户为获权老师与管理员，在现有学员名单选中一人或多人，确认替换密码后查看逐人结果，离开后从原账号操作记录重入同批结果。依据为[实施合同第二步](ui01-password-management-implementation-plan.md#第二步从学员管理主动批量重置)和 D38/D39，批量接线及验收仍待实施。

核对目录为 `.`，HEAD 为 `93a20155b213f54ab28d7b20a1e6b279aead2821`，包含工作树已有修改。本次验证方式为读取实际源码。

## 真实接点与最小缺口

| 代码位置 | 可直接复用 | 必须补齐 |
| --- | --- | --- |
| `learner-account-policy.ts:32`、`teaching-class.service.ts:276` | 名单逐行已有 `accountActions.identityVersion`、`allowedActions.resetPassword`、用户名和当前班级 | 当前缺 `credentialVersion/expectedCredentialVersion`。在同一能力 DTO 增加 `credentialVersion`，映射请求 `expectedCredentialVersion`，原 `identityVersion` 映射 `expectedIdentityVersion` |
| `teaching-learners-screen.tsx:34,90,129` | 25 人分页、筛选、工具栏、账号操作记录、逐人按钮 | 勾选列、按 `userId` 保存的选择快照、批量确认及结果。候选按服务端 `resetPassword` 能力判断，分页后完整确认名单和人数保持一致 |
| `teaching-learner-lifecycle.service.ts:48,66,375` | 操作号/指纹、普通学员保护、重置权限、原身份/版本、未完成栅栏、密文、目录改密、成功值保存、会话撤销和审计 | 暴露批量受理可复用的事务内准备接点，额外核对凭据版本。逐个调用现有单人 HTTP 方法会分别受理并立即执行，需先冻结完整批次 |
| 同文件 `:108`、`teaching-imports-worker.service.ts:23` | `preparing/queued/running`、租约与执行 token、持久阶段续行、逐人执行前重新鉴权 | worker 当前只扫描导入关联的重置。`prepareRecovery()` 强制旧恢复 ID，reserved 分支额外要求 `class.manage`、有效状态和目录 enabled。主动批量需按普通单人重置语义准备和执行 |
| `schema.prisma:1313,1405` | 原逐人 `IdentityAccountOperation` 已承载状态/版本/密文/租约，旧恢复历史有独立关联 | 按合同补 `LearnerPasswordResetBatch(id,actorUserId,requestHash,createdAt)` 与原操作 `passwordResetBatchId` 外键/索引，批次状态从逐人操作汇总 |
| `teaching-learner-accounts.service.ts:139`、`teaching-learner-lifecycle.service.ts:160`、`teaching-api.ts:207` | 现有账号操作记录已按范围/权限分页返回 `learner_password` | 服务端回执及 `TeachingLearnerOperation` 缺批次 ID。增加该字段，并在原 `onSelect` 中打开所属批次结果 |
| `learner-password-read.ts:35`、`teaching-durable-imports.service.ts:227` | D39 当前范围读取、独立读取键、最近成功校验、JSON/XLSX 与 `textWorkbook()` | 主动重置批次的选中子操作读取接线。原导入读取带原导入批次条件，新选择需核对同批子操作及当前范围 |

入口见[名单与能力](../../../../apps/api/src/teaching/learner-account-policy.ts)、[lifecycle](../../../../apps/api/src/teaching/teaching-learner-lifecycle.service.ts)、[worker](../../../../apps/api/src/teaching/teaching-imports-worker.service.ts)、[前端名单](../../../../apps/web/components/admin/teaching-learners-screen.tsx)、[类型与 API](../../../../apps/web/lib/teaching-api.ts)。

## 最小实施顺序

1. **补版本与持久关联。** 名单、账号能力及前端类型同步增加凭据版本。增加既定小批次表和原操作外键。逐人操作保留当前班级/enrollment/alias、空间、issuer/subject 与两版本快照，批次及全部子操作原子受理。
2. **补批量 POST/GET。** POST 显式确认，接受 1～500 个精确 userId 与两版本，排序去重后计算指纹。同用户冲突版本及受理前越权/变化目标返回准确名单。确认展示完整用户名、当前班级和人数，说明替换密码及会话撤销。复用既有密码策略解析/随机生成，为每人生成独立值。GET 分页汇总逐人状态和获权动作。
3. **接原 worker。** 加入新批次关联扫描，沿原准备与执行阶段续行。若采用 `preparing/awaiting_validation` 预约行，需要补先准备后执行的分派。现有 `retry()` 直接进入 `execute()`，其 `assertCurrent()` 要求账号已接上 `identityActiveOperationId/accountVersion`，尚未准备的行需先完成准备。保留正常单人条件、原未知核验和租约保护，逐项反馈排队后的变化，已成功项跳过。
4. **接原名单结果与重入。** 工具栏短确认后在原处展示分页结果，复用原逐人查询/处理、密码组件和文本 XLSX。账号操作记录 DTO 带出批次 ID，原 `onSelect` 打开同批结果。浏览器受理响应丢失时保留原批次号并查询原 GET，服务端关联负责离开后的定位。批次结果采用单一可取消轮询，身份/范围变化清除选中与秘密，迟到响应忽略。

同步在 `app.module.ts` 注册相应 controller/service，在 `teaching-api.ts` 接请求/结果类型。受理和执行沿现有 `teaching.learner.reset_password`，读取沿 `teaching.learner.password.read` 与 D39 当前范围，分别重新核验。旧恢复接口的历史查询与在途操作按现有合同保留。[原记录弹窗](../../../../apps/web/components/admin/teaching-learner-operations-dialog.tsx) [原提交结果核验](../../../../apps/web/components/admin/teaching-learner-account-dialog.tsx)

## 关键验收出口

1. 单选、多选及分页后的确认对象准确。受理前变化/越权目标逐项定位，受理拒绝时账号密码保持原值。
2. 同操作号重复提交、响应丢失重查、worker 重启/租约竞争后，逐人原操作唯一，已确认成功项改密次数保持一次。独立随机新值可重复读取/下载，下载重试仅重读。
3. 同批成功、明确失败、范围变化、目录写入未知可辨。原操作处理只推进未完成项，未知先核验，成功项保持完成。
4. 关闭、离开、刷新后从原账号操作记录重入同批结果，原筛选/分页可返回，worker 继续已受理执行。
5. 重置与读取分别鉴权，撤权/解绑/调班/高权限目标在执行前受保护。成功值由 D39 当前获权教师和管理员读取，旧 token 与迟到响应失权清除。两主题实页验证选择、确认、结果、空错/加载及浮层。

本盘点仅更新此文档。上述接线、业务测试与受影响容器构建均待后续实施。
