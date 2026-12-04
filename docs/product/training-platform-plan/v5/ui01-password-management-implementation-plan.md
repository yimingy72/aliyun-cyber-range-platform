# UI01 账号密码管理最小实施合同

2026-11-17。范围为已复核 UI01 的本地返修。初稿完成源码与迁移记录只读盘点，后由主会话分工实施第一步。当前 API 成功值保存、重复读取及下载已落源码，主动批量重置为第二步。最终镜像、真实 Keycloak 与两主题实页验收由主会话汇总。

依据为 [D38 修订](account-password-simplification.md)、[开发目标对齐](development-goal-realignment-20261116.md)、实页返修清单（本机留档）<!-- ../../../reviews/2026-11-16-existing-frontend-user-audit.md -->及[文字复核](discussion-existing-ui-review-20261117.md)。2026-11-17 限定恢复授权覆盖本次返修，源文档中的暂停文字保留为历史状态。

## 第一步 API 历史实施记录

2026-11-17，UI01-1-API。老师及管理员可通过原操作和稳定账号入口重复读取平台保存的成功设置值，导入选中结果可返回受控 JSON 或重复 XLSX。以下记录包含 D39 前阶段的处理，读取授权以文末 D39 为准。读取不调用目录建号/改密，不消费保存值。

- `IdentityAccountOperation` 已增加 `savedEncryptedCredential`、`passwordSetAt`，迁移为 `20261117010000_saved_account_passwords`。`apps/api/src/identity/saved-password-record.ts` 复用原加密，统一最近成功操作选择、存量转换和读取栅栏。
- 成功接点已落在 `TeachingLearnerAccountsService` 创建回执、`TeachingLearnerLifecycleService.executePassword()` 和 `PlatformAccountsService` 创建/重置回执。保存值与后台执行材料分开，completed 后释放执行密文。后续成功仅清理更小密码操作版本的旧保存密文，晚到收尾不清除更新值。
- `PlatformAccountsService.cleanupExpiredCredentials()` 先幂等转存仍满足原合同的有效 completed 存量，再清过期执行材料。设置时间无可靠历史证据时保持空，已清/过期值不复活。启停和已证明未写入的失败不改写最近成功设置，不回退并发版本。
- teaching/platform 的 controller 已加入稳定账号 `password-record`，导入 controller 已加入 `password-records`。导入 JSON 与文件共用 all-or-nothing 选择及最终再鉴权。普通 DTO 仅带可读状态、时间、获权动作等元数据。
- 真实少量 Keycloak 流程后补精确拒绝语义。`PASSWORD_READ_FORBIDDEN` 只用于身份及当前对象范围已核验后，原接收人或独立密码读取功能权限拒绝。前端保留可读资料，只在密码区显示原因；真实身份/范围失权继续清除旧对象。读取范围检查用于分类，原密码授权检查及拒绝行为继续保留。
- 按稳定 userId 的日常查看已单独按当前班级、当前登录别名及当前范围授权。原接收人仍需在新班具有该成功设置来源对应的创建/重置权限，读取同一保存值并返回当前登录信息。原操作与原导入上下文继续按原班级限制已调出目标，转班、密码和稳定身份数据不改动。
- 平台用户详情中的 `class_managed` 学员在原位使用同一教学日常读取入口，工作人员使用原账号入口。日常入口可识别合法全局 `password` 重置来源，并保留该来源的当前平台管理权限与原接收人检查。全局重置学员的成功读取返回当前业务别名及班级。旧导入把全局重置纳入最近成功判定，但不因此开放读取或回退旧值。
- 已移除旧候选与新建恢复 controller 入口，service 同样返回 410。原历史 GET、已受理执行、停止、原未知核验继续保留。主动批量重置尚未实施。
- 未接线 14000 经再次确认 `r12_runtime` 未应用、源码无调用后，已归档并移出活动 migration/schema/provisioner。归档为 `.tmp/ui01-directory-protocol-20261117/source-before.tar.gz`，精确移出补丁为同目录 `directory-protocol-removal.patch`，清单为 `manifest.json`。反向 `git apply --check` 通过，恢复片段不会覆盖新增保存字段。
- 归档 SHA256 为 `4d604c411663dade68a62bf1a53dd9937cdb376883a76d9f375a23bbbe75f281`，补丁为 `ad39cc8638fd1682b21cfe2c7f676e9149c508db64f696bd1b1458d5f1196e70`，清单为 `c16ccc718e405fc746eedf8335d9ef59635bc24673ad0d2e0a525fe365120529`。原文件逐项哈希在清单中，主会话修改前完整归档继续保留。

