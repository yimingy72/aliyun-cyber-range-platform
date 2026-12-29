# 平台账号、OIDC 与 RBAC 治理边界

本页说明综合靶场平台账号体系、Keycloak OIDC 鉴权与自定义角色 RBAC 在 MCP 中的生效规则与操作边界。

## 认证与权限生效机制

1. **Keycloak OIDC 统一认证**：MCP Gateway 仅接受经 OIDC 签发或 OAuth Broker 签发的合法 Bearer token，下游通过 Token Exchange / 受签委托保持原始调用者身份，无静态 Bearer 或共用超级 token。
2. **动态工具可见性与双层鉴权**：
   - 在 `rbacMode=enforce` 下，会话工具列表与每次 `tools/call` 同时受 OAuth scopes、平台 `isPlatformManager` 标记及真实 `requiredPermissions` 约束。
   - 教师角色仅可见教学只读工具（`cyber-range-teaching`）；靶场制作员可见镜像/模板/实例/编排与任务工具；管理员级工具（云工作空间、账单、共享网络、巡检回收等）严格要求 `isPlatformManager=true`。
   - 学员账号（Learner）不具备 `platform.mcp.use` 权限，无法接入 MCP Gateway。
3. **工作空间隔离校验**：普通用户仅能访问绑定工作空间；显式请求头 `x-cloud-workspace-id` 若与当前非管理员绑定空间不一致，会被网关直接以 HTTP 403 拒绝。

## Web 控制台与 Keycloak 写操作边界

- 旧版基于本地表的账号管理 MCP 工具已下线并移除；平台不再通过 MCP 提供创建/修改/删除平台账号或直接修改 RBAC 角色授权的写工具。
- 以下治理操作均在 **Keycloak 管理台** 或 **平台 Web 系统设置 / 权限管理页** 完成：
  - 新增/停用/重置平台管理员、靶场制作员、靶场管理员、教师与教学管理员账号
  - 创建/编辑自定义角色与细粒度权限授予/覆盖（含 `platform.mcp.use`、`platform.mcp.manage`）
  - 分配用户默认云账号工作空间与权限组
- 若调用 MCP 返回 `FORBIDDEN` 或目标工具未出现在当前会话 `tools/list`，直接向用户说明缺失的权限或角色归属并停止，严禁尝试绕过鉴权。
