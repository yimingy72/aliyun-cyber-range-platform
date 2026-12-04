# R1.2 批内持久凭据恢复合同

**2026-11-16暂停说明：本页记录旧方案/未完成技术实现，当前不继续开发。** 对外“凭据领取/恢复”流程已由用户否定；以[账号密码管理修订](account-password-simplification.md)为准。后台必要的身份一致性保护另行审核，不因本页已有代码而自动保留其产品交互。

2026-11-16，实施中。原创建行和learner_create操作保持completed，不回退。新能力只作用原批次中已创建且仍属本班的普通学员，复用R0.4 learner_password执行、会话撤销和未知恢复。

## 数据与执行

新增ImportCredentialRecovery（id、batchId、actorUserId、requestHash、createdAt），ImportCredentialRecoveryRow（operationId主键并外键指向IdentityAccountOperation、recoveryId、importRowId，唯一recoveryId+importRowId）。原ImportRow增加反向关系，原创建操作不替换。全部执行状态只存原IdentityAccountOperation，任务/行状态从子操作汇总，没有第二租约。

受理事务预分配新的learner_password操作，state=preparing、stage=awaiting_validation，稳定原targetUserId/issuer/subject。requestData保存原row/sourceOperationId/原身份与凭据版本、班级/Enrollment/alias版本、真实恢复接收人。此时只是排队的重设意图，不改平台密码版本或封锁账号。原非终态操作对目标形成持久互斥保留。worker在同一授权锁内调用R0.4准备逻辑，核验真实权限、当前普通身份/班级/版本/目录，再按原R0.4更新平台版本、冻结访问、执行PUT和撤销会话。已确认password_updated不重PUT；reset_password_requested未知不自动重发，走原R0.4 reconcile。完成的重设永不重跑。preparing材料过期停在待处理，不重新造密文或谎称完成。

IdentityAccountOperation新增credentialMaterialExpiresAt、credentialReadyAt。执行材料有限期，沿现TTL。初始创建和重设在真正completed且原材料仍完整有效时，读取原AAD并安全重加密到新的expiry AAD，credentialReadyAt首次写完成时间、credentialExpiresAt为完成时起900秒（或既有配置TTL）。轮询不写这两个值。已过期/已清材料不复活，完成而无可交付材料走明确恢复。旧记录不猜填ready时间，保留原期限。原encryptedCredential是唯一秘密字段。

## 范围和可观测性

读取批次需class.manage且create_learner或reset_password任一。新建/原创建重试仍需create_learner；恢复、恢复候选、重设凭据领取分别需要reset_password，不能因拥有create而放行。原班已离开的账号对非管理员只显示离班事实。

候选只取原create已成功且当前为有效本班普通学员。默认模式expired_unclaimed为未领取且已过期/已清材料；独立delivery_lost模式为平台标记已领取但接收结果丢失。每个候选须平台credentialVersion仍等于其最新成功交付操作，否则标known_password_changed并禁止选中，不默认覆盖平台已知其它密码变更。目录API当前未提供可靠的全部外部改密变更证据，返回externalPasswordChanges=not_observable，不能把平台版本相等说成外部密码未变。明确确认会替换当前目录密码，可能覆盖老师已告知学员的密码。

## API与DTO

基于/admin/teaching，全部no-store。

| API | 合同 |
| --- | --- |
| GET imports/:batchId/credential-recovery-candidates?mode=expired_unclaimed或delivery_lost&page=1&pageSize=500 | {items:Candidate[],total,page,pageSize,mode,externalPasswordChanges:'not_observable'}，一次最多500行，统一分页不逐行请求。 |
| POST imports/:batchId/credential-recoveries | {operationId,mode,confirmPasswordReplacement:true,items:[{rowId,sourceOperationId,expectedCredentialVersion,expectedIdentityVersion}]}。1～500条，稳定operationId/HMAC幂等，当前版本不符或某行不可选则整体拒绝并给invalidRowIds，无一半任务。202持久受理，后台执行。 |
| GET imports/:batchId/credential-recoveries | {items:RecoverySummary[]}，最近任务按创建时间倒序。 |
| GET imports/:batchId/credential-recoveries/:recoveryId?page=1&pageSize=500 | RecoveryDetail，统一轮询。 |
| POST imports/:batchId/credential-recoveries/:recoveryId/retry | 仅重新排preparing/安全待恢复原操作；未知不能自动PUT，返回detail。 |