生产源码 `tsc -p tsconfig.build.json --noEmit` 通过。独立代理在专用 `ui01_password_test`、真实 PostgreSQL 及目录 HTTP 替身完成 5 套 57 项，其中集成 35 项，证据和源码哈希见[独立验证](ui01-password-validation.md)。这些结果覆盖重复读取、跨旧 TTL、JSON/XLSX 一致、未知禁读、撤权/范围/身份、明确未写入失败、启停、存量及晚到收尾。本实施代理没有修改 `r12_runtime` 或运行容器，没有执行真实账号密码操作。源码尚未提交，UI01 完整用户流程仍待主会话镜像、真实 Keycloak、实页及审核收口。

## 用户要完成的两件事

1. 老师单建或导入学员后，直接显示、复制平台最近成功设置并保存的密码，随时重复查看，可选重复下载。管理员创建和重置工作人员账号使用相同语义。
2. 老师在学员管理准确选择一人或多人，主动重置密码，查看逐人结果和成功设置的新值。

目标页面继续复用正式靶场的公共表格、弹窗、通知、主题和排版。第一步交付重复读取，第二步交付主动批量重置。两步各自完成定向验证、两主题实页核对、进度记录和互审。

## 返修前实现盘点

| 位置 | 当前事实 | 必需调整 |
| --- | --- | --- |
| `apps/api/src/identity/identity-credential.ts` | AES-256-GCM 加密，AAD 由调用方提供。`credentialExpiry()` 默认 900 秒，`startCredentialDelivery()` 将执行密文换成新的限时交付密文 | 复用加密和指纹能力，分开短期执行材料与成功设置记录 |
| `packages/database/prisma/schema.prisma` 的 `IdentityAccountOperation` | `encryptedCredential` 同时承载待执行密码和成功交付密码。已有 `credentialVersion`、`credentialMaterialExpiresAt`、`credentialReadyAt`、`credentialExpiresAt`、`credentialClaimedAt` | 在原操作记录添加成功值字段，原执行材料继续按期限清理 |
| `PlatformAccountsService.cleanupExpiredCredentials()` | API 启动及每分钟对全类型过期 `encryptedCredential` 清空 | 清理范围只覆盖执行材料，成功值不进入此 TTL |
| `TeachingLearnerAccountsService.credential()`、`TeachingLearnerLifecycleService.credential()`、`PlatformAccountsService.credential()` | 读取后写 `credentialClaimedAt` 并清空密文。当前有效发起人/指定接收人、权限、范围和版本另有检查 | 读取成功值时按 D39 保留当前范围及独立读取功能权，取消消费和期限条件 |
| `TeachingDurableImportsService.credentials()` | 一次生成获选行 XLSX，然后逐行消费密文。`result()` 是无密码 CSV | 保留无密码结果报表，密码 JSON 查看与 XLSX 下载复用同一获权读取逻辑，下载不写改密意图 |
| `import-credential-policy.ts` | 判定必须完成、接收人相同、未领取、未过期、当前普通学员/班级/issuer/subject/version 一致；通过导入恢复关系定位最新操作 | 改成功值可用条件。日常查看按账号当前记录定位，导入关系仅限定原结果所属目标 |
| `TeachingLearnerLifecycleService` | 单人重置已有版本、身份、范围、持久阶段、执行租约、改密与会话撤销。旧批内重置通过 `prepareRecovery()` 复用这些能力 | 单人执行继续复用，批量入口改为直接选择学员 |
| `TeachingImportCredentialRecoveryService` 及其 controller | 只能从原导入批次、原行和 `expired_unclaimed` / `delivery_lost` 模式创建批内重设 | 取消这两类业务候选和新建恢复入口，保留历史记录及已有操作结果查询 |
| `TeachingImportsWorkerService.runOnce()` | 只扫描新版导入创建和具有 `credentialRecoveryRow` 的重置，普通独立批量重置尚无扫描接点 | 第二步将直接批量重置纳入原 worker 扫描和执行 |
| `teaching-learner-create-dialog.tsx`、`teaching-learner-account-dialog.tsx` | 创建/重置成功后仍要求一次领取，领取后本地设为不可领取 | 成功状态直接打开密码区，失败重读，关闭清前端内存，随后可从账号重新打开 |
| `teaching-imports-screen.tsx`、`teaching-import-credential-recovery-panel.tsx`、`teaching-api.ts` | 导入结果叠加恢复候选/任务面板及领取确认，下载入口返回文件而无密码预览 | 导入详情只保留结果、选中账号的查看/下载和原创建异常处理 |
| `teaching-learners-screen.tsx`、学员详情 | 有单人操作，没有名单勾选后的主动批量重置；日常查看需找原操作 | 加查看已保存密码和勾选批量重置入口，保留用户名与班级辨认 |
| `identity-operation-panel.tsx`、`platform-account-create-dialog.tsx`、工作人员账号详情 | 仍显示领取一次、领取截止；后台工作人员创建/重置也使用旧短期密文 | 与老师路径同步改，继续由当前有效平台管理员和原接收人读取 |

