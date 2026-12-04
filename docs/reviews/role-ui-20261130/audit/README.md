# 2026-11-30 平台操作记录对象核对

平台管理员从工作台「操作记录」确认每条操作影响的业务对象。同一个编号可同时属于账号、角色、班级、试卷和任务。账号详情中的「针对此账号的近期操作」按事件目标归集，涵盖该账号实际获得或被撤销的角色授权。每行的操作者取发起该条事件的账号，显示姓名或用户名，无法辨认时显示「未记录」。

| 审计目标 | 对象依据 | 列表辨认 |
| --- | --- | --- |
| 平台账号、学员账号 | `platform_account` 或 `teaching_learner` 的目标编号。旧 `platform_authorization` 中的 `platform_account_workspace_bind` 同样指向账号 | 优先用事件中的姓名或登录名，其次用该真实账号的名称或登录名 |
| 角色 | `platform_authorization` 中的角色创建、编辑或删除，目标编号是角色编号 | 优先用事件中的角色名称，其次用该角色当前名称 |
| 角色授权 | `platform_authorization` 中的角色授予或撤销，目标编号是授权编号，事件的 `userId` 是被授权账号 | 角色名称或角色键及被授权账号。详情另有被授权账号完整编号 |
| 班级、题目、试卷、班级任务 | 各自的 `teaching_class`、`theory_question`、`theory_paper` 和 `theory_assessment` 事件 | 使用事件已有的业务名称或标题。没有名称时显示对象类型及短编号 |
| 教学实例、名单导入、批量重置密码 | 各自的实例、导入和批量密码事件 | 对象类型和短编号 |

时间、操作者、动作、结果与详情使用原有记录。详情显示完整目标编号和白名单中的非敏感差异。创建、编辑、发布任务的动作标签使用「班级任务」，适用于考核和练习，也继续读取原有动作值。平台操作记录仍由服务端核验有效平台管理员身份。账号和角色名称读取按页批量完成。班级、题目、试卷、任务和实例的历史事件只使用审计记录里的字段，不为填充显示名称查询业务资料。密码、凭据、Flag、答案、请求散列及未批准字段不进入展示内容。

代码位于 `apps/api/src/identity/platform-audit-view.ts`、`apps/api/src/identity/platform-accounts.service.ts` 和 `apps/web/components/admin/platform-audit-screen.tsx`。原审计表、事件写入及时间和对象筛选继续使用现有接口。

- API TypeScript 检查通过。隔离 PostgreSQL 的定向用例通过，覆盖编号碰撞、授权和撤销、旧版和新版空间绑定、普通老师拒绝访问及敏感字段过滤。用例位于 `apps/api/test/platform-accounts-postgres.e2e-spec.ts`，测试名为 `resolves audit targets by event kind and limits account history to the real account or grant`。
- Web 共用分页与账号管理套件合计 46 项通过。两种主题都验证单页保留条数摘要和每页条数设置，平台用户、角色及操作记录有多页时都能加载第二页。操作记录用例还核对对象类型、短编号、详情完整编号、敏感字段过滤，以及账号历史中的操作者姓名、用户名和缺失状态。测试文件为 `apps/web/components/admin/admin-pagination.test.tsx` 和 `apps/web/components/admin/platform-account-management.test.tsx`。最终 13521 实页在 1100 像素赛璐璐和 1440 像素数据密集下均将筛选放在一行，时间范围窗关闭回原按钮。

赛璐璐实页（本机留档）<!-- preview-cel-1100-list.png --> · 数据密集实页（本机留档）<!-- preview-data-dense-1440-list.png --> · 最终实测字段、控件位置和焦点（本机留档）<!-- ../forms.json -->
