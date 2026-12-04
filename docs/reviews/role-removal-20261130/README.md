# 自定义角色删除验收

2026 年 11 月 30 日。本机 `13521` 的 Web 镜像为 `375ef60c3cd7`，API 为 `ec725d46d2f3`。管理员从「工作台」的「角色权限」打开自定义角色的三点菜单，再查看「删除角色」。弹窗列出关联账号及授权范围。确认强制删除时撤销该角色的授权，保留账号、其他授权和历史。[用户决定](../../product/training-platform-plan/decisions.md#2026-11-30-自定义角色删除)

| 实页 | 赛璐璐 | 数据密集 |
| --- | --- | --- |
| 共享预览原有角色，核对后取消 | 1100 × 850（本机留档）<!-- shared-cel.png --> | 1440 × 850（本机留档）<!-- shared-data-dense.png --> |
| 受控示例里的两个账号，同宽对照 | 1100 × 850（本机留档）<!-- cel-1100-two-accounts.png --> | 1100 × 850（本机留档）<!-- data-dense-1100-two-accounts.png --> |
| 受控示例里的名单变更提示 | 冲突提示（本机留档）<!-- fixture-conflict-cel.png --> | 冲突提示（本机留档）<!-- fixture-conflict-data-dense.png --> |

**共享预览。** 真实管理员在两套主题都打开同一个已有自定义角色。服务端返回 1 个关联账号，浏览器核对了名单中的名字，截图遮盖了该账号行。默认焦点在「取消」，关闭后回到原行三点按钮，原角色仍在列表。两个主题的预置角色菜单均无删除入口。共享预览中的角色写入为 0。浏览器记录（本机留档）<!-- all-browser-results.json -->

**受控浏览器用例。** 两主题均验证了读取期间禁用确认、同一账号的两个授权范围、首次强制删除时返回 409、重新核对后显示由 2 人变为 3 人的名单，以及再次明确确认后才显示删除成功。范围超出列宽时，通过键盘聚焦可以读取完整提示。示例账号和删除响应均由浏览器拦截提供，共享环境没有接收这些删除请求。赛璐璐示例（本机留档）<!-- fixture-multiple-cel.png --> · 数据密集示例（本机留档）<!-- fixture-multiple-data-dense.png --> · 补充浏览器记录（本机留档）<!-- fixture-browser-results.json -->

同宽对照使用独立夹具，另在 1100 和 1600 像素下量测两主题。短名单及分页长名单的弹窗均居中，宽 544 像素，保留取消与确认按钮。同宽量测（本机留档）<!-- fixture-layout-results.json -->

**数据库与定向回归。** 最终镜像通过 5 套 Web 定向 89/89、隔离 PostgreSQL 授权 15/15，以及另选的账号定向 5/5。数据库用例覆盖确认过的去重名单、跨空间保护、并发授予、事务内重新鉴权、历史记录保留，以及在途账号操作恢复后不会重新授予已删除角色。本机 PostgreSQL 已应用本批唯一迁移 `20261130010000_role_deletion_assignment_history`，部署日志确认项目共 98 条迁移均已应用。源码位于实施树的 `packages/database/prisma/migrations/20261130010000_role_deletion_assignment_history/migration.sql`。

**最终文字复核。** 「云靶场平台概览」已按回传材料完成文字复核。隔离 PostgreSQL 授权套件通过的 15 项中，并发撤销用例确认两个请求只有一个成功，保留最后一名有效平台管理员。跨范围用例确认角色一旦包含当前管理范围外的授权，整单删除请求会被拒绝，原授权仍有效，响应不披露范围外账号。[serializes simultaneous last-administrator revocations in actual transactions](../../../apps/api/test/authorization-postgres.e2e-spec.ts#L71) · [blocks deletion across the current workspace without returning outside accounts, including globally visible administrators](../../../apps/api/test/authorization-postgres.e2e-spec.ts#L171)

**本机恢复。** 电脑重启后 Web 仍运行，随后恢复原已停止的 PostgreSQL、Keycloak、API 和 worker。切换新镜像前后，平台管理员、教学管理员、教师、靶场制作者和学员都用真实账号进入各自默认页。源码未提交，本批仅在本机运行。[本机进度](../../product/training-platform-plan/progress.md)