盘点为返修开始时的工作树源码。实页审核证据中的运行 API 是旧 `ceab9c…`，Web 为 `033a29df…`。当前文档没有将未部署源码效果写成运行事实。

## 第一步完成重复查看、复制和下载

### 数据与成功接点

建议在 `IdentityAccountOperation` 增加两个可空字段 `savedEncryptedCredential String?`、`passwordSetAt DateTime?`。继续使用原 `targetUserId`、`issuer`、`externalSubject`、`credentialVersion` 和 `requestData.credentialActorUserId ?? actorUserId`。不增加登录校验表或第二套认证逻辑。

`encryptedCredential`、`credentialMaterialExpiresAt`、原加密 AAD 所需的 `credentialExpiresAt` 继续承担短期后台执行材料。新增字段保存已知成功设置的值，AAD 使用带格式版本的固定用途、operationId、userId、issuer、subject、credentialVersion，取消与下载时间的绑定。成功值的可用性由当前授权和账号事实决定。读取先确定同一稳定身份最近确认成功的设置操作，再检查该条是否保存值。即使最近一次成功设置没有留下可读值，也不能退回更旧操作。

| 真实事件 | 写入要求 |
| --- | --- |
| 受理创建/重置 | 只保存候选执行材料及操作意图。已有成功值保持保存，当前存在未完成改密或身份操作时禁止读取 |
| Keycloak 明确确认创建并返回稳定 subject，或明确确认 resetPassword 成功 | 随原成功阶段/回执持久化成功密文及 `passwordSetAt`，同时使此前成功值停止提供。加密前使用本次实际提交的密码，不能向 Keycloak查询明文 |
| 本地账号/班级/会话收尾完成 | 原操作进入 completed，当前权限、稳定身份和版本均满足时开放查看 |
| 设置密码明确失败 | 不把候选密码写入成功值，不覆盖上一次确认成功的保存值 |
| 超时或数据库提交结果未知 | 保持原操作待核验。没有足够证据时不生成成功值，不重新建号，不盲目再发改密 |
| 平台明确确认后续改密、删除或身份/归属失效 | 原成功记录立即不能通过读取校验。新设置成功后清除旧成功密文，保留操作与审计元数据 |

需要改的成功接点为 `TeachingLearnerAccountsService.execute()` 保存创建回执及最终建档、`TeachingLearnerLifecycleService.executePassword()` 的 `password_updated` 与最终完成，以及 `PlatformAccountsService.executeProvision()` / `executeAccountChange()`。成功回执与新字段更新必须服从现有 executionToken、稳定 subject、事务和版本保护。不能仅在最终界面点击时从可能已过期的执行材料重建记录。

现有单人重置受理时就递增 `credentialVersion`，状态操作也会递增，且提前清除旧 `encryptedCredential`。这些版本继续用于并发与操作栅栏，读取成功值的依据改为最近确认成功的密码设置操作。新增成功值避开受理及普通启停时的清除范围，只在确认新设置成功后替换。执行中或结果未知禁读。明确未写入的失败解除原操作阻断后，最近成功设置仍是原操作，启停没有产生新设置事件，恢复正常有效状态后可继续读原保存值。此路径不回退版本，也不要求成功记录的旧执行版本始终等于账号因启停递增后的版本。

