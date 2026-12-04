# P0 授权基线与迁移对照

日期：2026-11-12。基线提交：`93a20155`（`codex/keycloak-native-mcp`）。本文件记录切换前的真实授权点、旧账号映射和回退方式。`PLATFORM_RBAC_MODE` 默认 `off`，靶场放行仍走 Keycloak 的 `admin`/`user`。

## 旧角色会变成什么

| 当前身份 | 迁移结果 | 明确不改变 |
| --- | --- | --- |
| Keycloak 客户端角色 `admin`，或库里的 `admin` / `isPlatformManager` | `platform_admin`，平台范围 | 不改 `PlatformUser.id`、OIDC subject、资源 `ownerUserId`、原来的 `cloudWorkspaceId` |
| Keycloak 客户端角色 `user`，且只有一个群组，并与库里的主空间一致 | `range_author`，范围就是该空间；写入一条成员记录 | 不获得老师或学员权限 |
| 群组缺失、多个群组，或群组与库里的主空间不一致 | 不授予靶场写权限，记入 `workspace_mismatch` 或 `ambiguous_workspace` | 不改历史空间来“修好”登录 |
| `disabled` | 不写有效授权，记入 `disabled_kept` | 不删除账号 |
| 数据库投影没有 Keycloak 复核 | `source=database_role` | 不能据此打开 `enforce` |

老师不自动包含靶场制作者。学员可以没有云空间。平台管理员仍然受资源引用、状态和删除确认约束。

## 仍由旧逻辑放行的位置

- `KeycloakIdentityService.resolve`：只接受客户端 `admin`/`user`；普通用户必须正好有一个已映射工作空间。
- `OidcPrincipalResolver`：`off`/`shadow` 仍走上面的结果。提升为管理员时不回写主空间。`enforce` 才改走平台授权，并先确认 Keycloak 账号仍启用。
- `AdminAuthGuard`：未列入普通用户路由的接口要求 `role=admin`。新增的教学、导入和角色路由允许已登录用户进入，再由平台授权决定。
- `delegated-api-scopes.ts` 与 `apps/mcp/src/auth.ts`：`admin` 与 `user` 的 OAuth scope 分开。只有 `enforce` 且会话模块不含 `range` 时，MCP 才拒绝。
- `cloud-workspaces.service.ts`：`off` 时管理员看全部空间，普通用户只看主空间。`enforce` 时普通用户只看成员表里的空间，空间 A 的授权不会变成空间 B 的写权限。
- 云账号、基础配置、账单绑定、资源告警：继续要求 `isPlatformManager`。
- 实例、模板、编排：`role=admin` 才跨所有者；普通用户仍受 `ownerUserId` 约束。
- 网页账单入口仍只给管理员。样稿里的“本人费用”没有新增授权。
- 统一登录模式下，旧的账号写控制器保持不注册。开通账号使用独立的 `KEYCLOAK_PROVISIONER_*` 客户端。

## 验证

已覆盖：空间授权不能拼接、最后一位平台管理员不能撤销、旧账号映射、无空间学员在 `enforce` 下登录、班级共管、导入分类和临时凭据不进结果文件。

未在本次执行：隔离 PostgreSQL 上的迁移并发、真实 Keycloak 开通、三主题浏览器回归。PostgreSQL 约束和 Keycloak 开通需要在隔离环境另跑，不能把模块单测当成切换验收。

## 切换与回退

1. 部署迁移。它只增加表和投影授权，不删除用户或资源。
2. 用 Keycloak 实况复核投影。有差异的账号保持拒绝，不把两套允许结果合并。
3. 确认差异可以接受后，把 `PLATFORM_RBAC_MODE` 设为 `enforce`。API、网页和 MCP 同时使用平台授权。
4. 回退时把该值设回 `off`。不要删除新表。已经创建的学员在旧模式没有客户端角色，不能登录；账号和班级数据保留。
5. 不要把代码退回到只认识 `admin`/`user` 的镜像，除非还没有需要登录的新角色账号。
