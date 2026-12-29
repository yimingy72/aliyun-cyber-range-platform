# 当前系统部署目录

这个目录用于集中存放“部署当前系统”时最常需要翻到的部署文件快照，方便后续独立部署或交接时快速定位。

## 当前说明

- 这里优先提交可复用的部署源码与说明文档
- `images/*.tar.gz` 这类离线镜像包属于本地导出产物，默认不纳入 Git
- 如果需要离线部署，请在当前机器重新执行导出，或把导出的镜像包单独随交付物传输

当前部署快照对应的系统能力已经包含：

- 多账号登录与用户管理
- 平台镜像 / 我的镜像 / 云上镜像来源三层镜像视角
- 平台拓扑 / 我的拓扑双视角
- 单实例专属 `实例管理` 页与批量创建 / 历史 / 自动到期销毁
- 独立 `provisioner-worker` 容器执行创建、销毁、状态刷新和 auto-expire
- Keycloak OIDC 登录、Token Exchange 与平台用户同步
- 独立 `mcp` Gateway，提供受 OIDC 保护的 Streamable HTTP MCP endpoint

## 目录内容

- [docker-compose.yml](./docker-compose.yml)
- [docker-compose.images.yml](./docker-compose.images.yml)
- [apps/api/Dockerfile](./apps/api/Dockerfile)
- [apps/web/Dockerfile](./apps/web/Dockerfile)
- [apps/mcp/Dockerfile](./apps/mcp/Dockerfile)
- [scripts/docker/seed-provider-mirror.sh](../../scripts/docker/seed-provider-mirror.sh)
- [.env.example](./.env.example)
- `images/image-manifest.txt`

## 使用方式

这套部署文件默认配合当前仓库源码一起使用。

推荐步骤：

1. 在目标机器上准备完整仓库源码。
2. 进入目录：

```bash
cd deploy/current-system
```

3. 复制环境变量模板并填写真实配置：

```bash
cp .env.example .env
```

4. 至少补充以下字段：

- `ALICLOUD_ACCESS_KEY`
- `ALICLOUD_SECRET_KEY`
- `ADMIN_USERNAME`
- `ADMIN_PASSWORD`
- `ADMIN_TOKEN`
- `KEYCLOAK_ADMIN_PASSWORD`
- `KEYCLOAK_ADMIN_CLIENT_SECRET`
- `MCP_OIDC_CLIENT_SECRET`

`RANGE_PROVISIONER_MODE` 默认使用 `opentofu`，会实际创建并计费阿里云资源；如仅需演练平台流程，请在 `.env` 中显式设置为 `dry-run`。

`OIDC_ISSUER` 和 `KEYCLOAK_HOSTNAME` 必须是浏览器与 MCP 客户端可访问的外部地址；若使用非默认端口，`KEYCLOAK_HOSTNAME` 必须是完整 URL（例如 `http://localhost:18080`），并与 `OIDC_ISSUER` 完全一致。Compose 内部的 JWKS、Token Exchange 和 Keycloak Admin 调用固定使用 `keycloak:8080`，不应配置为容器内的 `localhost`。

`WEB_PUBLIC_URL` 必须是浏览器访问 Web 控制台的完整外部地址（例如 `https://range.example.com` 或 `http://203.0.113.10:3000`）。Keycloak 初始化时会使用它注册登录回调地址和 Web 来源。

在公网部署中，`KEYCLOAK_ADMIN_CLIENT_SECRET`、`MCP_OIDC_CLIENT_SECRET`、`MCP_SMOKE_CLIENT_SECRET` 和 `MCP_SMOKE_OIDC_CLIENT_SECRET` 必须替换默认值。Keycloak bootstrap 会用这些值轮换对应的 confidential client secret。

`KEYCLOAK_ADMIN_USERNAME` / `KEYCLOAK_ADMIN_PASSWORD` 仅用于 Keycloak 管理控制台；平台登录管理员使用 `ADMIN_USERNAME` / `ADMIN_PASSWORD`，两组凭据应当不同。

没有可用域名时，可设置 `COMPOSE_PROFILES=quick-tunnel` 并启动 Compose。`cloudflared` 日志会输出一个临时 `https://*.trycloudflare.com` 地址；将该地址写入 `WEB_PUBLIC_URL`、`KEYCLOAK_HOSTNAME`、`OIDC_ISSUER`、`NEXT_PUBLIC_OIDC_ISSUER` 和 `MCP_PUBLIC_URL`，将 API 地址写为 `${入口}/api` 后重新构建 Web。Quick Tunnel 仅适合免费演示和联调，隧道重建后地址会变化。

