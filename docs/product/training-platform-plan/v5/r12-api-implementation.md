# R1.2 后端实施合同

2026-11-16。实施中，尚未验证、未提交、未部署。沿用 R0.3/R0.4 的 `TeachingLearnerAccountsService` 与 `IdentityAccountOperation`。

## 数据与执行权

兼容新增字段。`ImportBatch` 增加可空 `classId/requestHash/confirmedAt/stoppedAt`、`revision Int default 1`，索引 `(identityVersion,createdAt)`、`(classId,createdAt)`。新批次 identityVersion=2，id 为确认 operationId。`ImportRow` 增加可空 `normalizedUsername/passwordSource/identityOperationId`，identityOperationId 唯一并外键指向原 IdentityAccountOperation。原 `platformUserId` 在受理时冻结稳定 targetUserId。旧行保持原值，无回填。

每个 create 行在确认事务内直接准备一个原 learner_create 子操作，`requestData` 增加 `importBatchId/credentialActorUserId/recoveryActorUserId`。行 action 冻结 create/skip，skip 的原 status=completed，create 的原 status=pending。执行状态始终取子操作，不在行/批次重复维护。批次 status、summary 从子操作汇总。revision 仅用于用户变更操作的比较与递增，worker 进度不改 revision。唯一执行租约仍是子操作 executionToken/leaseExpiresAt，无批次第二租约。执行请求的审计 source=system，并保留真实发起人和恢复人。

子操作 queued → running → completed；已知拒绝进入 failed；目录结果未知进入 identity_unconfirmed；有原 subject 的本地未完成进入 pending。原 create_requested 无 subject 永不重新 POST。已完成永不重跑。stoppedAt 只把仍处于 intent 且未运行、无 subject 的操作变 superseded，未知/在途保留。恢复只排回原操作。创建之前凭据丢失/超期进入 pending/credential_expired，显式 renew 后原 targetUserId 原操作继续。已建身份凭据失效走 R0.4 重设流程。

## API

均在 `/admin/teaching`，沿用 x-cloud-workspace-id、AdminAuthGuard、当前班级 create_learner/manage 权限。所有响应 no-store。JSON 日期为 ISO。

| 方法与路径 | 输入与响应 |
| --- | --- |
| POST classes/:classId/imports | `{operationId,expectedVersion,filename,contentBase64,createLineNumbers:number[],skipLineNumbers:number[]}`；两数组必须无重复、互斥且完整覆盖全部非空行，至少一条 create。服务端重新解析预检，只可创建当前 action=create 行。202 返回 detail，HTTP 仅受理不执行目录创建。同 ID 同指纹返回原批次，不同内容409。 |
| GET imports?classId=&page=1&pageSize=25 | `{items:BatchSummary[],total,page,pageSize}`，最多100。固定空间和有权班级范围。 |
| GET imports/:batchId?page=1&pageSize=25 | `BatchDetail`，行分页，summary 汇总全部行。 |
| POST imports/:batchId/retry | `{expectedRevision}`；只重新排入当前可恢复的 pending/failed 原操作，设置 recoveryActorUserId，不触碰 completed/unknown/stopped。返回 detail。 |
| POST imports/:batchId/stop | `{expectedRevision}`；仅停止尚未开始行，返回 detail，重复停止安全。 |
| POST imports/:batchId/rows/:rowId/renew-credential | `{expectedUpdatedAt,password?:string}`；仅无目录写入的原行，明确重设待创建凭据，接收人为当前操作者。返回 detail。 |
| GET imports/:batchId/result | CSV 普通结果，不含密码、subject、令牌，加公式注入防护。 |
| POST imports/:batchId/credentials | `{operationIds:string[]}`；选择1～500个当前本人可领取的子操作，全部在同一授权事务校验并消费，任一失效全部拒绝。返回 XLSX 二进制、文本单元格原密码、no-store。响应丢失后的原凭据显示已领取，使用 R0.4 原学员重设生成新版本再交付，无重复取旧秘密。 |

`BatchSummary` 为 `{id,identityVersion:2,class:{id,name,code,expiresAt,lifecycleVersion},actorUserId,createdAt,confirmedAt,stoppedAt,revision,status,summary,allowedActions}`。