Candidate为{rowId,userId,username,sourceOperationId,expectedCredentialVersion,expectedIdentityVersion,eligible,reasonCode,reason,deliveryState,expiresAt,externalPasswordChanges:'not_observable'}。

RecoverySummary为{id,batchId,actorUserId,createdAt,status,summary:{total,pending,running,completed,failed,unknown},recipient:{id,name}}。RecoveryDetail额外{items:[{rowId,userId,username,operationId,status,stage,errorCode,updatedAt,credentialAvailable,credentialState,credentialRecipient:{id,name},expiresAt,allowedActions:{reconcile,retry}}],total,page,pageSize}。

原BatchDetail新增credentialRecoveryAllowed（真实独立reset能力），原row保留创建status/operationId，新增deliveryOperationId指最新凭据交付操作；credentialAvailable/credentialState/credentialRecipient/credentialExpiresAt改按最新交付操作计算。普通创建状态和结果CSV不变。POST原imports/:batchId/credentials仍接受{operationIds}，可选择当前自己可领的create或reset子操作，各类型分别鉴权。任务详情成功子集直接使用这些operationIds领取，未知/失败不挡其它已完成行。

领取先完成全部当前权限/普通身份/目录核验与文件生成，再在同事务最终复查当前时间、账号版本/当前班、权限，CAS包含state=completed、credentialVersion、expiry>最终当前时间、未领取及原密文。任一失败全回滚，给{code:'CREDENTIAL_SELECTION_CHANGED',invalidRowIds:[安全原rowID]}，文件生成异常不消费。已领取仅表示平台交出文件，不表示学员已收到。已领取丢失从delivery_lost发起新恢复，新secret只给新任务接收人。

确认界面必须明确显示“将替换当前密码并撤销会话，可能覆盖老师自填且已告知学员的密码”，提示平台无法完整观察目录外部改密。此合同不增加全平台批量改密入口，不扩大跨班或工作人员范围。

## 实施补充

新增POST `credential-recoveries/:recoveryId/stop`，只停止awaiting_validation且state为preparing/pending的项，改superseded/recovery_stopped并销毁未用执行材料；不改账号，不撤销已进入R04的本地冻结/PUT/未知。summary新增stopped，任务及每行allowedActions新增stop、regenerateExpiredMaterial。停止后最新交付计划回溯到前一非superseded操作，释放目标互斥，可以重新选择原行发起新任务。repeat stop幂等。preparing回执明确尚未替换密码或阻断账号。

retry可带 `{regenerateExpiredMaterial:true}`，只对尚未发PUT的awaiting_validation且执行材料过期项明确重新生成；新接收人记录为当前恢复人并审计，原task.actor不变。默认retry不重生过期材料，不自动重发unknown PUT。每行regenerateExpiredMaterial准确反映此范围，前端据此确认具体姓名/人数。已知400 password_policy_rejected可作为当前已知版本来源重新进入expired_unclaimed新任务，保留失败操作，不更换subject；其它未知不跳过原操作。

任务Summary/Detail增加initiator，recipient改为所有行当前接收人一致时的真实{id,name}，存在多位接收人时为null并按行显示。原提交者始终保留。候选/详情/批量与旧单行领取入口统一检查当前最新交付操作，preparing新计划不能被旧create opId绕过；有权读取历史不代表有权领取原秘密。

已进入R0.4本地冻结但仍为intent、尚未提交reset_password_requested的行，属于已知未发PUT。材料过期时worker在写请求标记前停为pending/CREDENTIAL_MATERIAL_EXPIRED，不假报目录未知。这类行可以由task.retry的明确regenerateExpiredMaterial一起恢复，核对本op的当前账户/凭据版本、原Enrollment/alias及仅本op密码冻结原因后重封装材料，保留op/subject/计划版本。stop仍不覆盖本地已冻结项。真正reset_password_requested未知必须走原R0.4显式核验，不能由批量retry重发。