若接受浏览器的自签名证书提示，可使用 `COMPOSE_PROFILES=direct-tls` 与 `CADDY_PUBLIC_HOST=<公网 IP>` 直接暴露 Caddy 的 `80/443` 端口。外部地址统一使用 `https://<公网 IP>`，API 使用 `https://<公网 IP>/api`。同时必须在安全组中放行 TCP `80` 和 `443`。

需要公网客户端直接信任 IP 证书时，使用 [Let’s Encrypt IP 证书部署配置](./letsencrypt-ip/README.md)。

5. 下载并校验宿主机 OpenTofu provider 缓存：

```bash
sh ../../scripts/dev/download-alicloud-provider.sh
```

缓存位于仓库根目录 `.local/provider-mirror/`，会以只读方式挂载到 API 和 worker。可在 `.env` 中通过 `OPENTOFU_PROVIDER_MIRROR_HOST_PATH` 覆盖其位置。

6. 启动系统：

```bash
sudo ./start-with-backup.sh
```

本机备份服务在 Linux 主机上运行。macOS 本地预览仍可使用 `COMPOSE_BAKE=false docker compose up -d --build`。

## 临时兼容阿里云镜像系统类型标识错误

仅在确认客体实际为 Windows、但镜像被错误导入为 Linux 时使用：

```bash
docker compose -f docker-compose.yml -f docker-compose.dns-os-override.yml up -d --no-deps --force-recreate api provisioner-worker
```

该覆盖配置设置 `ALICLOUD_DNS_SKIP_IMAGE_OS_CHECK=true`，只跳过 Windows DNS 的镜像系统类型预检；仍核对镜像 ID、可用状态及实际客体 DNS。修正镜像后，使用基础 Compose 文件重建 API 和 worker 即恢复严格校验：

```bash
docker compose -f docker-compose.yml up -d --no-deps --force-recreate api provisioner-worker
```

## 使用已导出镜像部署

如果目标机器不打算重新构建，可以使用本目录 `images/` 下另行准备的导出镜像包。

注意：

- 当前部署标签默认对齐到 `2026-07-19`（可通过 `CYBER_RANGE_IMAGE_TAG` 覆盖）
- 离线包需要包含 PostgreSQL、上游 Keycloak、带平台主题的 Keycloak、API、worker、Web 和 MCP 镜像。使用 `infra/keycloak/Dockerfile` 构建主题镜像，并以 `KEYCLOAK_THEME_IMAGE` 指定离线镜像标签。
- 如果你要部署“当前代码”，请先在当前机器重新导出一份新的离线包，再拷贝到目标机器

1. 进入目录：

```bash
cd deploy/current-system
```

2. 如果你已经重新导出当前版本镜像包，导入镜像：

```bash
docker load -i images/current-system-images-2026-07-19.tar.gz
```

如需校验包完整性：

```bash
shasum -a 256 -c images/current-system-images-2026-07-19.tar.gz.sha256
```

3. 复制环境变量模板：

```bash
cp .env.example .env
```

4. 下载并校验宿主机 OpenTofu provider 缓存：

```bash
sh ../../scripts/dev/download-alicloud-provider.sh
```

5. 使用镜像版 compose 启动：

```bash
sudo ./start-with-backup.sh -f docker-compose.images.yml
```

镜像版 compose 默认使用以下标签：

- `cyber-range-api:2026-07-19`
- `cyber-range-provisioner-worker:2026-07-19`
- `cyber-range-web:2026-07-19`
- `cyber-range-mcp:2026-07-19`

## 部署说明

- 这个目录下的 `docker-compose.yml` 已经改成使用仓库根目录作为 build context：
  - `context: ../..`
- 因此它可以直接引用当前仓库中的：
  - `apps/`
  - `packages/`
  - `infra/`
  - `deploy/current-system/`
