# R1.1 真实导入预检 API 实施记录

2026-11-16。任务为 R1.1 单班只读预检。源码位于正式开发 worktree，分支 `codex/unified-workbench-p0-p2`。本次代码未提交，未部署公网。

## 接口与实现

入口为 `POST /admin/teaching/classes/:classId/imports/preview`，只接受 `filename`、`contentBase64`。响应严格采用 R1.1 规格的 `templateVersion`、`class`、`summary`、`rows`。正常返回 HTTP 200，响应 `Cache-Control: no-store`、`Pragma: no-cache`。

- `apps/api/src/teaching/learner-import-parser.ts` 使用 yauzl、saxes 与 csv-parse。真实读取 ZIP、命名 worksheet 的关系与坐标、共享/内联/直接字符串，保留用户名前导零和密码原始空白。CSV 通过解析器保留引号及跨行字段语义，逐行结果使用物理起始行号。
- 文件限制为 1 MiB，解压总量 16 MiB、单条目 8 MiB、128 条目，跨全部 XML 共 10 万节点、32 层深度，最多 500 条非空数据。拒绝重复/越界路径、重复坐标、DTD、公式、宏、外链、嵌入对象、未知/旧列以及有值的非文本单元格。格式化空行忽略。
- `teaching-import-preview.service.ts` 复用 `TeachingClassService.manageable`、`PlatformAccessService.teaching` 与 `normalizeLearnerUsername`。解析前、结果查询前和返回前核对固定空间、当前身份、班级管理范围、创建学员能力和有效期，复核班级生命周期版本。只查询目标班级的现存别名与原未决开通，不扫描全平台账号。
- 同文件规范化重名、同班现存别名、旧未确认关系中的可识别别名、未完成 `IdentityAccountOperation`、旧 `ImportRow` pending 以及 failed 且仍有未完成 `IdentityProvisioning` 均返回逐行冲突。已关闭别名可供新身份创建，不把旧身份隐式接管或调班。不同班的同名不冲突。
- `teaching-import-preview.controller.ts` 使用既有 AdminAuthGuard。路由沿现有 `internallyAuthorizedRoute` 的 teaching 前缀，在服务内部完成对象授权。`app.module.ts` 注册 controller/service。

原文件与密码仅在当前请求内存中使用。接口不持久保存批次、密码、凭据或身份，不输出密码、密文、技术用户名、subject 和其他班身份。旧同步执行实现与数据库 schema 本批未变更。

## 密码规则

`KeycloakAccountProvisioner.passwordPolicy()` 使用专用 provisioner 的服务凭据只读 `GET /admin/realms/:realm`。隔离环境补充了 `realm-management/view-realm` 权限，实际策略读取 HTTP 200。已有独立建号流程继续保持 `requiredActions: []`、密码 `temporary: false`。

可验证规则为 `length`、`maxLength`、`digits`、`lowerCase`、`upperCase`、`specialChars` 的显式整数配置。已对照 Keycloak 26.8.2 对应 PasswordPolicyProvider 源码，以 Java UTF-16 码元计数，数字按 Nd，特殊字符按非 Letter 且非 Nd。补充平面字符及 Nl/No 有定向测试。另复用现有密码上限 256 位与禁止 NUL 规则，不 trim、不截断、不替换用户密码。

空 realm 策略有效，不增加虚构的最短密码要求。无法读取返回 `PASSWORD_POLICY_UNAVAILABLE`。regex、自定义插件、历史、notUsername、用户属性或其他不能证明的规则返回 `PASSWORD_POLICY_UNSUPPORTED`，均 HTTP 503。`hashAlgorithm`、`hashIterations` 属于存储配置，当前白名单尚未覆盖，因此也保守返回全局不可完成预检，不将其误报为某一行密码不合格。随机密码行只标示后续生成来源，R1.2 仍须根据执行时策略产生并提交实际凭据，当前预检不声称已经建号或完成交付。

Keycloak 源码核对地址为 `https://github.com/keycloak/keycloak/tree/26.8.2/server-spi-private/src/main/java/org/keycloak/policy`。通用规则的最终执行结果仍以身份服务当前版本、Unicode 数据和策略为准。

## 错误合同

行内问题代码为 `USERNAME_INVALID`、`DUPLICATE_USERNAME`、`EXISTING_USERNAME`、`PENDING_OPERATION`、`PASSWORD_POLICY`，每项具有可直接展示的中文 `message`。当前既有对象均冲突，未产生 skip 行，`summary.skip` 为 0。

文件错误为 HTTP 400，返回 `{code,message}`。代码包括 `FILE_INVALID`、`FILE_TOO_LARGE`、`FILE_TYPE`、`FILE_ENCODING`、`CSV_INVALID`、`TEMPLATE_COLUMNS`、`ROW_LIMIT`、`XLSX_INVALID`、`XLSX_UNSAFE`、`XLSX_LIMIT`、`XLSX_FORMULA`、`XLSX_EXTERNAL`、`XLSX_SHEET`、`XLSX_COORDINATE`、`XLSX_CELL`。班级变化/过期返回 HTTP 409 的 `CLASS_CHANGED`/`CLASS_EXPIRED`。权限与范围错误沿现有 HTTP 401/403/404 合同。