`status` 为 running / needs_attention / completed / stopped。`summary` 为 `{total,created,skipped,pending,running,failed,unknown,stopped,credentialAvailable}`，数字对应全部行。`allowedActions` 为 `{retry,stop,claimCredentials}`。

`BatchDetail` 额外 `{items:Row[],total,page,pageSize}`。

`Row` 为 `{id,lineNumber,username,normalizedUsername,passwordSource,action,status,errorCode,message,userId,operationId,stage,updatedAt,credentialAvailable,credentialState,allowedActions:{retry,reconcile,renewCredential,resetPassword},reconciliation}`。status 为 skipped/queued/running/completed/pending/failed/identity_unconfirmed/stopped。credentialState 为 available/claimed/expired/unavailable/other_recipient。普通 JSON 不含任何密码/密文/密码指纹。仅管理员 unknown 行 `reconciliation` 含原操作 `{username,subject,issuer}`，其余为 null。

核验沿原入口 `POST /admin/teaching/learner-operations/:operationId/reconcile`（以现有 controller 路径为准），body `{subject,expectedUpdatedAt}`，复用原保护。UI 通过 operationId 进原记录。已建账号重设沿原 learner account reset-password 入口。

## 环境与验证入口

没有新的必填环境变量。原 OIDC/Keycloak 专用 provisioner、IDENTITY_CREDENTIAL_ENCRYPTION_KEY、IDENTITY_CREDENTIAL_TTL_SECONDS 继续生效。可选 `TEACHING_IMPORT_POLL_MS` 默认1000，worker `TeachingImportsWorkerService.runOnce()` / `runLoop()`。子操作租约默认60000毫秒，实际在途 kill/restart 用原租约恢复。

剩余是完成实现、容器构建和隔离数据库/Keycloak的正常及故障验证，再交跨会话审核。

## 2026-11-16 实施记录 R1.2 API 第一部分

已增加兼容迁移、新持久批次API、worker消费及受控文本XLSX。单建已拆 `prepare/execute`，确认事务只准备原子操作。真实目录写入前持授权锁重新核验当前执行者，完成事务再次核验，可信迟到subject仅补回原操作。原同步HTTP和service确认/重试同时退役，历史表和只读结果保留。删班保护覆盖未Enrollment的learner_create。凭据领取检查普通学员/现班/当前版本和目录保护身份，批量领取同一事务全成或全不成。

容器内 Prisma generate、API TypeScript 已通过；`r12-text-workbook`、`identity-credential`、`learner-identity` 3组14项通过，包含ZIP CRC32、XML、文本单元格及公式原文。HTTP目录故障+真实隔离PostgreSQL验证由独立代理执行中，已发现并修复批次子操作reconcile误拦截，待复验。新源码未提交、未部署，真实本地Keycloak与在途worker SIGKILL由本批整体验证继续补齐。

确认回执补充：成功有 `accepted:true,operationId`。确认失败时，仅在服务端可靠查得本operationId没有批次时追加 `accepted:false,operationId`，允许客户端解冻并重新预检；本发起人的原批次已存在时返回 `accepted:true,operationId,batchId`，即使请求指纹冲突也保留原ID。数据库查询未知或他人ID不推断受理事实。

停止实现采用原子条件更新。仍为intent的租约行也可以停止，旧worker随后检查token/state失败，不会发目录POST。已为create_requested的在途和未知操作保留。续建凭据明确指定当前接收人和credentialVersion，原行初始密码来源保留，当前来源另记于非敏感requestData。

剩余需补受限旧批次人工核验路径，不能把退役旧同步执行写成旧未知事实已经解决。旧version0缺乏可证明目标身份时不猜补。

## 2026-11-16 确认并发修正与旧记录核验

前述“确认失败可靠查无batch即accepted:false”实现已被并发HTTP+PostgreSQL测试证实不安全，现已替换。前向迁移 `20261116011000_teaching_import_admission` 添加 `confirmationState/confirmationToken/confirmationLeaseExpiresAt/confirmationErrorCode`。它们仅表示HTTP确认阶段的持久登记及原执行权，不重复表示建号执行进度。

