# 全站只读加载与页头核对

2026 年 12 月 2 日。预览 http://127.0.0.1:13521，1440 × 900，赛璐璐主题。管理员、教师、学员各用独立真实登录上下文。

按 `apps/web/app` 枚举 48 个路由。51 个场景包括教师工作台、不同费用权限和平台／我的试卷。常规巡检访问了 46 个路由，另在数据密集主题实测了工作台基础配置，共单独访问 47 个。其中 46 个能打开真实页面或正常重定向，旧用户管理入口按权限拦截。13 个动态路由均以当前身份可读的真实对象打开。

主巡检后只补读管理员教学费用、教师“我的试卷”及其详情／旧别名、基础配置旧入口。就绪检查覆盖业务请求结束、内容区及试卷浮层加载标记消失。正常空态计为就绪。就绪页未发现残留可见骨架或加载文字，未记录业务 HTTP 错误或被阻止的业务写请求。

| 路由 | 身份 | 证据 | 状态 | 可见骨架／加载文字 | 实际 h1 | 实际副标题 | 地址、原因或补充 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| / | 平台管理员 | 重定向（浏览器） | 就绪 | 0／无 | 平台工作台 | 查看今日安排和未来 7 天的班级任务。 | 实际落点 /admin/workbench |
| /admin | 平台管理员 | 重定向（浏览器） | 就绪 | 0／无 | 平台工作台 | 查看今日安排和未来 7 天的班级任务。 | 实际落点 /admin/workbench |
| /admin/account | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 个人账号 | 查看登录账号和当前角色。 | — |
| /admin/assessment | 学员 | 浏览器取数 | 就绪 | 0／无 | 我的考核 | 查看考核安排，在开放时间内进入作答。 | — |
| /admin/assessment/[id] | 学员 | 浏览器取数 | 就绪 | 0／无 | 服务运行状态考核 | 核对开放时间，查看本次任务的作答安排。 | /admin/assessment/〈对象标识〉。ID 来源 /admin/learning/theory/tasks |
| /admin/assessment/practice | 学员 | 浏览器取数 | 就绪 | 0／无 | 我的练习 | 查看班级练习，继续作答或开始新一轮。 | — |
| /admin/assessment/records | 学员 | 浏览器取数 | 就绪 | 0／无 | 成绩与记录 | 按作答轮次查看提交时间和已公布的成绩。 | — |
| /admin/billing | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 账单费用 | 查看当前账期的费用归属和出账状态。 | — |
| /admin/billing/classes | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 班级费用 | 按原云账单的税前金额分币种汇总。本页已归属账单最近更新：—。 | — |
| /admin/callback | 平台管理员 | 仅源码 | 未巡检 | — | — | — | OAuth 中间回调需要一次性 code/state，登录过程自然经过，不作为独立业务页访问。apps/web/app/(admin-auth)/admin/callback/page.tsx |
| /admin/image-center | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 镜像中心 | 收录、导入和维护演练镜像资产。 | — |
| /admin/instances | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 实例管理 | 查看训练实例、批次和生命周期。 | — |
| /admin/login | 平台管理员 | 重定向（浏览器） | 就绪 | — | — | — | 通过真实登录入口跳转隔离 Keycloak 并成功返回工作台。 |
| /admin/ranges | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 编排实例 | 查看每套靶场的运行状态、访问入口和生命周期。 | — |
| /admin/ranges/[rangeId] | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 实例详情 | 查看节点状态、连接信息和运行拓扑。 | /admin/ranges/workbench-preview-instance-1。ID 来源 可见链接 /admin/ranges/workbench-preview-instance-1 |
| /admin/resource-alerts | 平台管理员 | 重定向（浏览器） | 就绪 | 0／无 | 账单费用 | 查看当前账期的费用归属和出账状态。 | 实际落点 /admin/billing |
| /admin/scenarios | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 编排中心 | 管理可复用的演练蓝图。 | — |
| /admin/scenarios/[scenarioId] | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 办公网基础拓扑 | 编辑节点、网段和连接关系。 | /admin/scenarios/workbench-preview-scene-office。ID 来源 可见链接 /admin/scenarios/workbench-preview-scene-office |
| /admin/settings/cloud | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 基础配置 | 管理云账号与当前工作空间，镜像同步覆盖凭据可访问的区域。 | 本轮仅核对旧入口普通加载和实际页头；工作台入口见本表的基础配置实测。 |
| /admin/teaching/billing | 教师 | 浏览器取数 | 无权 | 0／无 | — | — | 该教师身份实际无费用入口权限，随后由管理员成功打开。 |
| /admin/teaching/billing | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 账单费用 | 按原云账单的税前金额分币种汇总。本页已归属账单最近更新：—。 | 教师账号在该入口实际无权，补用具备费用读取权的管理员核对。 |
| /admin/teaching/classes | 教师 | 浏览器取数 | 就绪 | 0／无 | 班级管理 | 查看班级名册、任课教师和到期时间。 | 实际落点 /admin/teaching/classes?pageSize=20 |
| /admin/teaching/classes/[classId] | 教师 | 浏览器取数 | 就绪 | 0／无 | Web 基础训练班 · 学员管理 | 班级到期时间 2030-12-31 18:00 | /admin/teaching/classes/〈对象标识〉。ID 来源 /admin/teaching/classes |
| /admin/teaching/content | 教师 | 重定向（浏览器） | 就绪 | 0／无 | 试卷管理 | 查看平台和自己的试卷，核对题量与总分。 | 实际落点 /admin/teaching/papers |
| /admin/teaching/content/papers/[id] | 教师 | 重定向（浏览器） | 就绪 | 0／无 | 试卷管理 | 查看平台和自己的试卷，核对题量与总分。 | /admin/teaching/content/papers/cmx4rk9mp0013p701rjy8xzvx。实际落点 /admin/teaching/papers/cmx4rk9mp0013p701rjy8xzvx。浮层标题 卷面同步与练习重开 · 演示 1667d。ID 来自当前教师“我的试卷”实际列表响应。 |
| /admin/teaching/content/questions/[id] | 教师 | 重定向（浏览器） | 就绪 | 0／无 | 题库管理 | 按题型和标签查找理论题与实操题。 | /admin/teaching/content/questions/cmx4rk9lr000yp7019uakjo8s。实际落点 /admin/teaching/questions/cmx4rk9lr000yp7019uakjo8s。ID 来源 /admin/teaching/theory/questions |
| /admin/teaching/imports | 教师 | 浏览器取数 | 就绪 | 0／无 | 导入记录 | 按批次查看班级名单的导入结果。 | — |
| /admin/teaching/imports/[batchId] | 教师 | 浏览器取数 | 就绪 | 0／无 | 学员导入进度 | 查看每行的处理结果和需要修正的记录。 | /admin/teaching/imports/〈对象标识〉。ID 来源 /admin/teaching/imports |
| /admin/teaching/imports/new | 教师 | 浏览器取数 | 就绪 | 0／无 | 导入学员 | 选择班级并上传名单，核对预检结果后导入。 | — |
| /admin/teaching/instances | 教师 | 浏览器取数 | 就绪 | 0／无 | 实例管理 | 按班级、任务和学员查看当前及历史实例。 | — |
| /admin/teaching/learners | 教师 | 浏览器取数 | 就绪 | 0／无 | 学员管理 | 查看学员账号、所属班级和账号状态。 | — |
| /admin/teaching/learners/[learnerId] | 教师 | 浏览器取数 | 就绪 | 0／无 | 登录联测5b545ca3唯一 | 查看学员账号状态、所属班级和到期时间。 | /admin/teaching/learners/〈对象标识〉。ID 来源 /admin/teaching/learners |
| /admin/teaching/papers | 教师 | 浏览器取数 | 就绪 | 0／无 | 试卷管理 | 查看平台和自己的试卷，核对题量与总分。 | — |
| /admin/teaching/papers | 教师 | 浏览器取数 | 就绪 | 0／无 | 试卷管理 | 查看平台和自己的试卷，核对题量与总分。 | /admin/teaching/papers?view=mine-papers。补读页面原有的“我的试卷”正常视图，用现有对象覆盖详情。 |
| /admin/teaching/papers/[id] | 教师 | 浏览器取数 | 就绪 | 0／无 | 试卷管理 | 查看平台和自己的试卷，核对题量与总分。 | /admin/teaching/papers/cmx4rk9mp0013p701rjy8xzvx。浮层标题 卷面同步与练习重开 · 演示 1667d。ID 来自当前教师“我的试卷”实际列表响应。 |
| /admin/teaching/questions | 教师 | 浏览器取数 | 就绪 | 0／无 | 题库管理 | 按题型和标签查找理论题与实操题。 | — |
| /admin/teaching/questions/[id] | 教师 | 浏览器取数 | 就绪 | 0／无 | 题库管理 | 按题型和标签查找理论题与实操题。 | /admin/teaching/questions/cmx4rk9lr000yp7019uakjo8s。ID 来源 /admin/teaching/theory/questions |
| /admin/teaching/ranges | 教师 | 浏览器取数 | 就绪 | 0／无 | 编排实例 | 按班级、任务和学员查看当前及历史实例。 | — |
| /admin/teaching/tasks | 教师 | 浏览器取数 | 就绪 | 0／无 | 班级任务 | 查看各班的考核、练习和开放时间。 | — |
| /admin/teaching/tasks/[id] | 教师 | 浏览器取数 | 就绪 | 0／无 | 卷面同步与练习重开 · 演示 7472f（更新） | 查看任务安排、参加名单和学员成绩。 | /admin/teaching/tasks/〈对象标识〉。ID 来源 可见链接 /admin/teaching/tasks/〈对象标识〉 |
| /admin/teaching/teachers | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 教师管理 | 查看教师账号、启用状态和负责的班级。 | — |
| /admin/users | 平台管理员 | 浏览器取数 | 无权 | 0／无 | — | — | 实际显示权限封锁，h1 与副标题未渲染。源码在 Keycloak 模式停用该旧入口。 |
| /admin/workbench | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 平台工作台 | 查看今日安排和未来 7 天的班级任务。 | — |
| /admin/workbench | 教师 | 浏览器取数 | 就绪 | 0／无 | 教学工作台 | 查看今日安排和未来 7 天的班级任务。 | — |
| /admin/workbench/accounts | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 平台用户 | 查看工作人员的角色和学员的班级归属。 | 实际落点 /admin/workbench/accounts?page=1&pageSize=20 |
| /admin/workbench/accounts/[accountId] | 平台管理员 | 重定向（浏览器） | 就绪 | 0／无 | 平台用户 | 查看工作人员的角色和学员的班级归属。 | /admin/workbench/accounts/〈对象标识〉。实际落点 /admin/workbench/accounts?page=1&pageSize=20。ID 来源 /admin/identity/accounts |
| /admin/workbench/audit | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 操作记录 | 按操作者、操作对象和时间查找记录。 | — |
| /admin/workbench/roles | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 角色权限 | 查看角色可用的功能和授权范围。 | 实际落点 /admin/workbench/roles?search=&type=all&page=1&pageSize=20 |
| /admin/workbench/roles/[roleId] | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | UI05 公开素材只读 | 查看角色可用的功能和授权范围。 | /admin/workbench/roles/role-operation-584fe8f5ff881fe08fbd33fedfd5fd2bb1779ce51d255f73cf48382d19a1e9dd。ID 来源 /admin/authorization/roles |
| /admin/workbench/roles/new | 平台管理员 | 浏览器取数 | 就绪 | 0／无 | 创建角色 | 设置角色名称、可用功能和授权范围。 | — |
| /admin/workbench/settings | 平台管理员 | 浏览器专项 | 就绪 | 0／无 | 基础配置 | 绑定和切换云账号，镜像按可访问区域同步。 | 1100 px 数据密集。阿里云 4 个、腾讯云 0 个。工具栏和清单下方均已移除归属与历史入口。截图（本机留档）<!-- settings-1100.png --> |

