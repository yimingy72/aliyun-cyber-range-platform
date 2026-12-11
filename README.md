# 阿里云综合靶场竞赛平台

统一教学培训与综合靶场竞赛平台，面向平台管理员、教师、学员及自动化 Agent，提供覆盖在线拓扑编排、多云资源开通、镜像治理、教学考核、账单审计、平台备份恢复与 MCP 接入的一体化能力。平台将拓扑编排编译为 OpenTofu 执行规格，并由容器化后台 worker 异步执行云资源与教学作业。

> 默认的 `RANGE_PROVISIONER_MODE=opentofu` 会实际创建并计费云资源。仅在本地演练平台流程时，请在 `.env` 中显式设置 `RANGE_PROVISIONER_MODE=dry-run`，且不要填写真实云凭据。

## 平台核心能力

| 模块 | 核心能力 |
| --- | --- |
| 靶场编排与实训 | **编排中心**：在线编辑网络与云主机拓扑，支持草稿保存、版本发布、模板克隆与从模板生成综合靶场。<br>**编排实例**：管理综合靶场生命周期、节点目录、运行中拓扑草稿变更应用、DNS 核验、节点重置与资源告警。<br>**实例管理**：基于平台镜像批量创建单实例，支持规格校验、任务重试、重启、VNC、镜像打包、自动到期销毁以及阿里云按量付费 VPC ECS 节省停机与定时预约。 |
| 镜像中心 | 统一管理平台镜像、个人镜像以及阿里云/腾讯云自定义与公共镜像来源；支持墨攻镜像目录同步与虚拟机/容器资产收录；支持阿里云 ACR 企业版容器镜像目录同步与对照。 |
| 教学培训与考核 | **教学管理**：班级、教师、学员管理与学员批量导入；题库与试卷管理；理论及实操班级任务发布与进度跟踪；教学视角下的实例、编排实例与费用视图。<br>**学习中心**：学员在线练习、考核作答以及历史成绩与作答记录查询。 |
| 统一工作台与权限 | 基于 Keycloak 统一认证与平台 RBAC 的工作台，提供平台用户、角色权限分配、操作记录审计，以及阿里云/腾讯云多账号工作空间隔离配置。 |
| 账单与成本管理 | 展示平台总应付、公共费用与按单次成功开通分组的资源费用，支持展开审计云账单项；教学模式下支持按班级与教学维度核对费用。 |
| 平台数据备份与换机恢复 | 配合 Linux 宿主机备份代理（`apps/platform-backup`），通过显式绑定的阿里云 OSS 桶执行加密备份（业务库、Keycloak 身份库、教学附件、镜像目录、墨攻档案与 OpenTofu 状态），支持新机空白平台自动导入与停旧接管。 |
| MCP Gateway | 提供受 OIDC 保护的 Streamable HTTP MCP 接口（`POST /mcp`、`GET /healthz`），支持 Codex、Claude Code 等 MCP 客户端按当前用户身份、角色、scope 与工作空间调用平台能力。 |

## 系统架构概览

```text
Web 后台 / 教学与学习端 (apps/web) ──┐
                                     ├── 核心 API (apps/api) ── PostgreSQL (业务库)
MCP 客户端 ── MCP Gateway (apps/mcp) ┘    │        │
      │             │                     │        ├── provisioner-worker ── OpenTofu / 阿里云・腾讯云
      └───── Keycloak 26.8.2 ─────────────┘        ├── billing-worker ────── 云账单对账台账
               │                                   └── platform-backup ───── 宿主机代理 / OSS 备份恢复
         PostgreSQL (身份库)
```

### 核心组件

