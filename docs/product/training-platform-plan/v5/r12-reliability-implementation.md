# R1.2 持久导入可靠性验证记录

2026-11-16。本记录负责独立行为审查与 `apps/api/test/r12-*` 集成、故障测试。正式 API、迁移与 worker 由后端子项维护，根进度由主会话维护。当前未提交、未部署，未连接公网或真实云。

## 首轮实现风险

已核对 R1.2 规格、实际 AGENTS、总计划、决定表、进度，以及 R0.3 单建、R0.4 生命周期和 R1.1 预检代码。下列风险已交后端与主会话，待精确执行合同落盘后按行为复验。

| 风险 | 当前代码事实 | 验收行为 |
| --- | --- | --- |
| 凭据在排队期间过期 | 单建接受时设置 `credentialExpiresAt`，目录写入前已过期时旧路径转失败 | 未进行目录写入的原行可显式重新生成后继续，稳定 userId 与历史尝试保留 |
| 并行 worker 与单建重试竞争 | 单建复用 `executionToken` 与 `leaseExpiresAt`，旧入口可以请求原子操作 | 一个持久操作同时只有一个目录写入执行权，旧入口遵循批次停止和授权 |
| 在途目录回执迟到 | `checkpoint` 需要当前 executionToken，租约过期后旧执行者可能收到成功回执 | 不能把过期执行者变成平台绑定者，也不能丢失原 subject 导致重复 POST |
| 创建未知与已知拒绝混淆 | 目录 POST 503、201 缺少 Location、传输超时不能证明未创建 | 未知结果禁止自动重发，409 与按名称查询不能成为身份接管依据 |
| 未入班子操作失去删班保护 | 当前 `remove` 只对 `activeLearnerIds` 检查未决身份操作 | 尚无 Enrollment 的已受理导入仍阻止删除或提供原操作恢复入口 |
| 本批新增使班级版本递增 | 单建完成会递增 `lifecycleVersion` | 后续行继续执行，真正到期、撤权、停用、换空间须限制新写入 |
| 原凭据在升权后仍可领取 | 旧单建凭据主要检查账号有效、版本、当前班级 | 领取时检查当前普通学员身份与目录保护状态，已升权/调班/禁用均拒绝 |
| 恢复人覆盖原创建人 | R0.4 已有独立恢复接收人事实，单建使用 actorUserId | 保留原 actor，恢复 actor 与新凭据接收人另记，管理员不能领取他人旧秘密 |
| 批量领取提交后响应丢失 | 密码一次消费与 HTTP 传输无法同时提交 | 合同明确原子消费结果、已领取状态与授权重设路径，不盲重领或假报整体未消费 |
| 旧批次被新 worker 接管 | 旧 ImportBatch 身份版本 0/1，旧 IdentityProvisioning 保存未决事实 | 新 worker 只消费版本 2，原 userId/issuer/subject/资源归属与历史记录保持 |

## 测试与证据边界

测试将使用隔离 PostgreSQL 的真实持久状态与事务，以及真实 `KeycloakAccountProvisioner` 到本地可控 HTTP 目录替身的网络请求。目录替身只能证明请求数量、路径、密码保真及故障分类，不能代替真实 Keycloak 行为。

主会话另负责本地真实 Keycloak、实际 worker 进程中断及容器验证。测试清理限定本测试的随机前缀和由该前缀批次产生的目标身份，不删除其他会话数据。普通结果与审计中不写测试密码。

## 2026-11-16 首轮行为验证完成

精确接口与状态遵循同目录 `r12-api-implementation.md`。新增两个测试文件，累计 38 个唯一用例，当前容器运行 38/38 通过，未跳过用例。日志为工作目录 `.tmp/r12-20261116/reliability-tests.log`。