确认先在真实班级授权后持久登记同operationId/HMAC的validating记录，再解析原文件和读取目录策略。accepted与全部行/childops/confirmedAt同事务提交。只有持久rejected才能回复accepted:false，原ID拒绝后永不接受。相同原ID验证进行中409 `IMPORT_CONFIRM_IN_PROGRESS`、accepted:true/batchId；此时仅确认请求已登记，尚未受理建号。验证进程失联后180秒可用原ID/原文件重新确认，复领新token，旧token不能接受或拒绝新一轮。无原文件时保留原ID并明确重新选择原文件，不自动新ID。

BatchSummary/Detail增加 `confirmationState:validating|accepted|rejected`、`confirmationErrorCode`、`confirmationLeaseExpiresAt`。status增加confirming/rejected。confirming/rejected无建号行，summary为0，confirmedAt=null，不能显示已受理后台建号。已有scope内获权老师/管理员可查看。停止validating会持久拒绝并废原token，之后可以明确重新预检。删班保护同时覆盖validating确认。

旧记录正式核验只允许平台管理员和所选原固定空间。保留历史v0/1原行、IdentityProvisioning、userId及subject。新增GET `/admin/identity/imports/legacy?classId=&page=1&pageSize=25` 返回 `{items,total,page,pageSize}`；GET `/admin/identity/imports/:batchId/rows/:operationKey/reconciliation` 返回单行；POST同路径接受 `{expectedSnapshot,subject,issuer}`。响应为 `{batchId,operationKey,lineNumber,username,class:{id,name,code}|null,status,errorCode,platformUserId,externalSubject,phase,issuer,expectedSnapshot,blockedReason,operationId,allowedActions:{reconcile}}`。

核验必须保留已记录subject，当前issuer需明确确认，目录身份须启用且非受保护身份，技术用户名与原稳定targetUserId一致；平台已有账号还须普通学员/原班/原别名/原issuer和subject全部一致。只准备原subject的learner_create子操作，复用正式execute完成平台绑定和原row/provisioning原子完成记录，不创建目录用户、不重置密码，不产生初始凭据。失败可从operationId重入原记录。历史v0缺可证明稳定ID/班级的行保留blockedReason，不按同名猜填或自动迁移。

新增实现 `identity/legacy-import-reconciliation.{controller,service}.ts`、`TeachingLearnerAccountsService.prepareLegacy/completeLegacy`。API/schema/迁移容器类型检查已通过，独立真实HTTP+PG新增确认竞态和4个legacy保护验证，待最终跑完和跨会话审核。

## 2026-11-16 后端定向验证完成

R1.2 后端源码、两次前向迁移和worker接入已在本地R12容器构建，未提交、未公网部署。源码位置为 `teaching/teaching-durable-imports.{controller,service}.ts`、`teaching/teaching-imports-worker.service.ts`、`teaching/teaching-learner-accounts.service.ts`、`identity/legacy-import-reconciliation.{controller,service}.ts`、`teaching/text-workbook.ts`、`teaching/learner-import-password-policy.ts`、`worker-main.ts`、`app.module.ts` 和 `packages/database/prisma/migrations/2026111601*`。

随机密码按当前六项已支持策略直接构造CSPRNG字符并随机打乱，符合合法长度和各类字符数量，自填值保留原样。原固定长度反复尝试已替换。验证覆盖8～12位、多个特殊字符、256位、不可满足的长度与字符总数。

验证结果如下。

- 容器 Prisma generate 和 API TypeScript 通过。
- 4组单测23项通过，`backend-final-unit.log`，覆盖XLSX ZIP CRC32/合法XML/纯文本单元格、策略密码生成、原加密和用户名规范化。
- 独立真实HTTP目录故障代理与隔离PostgreSQL 2组52项通过，`reliability-tests-final.log`，覆盖受理幂等、并行worker、租约与迟到subject、平台完成事务失败、目录未知、撤权/停用/过期、未开始停止、凭据原子领取/保护身份、确认并发登记、legacy受限核验和实际HTTP响应。
- 原M03班级/单建/恢复及学员身份签名JWT流程2组55项通过，`backend-regression.log`。目录fixture增加当前普通/受保护身份核验，旧同步退役用例保留用户/Enrollment/原row/provisioning不变和无目录写入断言，历史风险覆盖由R12持久测试承接。

