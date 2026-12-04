# UI01 第一步独立验证

更新日期为 2026-11-17。本记录覆盖直接查看、复制所用受控响应及可选重复下载。主动批量重置属于下一切片。

用户 D39 已确认普通学员密码读取改为当前班级范围及独立 `teaching.learner.password.read` 权限，不再要求原设置人。下面 D39 之前的 recipient、create/reset 读取权限及全局来源限制均为历史验证，已由新决定覆盖。**当前 D39 集成 46/46 项通过**，日志为 `.tmp/ui01-20261117/integration-d39-first.log`，耗时 41.684 秒。

## D39 当前验证结果

- 同班绑定老师和平台管理员有新查看键时，可以读取普通学员由老师或全局账号管理设置的最近成功保存值。当前新班获权老师同样适用，原班操作和导入上下文继续受原班限制。
- 自定义角色有查看键而无创建/重置权限时，操作入口、当前账号、导入 JSON/XLSX 与 metadata 可读。拥有重置而无查看键时，资料保持可读，秘密响应为局部 403，metadata 显示 forbidden。
- 预置角色可以增加新键，自定义角色保持原显式权限集合。读取不产生密码写操作。
- 当前班级绑定、真实权限、空间、普通学员能力、有效期、身份、latest/pending、稳定版本、未知副作用、加密与历史清值保护继续验证。工作人员保留原专用规则。
- 当前 UI01 集成 46 项全部通过，保留原 unknown、latest、稳定 ID、版本、目录副作用和加密材料断言。原测试语义快照为 `.tmp/ui01-20261117/pre-d39-ui01-password-postgres.e2e-spec.ts`，原报告为 `pre-d39-ui01-password-validation.md`，用于追溯用户策略变化。
- 最终 SHA 清单扩为 19 项，纳入新 `learner-password-read.ts`、权限 catalog 和相关 metadata/权限策略文件。位于 `.tmp/ui01-20261117/validated-source-sha256.json`，前一版为 `validated-source-sha256-before-d39.json`。API owner 确认首跑可测通知后生产源码保持冻结，记录时复核清单与当前源码为 0 差异。
- 专用库仍为 `ui01_password_test`，77 个已完成迁移，未应用 14000。累计 7 个删除断言 tombstone 留在此专用测试库。未写 `r12_runtime` 或 UI06 的个人账号测试库。当前没有真实云、真实 Keycloak 或视觉新增验收证据，后两项由主会话汇总。

## 环境与证据边界

- 使用 `r12-postgres` 内新建的 `ui01_password_test`，建库后 `public` 表数为 0。测试入口同时校验主机及精确库名，其他库不会通过该校验。所有测试环境数据库 URL 已替换为此库。
- 私密环境文件为 `.tmp/ui01-20261117/api-tests.env`，权限为 600。记录不包含连接密码、令牌及可用账号秘密。
- 测试容器 `ui01-password-tests` 使用既有 API 镜像 `unified-workbench-p0-p2-api:r12-20261116`，镜像 ID 为 `sha256:ceab9c49558cc73eecf6a003b9de728aa9e6a2af7b9f4b55f9b6cad8b2b7ea33`。只读挂载当前 `apps/api/src`、`apps/api/test` 和数据库 Prisma 目录。容器内生成匹配客户端，应用当前 77 个迁移，最后一项为 `20261117010000_saved_account_passwords`。该库查询确认 `20261116014000_learner_directory_protocol` 记录为 0。
- 第一轮默认入口因测试容器未挂载云 provider 缓存而退出，随后改用 `tail` 入口承载定向测试。该容器没有启动云执行器或正式 API。
- Postgres 为真实隔离库，目录为进程内 HTTP 替身，JWT 验证器为测试替身。结果不能作为真实 Keycloak、浏览器交互或公网验收。
- `r12_runtime` 及既有其他 fixtures 未作为本次测试连接目标，未运行生产数据清理。

## 测试位置

- `apps/api/test/ui01-saved-password.spec.ts` 检查保存密文绑定、精确值、过期执行材料和非成功状态。
- `apps/api/test/ui01-password-postgres.e2e-spec.ts` 复用 R12 的真实数据库、Nest HTTP、目录 HTTP 故障夹具，独立组装 UI01 小量业务场景。测试不通过恢复任务来准备 UI01 数据。
- 保留原 R12 测试文件及其权限、稳定身份、未知副作用断言。本次新合同由独立 UI01 用例覆盖。

## D39 之前的验证历史

当前最终源码的 UI01 Postgres/HTTP 集成 **44/44 项通过**，日志为 `.tmp/ui01-20261117/integration-global-metadata-final-2.log`。最终 14 项 SHA256 位于 `validated-source-sha256.json`。目录 HTTP 为替身，实际 runtime/Keycloak 由主会话单独验证。

