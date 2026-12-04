# 2026 年 12 月 3 日最终构建路由验收

交付入口为 `13521/__preview/release`，`13542` 为内部监听端口。交付入口返回与内部监听端口相同的构建标识 `G4QxPjXVviZmDdREt5p4d`。数据来自本机 API `13501` 的实际读取。沿用首轮清单的五个角色、逐条主题和 13 个动态样本。 [首轮清单](../platform-maintenance-20261202/routes.md)

## 交付入口登录复核（13521）

在全新的赛璐璐浏览器会话访问 `13521/__preview/release`，选择器返回 HTTP 302 并设置 release cookie。随后匿名直达 `/admin/login`，本机 Keycloak 返回 HTTP 200 并显示登录表单。

演示学员正常登录后，浏览器自然经过 `13521` 的 `/admin/callback`，文档和令牌交换均返回 HTTP 200。随后进入 `/admin/assessment`，考核列表读取返回 HTTP 200，「我的考核」和列表可见。落地时仍选中 release，浏览器 JS 异常为 0。

## 内部构建直达覆盖（13542）

原走查先通过 `13521` 建立五个角色的演示会话，再使用各自的隔离浏览器上下文只读访问 `13542`。登录入口另以匿名会话直达。

| 项目 | 数量 |
| --- | ---: |
| 清单条目 | 48 |
| 实际直达覆盖 | 47/48（97.9%） |
| 显示业务内容 | 33 |
| 显示合法空态 | 5 |
| 完成预期跳转 | 7 |
| 预期拒绝 | 1 |
| 意外拒绝 | 0 |
| 内部直连登录失败 | 1 |
| 无样本 | 0 |
| 回调未单独直达 | 1 |
| 原动态样本验证 | 13/13 |

45 条业务入口或跳转通过，另有 1 条预期拒绝。已访问入口中赛璐璐 23 条，数据密集 24 条。观察到的浏览器 JS 异常和持续加载均为 0。

## 内部端口登录记录

在两个独立匿名会话直连 `13542` 的 `/admin/login`，登录文档均返回 HTTP 200。随后本机 Keycloak 授权页返回 HTTP 400，提示 `redirect_uri` 参数无效。当时提交的回调地址为 `http://127.0.0.1:13542/admin/callback`。

## 逐条记录

第 10、13 项含 `13521` 交付入口的登录复核证据。其余记录来自 `13542` 直达走查。