已发现的确认未登记并发竞态、子操作reconcile误拦和随机密码固定长度限制均完成修复并复验。日志位于本开发目录 `.tmp/r12-20261116/`，原始源码快照为 `before-changes.tar.gz`。这些是隔离技术证据，真实本地Keycloak与在途worker SIGKILL、两主题视觉及跨会话审核由R1.2整体验证继续汇总，不替代用户产品或公网验收。

## 2026-11-16 提交人与凭据接收人展示

BatchSummary/Detail增加 `initiator:{id,name}`，按原批次actor解析，不覆盖原提交事实。Row增加 `credentialRecipient:{id,name}|null`，从原子操作的credentialActorUserId读取，兼容缺省原actor；跳过行无子操作时为null。名称使用真实账号displayName或loginUsername，缺少可用记录明确为“未知”，不从owner推断。仅在批次完成授权后，按原提交人和当前页已授权行的接收人ID做一次批量select，不扫描全局目录，不返回subject或任何秘密。普通批次列表仅解析提交人。

此项对应共管老师识别真实提交与交付对象的展示补充，无权限策略变化。页面详情紧凑显示提交人，other_recipient显示真实接收人名称。源码未提交、未公网部署，定向容器类型检查与回归随后记录。

## 2026-11-16 确认原请求恢复元数据

前向迁移 `20261116012000_teaching_import_confirmation_request` 新增 `ImportBatch.confirmationRequest Json?`。新登记仅保存 `{expectedVersion,filename,createLineNumbers,skipLineNumbers}`，文件名须为有效字符串，行选择与原HMAC顺序一致，不保存文件内容或密码。BatchDetail增加 `confirmationRequest`，列表不返回。验证失联后用户可重选原文件，沿原ID、原文件名、原班级版本和原行选择重发，服务端仍核对完整HMAC。旧空值不猜填，停止原确认形成持久拒绝后再重新预检的路径仍保留。

## 2026-11-16 500行确认准备性能返修

真实本地隔离Keycloak/DB初测500行确认耗时16.823秒，目录创建仍为0。瓶颈为受理事务逐行重复鉴权、查重和单条写入，不能把此结果当成最终长名单体验。

批量确认现改为同一授权锁内统一核对当前班级/权限/版本，按全部选中别名查询Enrollment、未决learner_create及旧导入未决事实。`TeachingLearnerAccountsService.buildCreateIntent` 复用原单建的纯资料校验、请求指纹、稳定ID分配和凭据加密构造，批量通过createMany写子操作、行和逐行意图审计。提交前再次授权并复核版本、空间与有效期，然后原子写accepted/confirmedAt，原子性和真实成功回执继续保留。单建仍使用原prepare中的授权、版本和冲突路径。

改动位置为 `teaching-durable-imports.service.ts`、`teaching-learner-accounts.service.ts` 和 `authorization/platform-audit.ts` 的可复用审计数据构造。容器Prisma generate、API TypeScript和diff检查通过，日志 `backend-bulk-types.log`。新镜像定向回归、bulk写入失败/预检后冲突和真实500行耗时复测待本轮继续完成，未提交、未部署。

## 2026-11-16 实测受理性能与停止后再预检修复

批量优化后的真实本地fresh Keycloak/隔离DB复测，500行确认受理为1084毫秒，初测为16823毫秒。返回时created=0、pending=500，worker尚未执行创建；同ID重放仍为原批次。此数据只表示名单持久受理的耗时，不表示500个身份在1秒内建成。worker停用时，停止500个未开始项和重复停止均保持stopped=500。证据为 `.tmp/r12-20261116/bulk-performance.log`。

另一个实际worker运行已完成首批10行及500行共510个本地Keycloak身份，未观察到本批成员写入导致的version误停、failed或unknown。这是隔离本地身份链的执行证据，未操作公网或真实云；新增两行的真实UI凭据交付仍由本轮继续验证。

实际联动发现并修复预检占名边界。`TeachingImportPreviewService` 原legacyRows查询未按批次版本过滤，新版ImportRow的兼容pending字段会把已停止且未创建的名字继续当成旧导入占用。现与最终受理检查一致，仅identityVersion 0/1行走旧未决保护；新批次只按原IdentityAccountOperation真实非终态保护，superseded不再占名，identity_unconfirmed继续阻止重复创建。未删除或放宽旧legacy保护。停止后同名create与unknown仍冲突的独立回归由本轮验证补齐。