容器内 5 套 57 项全部通过，其中 UI01 Postgres/HTTP 集成为 35 项，保存密文及既有加密/文本工作簿为 14 项，原目录 HTTP 回归为 8 项。日志为 `.tmp/ui01-20261117/integration-third.log`。

后端在该轮之后对四份服务收尾，调整 pending 状态优先顺序、导入 forbidden/pending metadata 和旧文案。最终冻结源码仅重跑受影响的 UI01 Postgres/HTTP 35 项，全部通过，日志为 `.tmp/ui01-20261117/integration-final-source.log`。helper、schema 和测试未变化。源文件、测试及 schema 的最终 14 项 SHA256 已更新至 `.tmp/ui01-20261117/validated-source-sha256.json`，上一版保存在 `validated-source-sha256-before-final-source.json`。数据库证据见 `.tmp/ui01-20261117/database-evidence.log`。

主会话真实 Keycloak 验证后追加密码读取拒绝分类的三服务最小修正。独立集成仅补该边界并复跑，38/38 项通过，日志为 `.tmp/ui01-20261117/integration-permission-code.log`。最新 14 项 SHA256 已重新记录，前一版保存为 `validated-source-sha256-before-permission-code.json`。本次未修改 helper、schema 或原 R12 断言。

按既有转班保持稳定 ID 与密码的合同，随后修正按 userId 日常读取，改为核对当前班和当前别名。新增 4 项均通过真实 `POST .../classes/:id/learners/:userId/transfer` 入口准备转班状态，聚焦 4/4 通过，完整原集成连同新用例 42/42 通过。日志分别为 `.tmp/ui01-20261117/integration-transfer-focused.log` 与 `integration-transfer-final.log`。本轮只改变学员账号服务及此集成测试的 SHA，最新清单已更新，上一版保存在 `validated-source-sha256-before-transfer.json`。

最后补管理员用户详情与普通学员密码接口互操作。原工作人员与全局学员重置聚焦 2/2 通过，完整 43/43 通过。导入 metadata 识别更新的全局密码操作后，增加同班行不可读断言，最终 44/44 通过。最后一轮 SHA 变化为学员账号服务、平台账号服务、导入服务和集成测试，前一版清单保存为 `validated-source-sha256-before-global-interop.json`。schema、加密 helper、转班 mutation 与原 R12 断言保持原版本。

可复跑命令为 `docker exec ui01-password-tests pnpm --filter @aliyun-cyber-range/api exec jest --runInBand --runTestsByPath test/ui01-password-postgres.e2e-spec.ts test/ui01-saved-password.spec.ts test/identity-credential.spec.ts test/r12-text-workbook.spec.ts test/r12-directory-create-http.e2e-spec.ts`。

### 成功值及重复读取

- 单建、单重置和工作人员创建/重置真正 completed 后返回准确的已保存设置值。原操作和稳定账号入口可以重复读取。
- 单建值跨旧 900 秒仍同值，执行材料清理后继续可读，userId/issuer/subject 和账号行保持稳定。重读及下载不增加目录 POST/PUT，未设置消费时间。
- 确认改密后拒绝旧成功值。最新成功操作缺值时禁止回退旧值，晚到的旧成功收尾也不能清除更新成功密文。
- 管理员从平台账号管理全局重置普通学员，产生既有 `type=password` 操作。全局操作、全局账号和教学当前账号三个读取入口对原设置人返回同一保存值及当前业务别名、班级信息。一般老师与其他管理员不能读取该设置人的值，工作人员不能从学员密码入口读取。
- 目录明确拒绝的无写入重置保留旧成功值，账号版本继续递增。停用后禁读，恢复后仍为原确认值，不因启停生成新密码或回退版本。
- reset 已确认但 logout 收尾失败时，保存值保留，操作未完成期间禁读。清理过期执行材料后重试原收尾可完成，只有一次目录密码 PUT。
- 拒绝、断流、缺 subject 的创建结果不能冒充完成。重置结果未知时旧值与候选值均不可读，读取不重新发送目录写请求。

### HTTP、下载与秘密边界

- 选中行 JSON 与两次 XLSX 下载为同一原值，首尾空格、中文、emoji 和以等号开头的内容保留。XLSX 使用文本单元格，没有公式节点。
- 工作簿生成失败后可直接重读同一结果，不产生密码重置。
- 单人原操作、稳定账号、批选 JSON 和文件响应均检查 `Cache-Control: no-store` 与 `Pragma: no-cache`。
- 普通操作 metadata、导入明细、结果 CSV、审计不携带密码或保存密文。损坏密文响应不返回候选值/密文，也不要求自动重设。定向检查的服务及目录调用代码没有输出请求密码的日志语句，未把此静态检查扩展为生产日志审计。
- 两行选择中，一行在目录核验期间离开当前班级，整个 JSON 请求拒绝，响应不带部分成功密码，后续文件请求同样拒绝。
- 普通学员留在同班，经管理员全局重置后，旧导入行不再标为可读，批次密码能力为 false，旧 JSON/XLSX 入口均拒绝。管理员当前账号入口仍能读取新成功值。

