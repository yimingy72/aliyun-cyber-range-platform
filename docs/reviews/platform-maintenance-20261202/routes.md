# 2026 年 12 月 2 日首轮路由验收

使用 `/__preview/dev` 选中 `dev`，从 `http://127.0.0.1:13521` 进入。工作树为 `codex/unified-workbench-p0-p2`，HEAD `93a20155`，走查读取当时含既有未提交改动的开发预览。首轮为北京时间 21:46:31–21:47:51。

## 覆盖率

从 `apps/web/app` 的 `page` 文件归一出 48 条路由模板，逐项取得浏览器证据。38 条在原路由渲染，9 条为重定向或 OIDC 流程，1 条显示访问阻挡。13 个动态模板均取得本轮同角色可见列表或链接中的隔离样本。

主走查采用 Chrome 1440 × 900，赛璐璐和数据密集各分配 24 个路由入口。47 个入口有实页截图，另一个是实际登录中的瞬时回调。使用平台管理员、教学管理员、教师、靶场制作者和学员的隔离浏览器会话。

覆盖依据为现有逐页脚本、角色导航记录、本机私有账号表及当前读回。本轮只读，主题切换仅作用于验收会话。浏览器规则将网络范围限制到现有回环前端、API 和身份服务，业务请求限读取。

首轮截图联系表（本机留档）<!-- contact-sheet.png --> · [两项修复复查](README.md)

## 逐页记录

截图链接的编号对应联系表里的方格。