| 文件 | 唯一用例数 | 已验证行为 |
| --- | --- | --- |
| `apps/api/test/r12-directory-create-http.e2e-spec.ts` | 8 | 真 provisioner 经 HTTP 提交精确 Unicode/公式开头密码，requiredActions 为空且密码非 temporary；400/409、401/403/503、201 缺少 subject、服务器接收完整 body 后断开响应均不在客户端重发或按名查询；错误不携带目录秘密 |
| `apps/api/test/r12-durable-import-postgres.e2e-spec.ts` | 30 | 相同确认并发幂等、不同内容拒绝、接受先于目录写入；本批自增班版本不误停；独立 worker 实例并发同 row 仅一次创建；撤权/停用/到期/空间成员失效后保留原操作；未 Enrollment 子操作阻止删班；503/断响应/无 subject 未知不重发；真实 PostgreSQL 延迟提交失败后凭原 subject 恢复；停止只影响尚未开始项；DB 替换执行 token 后旧 HTTP 回执保留而旧执行者不绑定；已知策略拒绝和排队凭据过期在原 row/userId 恢复；恢复 actor/接收人与原 actor 分离；共管老师看进度但不能领取别人旧凭据；升权/停用/版本变化/过期/目录受保护/真实调班使批量领取整体拒绝；XLSX 文本密码原值及一次消费；普通 CSV/审计无秘密且防公式注入；旧版本 0/1 及 IdentityProvisioning 原事实保留；原 subject 核验拒绝不匹配/受保护身份；60 行服务端分页汇总与全部执行；目录完成后撤权以原 subject 由管理员恢复 |

执行使用 `unified-workbench-p0-p2-api:r12-20261116` 容器，挂载本次 `apps/api/src` 与 `apps/api/test` 为只读，连接主会话建立的独立 `r12-postgres`，环境从 `.tmp/r12-20261116/api-tests.env` 注入。Docker 地址池已满，复用既有内部网络 `r11-validation-20261116`，数据库仍为新 R12 实例。未连接 R11 数据库。

首次行为运行发现原 `learner-operations/:id/reconcile` 错误阻止所有带 `importBatchId` 的未知子操作，已交后端修复并通过原 subject 核验用例复验。原子操作 retry 继续拒绝从旧入口绕过批次，断言保留。测试 fixture 同时修正为遵守现有数据库不变量，固定教学空间不可直接改写，调班走正式 `transferLearner`，不关闭保护触发器。

测试中的迟到执行使用真实持久 token 替换与延迟 HTTP 回执，能够验证 fencing 和身份保留，但未模拟操作系统进程 kill。批量领取响应丢失以调用后舍弃返回文件并再次领取验证已消费状态，未模拟真实浏览器传输断连。本地真实 Keycloak、实际 worker SIGKILL/restart、500 行实际入口、HTTP 缓存头和两主题页面仍由主会话补证，本记录不将 HTTP 目录替身写成真实 Keycloak 通过。当前源码未提交、未部署公网。

## 2026-11-16 确认受理竞态复现与修复

主会话提出同 operationId 的两个确认请求可能跨过不同异步检查。新增第 31 个 PostgreSQL 用例，将 A 请求的首次密码规则 HTTP 响应悬挂，使 B 同 ID 请求遇到真实 HTTP 503。B 回执明确 `accepted:false`，随后释放 A，A 仍把原名单提交为已受理批次，证明不能凭一次数据库未找到批次判定整个 operationId 未受理。

该定向用例曾在容器稳定失败，日志 `.tmp/r12-20261116/admission-race.log`。后端已实现持久 validating/accepted/rejected 登记和验证租约，具体字段与状态以更新后的 API 实施合同为准。并发进行中的原 ID 返回登记事实，验证超时用原 ID/原文件复领租约，只有持久拒绝才返回 `accepted:false`。停止验证会废弃原 token。新增三例分别验证过期租约的旧执行者、永久拒绝和验证中停止，当前均已通过。

## 2026-11-16 首次独立验证收口

第二迁移 `20261116011000_teaching_import_admission` 已由主会话应用，本次更新后的 `unified-workbench-p0-p2-api:r12-20261116` 镜像已包含新 Prisma client。容器挂载当前源码和测试为只读，在同一独立 R12 测试数据库运行全部两个文件，**52/52 通过，2 个 suite，通过耗时 37.046 秒**。未跳过用例。日志 `.tmp/r12-20261116/reliability-tests-final.log`。此前 38/38 属于确认竞态修复前的历史验证。

