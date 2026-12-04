# R0.4 本班学员登录账号维护 API

2026-11-15，实际实施目录为`unified-workbench-p0-p2`工作树。源码未提交、未部署公网。开工恢复快照位于`.tmp/r04-20261115/before-changes.tar.gz`。本文件记录后端分工，容器、真实隔离 PostgreSQL/Keycloak 和界面证据由主流程统一记录，技术验证不表示产品验收完成。

## 使用流程与接口

当前有效老师或协作老师在本班学员列表、稳定详情页操作普通学员。服务器根据当前身份有效性、固定空间、实际绑定班级、目标生命周期、有效与待生效能力、账号版本和原 issuer/subject 决定入口。身份待核验、工作人员能力、兼容管理身份、任课身份、服务账号、联邦身份或外部有效管理角色进入保护，不扩大教师全局账号权限。

- `GET /admin/teaching/learners/:id/account-actions`返回`identityVersion`、`allowedActions.disable/enable/resetPassword/delete`、`blockedReason`和`deleteImpact`。同一策略以`accountActions`嵌入已有学员分页、旧数组与详情响应，一次加载角色授权和目标能力，不为每行另发请求。
- `POST /admin/teaching/learners/:id/account-status`接受`operationId/expectedVersion/status`，状态为`active`或`disabled`。
- `POST /admin/teaching/learners/:id/reset-password`接受`operationId/expectedVersion/password?`，省略密码采用独立随机密码，继续采用Keycloak当前策略且不强制首次修改。
- `POST /admin/teaching/learners/:id/delete-account`接受`operationId/expectedVersion`，请求仅指向稳定userId，不能传任意subject。
- 已有`learner-operations`分页、单操作、`retry/reconcile/credential`路由扩展到`learner_status/learner_password/learner_delete`。回执保留原公共字段，增加`type/action/accountDeletedAt/effects`。动作分别为`disable/enable/reset_password/delete`，凭据仍通过独立`no-store`端点单次领取。回执另含`actors.initiator/recovery/credentialRecipient`和`credentialDelivery.status/claimedAt/expiresAt/claimant`，操作者资料只在原操作范围鉴权通过后，按实际引用的ID一次查询安全姓名与登录名。原发起人字段保持不变，最新已核验恢复人单独记录在原操作JSON，密码交付人保持独立。交付状态可区分待完成、可领取、已领取、过期与不可用，领取按钮仍以当前`allowedActions.claimCredential`为准，普通回执不含密码。

操作列表按实际动作权限和当前班级范围查询，只有维护权限的自定义教师角色可恢复相应操作。已删除学员从当前目录和普通详情移除，原操作继续作为本班获权回执恢复。原教师被撤权、解绑或失去范围后不能继续；有效平台管理员可通过同一教学操作端点核验原操作。全局平台账号的通用执行、核验和凭据入口拒绝全部`learner_*`操作，保留获权管理员的只读操作摘要。

## 权限与状态

新增`teaching.learner.disable/enable/reset_password/delete`四项独立权限，纳入教师预置和已有可定制教学能力范围。实际授权仍要求目标班级的当前绑定关系。没有授予全局`iam.user.disable`或任意身份删除能力。

教师人工原因采用`teacher_manual_disabled:<classId>`，当前获权协作老师可恢复本班已确认的教师停用来源。恢复要求原停用操作已完成、相同issuer/subject、同班来源，且没有管理员人工、外部、班级或未知原因。延期和密码重置不清除这些原因。外部启停归属按受理时目录证据保留，目录调用超时后对账不会把本次确认来源误当外部停用。

受理事务回滚后，只有事务回调明确失败且重新读取确认原操作不存在时，错误响应才附`accepted:false/operationId`，包括目录保护预检失败。已提交意图或受理结果未知不返回未受理结论。前端可据此重读当前能力后修正提交；传输未知必须保留原操作ID与冻结请求查询或重发，不能盲目换号。

受理时立即增加同步、改密或删除待确认原因，并提升身份及凭据版本、作废旧交付凭据。Web/API/MCP继续共用请求级账号有效性检查，Keycloak暂不可用时平台仍拒绝旧会话的新业务。密码重置可针对已禁用普通学员，保持其原禁用原因和登录状态。

持久意图及阶段复用`IdentityAccountOperation`，专用`KeycloakAccountProvisioner`执行目录操作。身份预检和每次实际动作复核目标与当前授权，外部调用期间持有既有授权锁，并显式使用45秒事务期限覆盖有界目录请求。密码写入确认单独提交`password_updated`阶段，再撤会话和完成本地操作。身份服务明确400策略拒绝且没有进入已写入阶段时，操作终止为`failed/password_policy_rejected`并清除本次改密待确认原因及密文，保留其他禁用原因，可重新提交修改后的密码；网络未知和撤会话失败继续保留原操作。失败回执标记`effects.loginAccount=rejected`，不声称未知历史密码值。未知密码写入不能普通重试，须显式核验同一原操作后，使用冻结的同一密码继续。启用结果失败时，服务器以原身份和仍关闭的平台门禁核验后尝试安全禁用及撤会话。若恢复前或目录调用期间班级已到期，或启用条件已失效，当前获权操作者可收口这次启用。服务端复核原账号、入班、issuer/subject和实际保护能力，确认目录身份保持禁用并撤销会话后，将原操作结束为`failed/enable_ended_disabled`，提示“保持禁用，本次启用已结束”，只清除本操作的同步原因及执行指针，保留教师、班级、管理员和外部原因。目录原身份明确404时另外保留`external_identity_missing`原因。验证、禁用或撤会话失败继续未确认且平台保持关闭。普通重试和按版本核验都能进入该收口路径，不要求延长班级才能维护账号，其他动作不能通过此路径取消。初次凭据只交付给原操作者，领取重新检查当前授权、稳定身份、当前入班和凭据版本，普通回执与审计不含密码。未确认改密的交付期限已过时，`reconcile`必须显式携带`resetExpiredCredential:true`，可附自定义`password`，否则新密码独立随机生成。只有原`reset_password_requested`阶段的过期或已清理凭据可恢复，普通读取、重试和原POST重放不生成密码。恢复前重新检查当前授权、目标和目录保护，保留原操作发起人与请求哈希，提升用户及操作凭据版本并记录新交付操作者。新密码只可由本次恢复操作者单次领取，原发起人无法领取其他操作者新生成的秘密。回执通过`credentialRecoveryRequired`和`allowedActions.regenerateCredential`提供明确恢复入口。

