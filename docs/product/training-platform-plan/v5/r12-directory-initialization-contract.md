# R1.2 新目录建号协议实施合同

**2026-11-16暂停说明：本页记录旧方案/未完成技术实现，当前不继续开发。** 对外“凭据领取/恢复”流程已由用户否定；以[账号密码管理修订](account-password-simplification.md)为准。后台必要的身份一致性保护另行审核，不因本页已有代码而自动保留其产品交互。

2026-11-16。实施依据为本目录目录恢复专项审核和独立26.8.2探针。当前尚未完成，不操作现有runtime、数据库或共享容器。

## 精确阶段与兼容

新增操作directoryProtocolVersion=1，旧记录默认0且不回填。新协议仍使用原learner_create/targetUserId/issuer/technicalUsername/requestHash和原worker租约，不增加第二执行器。

阶段依次为intent → directory_create_requested → directory_bound → initial_password_requested → initial_password_set → initial_enable_requested → directory_initialized → completed。directory_create_requested先持久化再发POST。请求固定为username、firstName、enabled=false、requiredActions=[]及单值platformOperationId/platformTargetUserId，绝不携带credentials。新secret不进入create请求，原requestHash保留。

每次绑定、首次发送和未绑定恢复，先验证专用后台身份的有效realm-management view-users/query-users/manage-users/view-realm权限、issuer/azp、已知服务身份GET、realm禁止改名和两个可选admin-only单值profile字段。读取不完整、字段权限/改名合同变化立即停自动处理。按服务端targetId查询并结合精确技术名查询，所有返回候选必须与两个原标记完全一致、唯一且为本地普通身份。查空不是未创建证明；仅在新协议、subject从未绑定、原授权和租约仍有效时，重放同一禁用无密码请求。409再核验，不直接当成功。

externalSubject一旦严格绑定永久不可更换。后续404只保留绑定失踪状态，绝不再POST。初始设密前必须仍禁用、无任何可登录credential、标记与实际普通身份一致。初始材料过期保持directory_bound/待补初始密码，明确补充材料后使用新credentialVersion、恢复人/接收人，不改变原subject或原请求指纹。已发initial_password_requested的未知PUT不自动重发；明确恢复需独立reset_password权限并沿原subject/原操作/当前版本控制。已确认initial_password_set只继续启用，不重复PUT。初始启用首次只需create权限；未知启用可按GET确认，禁用结果不盲目改成启用，显式恢复需enable权限并保持实际归因保护。

目录初始化完成后才提交平台身份/角色/当前班及completed，领取窗口仍从有效完成起算。每个写入和平台提交都重新验证当前actor/目录状态、普通目标、固定空间、有效班级与租约。失权或墓碑不能因迟到结果创建/绑定/启用平台身份。

## 持久事实与清理

新增IdentityDirectoryCreateAttempt记录每次发送代次、原op、租约代次、sent/unknown/received/conflict、201 subject及后续检查时间。新增IdentityDirectoryObservation按op+subject唯一保存已观察事实、original-bound/cleanup-required/review-required/cleaned状态及版本。它们只表示目录副作用事实，不是新的执行状态或租约。

迟到201即使原op已完成、停止或账号已删除也保存，不直接绑定。未决attempt后台只读复查可发现删除后迟到的S2，保持其禁用、不给平台授权、不改绑S1；普通/标记/技术名不一致或受保护对象进入人工核验。管理员可按原记录明确删除已确认禁用、标记完全匹配、无其它平台关联的孤立对象，必须再次读取实际状态并审计。不自动删除未知/受保护对象。

追加数据库约束固定新协议版本和已绑定subject。旧协议继续原受限subject核验，不补标记、不自动补投带密码POST。

## API与DTO

现有创建/批次确认路径不变，新操作自动采用协议1。现有retry/batch retry支持新协议无subject目录恢复，只重排原op；旧0 unknown仍受限。operation/row额外directoryProtocolVersion、allowedActions.recoverDirectory/replenishInitialCredential、initializationState及安全message，普通JSON无标记、subject或秘密。

既有row renew-credential用于尚未发初始密码PUT的补充材料，可在directory_bound后执行，需当前create权限、原目录仍禁用且零credentials。原single operation增加POST learner-operations/:id/initial-credential，body{expectedUpdatedAt,password?}，同合同。真正密码替换/未知PUT明确恢复继续原reconcile入口并增加confirmPasswordReplacement:true，独立reset权限，过期材料重新生成只给当前恢复接收人。未知enable的明确继续使用reconcile并confirmEnable:true，独立enable权限。

管理员operation.reconciliation增加directoryObservations，包含id/subject/status/reason/updatedAt及允许动作。POST learner-operations/:id/directory-observations/:observationId/cleanup接受{expectedUpdatedAt}，只清理已核验禁用孤立对象，原平台身份/归属/历史不变。

验证必须覆盖POST前kill、双发送先后、删除S1后迟到S2、能力不足/多匹配/异标记/改名设置变化、材料到期补充、已绑定404、密码PUT未知、迟到租约与真实权限变化。不能以大批量成功替代边界。
