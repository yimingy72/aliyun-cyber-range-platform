# R0.5 创建人证据实施记录

更新于 2026-11-16。任务 R0.5-PROVENANCE，当前为本 worktree 未提交源码。本子项已完成容器与隔离 PostgreSQL 定向技术验证，主流程继续负责 R0.5 整体集成、视觉验证和跨会话审核。

## 创建事实

`PlatformImageAsset`、`RangeTemplate`、`RangeInstance` 新增可空 `creatorUserId`，只记录受认证请求发起人的稳定平台 userId。`ImageImportJob`、`PackedImageArtifact` 在原持久任务中保存同名字段，异步完成使用受理时冻结的创建人。打包镜像的源实例 owner 与打包发起人可以不同，原 owner 和费用归属继续由原合同处理。

字段不关联会因账号移除而置空的外键。账号历史稳定 userId 不变，创建人证据继续保存。三个资源表新增 `cloudWorkspaceId / creatorUserId / createdAt` 复合索引，工作台仍需独立检查资源能力、真实范围和当前状态。

历史数据全部保持 NULL。旧 `createdBy` 字符串（含默认 `admin`）、owner、云同步操作者及最后修改人不用于迁移回填。现有任务在迁移前受理且没有冻结字段时，后续完成也保持未知。没有本批已证明的审计回填来源。

## 写入覆盖

| 正式路径 | 证据来源与处理 | 源码位置 |
| --- | --- | --- |
| 新建、复制拓扑 | 当前认证用户，复制不继承源创建人 | `apps/api/src/admin/range-templates.service.ts` |
| 实例另存拓扑 | 已认证 `currentUser.id` 经原准备/原子保存流程写入 | 同上 `preparePrivateTemplateFromInstance`；`range-instances.service.ts` 原调用 |
| 编排实例新建、启动 | 认证用户覆盖传入的创建人，内部无认证调用保持未知 | `apps/api/src/admin/range-instances.service.ts` |
| 单实例批次成员 | 控制器传入的已认证稳定 `currentUserId` | `apps/api/src/admin/single-instances.service.ts` |
| 显式目录收录 | 当前认证用户，仅新资产记录；已有资产返回不修改 | `apps/api/src/admin/image-catalog.service.ts` |
| 镜像导入 | 受理上传时冻结认证用户，完成时读取原 job | `apps/api/src/admin/image-imports.service.ts` |
| 镜像打包及重启恢复 | 原节点动作把认证用户传给 `begin`，原 artifact 冻结后供异步收录/恢复 | `apps/api/src/admin/range-instance-node-actions.service.ts`、`packed-images.service.ts` |
| API/MCP | 原控制器和认证链共用上述服务，客户端输入不增加 creator 字段 | `ranges.controller.ts`、`scenarios.controller.ts`、`apps/mcp/src/tools/templates.ts` 原入口 |

全仓 `rg` 已核对三个表的 `create / createMany / upsert` 及 `createRangeTemplate / createRangeInstance / collectPlatformImageAsset` 调用。正式写入集中于 `apps/api/src/database/prisma-admin.repository.ts`，数据库离线 smoke 脚本不构成认证创建事实。云镜像同步只维护 snapshot，不归属当前操作者。

## 不可变与迁移

迁移 `packages/database/prisma/migrations/20261115030000_resource_creator_provenance/migration.sql` 只新增五个可空字段、三个索引及 UPDATE 保护触发器。旧 ID、owner、`createdBy` 及原表关系不迁改。触发器拒绝所有创建人变化，包含 NULL 变为非空；同值更新允许。镜像 upsert 的 update 分支不包含创建人，编辑、发布、撤回、同步、worker 完成继续使用原实现。

上线前需要先应用本迁移，再运行使用新 Prisma client 的 API/worker。外部真实云、生产数据和公网部署均未执行。本批不提供历史创建人推断或回填工具。

## 定向回归与当前证据

新增 `apps/api/test/r05-creator-provenance.spec.ts` 覆盖创建人输入伪造、旧 owner/createdBy 不能补创建人、镜像首次收录与重收录、不含创建人字段的实例更新、打包 owner 与冻结发起人分离以及旧打包任务保持未知。扩展 `template-runtime-semantics.spec.ts`、`image-imports.service.spec.ts`、`packed-image-recovery.spec.ts` 覆盖并发认证创建、上传受理、管理员代完成及重启恢复。