| 路由入口 | 角色 | 主题 | 结果 | 实际页面或样本 | 证据 |
| --- | --- | --- | --- | --- | --- |
| `/` | 平台管理员 | 赛璐璐 | 重定向 | → `/admin/workbench` · 平台工作台 | [源码](<../../../apps/web/app/page.tsx>) · 联系表 01（本机留档）<!-- contact-sheet.png --> |
| `/admin` | 平台管理员 | 赛璐璐 | 重定向 | → `/admin/workbench` · 平台工作台 | [源码](<../../../apps/web/app/admin/page.tsx>) · 联系表 02（本机留档）<!-- contact-sheet.png --> |
| `/admin/account` | 平台管理员 | 数据密集 | 已渲染 | 个人账号 | [源码](<../../../apps/web/app/admin/account/page.tsx>) · 联系表 03（本机留档）<!-- contact-sheet.png --> |
| `/admin/assessment` | 学员 | 数据密集 | 已渲染 | 我的考核 | [源码](<../../../apps/web/app/admin/assessment/page.tsx>) · 联系表 04（本机留档）<!-- contact-sheet.png --> |
| `/admin/assessment/[id]` | 学员 | 数据密集 | 已渲染 | Web 服务基础考核 · 使用已结束、无活动作答的考核。 · 样本 `/admin/assessment/〈对象标识〉` | [源码](<../../../apps/web/app/admin/assessment/[id]/page.tsx>) · 联系表 05（本机留档）<!-- contact-sheet.png --> |
| `/admin/assessment/practice` | 学员 | 赛璐璐 | 已渲染 | 我的练习 | [源码](<../../../apps/web/app/admin/assessment/practice/page.tsx>) · 联系表 06（本机留档）<!-- contact-sheet.png --> |
| `/admin/assessment/records` | 学员 | 数据密集 | 已渲染 | 成绩与记录 | [源码](<../../../apps/web/app/admin/assessment/records/page.tsx>) · 联系表 07（本机留档）<!-- contact-sheet.png --> |
| `/admin/billing` | 平台管理员 | 数据密集 | 已渲染 | 账单费用 | [源码](<../../../apps/web/app/admin/billing/page.tsx>) · 联系表 08（本机留档）<!-- contact-sheet.png --> |
| `/admin/billing/classes` | 平台管理员 | 赛璐璐 | 已渲染 | 班级费用 · 班级费用当前条件无记录。 | [源码](<../../../apps/web/app/admin/billing/classes/page.tsx>) · 联系表 09（本机留档）<!-- contact-sheet.png --> |
| `/admin/callback` | 平台管理员 | 赛璐璐 | 重定向 | → `/admin?returnTo=%2Fadmin%2Fworkbench` · 真实回调文档返回 HTTP 200。管理员经 `/admin` 落到 `/admin/workbench`。 | [源码](<../../../apps/web/app/(admin-auth)/admin/callback/page.tsx>) · [登录与回调](#登录与回调) |
| `/admin/image-center` | 平台管理员 | 赛璐璐 | 已渲染 | 镜像中心 | [源码](<../../../apps/web/app/admin/image-center/page.tsx>) · 联系表 11（本机留档）<!-- contact-sheet.png --> |
| `/admin/instances` | 靶场制作者 | 赛璐璐 | 已渲染 | 实例管理 · 靶场制作者当前视图为「暂无实例」。 | [源码](<../../../apps/web/app/admin/instances/page.tsx>) · 联系表 12（本机留档）<!-- contact-sheet.png --> |
| `/admin/login` | 学员 | 赛璐璐 | 重定向 | → `/realms/cyber-range/protocol/openid-connect/auth` · 直达返回 HTTP 200，进入隔离 Keycloak 登录表单。截图摄于填写前。 | [源码](<../../../apps/web/app/(admin-auth)/admin/login/page.tsx>) · 联系表 13（本机留档）<!-- contact-sheet.png --> · [登录与回调](#登录与回调) |
| `/admin/ranges` | 平台管理员 | 数据密集 | 已渲染 | 编排实例 | [源码](<../../../apps/web/app/admin/ranges/page.tsx>) · 联系表 14（本机留档）<!-- contact-sheet.png --> |
| `/admin/ranges/[rangeId]` | 平台管理员 | 数据密集 | 已渲染 | 实例详情 · 样本 `/admin/ranges/workbench-preview-instance-1` | [源码](<../../../apps/web/app/admin/ranges/[rangeId]/page.tsx>) · 联系表 15（本机留档）<!-- contact-sheet.png --> |
| `/admin/resource-alerts` | 平台管理员 | 数据密集 | 重定向 | → `/admin/billing` · 账单费用 | [源码](<../../../apps/web/app/admin/resource-alerts/page.tsx>) · 联系表 16（本机留档）<!-- contact-sheet.png --> |
| `/admin/scenarios` | 靶场制作者 | 数据密集 | 已渲染 | 编排中心 | [源码](<../../../apps/web/app/admin/scenarios/page.tsx>) · 联系表 17（本机留档）<!-- contact-sheet.png --> |
| `/admin/scenarios/[scenarioId]` | 靶场制作者 | 数据密集 | 已渲染 | UI05 公开只读拓扑 · 样本 `/admin/scenarios/ui05-readonly-published-template` | [源码](<../../../apps/web/app/admin/scenarios/[scenarioId]/page.tsx>) · 联系表 18（本机留档）<!-- contact-sheet.png --> |
| `/admin/settings/cloud` | 平台管理员 | 数据密集 | 已渲染 | 基础配置 · 旧入口直接渲染基础配置，保留访问地址。 | [源码](<../../../apps/web/app/admin/settings/cloud/page.tsx>) · 联系表 19（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/billing` | 平台管理员 | 数据密集 | 已渲染 | 账单费用 · 平台管理员可打开，班级费用当前条件无记录。 | [源码](<../../../apps/web/app/admin/teaching/billing/page.tsx>) · 联系表 20（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/classes` | 教师 | 赛璐璐 | 已渲染 | 班级管理 | [源码](<../../../apps/web/app/admin/teaching/classes/page.tsx>) · 联系表 21（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/classes/[classId]` | 教师 | 赛璐璐 | 已渲染 | Web 基础训练班 · 学员管理 · 样本 `/admin/teaching/classes/〈对象标识〉` | [源码](<../../../apps/web/app/admin/teaching/classes/[classId]/page.tsx>) · 联系表 22（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/content` | 教师 | 赛璐璐 | 重定向 | → `/admin/teaching/papers?view=mine-papers` · 试卷管理 | [源码](<../../../apps/web/app/admin/teaching/content/page.tsx>) · 联系表 23（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/content/papers/[id]` | 教师 | 数据密集 | 重定向 | → `/admin/teaching/papers/cmx4rk9mp0013p701rjy8xzvx` · 试卷管理 · 弹窗「卷面同步与练习重开 · 演示 1667d」 · 样本 `/admin/teaching/content/papers/cmx4rk9mp0013p701rjy8xzvx` | [源码](<../../../apps/web/app/admin/teaching/content/papers/[id]/page.tsx>) · 联系表 24（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/content/questions/[id]` | 教师 | 赛璐璐 | 重定向 | → `/admin/teaching/questions/cmx4rk9lr000yp7019uakjo8s` · 题库管理 · 弹窗「编辑理论题」 · 样本 `/admin/teaching/content/questions/cmx4rk9lr000yp7019uakjo8s` | [源码](<../../../apps/web/app/admin/teaching/content/questions/[id]/page.tsx>) · 联系表 25（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/imports` | 教师 | 赛璐璐 | 已渲染 | 导入记录 | [源码](<../../../apps/web/app/admin/teaching/imports/page.tsx>) · 联系表 26（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/imports/[batchId]` | 教师 | 数据密集 | 已渲染 | 学员导入进度 · 样本 `/admin/teaching/imports/〈对象标识〉` | [源码](<../../../apps/web/app/admin/teaching/imports/[batchId]/page.tsx>) · 联系表 27（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/imports/new` | 教师 | 赛璐璐 | 已渲染 | 导入学员 · 导入表单初始态，尚未选择文件。 | [源码](<../../../apps/web/app/admin/teaching/imports/new/page.tsx>) · 联系表 28（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/instances` | 教师 | 赛璐璐 | 已渲染 | 实例管理 · 教师当前视图为「暂无当前实例」。 | [源码](<../../../apps/web/app/admin/teaching/instances/page.tsx>) · 联系表 29（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/learners` | 教师 | 数据密集 | 已渲染 | 学员管理 | [源码](<../../../apps/web/app/admin/teaching/learners/page.tsx>) · 联系表 30（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/learners/[learnerId]` | 教师 | 数据密集 | 已渲染 | R12学员09e9f2010 · 样本 `/admin/teaching/learners/〈对象标识〉` | [源码](<../../../apps/web/app/admin/teaching/learners/[learnerId]/page.tsx>) · 联系表 31（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/papers` | 教师 | 赛璐璐 | 已渲染 | 试卷管理 · 直接选择「我的试卷」取得试卷详情样本。 | [源码](<../../../apps/web/app/admin/teaching/papers/page.tsx>) · 联系表 32（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/papers/[id]` | 教师 | 赛璐璐 | 已渲染 | 试卷管理 · 弹窗「卷面同步与练习重开 · 演示 1667d」 · 样本 `/admin/teaching/papers/cmx4rk9mp0013p701rjy8xzvx` | [源码](<../../../apps/web/app/admin/teaching/papers/[id]/page.tsx>) · 联系表 33（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/questions` | 教师 | 数据密集 | 已渲染 | 题库管理 | [源码](<../../../apps/web/app/admin/teaching/questions/page.tsx>) · 联系表 34（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/questions/[id]` | 教师 | 数据密集 | 已渲染 | 题库管理 · 弹窗「编辑理论题」 · 样本 `/admin/teaching/questions/cmx4rk9lr000yp7019uakjo8s` | [源码](<../../../apps/web/app/admin/teaching/questions/[id]/page.tsx>) · 联系表 35（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/ranges` | 教师 | 数据密集 | 已渲染 | 编排实例 · 教师当前视图为「暂无当前实例」。 | [源码](<../../../apps/web/app/admin/teaching/ranges/page.tsx>) · 联系表 36（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/tasks` | 教师 | 数据密集 | 已渲染 | 班级任务 | [源码](<../../../apps/web/app/admin/teaching/tasks/page.tsx>) · 联系表 37（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/tasks/[id]` | 教师 | 赛璐璐 | 已渲染 | Web 服务基础考核 · 样本 `/admin/teaching/tasks/〈对象标识〉` | [源码](<../../../apps/web/app/admin/teaching/tasks/[id]/page.tsx>) · 联系表 38（本机留档）<!-- contact-sheet.png --> |
| `/admin/teaching/teachers` | 教学管理员 | 数据密集 | 已渲染 | 教师管理 | [源码](<../../../apps/web/app/admin/teaching/teachers/page.tsx>) · 联系表 39（本机留档）<!-- contact-sheet.png --> |
| `/admin/users` | 平台管理员 | 赛璐璐 | 访问阻挡 | HTTP 200，壳层实际显示「当前账号没有此页面的访问权限」。Keycloak 模式停用旧入口。 | [源码](<../../../apps/web/app/admin/users/page.tsx>) · 联系表 40（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench` | 平台管理员 | 赛璐璐 | 已渲染 | 平台工作台 | [源码](<../../../apps/web/app/admin/workbench/page.tsx>) · 联系表 41（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/accounts` | 平台管理员 | 赛璐璐 | 已渲染 | 平台用户 | [源码](<../../../apps/web/app/admin/workbench/accounts/page.tsx>) · 联系表 42（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/accounts/[accountId]` | 平台管理员 | 数据密集 | 重定向 | → `/admin/workbench/accounts?page=1&pageSize=20` · 平台用户 · 弹窗「review-teacher-lifecycle」 · 最终列表已打开对应账号详情弹窗。 · 样本 `/admin/workbench/accounts/〈对象标识〉` | [源码](<../../../apps/web/app/admin/workbench/accounts/[accountId]/page.tsx>) · 联系表 43（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/audit` | 平台管理员 | 数据密集 | 已渲染 | 操作记录 | [源码](<../../../apps/web/app/admin/workbench/audit/page.tsx>) · 联系表 44（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/roles` | 平台管理员 | 赛璐璐 | 已渲染 | 角色权限 | [源码](<../../../apps/web/app/admin/workbench/roles/page.tsx>) · 联系表 45（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/roles/[roleId]` | 平台管理员 | 数据密集 | 已渲染 | UI05 公开素材只读 · 样本 `/admin/workbench/roles/role-operation-584fe8f5ff881fe08fbd33fedfd5fd2bb1779ce51d255f73cf48382d19a1e9dd` | [源码](<../../../apps/web/app/admin/workbench/roles/[roleId]/page.tsx>) · 联系表 46（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/roles/new` | 平台管理员 | 赛璐璐 | 已渲染 | 创建角色 | [源码](<../../../apps/web/app/admin/workbench/roles/new/page.tsx>) · 联系表 47（本机留档）<!-- contact-sheet.png --> |
| `/admin/workbench/settings` | 平台管理员 | 赛璐璐 | 已渲染 | 基础配置 | [源码](<../../../apps/web/app/admin/workbench/settings/page.tsx>) · 联系表 48（本机留档）<!-- contact-sheet.png --> |

## 加载复核

主走查记录的 164 个 API GET 均为 HTTP 200，就绪截图前请求已完成。考核清单的登录自然落地和单次已登录直达分别复核，各只读取一次考核列表。首轮在登录落地交接时记录到的两次列表读取未在这两种独立路径复现。

单独暂扣一次「实例历史」GET 时，赛璐璐的页头、列表选项和表头有位，顶栏出现进度线，读屏状态为「正在加载实例历史」。放行后状态消退并出现实际空态。

## 登录与回调

首轮的五个隔离角色均完成登录，浏览器经过返回 HTTP 200 的 `/admin/callback`。为核对登录入口，还以学员直达 `/admin/login`，该文档和本机 Keycloak 表单均返回 HTTP 200。登录提交经 HTTP 302 进入回调，随后落到「我的考核」。
