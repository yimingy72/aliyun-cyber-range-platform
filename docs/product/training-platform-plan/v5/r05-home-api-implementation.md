# R0.5 工作台聚合接口实施记录

日期为 2026-11-15，当前源码尚未提交，未部署公网。

目标流程为已获工作台能力的工作人员进入首页，读取当前固定或获权选择空间内可证明本人创建且原资源入口可读的少量资源。纯教师只读本人实际任课班级。无正式任务模型时不返回演示日程。平台管理员的个人资源和管理异常分别查询。

接口采用 `GET /admin/workbench/home?instanceView=running|current`，默认 `running`。响应包含能力布尔值与 `instances/templates/images/classes/exceptions` 五个独立区域。无原页读取能力的区域为 `null`，每区至多六项并返回真实总数。数据库异常在该区返回 `total=null` 和可重试错误，身份或空间错误保持请求失败。响应设置 `private, no-store`。

三类资源均以独立稳定 `creatorUserId` 为创建事实，旧空值不猜填。对象读取仍叠加正式接口的 owner、发布/私有、所选空间及素材地域规则。能力条件沿用正式导航与实际落地页。实例区需要对应单机或编排读取以及作业读取，镜像区需要镜像读取和私有镜像读取，拓扑区还需要拓扑读取。实例仅返回名称、类型、真实生命周期、电源状态、日期及导航用 ID。镜像不返回密码、云账户，拓扑不返回图或变量，实例不返回入口、凭据、拓扑或错误原文。创建人写入和迁移由并行子任务维护。

运行中使用 `RangeInstance.status=running`，并排除已有电源停机、未知及切换阶段。全部当前排除已销毁历史。异常区只面向具有原管理能力的当前平台管理员，筛选真实创建失败、回收失败及电源未知/部分状态。无额外云调用。

首次实现文件为 `apps/api/src/workbench/workbench-home.controller.ts`、`workbench-home.service.ts`，并登记 AppModule、现有认证守卫及内部授权路由。守卫只跳过首页的统一靶场空间预解析，首页服务随后自行核对身份、工作台能力、固定空间与分区资源授权。

当前里程碑已完成源码及隔离技术验证。API TypeScript 编译通过，9 项真实 PostgreSQL/HTTP 测试于 2026-11-15 在 `unified-workbench-p0-p2-api:r05-20261115` 镜像内全部通过，网络为 `r05-validation-20261115`。源码工作台目录及最新测试文件以只读绑定载入容器，PostgreSQL 使用本批全部迁移完成的隔离库。身份校验使用真实 HTTP 守卫及数据库授权，OIDC 验签和目录状态为测试替身，未连接真实云。

覆盖创建人未知排除、所有者与创建人分离、运行与电源状态、真实总数及六项上限、管理员异常独立范围、A 写/B 读不能合并、撤权后旧会话、原导航读取依赖、实际任课关系、班级范围授权、受限响应及分区错误。首轮 5 项通过、4 项夹具构造失败，既有数据库正确拒绝跨空间 owner 及工作人员直接入学员班。修正夹具归属及学员生命周期后 9 项全部通过，保护与业务断言保持。

日志位于 `.tmp/r05-20261115/home-api-tests.log`。源码尚未提交，公网未部署。前端两主题、原正式入口联动及逐部分审核由主流程继续，不将本接口技术验证写成完整业务或视觉验收。

## 2026-11-16 旧资源 HTTP 回归夹具对齐

主流程扩大回归时，两套旧内存仓库 HTTP 测试因生命周期检查读取另一份真实 PostgreSQL 用户数据而产生 11 项 401 差异。`admin-image-catalog.e2e-spec.ts` 与 `range-instance-launch.e2e-spec.ts` 现使用真实 `OidcPrincipalResolver`，仅将其生命周期读取适配到同一内存仓库。用户状态仍取原记录，缺失身份仍返回空，工作人员生命周期明确作为这两套旧夹具的合同，原 owner 拒绝断言和生产鉴权保持。

两文件以只读绑定载入 R0.5 API 镜像，使用本批隔离网络和环境执行，2 套 31 项全部通过，耗时 20.854 秒。日志为 `.tmp/r05-20261115/legacy-resource-http-tests.log`。这项结果证明旧资源 HTTP 合同回归，真实授权数据库与目录边界仍以独立 PostgreSQL/Keycloak 验证为准。本次仅修改这两份测试及本记录，尚未提交。

## 2026-11-16 首页计数、精确目标与编排批次补证

本节保留原正式列表的 active/history 语义。首页实例 total 按单个实例计数，单机批次和编排批次都按成员展开，既不是列表分组行数，也不是默认页的行数。仅比较同一稳定账号、当前有效授权、获权空间及共同可读对象集合。