### 权限、身份与存量

- 共管老师、另一管理员、其他老师无法读取原接收人的值。创建读取与重置读取分别校验原独立权限。
- 共管老师仍可通过资料 GET 查看学员，重复密码读取返回 403 与 `PASSWORD_READ_FORBIDDEN`。原接收人保留资料读取权但分别撤去创建或重置功能权限时，同样返回此 code，资料 GET 继续可读。
- 学员转入其他老师班级、请求错误空间、执行者账号失效分别返回真实 401/403/404，均不带 `PASSWORD_READ_FORBIDDEN`，响应不含保存值。该 code 只表达密码读取权限不足。
- 真实转班后，原接收人同时获权新班时，可通过当前账号入口读取同一保存值，响应使用新班 ID、名称、代码和新别名。userId、issuer/subject、技术登录名和保存密文保持原值，账号密码版本正常递增，目录密码 PUT 为 0。
- 原接收人仅获权旧班时，当前账号读取拒绝。新班老师资料 GET 可读，但因其不是原接收人，密码读取仍返回专用 403。即使原接收人同时管理两班，旧操作凭据入口、旧导入 JSON 与 XLSX 仍按原班限制拒绝读取。
- 调出班级、到期、人工停用、高权限平台目标、撤权、目录停用或目录受保护身份均拒绝。错误空间请求和目录身份变化拒绝。
- 数据库继续阻止直接修改学员 workspace/subject。账号删除后拒绝读取，同时保留原 userId/issuer/subject tombstone 和操作引用。此历史阶段结束时累计 6 个 tombstone，当前数量见 D39 结果。
- 慢目录读取期间撤去授权后不返回秘密。批选择中的并发调出最终检查同样拒绝。
- 清理器在清理执行材料前将合法旧 completed、未消费、有效且绑定/版本一致值转存，第二次运行保持同一密文。历史设置时间保持空，不使用 updatedAt 造时间。已领取、过期、已清值和仅受理材料不会复活。

### 加密及原回归

- 保存密文绑定操作号、稳定用户 ID、issuer、subject 和密码版本，逐项篡改均拒绝。
- 首尾空格、Unicode 及 OOXML 形似文本精确保留，重复加密产生独立随机密文。
- 已成功保存值不受旧执行期限限制，queued/running/unknown/failed 材料不能作为成功值。
- 既有密钥、无效封装、密码输入与 XLSX 文本单元格断言继续通过。原目录 HTTP 创建参数、Unicode、首次登录无需改密、未知结果与不重复创建回归继续通过。

## 首轮失败与处置

- `first-single.log` 为测试文件括号错误，已修正。
- `first-single-2.log` 为后端 `passwordRecords` 尚在实施时的编译结果，接口落地后复跑。
- `integration-first.log` 为 31 项中 29 项通过，两项试图直接篡改不可变 workspace/subject，被既有数据库 trigger 拒绝。现保留该拒绝为断言，并通过错误空间请求及目录身份变化检查读取拒绝。
- `integration-second.log` 为 4 套 45 项通过。增加删除、目录停用/保护和批选择并发用例后，最终 5 套 57 项通过。未删除原 R12 测试或放宽真实保护。
- `integration-final-source.log` 为四份服务收尾后的定向 35 项通过，未扩大测试套件。再次校验全部测试数据库 URL 均指向 `ui01_password_test`，未写主会话正在升级的 `r12_runtime`。
- `integration-permission-code.log` 为密码读取 403 分类修正后的定向 38 项通过。新增 3 项真实范围/身份失败分类，原共管和独立权限用例补资料 GET 与 code 断言。
- `integration-transfer-focused.log` 为新增真实转班边界 4 项通过，`integration-transfer-final.log` 为当前完整 UI01 集成 42 项通过。未修改转班 mutation、密码版本规则、不可变 ID 约束或原 R12 断言，未连接主会话 runtime。
- `integration-global-interop-focused.log` 为互操作相关 2 项通过，`integration-global-interop-final.log` 为 43 项通过。补导入 metadata 断言时，`integration-global-metadata-final.log` 记录测试误用了不存在的逐行 `viewPassword` 字段，已改为既有批次 `claimCredentials` 字段，最终 `integration-global-metadata-final-2.log` 为 44 项通过。

## 仍需汇总的验收

本记录的独立接口、加密与 HTTP 替身验证已完成。生产源码、测试和文档均未提交。最终 API/worker 镜像构建、真实隔离 Keycloak 和实页两主题验证由主会话汇总，尚不能据本记录宣布 UI01 用户流程全部验收。