2026-11-15 源码静态核对及 `git diff --check` 通过，容器定向测试结果见下方追加证据。未在宿主机执行行为测试。工作台聚合仅消费非空已证明创建人的集成验证继续由主流程完成。

下一步由主流程完成整体集成验证，与工作台 API/正式页面一并交“云靶场平台概览”审核。当前未提交、未部署，未代表完整业务或视觉验收。


## 追加合同核对与迁移回归（2026-11-15）

核对 API/MCP 旧读合同后，资源输出 `resourceSchema`、`rangeInstanceDetailOutputSchema`、`imageImportJobSchema` 已允许附加元数据，可承载 nullable `creatorUserId`。模板详情与打包任务采用显式字段映射，未增加这个字段。模板、单实例和编排实例列表在后续显示修复中显式保留创建人 ID，供共享显示转换使用。镜像、导入任务和部分编排详情的原展开响应可携带稳定创建人 ID；普通元数据脱敏继续移除凭据。严格的节点重置预览及费用诊断仍使用独立明确字段映射；CSV 导出按固定列构造，不动态导出新增字段。MCP 输入仍不接受创建人字段，前端无需提交创建人。

`apps/mcp/test/output-schemas.spec.ts` 增加两项 nullable/稳定创建人元数据兼容回归及一项创建人输入边界回归。`apps/api/test/r05-creator-provenance-postgres.e2e-spec.ts` 增加十项真实 PostgreSQL 回归，使用 `R05_TEST_DATABASE_URL`，在独立临时 schema 中克隆实际五表列/默认值/检查约束，移除新列以生成迁移前数据，再执行本次原始迁移。核验旧 ID、owner、创建时间与旧 `admin` 字符串不变，旧记录仍未知，所有五表拒绝未知补认领、非空改写和清空，允许同值与普通时间更新。测试清理仅删除其随机临时 schema。

该隔离迁移测试验证本次 DDL 和五表触发器，测试表的外键不复制，不作为完整业务或生产迁移验收。容器执行结果见下方追加证据，MCP 合同新增用例仍由主流程运行。


## 容器与隔离 PostgreSQL 验证（2026-11-15）

在主流程构建的 `unified-workbench-p0-p2-api:r05-20261115` 镜像（ID `sha256:8b5de661e9622700db0424bf982e9dcb4672a05f24ad59cf75cb587e7fc2c3c5`）中，使用 `r05-validation-20261115` 网络和本批隔离数据库，当前 `apps/api/src`、`apps/api/test` 与迁移目录以只读方式挂载。迁移已由主流程成功应用，本子项没有启动云执行或连接真实云。

- `r05-creator-provenance-postgres.e2e-spec.ts` 与 `r05-creator-provenance.spec.ts` 两套 18 项通过，其中 PostgreSQL 十项执行完整本次迁移并核验五表旧值及创建人不可变。日志为 `.tmp/r05-20261115/provenance-tests.log`。
- `image-imports.service.spec.ts`、`packed-image-recovery.spec.ts`、`template-runtime-semantics.spec.ts` 三套 86 项通过。覆盖冻结导入发起人、源 owner 与打包管理员不同、重启后恢复归属、重收录和并发拓扑创建。日志为 `.tmp/r05-20261115/writer-tests.log`。
- 写入回归首轮在新增导入测试的管理员 fixture 发现缺少必填 `username`，补齐测试资料后上述三套全量复验通过。首轮日志保留于 `.tmp/r05-20261115/writer-tests.first-run.log`。修正没有修改生产行为。

迁移 SHA-256 为 `1c3feac5bd7bed7b043d8447a83c7fa4e78c08cfdf9eb8711ee5698e62443ab4`。两个日志集合是不同测试文件，不将重试重复计入通过用例总数。

`worker-main.ts` 的镜像导入和打包轮询依赖本次修改的服务，运行中的 provisioner worker 也必须使用本次编译产物。API 与 provisioner-worker 复用同一 API Dockerfile，新镜像已包含对应编译代码；本子项未验证后台无限轮询进程启动，仍由主流程安排受影响运行容器。MCP 新增三项 schema 回归等待主流程镜像验证。

当前为本地未提交、未部署状态。上述证据证明本子项隔离技术行为，未代表 R0.5 整体业务、视觉或真实云验收。


## 创建人显示补正（2026-11-15，历史记录）