目录 HTTP 文件仍为 8 例，PostgreSQL 集成文件现为 44 例。除首轮 30 例外新增下列 14 例。

- 4 例持久确认登记与租约。重试不能把仍可能受理的原 ID 宣称为未受理，旧 validator 不能提交第二份子操作，持久拒绝不可迟到接受，验证中停止不产生子操作。
- 1 个完整真实 Nest HTTP 流程。身份 guard 后确认返回 202 且目录未执行，越权用户不能看到名单，详情/CSV/XLSX 均 no-store，普通结果无密码，XLSX 一次消费后再领返回 409。
- 4 例旧未知批次人工核验。原稳定 ID/issuer/subject 及班级关系保留且不目录 POST/PUT/DELETE，v0 缺稳定事实明确阻塞，受保护目录身份不产生本地操作，管理员/空间/原 subject/issuer/快照限制生效。
- 5 例实际随机密码策略。短上限 8～12 位、四类字符数量刚好占满 12 位、高特殊字符数量的可满足规则均生成不同且合规的密码并真实提交到目录 HTTP。最小长度大于最大长度、字符数量总和超过上限的规则明确拒绝，目录未写入且没有子操作。

测试源码 SHA-256 如下，未提交源码快照与日志配套。

| 文件 | SHA-256 |
| --- | --- |
| `apps/api/test/r12-directory-create-http.e2e-spec.ts` | `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584` |
| `apps/api/test/r12-durable-import-postgres.e2e-spec.ts` | `cd729b9ffcafff341241cee1b2049c3e6b5659e614893958b4395bebb6f42a4b` |

独立验证子项已交主会话汇总审核。真实 Keycloak、实际 worker SIGKILL/restart、500 行真实入口、两主题视觉及跨会话审核仍以主会话的补证为准。本子项没有公网、真实云创建、提交或部署操作。

## 2026-11-16 批量优化、预检与恢复联动复验

主会话继续实际 500 行流程后，后端优化批量受理并补充恢复元数据。已对更新后的源码补充 9 个行为用例并复验全部两个文件，**61/61 通过，2 个 suite，耗时 39.571 秒**，未跳过用例。当前计数为 PostgreSQL 与 HTTP 集成 53 例、目录 HTTP 8 例，52/52 为上一轮历史结果。日志 `.tmp/r12-20261116/reliability-tests-bulk-preview-final.log`，此前 59/59 中间结果保留于 `.tmp/r12-20261116/reliability-tests-bulk-preview.log`。

- 真实 PostgreSQL 延迟约束使批量受理提交失败，全部新 row、childop、逐行意图审计与 accepted 状态回滚，保留持久 rejected 登记。确认期间没有目录写入。
- 在预检返回后、最终受理前插入同班同名的未决子操作，统一批量查重拒绝受理，不留下第二份子操作或行。
- 新版行的兼容 `ImportRow.status` 保持 pending，预检仍按真实 childop 状态判断。superseded 未创建、已知失败无 subject 均可新建，同一名单以新批次 ID 实际受理并创建成功。identity_unconfirmed 继续返回 `PENDING_OPERATION`。旧身份版本 0/1 未知行继续占名。
- 旧 known-failed 行释放别名后，新批次已受理或已完成同名账号时，旧行 renew 均拒绝，旧操作的版本、加密字段和状态完全保持，目录请求不增加。queued 原行明确 renew 时会排除自身占名，仍用原 targetUserId 设置新凭据。
- 在既有确认和恢复用例中补充发起人、当前凭据接收人及安全 `confirmationRequest` 的字段断言。恢复接收人变更不会覆盖发起人，恢复元数据只有原版本、文件名与行选择，没有文件内容或密码。

