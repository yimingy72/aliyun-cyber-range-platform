# UI05 原靶场只读能力实施盘点

2026-11-17。下文保留初始静态盘点；公开镜像/拓扑首切片已完成本地实现与验证，见[实施合同](ui05-public-readonly-implementation.md)，实例/job 第二切片的后端与最终镜像 HTTP 已完成定向验证，前端与独立实页由主会话继续。沿 `93a20155` 基线及已有未提交工作。UI04已完成收口。范围为普通自定义角色在固定工作空间读取已发布镜像/拓扑和本人实例资料，检查原页面入口、动作及所需API。本文所列差异均为静态确认，实际角色组合尚待验证。

## 最小独立使用流程

先完成“普通用户进入靶场，浏览已发布镜像和拓扑，进入拓扑只读详情后返回”。角色仅含 `module.range.access`、`range.image.read`、`range.template.read`，后续独立切片增加 `range.instance.read`、`range.orchestration.read`，完成本人当前/历史实例及编排详情的资料阅读。自定义角色没有创建、修改、发布、销毁、私有读取、作业读取或凭据能力。有效功能与当前空间共同决定页面和动作，云厂商能力与工作空间历史只读状态继续作为额外条件。

页面沿原正式组件，保留获权用户原制作/操作流程。每个切片须连通导航、默认落点、列表、原详情或原行上下文、返回及直接API边界。已发布对象读取与当前本人资源资料阅读可独立成立，额外权限由管理员按真实需求授予。

## 开工时静态确认的差异（原始盘点，处置见两切片记录）

| 路径 | 源码位置与当前事实 | 需处理的最小边界 |
| --- | --- | --- |
| 导航与默认落点 | `apps/web/lib/admin-modules.ts` 的 `PAGES`、`canAccessPage`、`moduleLinks`、`defaultAdminPath`。镜像页要求公开+私有读取，实例页要求实例+作业读取；仅公开镜像角色没有该页入口，只有实例读取角色落到个人账号。`admin-modules.test.ts` 还明确固化上述并行读取依赖 | 先使读取调用按真实能力成立，再同步导航与测试。默认落点继续从真实获权页面生成 |
| 镜像列表 | `image-center-screen.tsx` 的元数据 `loadMetadata` 并行读取云上下文、导入作业、标签，导入作业要求私有镜像读取。我的镜像标签始终出现。行内创建仅检查云开通/工作空间和镜像状态，管理判断主要来自owner/旧admin；`image-catalog.service.ts` 的 `listPlatformAssets` 对无private.read的mine明确拒绝 | 平台镜像读取使用已获权镜像及标签请求；私有/导入维护请求与入口按实际能力加载。创建、维护和发布分别按功能与原对象条件裁剪 |
| 拓扑列表/详情 | `templates-screen.tsx:216`、`:812` 新建只看canProvision；平台行主动作是创建实例，更多含复制，缺普通已发布拓扑阅读入口。`template-editor/template-editor-screen.tsx:1432` 无条件并行读取平台及mine镜像，mine失败影响素材组。`:1122` 的canEdit允许owner条件覆盖服务端canManage:false。`range-templates.service.ts` 的已发布GET可读，mine需private.read，返回canManage已检查write | 提供原拓扑详情的只读入口，按实际权限加载可读素材，纯阅读无需请求mine。明确拒绝的canManage维持只读；新建/复制/编辑、发布、删除和创建实例分别检查对应功能 |
| 单实例列表 | `single-instances-screen.tsx:560`、`:1692` 创建只看canProvision；`:646` 历史列表与provision-jobs处于Promise.all。行内动作由状态+工作空间裁剪，VNC/启停/改期/重试/打包及销毁没有逐功能裁剪；创建时镜像候选也并行读platform+mine | 当前/历史资料读取在无job.read时独立可用。创建候选仅在获权创建时加载。行和批次动作按create/control/destroy/credentials/image.write及原用途/状态判定 |
| 编排实例与详情 | `range-instances-screen.tsx:303` 历史实例与作业并行读取；`range-instance-create-button.tsx:24` 创建只看云能力。`range-instance-detail-screen.tsx:1123` 从lastJobId启动`:1225`的作业GET；`:1324`拓扑/节点操作主要看运行及云状态。详情页有镜像导出及原实例操作 | 列表和详情基础读取独立于可选作业追踪，作业功能按job.read执行。创建、拓扑修改、节点/期限控制、销毁与凭据读取分别落到原功能条件 |

以上同时包含按钮裁剪和实际调用耦合。导航一处放宽后仍需同步初始请求、标签与详情调用，才能形成可用的只读出口。

## 必要接口与调用方