- `apps/web`：Next.js 统一前端，按角色与 RBAC 权限呈现工作台、靶场管理、教学管理、学习中心四大模块。
- `apps/api`：NestJS 核心 API，承载编排模板、综合靶场、单实例、镜像中心、教学与考核、权限审计、账单与云配置接口。
- `provisioner-worker`：独立后台容器（`apps/api/dist/apps/api/src/worker-main.js`），认领并执行 OpenTofu 资源任务、节省停机预约、镜像导入与打包、班级账号生命周期同步、学员批量导入及理论考核后台任务。
- `billing-worker`：独立账单对账容器（`apps/api/dist/apps/api/src/billing-worker-main.js`，在 `deploy/current-system/docker-compose.yml` 中启用），负责持续对账与同步云资源费用台账。
- `apps/mcp`：MCP Gateway，负责入站 OIDC 令牌验证（及统一认证模式下的 OAuth Broker）并按原调用者身份访问平台 API。
- `Keycloak` 与 `PostgreSQL`：Keycloak 26.8.2 提供统一 OIDC 登录与令牌签发/交换，与业务库各自使用独立的 PostgreSQL 16 实例。
- `apps/platform-backup`：Linux 宿主机 systemd 备份与换机恢复代理，通过 Unix socket 与运行时目录配合 `api`、`provisioner-worker` 和 `billing-worker` 完成停写快照与新机恢复。
- `infra/opentofu`：阿里云与腾讯云的综合靶场、单实例批次及网络 OpenTofu 模块与示例。
- `packages/`：
  - `packages/database`：Prisma 数据模型、数据库迁移及备份运行时辅助。
  - `packages/scenario-runtime`：拓扑图到编排执行规格的编译、校验、机型目录及密码/DNS 策略。
  - `packages/iac-runner`：OpenTofu CLI 执行封装与状态工作区目录管理。
  - `packages/platform-api-client`：供 MCP Gateway 等消费方使用的类型化平台 API 客户端。

## 快速开始与部署

### 1. 准备环境变量

```bash
cp .env.example .env
```

本地仅演练平台流程时，保持云凭据为空并显式设置：

```dotenv
RANGE_PROVISIONER_MODE=dry-run
```

需要操作真实云资源或公网部署时，按环境补充 `.env` 中的云账号凭据、管理员密码、OIDC / MCP client secret 及加密密钥（如 `PLATFORM_IMAGE_SECRET_KEY`、`CLOUD_CREDENTIALS_ENCRYPTION_KEY`、`IDENTITY_CREDENTIAL_ENCRYPTION_KEY`）。不要提交 `.env` 或任何真实凭据。

### 2. 准备 OpenTofu 与定制 Provider 缓存

容器运行环境固定使用 **OpenTofu 1.13.1**，API 与 `provisioner-worker` 以只读方式挂载宿主机上的 provider mirror。启动前需在 Docker 中构建并校验定制 provider：

```bash
# 阿里云定制 provider: 1.282.0-range.1（默认写入 .local/provider-fast-wait/mirror/）
pnpm provider:build

# 腾讯云定制 provider: 1.83.34-range.1（默认写入 .local/tencentcloud-idempotency/mirror/）
sh scripts/provider/tencentcloud-idempotency/build.sh
```

- **阿里云 `1.282.0-range.1`**：基于官方 1.282.0 仅将 ECS 创建首次状态轮询等待从 10 秒缩短至 2 秒，保留删除等待及原有状态判定与重试逻辑；可用 `OPENTOFU_PROVIDER_MIRROR_HOST_PATH` 覆盖宿主机目录。`pnpm provider:download` 保留官方 1.282.0 供旧版本回滚，不能将官方 ZIP 重命名为定制版本。详见 [阿里云 Provider 构建说明](scripts/provider/alicloud-fast-wait/README.md)。
- **腾讯云 `1.83.34-range.1`**：将持久 `client_token` 与云端到期终止时间 `action_timer_terminate_at` 随 CVM 创建原子提交，并禁止平台 NAT 未知结果的自动重复创建；可用 `TENCENTCLOUD_PROVIDER_MIRROR_HOST_PATH` 覆盖宿主机目录。真实编排开通默认由 `TENCENTCLOUD_RANGE_NAT_EXECUTION_ENABLED=0` 关闭。详见 [腾讯云 Provider 补丁说明](scripts/provider/tencentcloud-idempotency/README.md)。

#### 并发与运行时升级要点

- API 负责校验并入队，资源任务统一由 `provisioner-worker` 执行。每个 worker 默认同时执行 **10 个编排任务**、**3 个单实例批次任务**：