此轮仍使用隔离测试数据库与真实目录 HTTP 替身，当前 src/test 只读挂载进 R12 镜像。新 `confirmationRequest` schema 由主会话迁移并生成客户端。未对“仅当前页接收人 profile 查询”增加 spy 断言，该优化的功能结果由元数据与分页行为验证。

最新测试源码 SHA-256 为下表所列，上轮集成文件散列保留作历史快照。

| 文件 | SHA-256 |
| --- | --- |
| `apps/api/test/r12-directory-create-http.e2e-spec.ts` | `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584` |
| `apps/api/test/r12-durable-import-postgres.e2e-spec.ts` | `6156767058931589a2e3aad4e4ecb3effafd19745ed9e665ab60073e94689fd3` |

本子项已交主会话继续汇总与互审，未提交、未部署，未访问真实云。

## 2026-11-16 批内凭据恢复补充验证

会话审核要求补齐原批次内持久过期凭据恢复，精确新合同见 `r12-credential-recovery-contract.md`。61/61 为此补充之前的历史结果。后端已完成对应修复，本轮最终结果见下文。

已新增并运行三个通过的用例，验证离班后原教师只看到 out_of_class/“已离开本班”，管理员保留实际禁用或到期状态，写入与凭据仍拒绝，以及 XLSX 构造失败时全部选中凭据保持零消费。

另三个定向用例已稳定复现原问题并交后端修复。目录查询或文件生成期间领取窗口过期后，原领取路径仍消费并返回文件。初始材料准备后第 55 秒完成、配置领取窗口 60 秒的创建，只剩原准备时起算的 5 秒。日志分别为 `.tmp/r12-20261116/reliability-claim-boundaries.log` 和 `.tmp/r12-20261116/reliability-delivery-ttl.log`。测试仅替换 Date 时钟推进，HTTP 目录与 PostgreSQL 事务仍真实执行，未通过实际等待制造长时间阻塞。

新合同的执行材料上限、完成起算且不因刷新续期、最终领取时间与版本重检、批内恢复幂等/租约/未知以及独立重设权限和接收人保护已按以下用例复验。平台无法完整观察目录外部改密这一事实保持明确，测试只验证返回 `not_observable` 和明确覆盖确认，不以平台 credentialVersion 推断所有目录密码没有变更。

## 2026-11-16 持久凭据恢复独立复验完成

主会话已对独立测试数据库应用 `20261116013000_import_credential_recovery`，并生成更新后的 R12 API 镜像。当前源码和测试只读挂载进容器，两个文件完整运行 **89/89 通过，2 个 suite，耗时 63.198 秒**，未跳过用例。当前唯一计数为 PostgreSQL/HTTP 事务与故障集成 81 例、目录 HTTP 8 例。日志 `.tmp/r12-20261116/reliability-tests-recovery.log`。

本轮在原 61 例上新增 28 例，并在原“同批新增成员”用例增加两行凭据均可领取的断言。

- 6 例交付与历史范围边界。原教师对离班后的停用或到期只读到离班事实，管理员仍可看实际状态。XLSX 构造抛错保持零消费。单行目录查询或实际 workbook 构造期间推进 Date 超过窗口，最终领取拒绝并给安全 row ID，全部消费回滚。初始创建在准备后第 55 秒完成时，完整 60 秒领取窗口从完成起算，刷新不会续期。
- 9 例批内恢复、选择与权限。重复确认和独立 worker 实例并行只接受一份任务，每个目标只 PUT 一次。preparing 不更平台密码版本或账号访问状态，旧创建行保持 completed，原 userId/issuer/subject/空间不变。默认过期与领取丢失模式独立，平台已知改密不可默认覆盖，外部变更状态明确不可完整观察，缺少覆盖确认时不建任务。reset-only 可恢复和交付但不能创建，create-only 不能恢复。新秘密只给新接收人。确认后升权、停用或真实调班使整份选择拒绝。
- 3 例部分失败与执行恢复。目录 400、接收 PUT 后断开响应和成功行分别保留失败、未知和成功，成功子集可领取，重试和新 worker 不重 PUT。已知策略拒绝可经新任务恢复而保留旧尝试，未知仍只原操作核验。password_updated 后撤销会话失败只补 logout。DB 替换执行 token 后迟到 PUT 回执保留，旧执行者不能完成，新 worker 不重 PUT。
- 8 例材料、停止及直接入口保护。独立 material deadline 过期时不发目录创建。晚到创建事实仍纳管，但过期秘密不复活。未开始恢复材料必须明确再生，原任务/target/subject 保持，管理员再生的新秘密只给管理员且不覆盖原 actor。preparing 原账号仍可用，原发起人撤权后管理员可安全停止并重新接受同目标任务。unknown 和 inflight 不能假取消。batch 和旧单行领取入口都重新检查 reset 权限与最新交付操作，不能用旧 create ID 绕过准备中的恢复计划。
- 2 例重设 TTL 与 HTTP 正常入口。真正完成重设后才开启完整领取窗口，材料期限仍有限且刷新不续期。真实 Nest HTTP 恢复接口先返回 202 持久任务，随后才 PUT，候选、列表和详情均 no-store，普通响应不含新密码。