主流程检查发现原 `creator-display.ts` 按 owner 转换创建人显示名，会在已知创建人与 owner 不同时呈现错误姓名。现已让两个共享显示函数优先解析非空 `creatorUserId`；已知创建人账号无法读取或缺少名称时显示“未知”。只有创建人字段为空的历史记录继续使用原 owner/旧文本回退。原数据库 `createdBy` 和 owner 不写回。

`range-templates.service.ts`、`single-instances.service.ts` 与 `range-instances.service.ts` 的显式列表 DTO 传递 `creatorUserId`，供上述共享转换使用；现有列表范围筛选保留。新增 `creator-display.spec.ts` 三项分别验证创建人不同于 owner、已知创建人缺失及历史未知回退，均覆盖两个显示函数。

使用同一 R0.5 API 镜像与当前源码/测试只读绑定，`creator-display.spec.ts`、`r05-creator-provenance.spec.ts`、`single-instances.service.spec.ts`、`admin-resource-visibility.e2e-spec.ts`、`range-template-admin-visibility.spec.ts` 五套 52 项通过。日志为 `.tmp/r05-20261115/creator-display-tests.log`。其中已包含前述八项创建人用例，不能与历史轮次直接相加作为独立用例总数。

本次补正包含生产源码，最终 API/provisioner-worker 镜像仍需纳入该显示修订重新构建；当前测试使用新镜像依赖和只读当前源码，未声称已更新运行服务。未增加写入路径或迁移变更。


## 云靶场平台概览互审补证（2026-11-16）

本轮逐项核对审核提出的异步创建人传播、他人 owner 保留、迁移前未知任务和重试 upsert。原 service/worker 写链已经使用冻结字段，未发现需修复的生产行为。原 PostgreSQL 证据主要覆盖迁移与触发器，本轮补充真实持久任务通过公开 `refresh` 入口写入正式 Prisma repository、镜像资产和账本的回归，云端读/标记使用替身。

正式导入链为 `ImageImportsService.createUpload` 将认证用户写入原 `ImageImportJob.creatorUserId`，`refreshImport` 取得原任务并进入 `ensureImportArtifacts`，仅以 `job.creatorUserId ?? null` 调用 `collectPlatformImageAsset`。正式打包链为原节点动作将认证用户单独传入 `PackedImagesService.begin`，`PackedImageArtifact` 保存源 owner 和冻结创建人，`refresh` 经原租约调用 `persistAsset`，再以 `artifact.creatorUserId ?? null` 创建资产。两条链都经 `PrismaAdminRepository.collectPlatformImageAsset`，该方法只在 create 分支写创建人，两个 update 分支均没有创建人字段。

| 审核项 | 已核对行为与精确测试 | 证据 |
| --- | --- | --- |
| 异步冻结创建人传到最终资源 | `r05-async-provenance-postgres.e2e-spec.ts` 的 `import refresh propagates frozen known creator through completion and retry upserts without claiming the owner` 与 `pack refresh propagates frozen known creator through completion and retry upserts without claiming the owner`，两条公开刷新链均从实际任务写入资产、补齐快照并到 `available`，最终资产 `enabled=true` | `.tmp/r05-20261115/async-provenance-pg-tests.log` |
| 管理员打包他人资源不改归属 | `packed-image-recovery.spec.ts` 的 `restores exactly one private asset after imageId persistence, using original defaults despite source and AK changes`，由 `packing-admin` 对 owner 为 `owner` 的源实例发起原节点打包，模拟资产写入前退出及凭据轮换，再恢复同一资产；创建人保留管理员，资产和两个账本继续属于原 owner。新增 PG 的 `pack refresh propagates frozen known creator through completion and retry upserts without claiming the owner` 另核对真实数据库的源实例、最终资产和两个账本归属 | `.tmp/r05-20261115/async-provenance-review-tests.log` |
| 迁移前创建人为空的任务完成后仍未知 | 新增 PG 的 `import refresh propagates frozen legacy-null creator through completion and retry upserts without claiming the owner` 与 `pack refresh propagates frozen legacy-null creator through completion and retry upserts without claiming the owner`，原任务和最终可用资产始终 NULL。原迁移测试已证明迁移前任务字段得到 NULL，本轮实际 repository 在五表保护触发器启用时完成写链，没有以刷新者补认领 | `.tmp/r05-20261115/async-provenance-pg-tests.log`；迁移证据为 `provenance-tests.log` |
| 重试 upsert 不改变已知或未知创建人 | 新增四项 PG 用例都先创建资产，再模拟资产已写但任务关联未完整保存的恢复边界，公开刷新仍返回同一资产 ID；随后用不同的 `later-operator` 创建人输入分别执行 `preserveExisting=true/false` 的真实 repository upsert，已知 ID 与 NULL 都保留，未触发不可变约束。任务、资产 owner 和原账本口径保持原值 | `.tmp/r05-20261115/async-provenance-pg-tests.log` |

