# 页面覆盖

2026 年 12 月 2 日。仓库有 48 个 `page.tsx` 入口。下表注明实际访问、配对计时、兼容跳转和认证回调。动态路由以已打开的业务对象为准。

| 路由 | 验证方式 | 实测范围 |
| --- | --- | --- |
| `/admin/callback` | 认证流程实测，未独立配对 | 5/5 角色登录流程通过，独立页面性能未测 |
| `/admin/login` | 认证流程实测，未独立配对 | 5/5 角色登录流程通过，独立页面性能未测 |
| `/admin/account` | 改后实测，未配对 | 独立入口 1/2 次可用或明确拦截 |
| `/admin/assessment/[id]` | 实测配对 | 10/10 对，非空 10/10。生产采样 36 次，仍按页面、角色和轮次配对统计 |
| `/admin/assessment` | 实测配对 | 3/3 对，非空 3/3。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/assessment/practice` | 实测配对 | 3/3 对，非空 3/3。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/assessment/records` | 实测配对 | 4/4 对，非空 4/4。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/billing/classes` | 实测配对、缺非空数据 | 1/1 对，非空 0/1 |
| `/admin/billing` | 实测配对 | 1/1 对，非空 1/1 |
| `/admin/image-center` | 实测配对、改后实测，未配对 | 4/4 对，非空 4/4。独立入口 1/1 次可用或明确拦截。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/instances` | 实测配对、改后实测，未配对 | 6/6 对，非空 3/6。独立入口 1/1 次可用或明确拦截。含空态 3/6 对。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/workbench |
| `/admin/ranges/[rangeId]` | 实测配对 | 2/2 对，非空 2/2。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/ranges` | 实测配对 | 4/4 对，非空 1/4。含空态 3/4 对 |
| `/admin/resource-alerts` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/billing |
| `/admin/scenarios/[scenarioId]` | 实测配对、改后实测，未配对 | 2/2 对，非空 2/2。独立入口 1/1 次可用或明确拦截。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/scenarios` | 实测配对 | 6/6 对，非空 6/6。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/settings/cloud` | 改后实测，未配对 | 独立入口 1/1 次可用或明确拦截。同页兼容入口，URL 保持原路径 |
| `/admin/teaching/billing` | 实测配对、改后实测，未配对、缺非空数据 | 1/1 对，非空 0/1。独立入口 1/1 次可用或明确拦截 |
| `/admin/teaching/classes/[classId]` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/classes` | 实测配对 | 9/9 对，非空 9/9。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/content` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/teaching/papers?view=platform-papers |
| `/admin/teaching/content/papers/[id]` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/teaching/papers/cmx4rk9mp0013p701rjy8xzvx?returnTo=%2Fadmin%2Fteaching%2Fpapers%3Fview%3Dmine-papers |
| `/admin/teaching/content/questions/[id]` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/teaching/questions/cmx4rk9lr000yp7019uakjo8s?returnTo=%2Fadmin%2Fteaching%2Fquestions%3Fview%3Dplatform-questions |
| `/admin/teaching/imports/[batchId]` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截 |
| `/admin/teaching/imports/new` | 改后实测，未配对 | 独立入口 1/1 次可用或明确拦截 |
| `/admin/teaching/imports` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截 |
| `/admin/teaching/instances` | 实测配对、缺非空数据 | 1/1 对，非空 0/1 |
| `/admin/teaching/learners/[learnerId]` | 实测配对 | 1/1 对，非空 1/1 |
| `/admin/teaching/learners` | 实测配对 | 7/7 对，非空 7/7。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/papers/[id]` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/papers` | 实测配对 | 8/8 对，非空 1/8。含空态 7/8 对 |
| `/admin/teaching/questions/[id]` | 实测配对、改后实测，未配对、兼容跳转 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截。落点 /admin/teaching/questions?create=1。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/questions` | 实测配对 | 7/7 对，非空 7/7 |
| `/admin/teaching/ranges` | 实测配对、缺非空数据 | 1/1 对，非空 0/1 |
| `/admin/teaching/tasks/[id]` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截 |
| `/admin/teaching/tasks` | 实测配对 | 9/9 对，非空 9/9。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/teaching/teachers` | 实测配对 | 1/1 对，非空 1/1 |
| `/admin/users` | 改后实测，未配对 | 独立入口 1/1 次可用或明确拦截。Keycloak 模式下旧入口明确拦截 |
| `/admin/workbench/accounts/[accountId]` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/workbench/accounts?page=1&pageSize=20 |
| `/admin/workbench/accounts` | 实测配对 | 3/3 对，非空 3/3。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/workbench/audit` | 实测配对 | 1/1 对，非空 1/1 |
| `/admin/workbench` | 实测配对 | 4/4 对，非空 4/4。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/workbench/roles/[roleId]` | 实测配对、改后实测，未配对 | 1/1 对，非空 1/1。独立入口 1/1 次可用或明确拦截。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/workbench/roles/new` | 改后实测，未配对 | 独立入口 1/1 次可用或明确拦截 |
| `/admin/workbench/roles` | 实测配对 | 1/1 对，非空 1/1。生产采样 12 次，仍按页面、角色和轮次配对统计 |
| `/admin/workbench/settings` | 实测配对 | 1/1 对，非空 1/1 |
| `/` | 改后实测，未配对、兼容跳转 | 独立入口 1/1 次可用或明确拦截。落点 /admin/workbench |