同轮补上已知失败行恢复的查重边界。新版failed终态可释放未创建别名，但旧行重新生成待创建凭据时必须在同一授权锁内重新核对Enrollment、其他未完成操作和旧未决事实，排除本行原操作。若同名已被新批次受理或创建，则拒绝恢复旧target，保留原凭据/版本，避免目录创建后才发现平台别名冲突。此项复用统一批量查重，没有新增执行器或权限策略。

## 2026-11-16 历史结果范围与下载可读性

原班导入历史保留原userId、原子操作和创建结果。对已离开原班的学员，非管理员的普通DTO只返回 `accountState=out_of_class`，CSV显示“已离开本班”，不从原班历史泄露新班当前启停、到期或冻结原因。管理员保留实际状态视图，现有凭据/写动作的当前范围检查保持。

普通结果CSV的执行结果与账号状态按界面中文语义输出，跳过原因也使用已知业务文案，不把内部状态code直接作为业务结果。公式注入防护继续作用于全部单元格，历史身份编号不变，普通结果不包含密码或subject。

凭据XLSX增加粗体表头、首行冻结、四列24/24/28/64的可读宽度、文本自动折行和按实际内容计算的行高。密码仍为原值inlineStr文本，控制字符转义、无公式、标准ZIP CRC32及同事务领取规则保持。没有增加其他报表结构。改动位于 `teaching-durable-imports.service.ts`、`text-workbook.ts`，对应样式/长密码单测已补，转班后的DTO/CSV边界由独立PostgreSQL套件补测。

## 2026-11-16 批内持久凭据恢复实施

会话审核指出逐行重设不足以恢复数百个过期交付。本轮新增[批内凭据恢复合同](r12-credential-recovery-contract.md)，前向迁移 `20261116013000_import_credential_recovery`。原创建状态和原create op保持完成，新RecoveryTask/Row关联原R0.4 learner_password子操作，保留原userId、issuer/subject及原批次提交者。只在原批次内选有效本班普通学员，不增加全平台批量改密入口。

恢复受理先持久保存preparing/awaiting_validation意图，worker在真实当前权限/目录/版本核验后复用R0.4准备、PUT、会话撤销和原未知结果恢复。新计划不先封锁账号；真正进入R0.4时才写本地冻结。相同目标非终态操作互斥，独立停止仅销毁尚未进入R0.4的材料并释放意图，已发PUT/未知不假取消。独立reset权限控制恢复和reset凭据交付，读取权限不隐含秘密权。平台已知其它改密默认排除，目录外部改密明确not_observable，用户须确认可能覆盖已告知密码并撤销会话。

初始创建与新reset完成时，将仍有效执行材料从原expiry AAD安全重封装到完成后900秒（或现TTL配置）的交付expiry。新MaterialExpiresAt与ReadyAt分别记录执行材料期限和可领取起点，轮询不续期，过期/已清材料不复活。批量和原单行领取都检查最新交付计划，文件生成/慢目录查询后再次检查时间、当前账号/班级/版本/权限，CAS绑定完整原密文、版本、completed和有效期，任一失效全部回滚并返回安全rowIDs。文件生成失败不消费。

代码位置为 `teaching-import-credential-recovery.{controller,service}.ts`、`import-credential-policy.ts`、原 `teaching-learner-lifecycle.service.ts` 的共用prepareAction/prepareRecovery与execute、原批次service/worker和identity-credential的完成重封装。容器Prisma generate/API TypeScript通过；新增完成窗口/AAD/不可复活与原加密2组7项单测通过，`backend-recovery-unit.log`。新的隔离PostgreSQL/目录HTTP故障回归、两主题批量面板、510个实际过期账号批量恢复与worker重启仍待本轮完成，不以源码/类型检查代替交付，未提交、未公网部署。

## 2026-11-16 批内凭据恢复定向验证