## 验证证据

依赖 manifest 与 `pnpm-lock.yaml` 同步。新增 API 直接依赖为 yauzl 3.4.0、saxes 6 与 csv-parse 6，开发类型为 @types/yauzl。容器按 frozen lockfile 安装成功。

在 `unified-workbench-p0-p2-api:r11-deps-20261116` 内只读挂载本批 API 源码、测试与真实模板，使用 `r11-validation-20261116` 的隔离 PostgreSQL，未绕开数据库生命周期/固定空间触发器。

- 当前源码容器 build 成功，记录 `.tmp/r11-20261116/api-source-build.log`。真实 artifact-tool 导出的三行 fixture 在容器内精确解析，前导零、中文、空 B 列和密码两侧空白均通过，记录 `.tmp/r11-20261116/api-real-template.log`。
- 5 个定向 suite 共 60 项通过，记录 `.tmp/r11-20261116/api-targeted-tests.log`。包括 `learner-import-parser.spec.ts`、`r11-import-preview-postgres.e2e-spec.ts`、`keycloak-account-provisioner.spec.ts`、`learner-identity.spec.ts`、`identity-import-policy.spec.ts`。
- 解析覆盖真实交付模板、中文、前导零、真实空列、密码前后空格、CSV CRLF/引号换行/真实行号、命名工作表位于第二页、关系命名空间别名、共享富文本、旧列、未知列、数字单元格、重复/越界坐标、公式、宏、外链、DTD、重复 ZIP 路径、实际解压上限、条目/节点/人数上限和异常编码。
- PostgreSQL HTTP 覆盖独立创建权限、跨班/跨空间/学员越权、会话失效、班级过期、返回前撤权/退出空间/有效期变化、同班停用与高权限旧关系、不同班同名、旧 pending/unknown 操作、关闭别名、结果无敏感值和不创建持久操作。

首次测试暴露测试 ZIP helper 缺少规范解压长度字段以及测试数据试图修改不可变空间关系，现已采用真实 deflate/CRC ZIP fixture 和符合数据库约束的测试对象。测试中的目录读回与撤权故障使用受控替身，真实 Keycloak 规则只读联调由本批总验证记录补充，不把这些结果写成真实建号通过。

## 独立审核返修

2026-11-16 独立审阅发现 P2。原解析未处理 OOXML ST_Xstring 的 `_xHHHH_` 编码，导致 Excel 中显示的字面 `_x0041_` 在用户名或密码内被错误保留为 `_x005F_x0041_`。

已在每个 `<t>` 文本节点和直接字符串 `t=str` 的值上统一单次解码，再拼接富文本。共享字符串表中的结果直接复用，不二次解码。`_x005F_x0000_` 保持字面 `_x0000_`，真实 `_x0000_` 解码后由既有密码 NUL 校验拒绝。UTF-16 代理项序列恢复真实字符，CSV 原文保持自身语义。

新增 6 项覆盖共享、内联、直接字符串、富文本逐节点、字面转义、CR、NUL、代理项和 CSV。返修后容器同 5 个定向 suite 共 66 项通过，证据为 `.tmp/r11-20261116/api-xstring-tests.log`，覆盖此前 60 项。最终镜像构建由本批主代理统一完成。

### UTF-16 孤立代理项保真返修

2026-11-16 主代理随后用受控内存探针确认，OOXML 解码出的孤立代理项原先可通过预检，却在 UTF-8 凭据加密往返时变为替换字符。当前已从 `identity-credential.ts` 提取纯 `identityPasswordInputIssue`，将原 256 位/NUL 限制与孤立代理项拒绝放在同一入口，供导入密码预检与正式 `identityPassword` 使用。纯校验不读取加密密钥。

Unicode 模式匹配孤立 UTF-16 代理项，有效配对 emoji 继续原样使用。单次解码后的字面 `_xD800_` 也保留为普通文本。新增孤立高/低/间隔代理项、有效 emoji、字面 OOXML 转义、无密钥预检及真实加密解密往返测试。

容器内扩大到凭据与现有账号行为的 9 个定向 suite，共 141 项全部通过，记录 `.tmp/r11-20261116/api-surrogate-tests.log`。包括此前导入测试，以及 `identity-credential.spec.ts`、`platform-accounts-postgres.e2e-spec.ts`、`learner-identity-postgres.e2e-spec.ts`、`r04-learner-lifecycle-postgres.e2e-spec.ts`。这是隔离 PostgreSQL 与受控目录替身证据，未创建真实身份或真实云资源。

## 剩余与下一步

本记录对应 API 技术验证，不代表两主题页面、用户视觉或生产验收。R1.2 继续实施持久确认、幂等执行、原操作恢复及受控凭据交付，并同步退役旧同步执行入口。公网部署、真实云资源与生产数据变更不在本批范围。