读取在原授权锁/事务内先选最近成功设置操作，按该操作 ID、密码设置标记、issuer/subject、当前成员关系与账号状态核对。新记录通过 `passwordSetAt` 标记真实确认成功。旧记录可由原 completed 创建/重置类型、非零设置版本及已有阶段证据识别，人工纳管且版本为 0 的创建不能充作成功设置。按设置操作的单调版本顺序判定先后，版本只用于操作相对顺序，不能将无关启停视为密码变化。锁定读取前后复查最近成功操作及在途状态，防止并发重置返回旧值。最新确认成功操作无密文则返回无可显示记录。

### 接口合同

| 接口 | 改造合同 |
| --- | --- |
| `POST /admin/teaching/learner-operations/:id/credential` | 保留路由，改为重复读取该次已保存成功值。返回账号、班级、密码、`passwordSetAt` 与 `passwordMeaning: platform_last_set`，移除领取截止；每次读取都重新鉴权 |
| `POST /admin/identity/operations/:id/credential` | 工作人员同样改为重复读取；继续要求当前有效管理员及原接收人 |
| 新增 `POST /admin/teaching/learners/:id/password-record`、`POST /admin/identity/accounts/:id/password-record` | 按稳定账号选择当前可读成功操作，供日常管理直接查看，复用上两项的读取实现。请求不传 owner、接收人或任意 subject |
| `POST /admin/teaching/imports/:batchId/credentials` | 保留 operationIds 精确选择和 XLSX 下载。生成文件不消费、不改密，可重复请求；选择失效时返回具体行的无秘密错误 |
| 新增 `POST /admin/teaching/imports/:batchId/password-records` | 与下载使用相同选择与逐项授权，返回受控密码 JSON 供选中结果查看/复制。列表不预取密码 |
| 普通账号/学员详情及操作 DTO | 只返回 `allowedActions.viewPassword`、可读状态/原因、设置时间等必要元数据；普通列表、导入结果报表、审计不含秘密 |

普通学员查看使用 D39 独立键 `teaching.learner.password.read`。服务端每次核对当前空间、班级绑定、目标普通身份和真实功能权限，平台管理员按原管理范围读取。原设置人和来源保留审计，不再作为读取门槛。查看不授予重置，重置权限也不自动取得查看权限。员工继续沿原后台管理和原接收人保护。每次请求核对账号/班级有效性、issuer/subject、当前成员关系、最近成功操作及在途状态，外部身份受保护或无法核验时不返回秘密。

所有秘密响应使用 no-store/no-cache，前端只放当前打开组件的内存，退出、换目标、权限/空间变化时清除，取消或忽略迟到响应。复制失败留在密码区，可手动复制或再试。单人可从当前受控结果生成下载文件，批量沿现有文本单元格 XLSX。文件生成失败只重试读取。解密失败返回明确不可读取状态，修正现有解密异常中要求重新重置的措辞，不自动生成新值。密码字段写“平台最近设置的密码”及设置时间，明确外部自行改密后的有效性无法保证。

### 页面实际路径

- 单建或单重置 completed 后直接加载该次成功值并显示可隐藏密码、复制、可选下载。自动加载失败在原结果区给重试，保留操作结果。
- 学员列表/详情可进入“查看已保存密码”，不要求回忆导入批次。无记录、无权限、原材料已清除和身份变化分别给真实状态。
- 导入详情保留逐行创建结果、原创建失败处理和结果 CSV。选中获权成功行后可查看/复制或下载账号密码。取消恢复面板、已领取/过期倒计时和下载丢失改密入口。
- 工作人员创建/重置成功和详情遵循同一密码展示语义。纳管现有身份没有已知设置值时显示无记录。

### 迁移与存量

使用新增迁移添加可空成功字段。保留已有 schema 历史和 ImportCredentialRecovery 记录。历史 SQL 不改 checksum。

上线转换只针对仍可按旧合同合法解密、completed、未消费、未过期且当前绑定/版本一致的已有记录，由应用以旧 AAD 解密后重新加密写入新字段，幂等判断新字段已存在即跳过。转换与旧清理器的顺序须在隔离库验证，部署时避免旧进程先清掉待转换材料。无法证明设置时刻的历史记录允许时间为空并显示“设置时间未记录”。不得以 updatedAt 臆造设置时间。