| 首页区域或筛选 | 原列表对应集合 | 比较边界 |
| --- | --- | --- |
| 实例 `running` | `creator=me` 的 active 成员，再按 `status=running`、电源为空或 running、无切换 phase 收紧 | 对应获权单机与编排两种模式的成员总和。停机、未知及正在启动的实例仍可能在原 active 中 |
| 实例 `current` | `creator=me` 的 active 成员，加 history 中的 `create_failed` 成员，排除 `destroyed` | 原 active 将 create_failed 放在 history，首页 current 保留失败创建。因此不能声称首页 total 等于任一默认 active 视图 |
| 最近镜像 | 同空间、provider、活动账号地域，`creator=me` 的可读平台镜像与本人私有镜像并集 | creator 上下文会独立于原 mine/platform 标签取并集。非管理员的平台镜像还要求来源快照有效；首页空间配置不可用时返回错误及 null 总数 |
| 最近拓扑 | 同空间 `creator=me` 的正式发布拓扑与获准本人私有拓扑并集 | creator 上下文同样独立于 mine/platform 标签。缺少私有拓扑权限只保留可读发布对象 |
| 管理异常 | 当前管理空间内可读且获运维能力的真实失败或未知实例 | 不属于个人创建总数，也不等于原列表默认所有状态 |

原单机列表在 owner 为空时仍保留历史 createdBy 的访问兼容判断，首页额外要求可证明 creator 和真实 owner 交集。补证中明确展示该差异，首页没有为追求计数一致而扩大读取。首页的“我的单实例/我的编排实例”全部入口默认到原 active 列表，原 history 切换继续可达。首页单个 create_failed 单机行明确带 `view=history`，编排行直接进入原详情。本批没有新增跨 active/history 的正式列表标签。

新增两个真实 PostgreSQL 用例，其一同时构造两种模式的运行、创建中、失败、销毁、停机和启动状态，比较首页 current 与 active 加 history 中 create_failed 的成员集合，并验证 owner 空值兼容差异。其二在 27 条本人实例及 27 条本人镜像中选取最旧目标，证明目标位于前 20 条之外仍可通过 instanceId/assetId 精确返回；HTTP 继续拒绝越权空间和撤销资源权限，对他人私有及其它空间目标返回空集合。此证据证明服务端精确筛选先于浏览器分页，不代替浏览器分页视觉验收。既有公开素材用例追加同源 Prisma 原服务的 creator=me 两标签计数对照。

审核发现编排实例原列表先按 creator/id 截断，再将截断成员传入 `rangeLaunchBatches`。该函数会重算 quantity 并保留原 batch ID，前端可能向该批次发出影响隐藏成员的操作。现改为先以完整获权成员及原持久回执确认批次，再对 creator/id 筛选后的最终 active/history 可见成员检查完整数量。不完整批次返回 `launchBatch=null`，完整筛选批次仍保留批次能力；无 creator/id 的原请求保持既有跨 active/history 批次语义。单机混合 creator 批次原已拆成独立成员，本轮补充无精确 ID 时也不能恢复批次动作的断言。

新增一个编排行为用例同时覆盖混合 creator、精确 ID 命中两成员之一、同 creator 但 history 隐藏成员、完整筛选批次及无筛选兼容。修复前列表逻辑的隔离回放复现了该断言失败，修复后定向回归全部通过。生产代码位置为 `apps/api/src/admin/range-instances.service.ts`，没有修改原 worker 或批次执行器。

本轮新增独立测试数为 3 项，即 PostgreSQL 2 项和编排批次 1 项。最终运行 3 套共 32 项，其中工作台 PostgreSQL 11 项、列表筛选 6 项、原编排批次 15 项。既有 29 项为复跑，不能再次累计为新增通过。执行环境仍为本批 R0.5 API 镜像及隔离网络，源码和相关测试只读绑定。实际指令如下，测试环境文件只以路径引用。

```sh
docker run --rm --network r05-validation-20261115 \
  --env-file .tmp/r05-20261115/api-tests.env \
  --mount type=bind,source="$PWD/apps/api/src",target=/app/apps/api/src,readonly \
  --mount type=bind,source="$PWD/apps/api/test/r05-workbench-home-postgres.e2e-spec.ts",target=/app/apps/api/test/r05-workbench-home-postgres.e2e-spec.ts,readonly \
  --mount type=bind,source="$PWD/apps/api/test/r05-resource-list-filters.spec.ts",target=/app/apps/api/test/r05-resource-list-filters.spec.ts,readonly \
  --entrypoint sh unified-workbench-p0-p2-api:r05-20261115 \
  -c 'cd /app/apps/api && pnpm exec jest --runInBand test/r05-workbench-home-postgres.e2e-spec.ts test/r05-resource-list-filters.spec.ts test/range-launch-batches.spec.ts'
```

最终通过日志为 `.tmp/r05-20261115/home-list-mapping-tests.log`，耗时 18.368 秒。修复前逻辑回放日志为 `.tmp/r05-20261115/range-batch-before-fix.log`，只读临时文件位于 `.tmp/r05-20261115/range-instances-before-batch-guard.ts`。正式镜像重建、前端实际 power/destroy 目标验证及总进度记录由主流程统一执行。未提交、未部署公网。
