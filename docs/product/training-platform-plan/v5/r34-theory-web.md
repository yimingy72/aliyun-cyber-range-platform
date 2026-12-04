# 第一份理论卷的 Web 流程

2026-11-18。正式入口由以下页面组成。页面共用两主题的标题、数据表、选择器、日期输入、确认弹窗及错误提示。

| 页面 | 路由 | 用途及权限 |
| --- | --- | --- |
| 试卷管理、题库管理 | `/admin/teaching/papers`、`/admin/teaching/questions` | 题库按 `teaching.question.read`，试卷按 `teaching.paper.read`。仅能读题的用户默认进平台题库 |
| 题目详情及编辑 | `/admin/teaching/questions/[id]` | `new` 代表新建。创建与维护要求 `teaching.question.manage`，现有对象额外遵循服务端允许动作 |
| 组卷 | `/admin/teaching/papers/[id]` | `new` 代表新建。保存需要 `teaching.paper.manage` 及 `teaching.question.read`。先输入卷名，卷内题目直接展示，候选在添加题目弹窗中勾选。调分、排序和移除在卷面完成 |
| 教师任务 | `/admin/teaching/tasks`、`/admin/teaching/tasks/[id]` | 创建位于 `new`。`teaching.task.read` 读取任务，`teaching.task.manage` 写入草稿并发布。仅具 `teaching.grade.read` 时通过成绩专用列表阅读本班考核，已判成绩在整场截止后自动对本人可见 |
| 学员入口及作答 | `/admin/assessment`、`/admin/assessment/[id]` | `[id]` 是任务，`?attempt=` 指向服务端返回的本人作答。学习中心及参与权限还要结合本人资格判断。刷新使用原轮次和服务器截止 |
| 本人成绩 | `/admin/assessment/records` | 只取学习接口已发布的成绩，按轮次查看各题分数和有效汇总成绩 |

老师先在我的题库保存题目，在我的试卷组卷，用“创建任务”固定选定卷的版本。教师可在发布前编辑草稿时段，核对预计人数、卷面分值及作答时长。发布后可在参加情况中找到尚未开始的具体学员。老师按本班读取权限查看参加情况与成绩。

学员选择答案后自动保存，快速修改多选时使用最近确认的服务器版本依次提交。保存失败时保留当前选择，可在原题重试。版本发生冲突时可核对已保存答案。交卷需确认，整场截止后可直接查看本人已判成绩。

实际页面在 `apps/web/app/admin/{teaching/content,teaching/tasks,assessment}`。实现组件、页面样式及客户端类型集中于 `apps/web/components/admin/theory`。考核的接口与服务端验证见[单班考核接口](r4-theory-assessment-implementation.md)。

本次使用隔离 Web 容器挂载当前源码，定向 TypeScript 检查和 12 项组件测试通过。用例覆盖同班组卷授权、跨班拆分授权、固定题目版本、修改时间后发布草稿、未开始名单、仅成绩权限发布、实际作答时长、自动保存、快速多选、失败保留与原轮次续答。测试日志在 `.tmp/theory-ui/container.log`。主代理另外复核了两主题的真实师生流程及 64 项导航和组件测试。随后沿用工作台的右下角通知显示发布回执，在两个主题实际关闭通知时，参加名单的表头位移均为 0px。源码未提交。实页验收（本机留档）<!-- ../../../reviews/2026-11-18-first-class-theory-assessment.md -->