- Keycloak 主题随发布镜像交付。新部署的 realm 导入和 bootstrap 脚本仍通过仓库挂载；已有领域的公网部署按 [主题发布说明](../../docs/operations/keycloak-unified-migration.md#更新公网登录和-mcp-授权主题) 固定镜像和覆盖文件。
- 如果使用已导出的镜像：
  - 优先使用 `docker-compose.images.yml`
  - 不依赖源码构建应用镜像

## 启动后的服务

- `web`
  - 默认端口：`3000`
- `api`
  - 默认端口：`3001`
- `mcp`
  - 默认端口：`8787`，endpoint：`POST /mcp`
  - 健康检查：`GET /healthz`
- `keycloak`
  - 默认端口：`8080`，负责 Web 与 MCP 的 OIDC 登录和 Token Exchange
- `keycloak-bootstrap`
  - 一次性初始化 realm、MCP Gateway client 与 smoke service account
- `provisioner-worker`
  - 负责 OpenTofu 执行与资源任务处理
- `postgres`
  - 默认端口：`5432`

## 部署后连接 MCP

MCP Gateway 是面向外部 MCP 客户端的 Streamable HTTP 服务。部署完成后，客户端应连接部署暴露的 `/mcp` 地址，并携带 OIDC Bearer access token；建议令 `.env` 的 `MCP_PUBLIC_URL` 与该公开地址保持一致，方便交接与客户端配置。

- `MCP_PUBLIC_URL` 应记录客户端可访问的 HTTPS 地址，并以 `/mcp` 结尾。
- `OIDC_ISSUER` 是 token 中的公开 issuer，应与客户端可访问的 Keycloak / OIDC 地址一致。
- `OIDC_JWKS_URL` 与 `OIDC_TOKEN_ENDPOINT` 供 Gateway 在 Compose 网络内验签和 Token Exchange，可继续使用 `keycloak:8080`，不要改为容器内的 `localhost`。
- `MCP_OIDC_CLIENT_ID`、`MCP_OIDC_CLIENT_SECRET`、`MCP_OIDC_AUDIENCE` 和 `PLATFORM_API_AUDIENCE` 必须与 OIDC realm 配置一致。
- 网关只接受 OIDC access token；`MCP_STATIC_BEARER_TOKEN`、`MCP_STATIC_SCOPES` 和 `PLATFORM_API_TOKEN` 已停用，不提供静态管理员或共享下游身份兜底。
- `MCP_PUBLIC_URL` 的主机和 Origin 会参与精确校验；额外入口使用 `MCP_ALLOWED_HOSTS`（逗号分隔 `host:port`）与 `MCP_ALLOWED_ORIGINS`（精确 Origin）显式声明。Compose 内部访问使用 `mcp:8787`，部署默认将其列入允许主机。网关不信任 `X-Forwarded-Host`。
- 网关每次请求核验当前平台用户状态和角色，并将该用户的 token 换取仅用于 API 的 token，校验交换后的主体及网关 client ID；无跨用户或跨工作空间的共享会话。

部署后可依次验证：

```bash
curl -fsS http://127.0.0.1:8787/healthz
docker compose ps mcp api keycloak
```

客户端配置、token 要求、工具清单和排错说明见：[平台 MCP 客户端接入手册](../../docs/product/2026-07-15-MCP客户端接入示例.md)。

## 当前前端加载策略

为了缩短后台首屏时间，当前运行包已经采用按视图惰性加载：

- `实例管理`：默认只拉 active 单实例数据，不再首屏拉历史与 jobs
- `靶场编排`：默认只拉当前 tab 模板列表
- `编排实例`：不再走整包 bootstrap，按视图拉轻量实例列表
- `镜像中心`：按 tab 加载平台镜像、我的镜像和云上镜像来源

## 持久化卷

- `postgres-data`
  - 数据库数据
- `keycloak-postgres-data`
  - Keycloak 身份与授权数据
- `opentofu-workspaces`
  - OpenTofu 工作目录、plan、state、outputs

Alibaba Cloud provider mirror 是仓库 `.local/provider-mirror/` 下经 SHA-256 校验的宿主机缓存，以只读 bind mount 提供给 API 和 worker，不属于 Docker 命名卷。

## 常用检查命令

```bash
docker compose config
docker compose ps
docker compose logs -f api
docker compose logs -f keycloak
docker compose logs -f provisioner-worker
docker compose logs -f web
docker compose logs -f mcp
curl -fsS http://127.0.0.1:8787/healthz
```

## 说明

- 这里放的是“当前系统部署快照”，方便部署时集中查看
- 业务源码仍以仓库主目录为准
- 如果后面根目录里的部署逻辑继续变化，优先同步更新这里这套文件
- `images/image-manifest.txt` 用来记录最近一次本地导出的镜像信息；真正的镜像包不默认随仓库推送

## 实例详情工作台回归

上线前至少验证：

1. 模板页生成实例弹窗可输入实例名与到期时间
2. 实例详情页可查看节点目录和拓扑结构
3. 运行中实例可保存草稿并应用变更
4. 已销毁实例保持只读
5. 到期实例会自动进入销毁任务
6. `provisioner-worker` 必须等待 `api` healthy 后再启动，避免数据库迁移未完成时先读新列

### 平台备份与换机

Linux Docker 主机使用 `start-with-backup.sh` 安装本机备份服务并启动平台。教学平台新机使用 `sudo ./start-with-backup.sh --teaching`。已有部署可用 `apps/platform-backup/install.sh <Compose 项目名>` 安装服务，并为 API 和两个 worker 添加恢复目录挂载。平台管理员从工作台基础配置的阿里云账号菜单进入「平台数据备份」。部署前提、OSS 权限和换机接管见[平台备份与恢复](../../docs/operations/platform-oss-recovery.md)。