HTTP 目录替身已扩展为真实 PUT/reset-password、logout、按 subject 的 400/503/断响应/延迟回执与撤销会话故障。测试 Date 推进和 token 替换是故障注入，不能代替操作系统 SIGKILL 或真实 Keycloak 的密码登录证明。真实本地 Keycloak、实际 worker 中断与两主题页面仍由主会话单独补证，本记录不将替身结果写成真实目录验收。

最新源码散列如下，前述散列与日志保留为历史。

| 文件 | SHA-256 |
| --- | --- |
| `apps/api/test/r12-directory-create-http.e2e-spec.ts` | `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584` |
| `apps/api/test/r12-durable-import-postgres.e2e-spec.ts` | `1fd7a353df4a9aea4f2bdbd3ed9263ad8d841627c19b2d8af9e2e8daff962df6` |

独立验证结果已交主会话汇总与互审。未修改生产文件、根进度或其他代理负责的工作，未提交、未公网部署、未访问真实云。

## 2026-11-16 最终接收人目录状态复核

后端在 batch 与原单行领取路径的最终消费前补充当前接收人的目录启用/账号关联检查，防止慢查询和文件生成期间接收人已被外部停用仍获秘密。新增一例在真实 target GET 期间将原教师目录 `enabled` 改为 false，领取整体拒绝，原密文和未消费状态均保持。

本次完整重跑 **90/90 通过，2 个 suite，耗时 61.525 秒**，未跳过用例。当前唯一计数为 PostgreSQL/HTTP 集成 82 例、目录 HTTP 8 例，89/89 为本次最终补证之前的历史结果。日志 `.tmp/r12-20261116/reliability-tests-recovery-final.log`。仍为 R12 镜像内本次 src/test 只读挂载和隔离测试数据库，真实本地 Keycloak/实际进程中断证据由主会话独立汇总。

最终集成测试源码 SHA-256 为 `32c7770a738e3a5a5aa113437560f44cc1a58d7d3cc7057f75bb0b0fc8848e17`，目录 HTTP 文件仍为 `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584`。当前源码未提交、未部署公网，独立验证子项已交主会话汇总。

## 2026-11-16 冻结源码完整复验

后端完成原来源 issuer/subject 核验、安全 row ID 错误、活跃 PUT 租约状态、创建控制与重设权限分离、领取终检顺序，以及 prepared-intent 执行材料恢复后，按主会话要求对当前完整源码再验证一次。新增四例，并扩展既有 reset-only 用例。