```dotenv
PROVISIONING_WORKER_RANGE_CONCURRENCY=10
PROVISIONING_WORKER_SINGLE_BATCH_CONCURRENCY=3
OPENTOFU_PARALLELISM=10
OPENTOFU_SINGLE_INSTANCE_PARALLELISM=20
```

- `OPENTOFU_PARALLELISM`（编排图并发，默认 10）与 `OPENTOFU_SINGLE_INSTANCE_PARALLELISM`（单实例批次图并发，默认 20）允许范围均为 `1–32`，非法值会拒绝启动对应执行器。同一云账号共享 API 限流额度，变更并发配置需在无在途资源任务时重建容器。
- 单实例批次共享状态工作区并以平台实例 ID 管理独立云主机；成员核验 Running、公网 IP 与完整归属后即可提前显示可用，整批作业与账单仍等待完整 apply 与核验结束。
- 升级运行时前应确认无在途资源任务、备份 `opentofu-workspaces` 状态卷并保留旧镜像；已保存 plan 不跨版本复用。详见 [OpenTofu 升级与回滚](docs/operations/2026-10-09-opentofu-performance.md) 与 [批量单实例运行时发布与回滚](docs/operations/2026-10-09-batch-launch-speed.md)。

### 3. 启动容器环境

#### 本地开发与标准容器栈

```bash
pnpm compose:up
```

该命令以 `COMPOSE_BAKE=false` 构建并启动根目录 `docker-compose.yml` 中的 `postgres`、`keycloak-postgres`、`keycloak`、`keycloak-bootstrap`、`api`、`provisioner-worker`、`web` 和 `mcp`。

#### 生产与教学平台部署（含宿主机备份代理与 `billing-worker`）

Linux Docker 主机部署与交接推荐使用 `deploy/current-system/`：

```bash
cd deploy/current-system
cp .env.example .env
# 填写实际环境变量后启动：

# 常规靶场模式
sudo ./start-with-backup.sh

# 教学平台模式（启用统一 Keycloak 登录 overlay 与 PLATFORM_RBAC_MODE=enforce）
sudo ./start-with-backup.sh --teaching
```

`start-with-backup.sh` 会自动安装/刷新 systemd 服务 `cyber-range-platform-backup`、构建并启动服务栈（`--teaching` 会叠加 `docker-compose.keycloak-unified.yml` 并强制开启平台 RBAC，详见 [Keycloak 统一认证迁移](docs/operations/keycloak-unified-migration.md)）以及初始化首任管理员。完整交接步骤与离线镜像包流程见 [当前系统部署说明](deploy/current-system/README.md)。

#### 服务检查与常用命令

| 服务 | 默认地址 | 检查方式 |
| --- | --- | --- |
| Web 后台 | `http://localhost:3000/admin/login` | 浏览器访问登录页 |
| API | `http://localhost:3001` | `curl -fsS http://127.0.0.1:3001/health` |
| MCP Gateway | `http://localhost:8787/mcp` | `curl -fsS http://127.0.0.1:8787/healthz` |
| Keycloak | `http://localhost:8080` | 浏览器或 OIDC discovery |

```bash
pnpm compose:logs
pnpm compose:down
docker compose ps
```

`pnpm compose:down` 仅停止并移除容器与网络，不会删除命名数据卷（`postgres-data`、`keycloak-postgres-data`、`opentofu-workspaces`）。

### 4. 公网访问方式

- **Cloudflare Quick Tunnel（临时演示/联调）**：
  ```bash
  COMPOSE_PROFILES=quick-tunnel docker compose up -d
  docker compose logs -f cloudflared
  ```
  将日志中输出的 `https://*.trycloudflare.com` 同步写入 `WEB_PUBLIC_URL`、`KEYCLOAK_HOSTNAME`、`OIDC_ISSUER`、`NEXT_PUBLIC_OIDC_ISSUER`、`MCP_PUBLIC_URL` 及 `NEXT_PUBLIC_API_BASE_URL=${入口}/api` 后重建 Web。隧道重建后地址会变化。
- **公网 IP 自签 HTTPS（Caddy 直出）**：
  配置 `COMPOSE_PROFILES=direct-tls` 与 `CADDY_PUBLIC_HOST=<公网 IP>`，将外部入口统一设为 `https://<公网 IP>`（API 为 `https://<公网 IP>/api`），并在安全组放行 TCP `80` 和 `443`。
