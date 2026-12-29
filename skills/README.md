# Cyber Range Companion MultiSkill Suite

本目录提供与综合靶场平台 MCP Server 同源的 **DWS 风格渐进披露 MultiSkill 套件**（1 个轻量共享入口 + 5 个平级产品域 Skill），覆盖 `MCP_TOOL_CATALOG` 全部 117 个受管工具。

## Skill 清单

| Skill | 类别 | 覆盖范围 | 入口文档 |
|---|---|---|---|
| `cyber-range-shared` | `shared` | 共享最小执行契约、一级领域路由、跨领域编排、四层 Schema 发现、确认门禁与错误分类 | [SKILL.md](multi/cyber-range-shared/SKILL.md) |
| `cyber-range-cloud` | `product` | 云账号工作空间（阿里云 / OpenStack）、镜像中心与容器镜像、账单台账对账与单价查询（50 工具） | [SKILL.md](multi/cyber-range-cloud/SKILL.md) |
| `cyber-range-instances` | `product` | 独立实例单台与批次启停、预约改期、共享网络、VNC/凭据导出与镜像打包（22 工具） | [SKILL.md](multi/cyber-range-instances/SKILL.md) |
| `cyber-range-topology` | `product` | 多节点拓扑模板编排/校验/发布、编排实例启动/草稿预览应用/节点运维与回收（33 工具） | [SKILL.md](multi/cyber-range-topology/SKILL.md) |
| `cyber-range-teaching` | `product` | 教学班级、学员名单、题库、试卷、考核练习任务与学员实训实例查询（6 工具） | [SKILL.md](multi/cyber-range-teaching/SKILL.md) |
| `cyber-range-platform` | `product` | 异步开通/销毁任务证据与云审计事件、后台资源巡检、残留云资源告警回收及 RBAC/MCP 治理边界（6 工具） | [SKILL.md](multi/cyber-range-platform/SKILL.md) |

## 安装方式

### 方式一：本地安装脚本（推荐）

```bash
# 预览将要安装/更新的 Skill
bash scripts/skills/install-skills.sh --dry-run

# 安装到默认目录 ~/.agents/skills（支持 --dest 指定自定义目录）
bash scripts/skills/install-skills.sh

# 查看当前安装清单 / 卸载由本套件管理的目录
bash scripts/skills/install-skills.sh --list
bash scripts/skills/install-skills.sh --uninstall
```

### 方式二：通过 `npx skills` 安装

```bash
npx skills add ./skills/multi
```

## 渐进式 Schema 发现与同源校验

```bash
# 4 层渐进式查询（domains -> domain -> group -> leaf）
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema --compact
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema topology --compact
pnpm --filter @aliyun-cyber-range/mcp exec tsx src/main.ts schema range_instance_node_reset --compact --fields effect,risk,confirmation,parameters

# 校验 6 个 Skill 的预算、共享契约一致性、死链与 100% MCP_TOOL_CATALOG 双向同源
node scripts/skills/check-skill-contracts.mjs
```

更多 MCP 网关运行配置与 OIDC 鉴权说明见 [apps/mcp/README.md](../apps/mcp/README.md)。