- 领取审计使用真实事务 INSERT。写入完成后仅推进 Date 至领取截止之后，验证文件不返回、领取消费与刚写入审计全部回滚，原密文保留。
- 改密已完成 R0.4 准备并进入 intent 后，使独立 material deadline 过期。worker 不 PUT、不 logout，也不把它伪装为未知或取消。明确再生成后沿原 operationId、userId、issuer、subject、credentialVersion 恢复，实际只 PUT 一次，原创建结果仍 completed。
- 在真实 target 目录读取期间推进 Date 跨过 prepared reset 材料截止，验证保持 pending/intent 和明确的材料过期错误，没有 PUT 或 logout。
- 在真实创建密码策略读取期间跨过材料截止，验证没有 POST、没有本地账号，也没有误报未知创建。
- 仅 reset 权限仍可读取、恢复和领取，但直接停止原创建批次会被服务端拒绝。它可以停止尚未开始的独立 recovery，并再次接受同目标恢复任务。行 retry/renew 和原 batch.stop 的能力回执也不暗含创建控制权。

完整结果为 **94/94 通过，2 个 suite，耗时 67.148 秒**，未跳过用例。当前唯一计数为 PostgreSQL/HTTP 集成 86 例、目录 HTTP 8 例。日志 `.tmp/r12-20261116/reliability-tests-frozen-source.log`，90/90 保留为此前历史结果。测试使用更新后的 R12 镜像、本次 src/test 只读挂载和独立 R12 测试数据库，与主会话的真实 Keycloak/worker 中断验证使用不同业务数据库。

当前集成测试源码 SHA-256 为 `d60ee74a527614232d13dc7b5adbeeb3f9d0b3a0e07ed47e8502086156989950`，目录 HTTP 文件仍为 `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584`。本子项没有新增生产改动、提交或公网部署，验证结果已交主会话汇总。

## 2026-11-16 无关成员新增与在途重设交错复验

主会话在真实本地 500 行恢复中发现，另行正常新增同班学员导致班级 revision 递增，可能使一条已经 password_updated 的恢复误停。后端最终在共享R0.4 assertCurrent中移除与当前目标无关的全班 revision 等值比较，单人生命周期与批内重设采用同一真实目标核验；继续核验当前账号、普通身份、Enrollment/alias、账号/凭据版本、空间与执行者权限。启用及批内重设仍按各自合同检查真实班级期限和停用原因。

新增正向用例全部通过正常服务入口和真实 HTTP 目录交错。先完成第一名目标的恢复并保留可领秘密，再把另一名非目标新学员的真实创建推进至目录 getUser 等待。第二名目标进入 PUT 等待后，先释放新学员 getUser，使其正式平台入班事务排入 PostgreSQL 授权锁队列，再释放 PUT，让入班提交发生在原重设最终完成事务之前。通过 pg_locks 实际确认排队顺序，没有伪造 classVersion 或插入模拟 Enrollment。原重设自动完成，目标 userId/issuer/subject、Enrollment/alias、账号版本及凭据版本保持，第一名已完成秘密不变，两名仍可一并领取。

既有 password_updated 重试用例也扩展为重试前正常单建一名新学员。班级 revision 已递增时，原操作安全完成会话撤销，PUT 总数仍为一次。新增两个反向用例让真实到期或执行人撤权 SQL 排在 PUT 之后、最终完成之前，验证它们仍阻止完成和 logout，不因本次修复被放行。原有真实调班、升权和范围变化拒绝断言继续保留。

4 个定向流程通过，日志 `.tmp/r12-20261116/reliability-class-membership-interleaving.log`。随后当前完整源码两个文件 **97/97 通过，2 个 suite，耗时 71.079 秒**，未跳过用例。当前唯一计数为 PostgreSQL/HTTP 集成 89 例、目录 HTTP 8 例，94/94 为此前历史结果。完整日志 `.tmp/r12-20261116/reliability-tests-class-membership-final.log`。

当前集成测试源码 SHA-256 为 `74346f7a3ea3d6ab1885f9f0eaacb33144267c04bfaeb5b0cb2a51f120237212`，目录 HTTP 文件仍为 `3cf4f2bf85b57476a02e3bf901b858c01fbbebb63226683264175f2e5cd80584`。只使用 api-tests.env 指向的隔离数据库和 HTTP 目录替身，没有写入主会话 runtime 数据库、真实 Keycloak 或真实云。结果已交主会话汇总，未提交、未部署公网。