独立真实目录HTTP/隔离PostgreSQL新套件90项通过，`reliability-tests-recovery-final.log`，覆盖持久恢复幂等、worker/租约迟到、未知PUT不自动重发、password_updated仅续会话撤销、已知400新任务恢复、独立create/reset权限、preparing停止和目标解锁、完成起算窗口/独立执行材料期限/旧新AAD、批量与旧单行领取的latest计划及末端日期检查、文件生成失败零消费、处理中原接收人目录停用零消费。新增完成窗口加密单测与原加密7项通过。

原M03、学员签名JWT身份与R04单人生命周期3组80项通过，`backend-recovery-regression.log`。R04目录fixture原本已按真实Map支持操作者身份，本轮仅允许隔离r12-postgres作为验证目标，没有删除原权限/恢复断言。新增Material/Ready模型与API容器类型检查通过，`backend-recovery-final-types.log`。

收尾对恢复汇总作精确区分，活跃租约中的PUT为running，返回/失联未知才计unknown且可进入原核验；候选与领取还显式对照原创建/当前交付操作的issuer/subject，不凭相同userId猜认新的身份关联。目录身份暂不可核验或已删除时，普通批量领取给出安全原rowIDs并全部回滚。当前源码仍未提交、未部署公网；真实510个过期账号的新批量恢复、两主题实际面板和本地worker在途中断仍由本轮继续验证并汇总。

## 2026-11-16 冻结源码异常与权限复验

冻结当前完整恢复源码后，独立目录HTTP+真实隔离PostgreSQL套件94/94通过，67.148秒，`reliability-tests-frozen-source.log`。新增断言验证审计SQL完成后跨领取expiry仍全部回滚、reset-only可读却不能停止原创建批次但可停止独立恢复任务、R04已冻结而未PUT的intent材料过期可批量明确再生成并保留原op/版本且只1次PUT、慢目录跨材料期限不PUT/不logout、慢策略读取跨期限不POST。

恢复retry对明确未写的安全阶段按当前原班/Enrollment/alias/身份与凭据版本复核，并刷新已授权当前班级版本；不盲续unknown。原创建控制继续独立create权限，恢复/重设凭据交付继续独立reset权限。当前生产源码已冻结，未提交、未公网部署，最终镜像/真实500人恢复和跨会话审核由根会话继续收口。

## 2026-11-16 真实批量恢复的班级revision误停与共享修复

真实专用runtime恢复500行时499完成、1行pending。只读核对确认该行原操作为password_updated，原/现accountVersion均1、credentialVersion均2，activeOperation、issuer/subject、Enrollment、alias、当前班/空间全部一致，账号active且只有本操作password_reset_pending。唯一差异为无关新学员正常加入造成classVersion从501升至502。未修改runtime记录掩盖问题。

共享R0.4 `assertCurrent` 已移除全班classVersion等值门槛和专用参数，修复覆盖单人重设、禁用、删除和启用，不保留bulk专用旁路。原班/Enrollment、alias、用户身份版本、activeOperation、当前actor范围/功能权限、ordinary身份及issuer/subject继续作为真实围栏。启用保留当前期限、唯一停用原因与原disable归属检查。禁用/删除按原策略收口当前班学员；普通重设不启用账号、不移除其它禁用或到期原因，领取仍检查当前有效。批量重设继续额外检查当前有效班和账号，只排除本操作password_reset_pending原因，目录写前及完成阶段再检查有效性。

单人password_updated收口也重新核验当前目录受保护身份，真实角色变化不因移除粗revision门槛而放行。原R04数据库回归扩为28/28通过，`backend-r04-class-revision.log`，覆盖正常同班新增后的单人重设/禁用重试和真实远端DELETE成功本地commit失败后再新增、恢复，均不重复已成功的PUT/disable/DELETE；原expiry、撤权、调班围栏和禁用归因断言保留。API类型与diff检查通过。独立目录HTTP/PG交错验证已确认正常新增排在PUT后、最终logout前不误停，真expiry/actor撤权仍拒绝完成，日志 `reliability-class-membership-interleaving.log`。

运行时原500任务可通过原recoveryId的retry继续这一条password_updated，只补撤销会话而不重PUT；完成后执行材料若已失效仍不复活，需新的恢复任务交付。真实复验和最终构建由根会话继续，当前源码未提交、未公网部署。