旧已领取、过期或已清密文、手工核验绑定且无可靠初始值的记录保持无可显示值。取消期限不改变此事实，也不批量重置来补齐界面。

## 第二步从学员管理主动批量重置

复用 `TeachingLearnerLifecycleService` 的逐人受理、版本核对、普通学员保护、目录操作、租约、阶段和审计，直接以学员 ID 选择目标。候选不要求原导入批次、下载失败、已领取或旧密码过期。

本次已增加 `LearnerPasswordResetBatch` 小表，字段为 `id`、`actorUserId`、`requestHash`、`createdAt`。在原 `IdentityAccountOperation` 加可空 `passwordResetBatchId` 外键及索引，每人仍是一条 `learner_password` 操作。批次只负责冻结选择和重入定位，状态从原逐人操作汇总，不增加第二套执行状态机。旧 ImportCredentialRecovery 表不迁名、不删历史。

| 接口 | 请求与结果 |
| --- | --- |
| 新增 `POST /admin/teaching/learner-password-resets` | `{operationId, confirmPasswordReplacement: true, items: [{userId, expectedIdentityVersion, expectedCredentialVersion}]}`。沿已有上限 500，去重并冻结精确名单，重放同一操作号核对指纹，不重复重置 |
| 新增 `GET /admin/teaching/learner-password-resets/:id` | 分页返回逐人用户名、当前班级、原操作号、成功/明确失败/待核验及获权动作，不含明文。现有账号操作记录带出 batchId 并按需打开原批次结果，提供离开后的查找入口 |
| 原逐人 operation 查询/重试/credential 接口 | 查询原操作，成功值通过第一步读取。明确失败与未开始项可处理，已成功不重发，已发出但结果未知者先核验 |

列表勾选及确认展示用户名、当前班级和人数。默认按现有批内执行能力为每人生成独立随机密码，这是本合同的实施选择。单人保留自定义/随机规则。确认说明实际替换密码和会话撤销影响，执行后原处显示逐人结果，可离开后按原批次重入。

后台为新批次逐人复用原单人重置鉴权及 `prepareAction()`，受理与真正执行时分别重查，不把“已批量确认”当执行授权。旧恢复特有的领取状态候选移除，账号状态保护按正常单人重置合同实现，不沿恢复模式增加新的业务门槛。worker 以新批次关联扫描原重置操作，沿原持久阶段续行。旧已受理操作保留结果查询，避免取消 UI 后丢失在途记录。

首次批量请求允许在受理前拒绝已变化/越权目标并返回准确名单，确认后由逐项状态反馈执行中的变化。查看批次、密码、下载分别检查当前权限与对象范围，失权不返回历史秘密。

## 暂停期间目录协议的构建边界

当前 `20261116014000_learner_directory_protocol/migration.sql` 增加目录阶段字段、attempt/observation 两表及 subject 绑定 trigger；schema 存在对应声明。`KeycloakAccountProvisioner` 增加 contract 核验、marker 查询、检查和禁用创建方法。

2026-11-17 对 `apps/api/src`、测试与数据库源码定向检索，尚无 Accounts/lifecycle/worker 调用这些新方法，也无 attempt/observation 写入。当前创建仍调用 `createUser()`，协议版本默认 0。此结果不能证明新协议已集成或验收。

只读检查当前七个项目隔离容器默认业务库的 `_prisma_migrations`，并单独查询了实际 `r12_runtime` 数据库。`r12-postgres` 的默认库与 `r12_runtime` 均已完成 13000，未登记 14000；`r11-postgres`、`r05-postgres`、`r04-postgres`、`r02-postgres`、`m03-final-postgres`、`m03-api-pg` 也未登记 14000。库存曾见的 `r03-postgres` 查询时已不存在。未检查停止容器、其他数据库或公网，不能声称所有环境均未应用。

API Dockerfile 构建会按当前 schema 生成 Prisma，启动自动执行 `prisma:migrate:deploy`。直接用当前整个工作树重建/启动会把未接线 14000 带入数据库。