Keycloak保护预检读取原subject、有效realm复合角色、`realm-management`客户端的有效复合角色，包含目录返回的组合/群组继承。账号表、角色表和客户端查询结构异常或认证/服务失败都会拒绝。专用provisioner需具有现有账号维护能力及读取`realm-management`客户端标识/有效角色的`view-clients`只读能力。真实隔离Keycloak预检确认，仅`query-clients`时客户端查询会返回200空数组，加入`view-clients`后原查询与完整有效角色预检成功。该角色仅补入本地隔离验证账号，生产配置需按实际专用凭据核验，不能以普通网页登录凭据替代。教师响应只包含可操作结论。

## 删除、迁移与历史

新增迁移`20261115020000_learner_account_tombstone`添加`PlatformUser.accountDeletedAt`。真实目录删除后再次查询原subject，只有明确404可确认不存在。401/403、服务故障和超时保留未确认操作，恢复先读取同一原身份结果。已不存在的原subject也可通过获权删除流程收口本地状态。

确认删除后，在同一事务内记录墓碑、固定禁用原因`account_deleted`、关闭当前入班别名并删除登录上下文。稳定userId、issuer/subject、技术登录名和资源owner保留。数据库约束和触发器禁止恢复墓碑、重绑原身份、启用或移除永久原因，禁止物理删除墓碑。共享账号有效性谓词优先拒绝墓碑，通用账号维护、旧导入和班级身份worker同时防止重新开通或恢复。

未确认目录操作通过数据库触发器保护目标身份/空间/生命周期、角色授予、任课绑定、当前入班和已授予角色定义，防止超时后调班或提权导致旧操作继续作用新目标。调班、移出成员、删除班级、角色授予/撤销、角色定义修改及账号空间纳管在既有授权锁内先复核真实授权和对象范围，再检查未完成学员身份操作，冲突返回409并提示从账号操作记录核验原操作，数据库触发器继续保护直接写入和并发。全局账号启停也在写入前检查同一目标未完成的教学身份操作，避免覆盖原操作版本和执行归属；已受理教学动作已经关闭该学员平台访问，工作人员的紧急停用继续按原能力处理。追加迁移`20261115021000_scope_learner_role_fence`仅缩小角色表的版本更新时间保护，授予其他账号所触发的revision/updatedAt变动可继续，实际角色定义与权限变化仍受保护。保护仅针对拥有未完成`learner_status/password/delete`操作的目标，原教师撤权或解绑继续允许。最终删除在同一事务内先标记原操作完成，再关闭受保护入班，任一后续失败使整个本地事务回滚并保留原未确认操作。

此次迁移不重建账号，不更新已有ID、subject、归属、实例、账本、作业或OpenTofu上下文。删除回执明确区分登录身份、班级关系和历史保留。活动、答卷和教学环境尚未集成，数量返回`null`，资源回收为`not_integrated`，不能展示为0或宣称环境已释放。已有资源和原有回收作业继续按原记录运行，后续教学任务需接入关闭意图和自动评分有效性合同。

## 当前验证与下一步

本分工完成源码静态核对和宿主类型检查，用于迭代排错。最终API/Web/MCP镜像、迁移、真实隔离数据库、真实Keycloak、两主题和授权恢复验证由主流程执行后补充，不把宿主检查写成容器验收。

定向回归由独立复核分工提供`r04-learner-lifecycle-postgres.e2e-spec.ts`与`r04-directory-http.e2e-spec.ts`，覆盖普通流程、凭据单次领取、原因隔离、范围/版本/高权限保护、未知删除404核验、目录认证故障、重置阶段恢复、身份墓碑、资源与账本保持、全局入口隔离和持久并发保护。已有M03服务构造与HTTP依赖注入夹具同步接入新增服务，原创建流程合同保留。

待主流程容器结果、真实隔离联调和“云靶场平台概览”审核后收口。未操作真实云资源，未部署公网，未提交。


## 主流程最终记录

2026-11-15：本批API新增37项＋原126项、Web96项、MCP24项通过，真实隔离Keycloak26项与双主题32图/34检查通过。最后回执元数据在API原管理员恢复单例/Web40项受影响组合复验；测试挂载和镜像哈希见最终报告（本机留档）<!-- ../../../reviews/2026-11-15-r04-validation.md -->。上述待验证文字是各次实现时的过程记录，不覆盖最终证据。跨会话文本审核及补证收口；不代表用户视觉或生产验收。下一项R0.5。