| # | 路由入口 | 原角色 | 主题 | 实际结果 | 页面或落点 |
| ---: | --- | --- | --- | --- | --- |
| 1 | `/` | 平台管理员 | 赛璐璐 | 预期跳转 | → `/admin/workbench` · 平台工作台与业务表格可见 |
| 2 | `/admin` | 平台管理员 | 赛璐璐 | 预期跳转 | → `/admin/workbench` · 平台工作台与业务表格可见 |
| 3 | `/admin/account` | 平台管理员 | 数据密集 | 业务内容 | 账号资料与修改密码入口可见 |
| 4 | `/admin/assessment` | 学员 | 数据密集 | 业务内容 | 我的考核与业务表格可见 |
| 5 | `/admin/assessment/[id]` | 学员 | 数据密集 | 业务内容 | 原已结束考核的开放时间和作答安排可见（原样本） |
| 6 | `/admin/assessment/practice` | 学员 | 赛璐璐 | 业务内容 | 我的练习与业务表格可见 |
| 7 | `/admin/assessment/records` | 学员 | 数据密集 | 业务内容 | 成绩与记录表格可见 |
| 8 | `/admin/billing` | 平台管理员 | 数据密集 | 业务内容 | 账单费用与业务表格可见 |
| 9 | `/admin/billing/classes` | 平台管理员 | 赛璐璐 | 合法空态 | 班级费用显示「当前条件下没有费用记录」 |
| 10 | `/admin/callback` | 平台管理员 | 赛璐璐 | 未单独直达 | `13521` 的学员登录自然经过回调，文档返回 HTTP 200 |
| 11 | `/admin/image-center` | 平台管理员 | 赛璐璐 | 业务内容 | 镜像中心与业务表格可见 |
| 12 | `/admin/instances` | 靶场制作者 | 赛璐璐 | 合法空态 | 实例管理显示「暂无实例」 |
| 13 | `/admin/login` | 学员 | 赛璐璐 | 交付入口通过 | `13521` release 完成登录并进入「我的考核」。`13542` 内部直连收到 Keycloak HTTP 400 |
| 14 | `/admin/ranges` | 平台管理员 | 数据密集 | 业务内容 | 编排实例与业务表格可见 |
| 15 | `/admin/ranges/[rangeId]` | 平台管理员 | 数据密集 | 业务内容 | 实例详情与业务表格可见（原样本） |
| 16 | `/admin/resource-alerts` | 平台管理员 | 数据密集 | 预期跳转 | → `/admin/billing` · 账单费用与业务表格可见 |
| 17 | `/admin/scenarios` | 靶场制作者 | 数据密集 | 业务内容 | 编排中心与业务表格可见 |
| 18 | `/admin/scenarios/[scenarioId]` | 靶场制作者 | 数据密集 | 业务内容 | 原公开拓扑详情可见（原样本） |
| 19 | `/admin/settings/cloud` | 平台管理员 | 数据密集 | 业务内容 | 基础配置与业务表格可见 |
| 20 | `/admin/teaching/billing` | 平台管理员 | 数据密集 | 合法空态 | 账单费用显示「当前条件下没有费用记录」 |
| 21 | `/admin/teaching/classes` | 教师 | 赛璐璐 | 业务内容 | 班级管理与业务表格可见 |
| 22 | `/admin/teaching/classes/[classId]` | 教师 | 赛璐璐 | 业务内容 | 原班级的学员管理列表可见（原样本） |
| 23 | `/admin/teaching/content` | 教师 | 赛璐璐 | 预期跳转 | → `/admin/teaching/papers?view=mine-papers` · 首轮会话状态下显示「我的试卷」。新会话落到 `/admin/teaching/papers` 并显示「平台试卷」 |
| 24 | `/admin/teaching/content/papers/[id]` | 教师 | 数据密集 | 预期跳转 | → `/admin/teaching/papers/[id]` · 原试卷详情弹窗可见（原样本） |
| 25 | `/admin/teaching/content/questions/[id]` | 教师 | 赛璐璐 | 预期跳转 | → `/admin/teaching/questions/[id]` · 原理论题编辑弹窗可见（原样本） |
| 26 | `/admin/teaching/imports` | 教师 | 赛璐璐 | 业务内容 | 导入记录与业务表格可见 |
| 27 | `/admin/teaching/imports/[batchId]` | 教师 | 数据密集 | 业务内容 | 学员导入进度与业务表格可见（原样本） |
| 28 | `/admin/teaching/imports/new` | 教师 | 赛璐璐 | 业务内容 | 初始导入表单与选择文件入口可见 |
| 29 | `/admin/teaching/instances` | 教师 | 赛璐璐 | 合法空态 | 教学实例管理显示「暂无当前实例」 |
| 30 | `/admin/teaching/learners` | 教师 | 数据密集 | 业务内容 | 学员管理与业务表格可见 |
| 31 | `/admin/teaching/learners/[learnerId]` | 教师 | 数据密集 | 业务内容 | 原学员详情和账号操作入口可见（原样本） |
| 32 | `/admin/teaching/papers` | 教师 | 赛璐璐 | 业务内容 | 试卷管理与业务表格可见 |
| 33 | `/admin/teaching/papers/[id]` | 教师 | 赛璐璐 | 业务内容 | 原试卷详情弹窗可见（原样本） |
| 34 | `/admin/teaching/questions` | 教师 | 数据密集 | 业务内容 | 题库管理与业务表格可见 |
| 35 | `/admin/teaching/questions/[id]` | 教师 | 数据密集 | 业务内容 | 原理论题编辑弹窗可见（原样本） |
| 36 | `/admin/teaching/ranges` | 教师 | 数据密集 | 合法空态 | 教学编排实例显示「暂无当前实例」 |
| 37 | `/admin/teaching/tasks` | 教师 | 数据密集 | 业务内容 | 班级任务与业务表格可见 |
| 38 | `/admin/teaching/tasks/[id]` | 教师 | 赛璐璐 | 业务内容 | 原班级任务详情和学员名单可见（原样本） |
| 39 | `/admin/teaching/teachers` | 教学管理员 | 数据密集 | 业务内容 | 教师管理与业务表格可见 |
| 40 | `/admin/users` | 平台管理员 | 赛璐璐 | 预期拒绝 | 页面显示「当前账号没有此页面的访问权限」 |
| 41 | `/admin/workbench` | 平台管理员 | 赛璐璐 | 业务内容 | 平台工作台与业务表格可见 |
| 42 | `/admin/workbench/accounts` | 平台管理员 | 赛璐璐 | 业务内容 | 平台用户与业务表格可见 |
| 43 | `/admin/workbench/accounts/[accountId]` | 平台管理员 | 数据密集 | 预期跳转 | → `/admin/workbench/accounts?page=1&pageSize=20` · 原账号详情弹窗可见（原样本） |
| 44 | `/admin/workbench/audit` | 平台管理员 | 数据密集 | 业务内容 | 操作记录与业务表格可见 |
| 45 | `/admin/workbench/roles` | 平台管理员 | 赛璐璐 | 业务内容 | 角色权限与业务表格可见 |
| 46 | `/admin/workbench/roles/[roleId]` | 平台管理员 | 数据密集 | 业务内容 | 原角色详情及权限入口可见（原样本） |
| 47 | `/admin/workbench/roles/new` | 平台管理员 | 赛璐璐 | 业务内容 | 创建角色表单可见 |
| 48 | `/admin/workbench/settings` | 平台管理员 | 赛璐璐 | 业务内容 | 基础配置与业务表格可见 |