- **公网 IP 可信证书（Let's Encrypt 短期 IP 证书）**：
  需要公网客户端直接信任 IP 证书时，按 [Let's Encrypt IP 证书部署说明](deploy/current-system/letsencrypt-ip/README.md) 配置 `caddy-direct` 与自动续期定时器。

### 5. 镜像导入、目录同步与平台 OSS 备份

- **镜像导入 Bucket**：
  - 阿里云：管理员在「工作台 → 基础配置 → 阿里云」填写已创建的自定义 OSS 存储桶名。平台仅通过 STS 校验账号并对该桶发起只读 `HEAD` 检查，不会建桶或修改 ACL/CORS；留空或校验未通过时仅关闭镜像上传入口。浏览器直传需由管理员自行配置允许平台来源执行 `PUT` 的 CORS 及相应上传/清理权限。
  - 腾讯云：导入使用平台新建的私有专属 COS Bucket，按冻结账号、APPID、地域与创建来源核验并回收，不复用现有混用桶。
- **墨攻镜像同步与收录**：
  - 在阿里云工作空间的镜像中心可浏览墨攻启用目录。配置 `MOGONG_CATALOG_WORKSPACE_ID` 后，绑定工作空间可查看全部启用条目及收录容器资产；其他工作空间仅显示匹配自身云镜像的启用条目。废弃/未完成条目不可收录。
  - 在线同步需保持已登录墨攻的本机 Chrome 在线，通过 Unix socket 转发连接到 API 挂载的 `MOGONG_CATALOG_HOST_PATH` 目录（无需额外开放端口）：
    ```sh
    OPENCLI_PROFILE=<已登录的profile> node scripts/dev/mogong-sync-connector.mjs user@host /path/to/mogong/sync.sock
    ```
  - 也可通过 `scripts/dev/snapshot-mogong-images.sh` 离线导出启用目录（默认写入 `.local/mogong/image-catalog.json`）。已收录容器资产独立记录来源仓库引用，暂不支持直接创建实例，也不会复制镜像内容。
- **阿里云 ACR 容器镜像同步**：
  - 在「镜像中心 → 云上镜像来源 → ACR 容器镜像」可只读同步当前账号企业版实例、仓库与标签（调用 `ListInstanceRegion`、`ListInstance`、`ListInstanceEndpoint`、`ListRepository`、`ListRepoTag`，需 RAM 权限 `cr:ListInstance`、`cr:ListInstanceEndpoint`、`cr:ListRepository`、`cr:ListRepositoryTag`）。同步失败会保留上次完整目录，API 重启后需重新同步；同步仅读取目录，不拉取镜像或改写既有资产。
- **平台数据备份与换机恢复**：
  - 管理员在「工作台 → 基础配置 → 阿里云」目标账号菜单进入「平台数据备份」，显式绑定已有 OSS 桶与地域后即可执行 AES-256-GCM 加密备份。新机使用空白平台绑定原备份桶即可校验并自动导入，确认旧机停写后解除 `cloud-hold.json` 接管业务。详见 [平台数据备份与换机](docs/operations/platform-oss-recovery.md)。

## MCP 接入概要

MCP Gateway 基于 **Streamable HTTP** 协议暴露 `POST /mcp`，健康检查为 `GET /healthz`。网关仅接受 OIDC Bearer access token（静态 Bearer Token 已停用），在经典模式下通过 Token Exchange 交换下游 API 令牌，在统一认证模式（`PLATFORM_AUTH_MODE=keycloak`）下通过 OAuth Broker 签发网关凭据，并向 API 换发短时内部凭据。每次请求都会实时核验平台用户状态、角色、工具 scope 与云账号工作空间隔离。

完整客户端配置（Codex、Claude Code 等）、鉴权流程、只读 smoke 与排错指南见 [平台 MCP 客户端接入手册](docs/product/2026-07-15-MCP客户端接入示例.md) 与 [MCP Gateway 说明](apps/mcp/README.md)。

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [当前系统部署说明](deploy/current-system/README.md) | 生产/交接部署步骤、离线镜像包与备份启动脚本说明 |
| [Let's Encrypt IP 证书部署](deploy/current-system/letsencrypt-ip/README.md) | 公网 IP 的可信 HTTPS 证书签发与自动续期 |
| [平台 MCP 客户端接入手册](docs/product/2026-07-15-MCP客户端接入示例.md) | MCP 远程接入配置、OIDC 鉴权与排错唯一详细手册 |
| [MCP Gateway 说明](apps/mcp/README.md) | MCP 服务运行配置、功能合同与容器化验证 |
| [平台数据备份与换机](docs/operations/platform-oss-recovery.md) | OSS 备份权限、加密机制与新服务器整机恢复流程 |
| [Keycloak 统一认证迁移](docs/operations/keycloak-unified-migration.md) | Keycloak 26.8.2 单客户端、`platform-browser-login` 与 MCP OAuth 迁移 |
| [云账号工作空间隔离](docs/operations/2026-10-10-cloud-workspace-isolation.md) | 多云账号工作空间隔离原则与历史数据迁移验证 |
| [ECS 节省停机与预约](docs/operations/economical-stop.md) | 阿里云按量付费 VPC ECS 节省停机、计费边界与发布回滚 |
| [OpenTofu 升级与回滚](docs/operations/2026-10-09-opentofu-performance.md) | OpenTofu 升级前置检查与回滚注意事项 |
| [批量单实例运行时发布与回滚](docs/operations/2026-10-09-batch-launch-speed.md) | 单实例定制 Provider 与运行时发布回滚流程 |
| [阿里云 Provider 构建说明](scripts/provider/alicloud-fast-wait/README.md) | `1.282.0-range.1` 源码补丁、可复现构建与校验说明 |
| [腾讯云 Provider 补丁说明](scripts/provider/tencentcloud-idempotency/README.md) | `1.83.34-range.1` 幂等性与到期终止补丁说明 |
| [墨攻场景转换说明](scripts/migration/README.md) | 墨攻场景离线转换工具边界与回归测试 |

## 开发校验与安全边界

### 常用开发与验证命令

首次检出运行本地类型检查或单测前，先生成 Prisma Client 并构建 workspace 共享包：

```bash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cyber_range?schema=public \
  pnpm --filter @aliyun-cyber-range/database prisma:generate
pnpm --filter @aliyun-cyber-range/scenario-runtime \
  --filter @aliyun-cyber-range/platform-api-client \
  --filter @aliyun-cyber-range/iac-runner build
```

常用校验命令：

```bash
# 代码与文档链接不变量检查
pnpm lint:invariants
node --test test/repo-invariants.test.mjs

# 模块快速检查（Node 25+ 运行 web 测试需附带 NODE_OPTIONS="--no-experimental-webstorage"）
pnpm --filter @aliyun-cyber-range/web typecheck
NODE_OPTIONS="--no-experimental-webstorage" pnpm --filter @aliyun-cyber-range/web test
pnpm --filter @aliyun-cyber-range/api exec jest <spec>
pnpm --filter @aliyun-cyber-range/mcp test

# 完整容器化 CI 等价验证
bash scripts/ci/verify-docker.sh
```

### 安全与运行边界

- **容器化验证优先**：完整的前端、后端、worker、数据库迁移与 OpenTofu 验证默认通过 Docker 容器执行（`scripts/ci/verify-docker.sh`）。
- **真实云资源授权边界**：未获明确授权不得连接或变更真实阿里云/腾讯云账号、生产数据或公网部署；本地演练使用 `RANGE_PROVISIONER_MODE=dry-run` 或隔离测试替身；经授权的真云 smoke 须使用最小资源集并在结束后立即销毁并核验释放。
- **凭据与访问保护**：严禁提交 `.env`、真实云 AK/SK、OIDC/加密密钥或 SSH/VNC 凭据；MCP 调用受角色、scope、资源归属与工作空间约束，不要将 access token 或实例凭据交给不受信任的客户端或 Agent。
- **账单口径说明**：平台账单用于费用可见性、班级分摊与归属审计；原始云账单及最终结算金额仍以云厂商官方账单为准。