| 已有API | 当前服务端合同 | 主要调用方与实施核对 |
| --- | --- | --- |
| `GET /admin/platform-images?view=platform`、`GET /admin/platform-image-tags`、`GET /admin/platform-container-images` | `range.image.read`。mine由镜像服务另查private.read | 镜像中心、拓扑编辑器、创建候选。只读使用platform，my/import请求条件化 |
| `GET /admin/scenarios?view=platform`、`GET /admin/scenarios/:id` | `range.template.read`，服务核对发布版本与对象可读；mine另需private.read | 拓扑列表、原编辑器、编排创建候选。详情页面当前另需image.read，适配时核对只读素材请求 |
| `GET /admin/instances`、`GET /admin/ranges`、对象GET | 分别为instance.read/orchestration.read，服务继续核对本人归属及空间 | 两实例列表、编排详情、导出资料。普通资料GET与job GET分开 |
| `GET /admin/provision-jobs[/:id[/steps]]` | 独立 `range.job.read` | 两历史列表、编排详情作业追踪。无能力时停止相关请求和入口，基础资料继续读取 |
| 实例/ranges的`access`与`open-vnc` | 对应实例read + `range.credentials.read` | 连接、VNC、含凭据导出。普通资料与凭据读取维持分权 |
| 原创建/复制/编辑/控制/销毁API | `apps/api/src/authorization/api-permissions.ts` 按create/write/publish/control/destroy等分别定义，guard核对当前空间与有效grants | 按钮、菜单、快捷路由和原处理函数同步检查；服务端继续执行真实授权 |

`AdminAuthGuard.evaluatePlatformAccess` 在enforce模式按请求重新读取grants并检查API规则。`McpResponseInterceptor` 是全局拦截器，普通Web响应在缺少credentials.read时也清除runtimeCredentials/password等秘密字段。这里只确认源码合同，字段清理的实际HTTP响应和跨用户范围仍需针对本次角色实测。

## 行为验收出口

1. 仅公开镜像/拓扑读取角色登录后有对应导航和正确默认落点，打开已发布拓扑为原只读画布，可正常返回。旧mine链接按真实范围处理，网络请求中无未获权的私有读取与导入作业调用。
2. 仅本人实例read与orchestration.read角色可读当前、历史和编排详情，无job.read时资料仍可读取，作业入口及追踪按能力处理，响应不含SSH密码、VNC口令或其它可用连接凭据。另一个用户的实例和另一个空间直接API继续拒绝。
3. 无写能力时创建、复制、编辑、发布、启停、改期、重试、销毁、打包、VNC和凭据导出入口与处理函数一致受限。伪造对应请求仍被服务端拒绝，实例状态和作业数维持原值。
4. 相同owner在撤销写权限后阅读本人已发布拓扑，服务端canManage:false保持只读；切换权限/空间后的旧选择、弹窗、素材与迟到响应按既有身份范围清理。
5. 获权制作者/原管理员在两主题1100/1600保留原平台/我的、编辑、创建和合法运维入口。请求失败与禁用状态有实际反馈，浮层、返回与原资源字段按正式组件复验。

以上为开工时盘点。公开素材与本人实例两个切片现已完成本地实现、对应定向/实页验证及跨会话有限复核；当前状态见progress和两份实施合同。不同角色的全部组合及真实云操作未据此宣称全部验收。


## 2026-11-17 · 第二切片 API 与服务边界

普通四权限自定义角色已通过真实隔离 Keycloak/HTTP 读取本人当前、历史、批次成员与编排详情，未授作业或凭据能力。46 个读取与拒绝请求、正规平台管理员 8 个读取请求通过。当前资料响应经全局拦截器脱敏，跨 owner/空间、凭据、作业和写请求保持拒绝。

按本轮限定授权，single/range 服务与共享 owner helper 在 enforce 使用已验证 isPlatformManager 判断跨 owner 管理，未标注 enforce 的旧模式保留原 admin 行为。4 套 54 项、生产类型检查、真实 PG 加 provider 阻断替身及统一 API/worker 镜像复验均通过。三份生产源码与两运行镜像哈希一致，fixture 状态与作业数未变化。具体文件、版本与证据见API 报告（本机留档）<!-- ../../../reviews/2026-11-17-ui05-instance-api-readonly.md -->。

旧 admin 组合首先由服务层注入发现，真实 enforce OIDC 会规范化普通角色，初轮真实 HTTP 已拒绝其它 owner。本轮没有确认真实 HTTP 越权。专用 UI05 元数据保留供实页，未创建真实云资源。前端、两主题、返回与原角色完整业务回归继续由主会话记录，源码未提交、未部署公网。