## 缺口与证据范围

- 云账号清单在常规巡检中覆盖旧入口，在 1100 px 数据密集主题专项中覆盖工作台入口。
- `/admin/callback` 随真实 OAuth 登录自然经过。表中没有独立打开带一次性 code/state 的回调页，也没有采集其独立页头。
- `/admin/users` 实际显示权限封锁，记录为旧入口拦截。教师教学费用入口也显示无权，管理员补读该路由后正常就绪。
- 试卷目录默认平台视图没有可选 ID，“我的试卷”正常视图返回 9 条。试卷编辑链接和旧别名均已打开，浮层显示真实卷名，页面 h1 与副标题保留试卷目录文字。
- 学员任务详情选自已结束且没有活动作答的清单项。访问使用普通任务 URL，未点击开始作答。
- 题库另在 1100 px 数据密集主题下暂缓并释放一次真实列表请求。等待时顶栏下沿显示 2 px 细线，表头下方留白。数据返回后显示题目，顶栏细线消失。等待（本机留档）<!-- questions-loading-1100.png --> · 就绪（本机留档）<!-- questions-ready-1100.png -->
- 逐路由巡检采用 1440 × 900 赛璐璐主题，1100 px 数据密集主题用于上述两个专项。

## 依据与执行边界

账号解析沿用 `.tmp/role-ui-30-final/roles_live.py` 的本机预览账号来源，登录选择器沿用 `scripts/docker/check-r01-session.cjs`。历史覆盖资料参考 `docs/reviews/role-ui-20261130/roles/navigation.json` 和 `docs/reviews/platform-perf-20261202/routes.md`。动态 ID 来自本轮浏览器真实列表响应和页面链接。

临时脚本位于 `/tmp/navigation-lists-9937/sweep.cjs`。脚本使用独立无头 Chrome 上下文，结束后关闭浏览器。业务 API 只放行 GET／HEAD／OPTIONS，阻止云查询及敏感读取入口。没有保存、创建、删除、上传、开考或云操作。项目内只写入本覆盖证据。
