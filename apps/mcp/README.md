# MCP Gateway

`apps/mcp` 为综合靶场平台（阿里云 / OpenStack）提供基于 DWS 托管框架哲学的 Streamable HTTP MCP 网关。入站使用 OIDC access token，下游通过 Token Exchange 保持同一用户身份；不使用静态 Bearer 或共用平台 API token。

配套渐进披露 MultiSkill 套件见 [skills/README.md](../../skills/README.md)。客户端接入与排错见 [MCP 客户端接入手册](../../docs/product/2026-07-15-MCP客户端接入示例.md)。

## 服务端点与 MCP Resources

| 路径 / URI | 方法 / 类型 | 用途 |
|---|---|---|
| `/mcp` | `POST` | Streamable HTTP MCP 请求；必须带 OIDC Bearer。 |
| `/healthz` | `GET` | 无认证健康检查，返回 `{"ok":true,"service":"mcp","mcpEnabled":...}`。 |
| `cyber-range://schema` | MCP Resource | Level 1：5 个业务领域概览与所属 Skill 清单。 |
| `cyber-range://schema/domains/{domain}` | MCP Resource | Level 2：单域精简工具清单（`cloud`/`instances`/`topology`/`teaching`/`platform`）。 |
| `cyber-range://schema/groups/{group}` | MCP Resource | Level 3：按分组 ID 或工具前缀筛选的精简工具清单。 |
| `cyber-range://schema/tools/{toolName}` | MCP Resource | Level 4：单工具完整叶契约（参数、约束、风险、确认语义与 annotations）。 |

## 渐进式 Schema CLI（零 `dist/` 直接运行）

```bash
# Level 1: 领域概览
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema --compact

# Level 2 / 3: 单域或前缀筛选
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema topology --compact
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema openstack --compact

# Level 4: 精确工具 + 窄字段投影
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema range_instance_node_reset --compact --fields effect,risk,confirmation,parameters,constraints

# 仅限 CI / 离线契约审计的全量导出
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema --all
```

## 托管工具框架与统一契约

1. **单一事实源**：所有 117 个受管工具均通过 `defineTool(...)` 直接绑定 `@aliyun-cyber-range/scenario-runtime` 中的 `MCP_TOOL_CATALOG`，自动同步 `title`、`adminOnly`、`annotations`（`readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`）与 `effect`/`risk`/`confirmation`/`domain`/`skill`。
2. **结构化错误与完整性元数据**：工具返回保持 `structuredContent: { result: ... }` 兼容；平台错误在 `{ result: { error: ... } }` 中执行严格凭据脱敏，并在 `_meta.errorClassification` 附加 DWS 风格分类（`validation`、`auth`、`permission`、`confirmation_required`、`not_found`、`conflict`、`rate_limit`、`upstream` 及 `retryable`/`hint`/`suggestions`）；列表与分页返回在 `_meta.completeness` 附加完整性证据（`total`/`count`/`page`/`pageSize`/`complete`/`hasMore`）。
3. **鉴权与工作空间隔离**：每次请求重新校验 OIDC 身份、RBAC 权限与运行时开关/禁用工具策略；显式 `x-cloud-workspace-id` 优先于默认工作空间，已受理异步任务冻结原云厂商、主账号与地域。

## 运行配置

| 变量 | 说明 |
|---|---|
| `MCP_HOST` / `MCP_PORT` | 监听地址与端口；Compose 为 `0.0.0.0:8787`。 |
| `PLATFORM_API_BASE_URL` | 下游平台 API 地址。 |
| `OIDC_ISSUER` / `OIDC_JWKS_URL` / `OIDC_TOKEN_ENDPOINT` | OIDC 签发者、验签 JWKS 与 Token Exchange 地址。 |
| `MCP_OIDC_CLIENT_ID` / `MCP_OIDC_CLIENT_SECRET` | Gateway confidential client 凭据，禁止写入日志或客户端配置。 |
| `MCP_OIDC_AUDIENCE` / `PLATFORM_API_AUDIENCE` | 入站 MCP 与下游 Token Exchange audience。 |
| `MCP_PUBLIC_URL` / `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` | 公开 `/mcp` 地址及严格 Host/Origin 允许列表。 |

## 容器化验证

```bash
COMPOSE_BAKE=false docker compose build mcp
docker compose up -d mcp
curl -fsS http://127.0.0.1:8787/healthz
```

协议 smoke 仅消费已有启用用户的 `MCP_BEARER_TOKEN`，默认查询只读平台模板，不自动登录、不创建付费云资源。