主会话已有修改前快照 `.tmp/ui-repair-20261117/before-ui-repair.tar.gz`。实施前再保存可独立还原的目录协议补丁及完整快照，附精确源码/迁移清单与哈希。确认目标隔离库确未应用且调用方未接线后，建议将对应 14000、schema 字段/关系/两模型、provisioner 闲置方法及仅供这些方法使用的类型一并移出活动源码，保存在该补丁中。这个处置由主会话在分工后执行，本次只提出建议。保持一套活动 schema 和匹配 Prisma，避免长期维护另一份构建 schema。必须逐项核对并仅移动已保存的协议片段，不能覆盖同文件其他未提交修改。UI01不接线、不扩展新协议及 attempt/observation 系统。

如后续发现目标库已应用 14000，先核对记录和实际 schema，保留该库及源码快照，以前向、匹配 schema 的方案单独处置。不得删除迁移记录或逆向删除已存在数据来制造未应用状态。当前 UI01 可保持未知创建明确待核验，不以“完善新协议”为重复查看的前置条件。

## 验证出口

| 流程 | 完成证据 |
| --- | --- |
| 单建、单重置、工作人员账号 | 正常成功后直接可看/复制/下载。重开、重复读取和跨旧 TTL 后仍同值，目录改密次数不增加 |
| 导入结果 | 选中行 JSON 查看与 XLSX 内容一致且保持文本单元格。重复下载同值，模拟断流/生成失败只读重试。无密码 CSV 和普通列表无秘密 |
| 保存值一致性 | 候选失败不冒充成功；明确后续设置后旧值不可读；已清历史不伪造。成功回执后重启/收尾失败不依赖过期执行材料丢失已保存值；unknown 保留待核验 |
| 权限与并发 | 同班获权共管老师及管理员允许，缺独立读取功能权、撤权、调班原上下文、班级到期、删号、高权限目标、旧会话与迟到响应定向拒绝。查看与重置分别鉴权，版本变化拒绝旧选择 |
| 批量重置 | 从日常名单选一人/多人，逐人成功/失败/待核验可辨。同操作号重复提交、worker 重启不重复成功项；未知不盲发；下载故障不改密 |
| 迁移与镜像 | 原 userId/issuer/subject/owner及历史审计保留，13000 存量转换边界可证。记录本次定向构建源码哈希、镜像 ID、实际迁移集，API/worker 使用匹配 schema |
| 两主题实页 | 老师、平台管理员在 1100/1600 桌面宽度检查显示/隐藏、复制失败、选择、弹窗、空/错/加载、失权及返回。密码只进受控区，表头和工具栏稳定，取消页面的面板不再占位 |

源码改动后按项目约定更新受影响 Web/API/worker 镜像，在隔离数据库及 Keycloak 验证。现有一次领取测试需改为重复读取行为断言，保留权限、稳定身份、版本和未知副作用的有效断言。初稿未运行构建、迁移、账号创建或密码操作。第一步后续实施与定向验证见上方实施记录，完整功能或视觉验收由主会话汇总。

## 需要用户决定的事项

当前两步流程没有新增必须由用户决定的产品规则。无限时重复查看、下载可选、主动单人/批量重置、保存值语义与原权限边界均已明确。字段名称、接口精简、批次关联和暂停片段的可逆移出由实施按现有项目完成。

本合同选择批量为每人独立随机密码，沿用现有批内执行能力。未决 N03/N05 和发布后安排修改与 UI01 无依赖。

## 2026-11-17 D39 已确认并实施

用户已明确采用当前管理范围。普通学员保存密码由当前绑定老师和平台管理员按获权范围查看，原设置人保留在操作与审计中。此决定覆盖本文历史阶段的原接收人限制及按创建/重置来源鉴权的约定。

- 新增真实独立功能键 `teaching.learner.password.read`，目录、老师预置及可自定义键均位于 `apps/api/src/authorization/permission-catalog.ts`。平台管理员沿既有全功能合同具备该键。既有自定义角色仅保留显式已有权限，未静默补权。角色接口和有效权限沿原实现使用正式目录，无 schema 或新权限系统。
- `apps/api/src/teaching/learner-password-read.ts` 统一普通学员的当前空间/班级绑定、独立功能权限、普通身份、最近成功记录及最终再核验。每日按账号、可见原操作、导入 JSON/XLSX 和平台用户普通学员入口复用该读取实现。创建/重置来源与原设置人不再决定可读人。
- 同班最新成功值来自全局重置时，获权教师仍可从当前账号及同班导入结果读取。原操作和导入明确携带原班级上下文，调出学员不能由旧班读取，也不回退旧值。
- 创建/重置结果、导入明细及历史密码结果元数据以新键给出 `available`、`pending`、`unavailable`、`forbidden`，`viewPassword`/`viewPasswords` 和兼容读取标志同义。缺少新功能权显示局部 `PASSWORD_READ_FORBIDDEN`，不会伪造为无保存记录。只读角色不会因此取得创建、重置、启用或续期动作。
- 员工及高权限目标保留原保护。禁用、班级到期和身份异常继续按已有状态保护拒绝读取，本次用户只确认了管理范围，没有放宽这些状态规则。

