# 四层渐进 Schema 查询协议

综合靶场 MCP Server 将 `MCP_TOOL_CATALOG` 与运行时 Zod 输入 Schema 绑定为单一事实源，提供 **MCP Resources** 与 **CLI `schema` 命令**两套同源的渐进查询接口。Agent 严禁一次性把全部 117 个工具 Schema 注入上下文。

## 已知工具路径例外

当产品 Skill 的 Golden Route 或已加载 reference **已明确给出工具名与所需参数**时：

- 直接调用目标工具，无需先查第 1/2/3 层 Schema。
- 仅在参数字段、必填约束、`confirmation` 或 `risk` 不确定时，查一次该工具的第 4 层 leaf 窄投影。
- 收到 `UNKNOWN_TOOL` 时，优先使用错误返回的 `suggestion`/`suggestions`，其次检查已加载 Skill/reference；均无则报告契约漂移并停止，禁止拉取全量列表试探。

## 四层渐进查询

### 方式 A：MCP Resources（会话内优先）

| 层级 | Resource URI | 返回内容 |
|---|---|---|
| Level 1（领域概览） | `cyber-range://schema` | 5 个领域的 `domain`、`skill`、`toolCount`、`summary`、`groups` |
| Level 2（单域摘要） | `cyber-range://schema/domains/{domain}` | 指定领域（`cloud`/`instances`/`topology`/`teaching`/`platform`）工具精简列表（含 `effect`/`risk`/`confirmation`/`workspaceScoped`） |
| Level 3（分组/前缀） | `cyber-range://schema/groups/{group}` | 按分组 ID 或前缀（如 `openstack`、`range_instance`、`single_instance`、`billing`）筛选的精简列表 |
| Level 4（精确 Leaf） | `cyber-range://schema/tools/{toolName}` | 单个工具完整契约（`requiredScope`、`effect`、`risk`、`confirmation`、`annotations`、`parameters`、`constraints`、`useWhen`、`avoidWhen`） |

### 方式 B：CLI `schema` 命令（本地/脚本排障）

```bash
# Level 1：领域概览
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema --compact

# Level 2：指定领域
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema topology --compact

# Level 3：按分组或前缀筛选
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema openstack --compact

# Level 4：精确 Leaf + 窄字段投影（推荐）
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema range_instance_node_reset --compact --fields effect,risk,confirmation,parameters,constraints

# 全量导出：仅限 CI / 契约审计，普通业务任务严禁使用
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema --all
```

## `--all` 审计边界（强制）

- `queryMcpToolSchema` 默认拒绝未传 `includeAllForAudit: true` 的全量查询（返回 `ALL_SCHEMA_AUDIT_ONLY`）。
- `--all` 仅用于 CI 合同核对或离线基线比对；普通 Agent 任务严禁用 `--all` 做工具发现，也严禁把全量输出塞入对话上下文。

## 核心字段语义

- `effect`：`read` | `write` | `destructive`
- `risk`：`low` | `medium` | `high`
- `confirmation`：`not_required` | `user_required`（为 `user_required` 时必须先走 [confirmation.md](confirmation.md)）
- `workspaceScoped`：`true` 表示绑定当前 `cloudWorkspaceId`，ID 不得跨工作空间混用
- `constraints.strictUnknownKeysRejected`：`true` 表示后端与 MCP 均严格拒绝未声明字段
- `constraints.required`：必填字段列表

## 契约漂移处理

若某工具在文档与运行时 Schema 存在字段或安全语义冲突，一律以**运行时 Schema 与更保守确认策略**为准；无法安全确认时立即停止并向用户报告差异，不要凭经验猜测参数。