接收认证用户的入口已有 `image-imports.service.spec.ts` 的 `freezes the authenticated creator when accepting an upload` 回归。代执行已有参数化测试 `uses frozen import creator original-initiator when an administrator completes the job` 与 `uses frozen import creator undefined when an administrator completes the job`，证明完成者不会替代原冻结值。新 PG 用例补齐了这些 service 结果与实际数据库 UPDATE 保护同时生效的证据。

运行环境为主流程后续构建的 `unified-workbench-p0-p2-api:r05-20261115`，镜像 ID `sha256:6d995c29c605d9da9190e22d8c55bd54764286c757fa14dc362b1e430b90573e`，沿用 `r05-validation-20261115` 网络及 `R05_TEST_DATABASE_URL` 隔离数据库，当前 API 源码和测试以只读方式绑定。

- 新 PG 写链四项通过，详细测试名与结果记录在 `.tmp/r05-20261115/async-provenance-pg-tests.log`。
- 修订后共同运行 `r05-async-provenance-postgres.e2e-spec.ts`、`image-imports.service.spec.ts`、`packed-image-recovery.spec.ts`、`r05-creator-provenance.spec.ts`，四套 81 项通过，日志为 `.tmp/r05-20261115/async-provenance-review-tests.log`。四项 PG 单独运行与四套共同运行有重叠，不能把通过项相加。
- 首轮新增导入 fixture 的替身云镜像 ID 缺少阿里云 `m-` 前缀，被正式查询身份校验拒绝；修正替身 ID 后上述回归通过。失败证据保留于 `.tmp/r05-20261115/async-provenance-review-tests.first-run.log` 和 `.tmp/r05-20261115/async-provenance-pg-tests.fixture-first-run.log`，未放宽正式校验或测试断言。

四个新用例均使用真实隔离 PostgreSQL 完成任务、快照、最终资产和账本写入，并在结束后删除各自随机工作空间的 fixture。它们校验的是已有持久任务的恢复与完成链，初始云导入/打包调用由现有节点/导入服务回归覆盖。没有用空队列进程启动代替写入证明，也没有连接真实云。本轮只增加上述测试与本实施记录，不修改生产源码、schema、总进度或既有归属。

## 2026-11-20 创建人显示与单机批次

R0.5 / 原靶场列表。管理员、归属人和空间只读用户查看镜像、拓扑、单机与编排实例时，创建人取自记录的 `creatorUserId`。缺少创建人证据或查不到用户名时显示“未记录”。旧字符串 `admin` 和归属人均不能证明创建身份。归属字段和访问检查继续使用原对象。未发现可用于历史回填的创建审计。

单机批次原来只有 `createdBy` 字符串。迁移 `20261120010000_single_batch_creator` 增加可空、不可改写的 `creatorUserId`，新建批次在写入成员的同一事务内记录认证发起人。历史批次的归属、创建时间和旧文本保留。镜像收录、异步导入/打包、拓扑的新建/复制/另存、编排新建和单机成员继续使用原先已记录的创建人。

在真实 Keycloak 登录、独立 API `c192b1a56e4f`、Web `0b866201b5a5` 和临时 PostgreSQL 副本中，核对了单机/编排的当前和历史共 12 条实例。无身份、只有归属及旧 `admin` 的记录均显示“未记录”，创建人与归属不同的记录显示实际创建者，列表 API、详情 API 与网页列表一致。容器内 5 套 62 项显示和原接口回归、独立 PostgreSQL 12 项迁移检查全部通过。旧单机用例中的两位测试用户只存在于内存仓库，补建隔离数据库内对应的有效身份后，原私有镜像拒绝与实例跨用户拒绝断言通过。没有改动生产鉴权。独立验证期间未切换共享服务，待主流程集成。见实页记录（本机留档）<!-- ../../../reviews/platform-sweep-20261119/source/creator-verified.json -->。