D39 首轮独立真实 PostgreSQL/目录 HTTP 替身集成 46/46 通过，日志为 `.tmp/ui01-20261117/integration-d39-first.log`。覆盖同班共管、平台管理员、全局/教学设置来源、仅查看无重置、可重置无查看、旧自定义角色不补权，以及跨班/空间/解绑/非普通目标等拒绝。生产源码类型检查通过。前端 5 套 91 项通过，由主会话合并最终镜像及真实 Keycloak/实页证据。D39 前 57、44 项等结果作为历史阶段证据保留，不代表旧读取策略继续生效。


## 2026-11-17 D39 真实运行与交互补核

已完成 真实隔离 Keycloak 协作验证（本机留档）<!-- ../../../reviews/2026-11-17-ui01-d39-runtime.md -->，17 项通过：同班当前老师和管理员跨设置来源可读；解绑后原 token 立即拒绝；跨班/高权限目标拒绝；管理员全局重置后的保存值可登录同一学员 ID。未操作公网或真实云。

复制按钮改为“复制账号信息”，保留用户名、班级代码和密码的原内容；成功提示同步。已增加同一学员旧读取未返回→重置成功→重开新值→旧响应到达的定向前端用例，旧请求取消且旧值不再出现。容器定向 35 项通过。API/worker 仍使用 D39 镜像；新 Web 构建通过，最后实际文案/截图与 UI03/UI05 统一镜像收口，不提前写完整视觉验收。


## 当前收口与下一步

第一步最终真实协作/单人读取/复制及两主题实页已通过，报告见UI01汇总（本机留档）<!-- ../../../reviews/2026-11-17-ui01-password-management-repair.md -->，跨会话有限补核已完成。未提交、未部署公网，用户视觉验收不由技术验证替代。

第二步开始前已发现旧契约与调用方仍有缺口：名单只返回identityVersion，没有credentialVersion；原操作记录没有批次重入字段；worker只扫描旧导入恢复关联。应按单人重置语义补最小批次关联及调用方，不把旧领取/恢复筛选、额外权限要求或结果未知处理原样换名。精确盘点见 [主动批量重置接线盘点](ui01-bulk-reset-readiness.md)，该部分尚未实施。


## 2026-11-17 第二步实施与验证

主动批量重置已接通原学员名单、短确认、逐人结果及账号操作记录重入。实际接口为 `POST /admin/teaching/learner-password-resets`（202）、`GET /:id`、选中 `POST /:id/password-records` 和 `POST /:id/password-records.xlsx`；读取与重置分权，部分失权响应 `hasUnavailableItems`，统计只含可见对象。`accepted:false` 仅用于可证明整批回滚的失败；未知响应查询原ID，查不到也不直接称没有执行。

旧批次保留成功事实，但随后再次重置后不提供被替换的旧值：JSON及XLSX同样拒绝。界面说明当前不可读并提供已有学员详情入口核对最近保存值；缺读取权限直接说明，不新增版本/领取/恢复流程。名单改变或版本冲突不静默缩小选择后执行，老师须重新核对。

迁移为 `20261117020000_learner_password_reset_batch`，已经在专用空库和原隔离runtime应用。独立PG/目录HTTP故障19、既有密码流程60、Web最终90项分别通过（不将重叠计为总和）；真实Keycloak混合来源2学员、重复受理/读取下载、新值登录、两主题UI两批与旧会话失效已通过。最终Web提示、关闭刷新及原因换行已在统一镜像完成实页补核，详见第二步汇总（本机留档）<!-- ../../../reviews/2026-11-17-ui01-bulk-reset-repair.md -->。未提交、未部署公网、无真实云，500人只做受控布局检查，不声称规模运行通过。
