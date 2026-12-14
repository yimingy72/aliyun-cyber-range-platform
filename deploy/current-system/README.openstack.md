# OpenStack 自部署运行套件说明

本套配置面向将综合靶场平台整套部署至 OpenStack 私有云宿主机的场景，保持仓库中既有 39 生产服务器的 Compose 与 Caddy 配置不变，通过独立覆写层和脚本提供：

- **统一 Cinder 数据盘持久化**：将 `postgres`、`keycloak-postgres`、`opentofu-workspaces`、`teaching-attachments`、`provider-mirror` 以及 Caddy 证书数据集中挂载至 `${CYBER_RANGE_DATA_DIR:-/data/cyber-range}`。
- **教学附件零 OSS 强依赖**：默认启用 `TEACHING_ATTACHMENT_STORAGE=local`，实操题附件与教师 WriteUp 以流式原子落盘方式保存在本地持久化目录，不再依赖阿里云 OSS 桶。
- **noVNC WebSocket 反向代理**：`Caddyfile.openstack` 提供 `/vnc-proxy/*` 路由，剔除前缀、透传 `Host`/`X-Forwarded-*` 并支持无缓冲 WebSocket 长连接至 OpenStack `nova-novncproxy`，同时放大 `/api/admin/image-imports/*` 镜像上传请求体与超时限制。
- **本地/Cinder 定时备份与安全恢复**：替代宿主机阿里云 OSS 备份，提供带 SHA-256 校验清单、保留期轮转、可选 Cinder 卷快照与 `--dry-run` 校验的备份恢复脚本。

## 新增文件清单

- [docker-compose.openstack.yml](./docker-compose.openstack.yml)：OpenStack 宿主机 Compose 覆写层
- [Caddyfile.openstack](./Caddyfile.openstack)：含 `/vnc-proxy/*` 与大镜像上传调优的 Caddy 配置
- [scripts/openstack-backup.sh](./scripts/openstack-backup.sh)：原子备份与轮转脚本
- [scripts/openstack-restore.sh](./scripts/openstack-restore.sh)：校验与安全恢复脚本

## 一、宿主机与 Cinder 数据盘准备

1. 在 OpenStack 中创建独立 Cinder 数据盘（建议 >= 200 GB，视镜像缓存、OpenTofu 状态与教学附件规模调整），挂载至平台宿主机并格式化挂载到 `/data/cyber-range`（写入 `/etc/fstab` 确保重启自动挂载）。
2. 初始化数据目录：

```bash
export CYBER_RANGE_DATA_DIR=/data/cyber-range
sudo mkdir -p \
  "${CYBER_RANGE_DATA_DIR}/postgres" \
  "${CYBER_RANGE_DATA_DIR}/keycloak-postgres" \
  "${CYBER_RANGE_DATA_DIR}/opentofu-workspaces" \
  "${CYBER_RANGE_DATA_DIR}/teaching-attachments" \
  "${CYBER_RANGE_DATA_DIR}/provider-mirror" \
  "${CYBER_RANGE_DATA_DIR}/caddy-data" \
  "${CYBER_RANGE_DATA_DIR}/caddy-config" \
  "${CYBER_RANGE_DATA_DIR}/backups"
sudo chmod 700 "${CYBER_RANGE_DATA_DIR}/teaching-attachments"
```

3. 将离线 OpenTofu Provider Mirror（含 OpenStack Provider 压缩包及校验文件）放入 `${CYBER_RANGE_DATA_DIR}/provider-mirror/`。

## 二、关键环境变量清单

复制仓库根目录的 `.env.example` 到 `deploy/current-system/.env` 后，补充/覆盖以下 OpenStack 运行参数（切勿提交 `.env` 到 Git）：

| 变量名 | 默认值 / 示例 | 说明 |
| :--- | :--- | :--- |
| `CYBER_RANGE_DATA_DIR` | `/data/cyber-range` | 宿主机 Cinder 数据盘挂载根目录 |
| `TEACHING_ATTACHMENT_STORAGE` | `local` | 教学附件与教师 WP 存储模式；`local` 表示生产级本地持久化存储 |
| `TEACHING_ATTACHMENT_ENVIRONMENT` | `production` | 本地存储命名空间前缀（仅允许小写字母、数字和 `-`） |
| `TEACHING_ATTACHMENT_LOCAL_ROOT` | `/var/lib/cyber-range/teaching-attachments` | 容器内附件存储根目录（已绑定至数据盘） |
| `CADDY_PUBLIC_HOST` | `10.20.30.40` 或 `range.internal` | 浏览器访问平台的宿主机 IP 或内网域名 |
| `CADDY_AUTO_HTTPS` | `disable_redirects` | 默认同时提供自签 HTTPS（443）与内网测试 HTTP（80）；公网/严控环境见下文 |
| `CADDY_IMAGE_IMPORT_MAX_BODY` | `50GB` | `/api/admin/image-imports/*` 流式上传请求体上限 |
| `OPENSTACK_NOVNC_UPSTREAM` | `10.0.0.10:6080` | OpenStack 控制面 `nova-novncproxy` 地址（`host:6080`） |
| `OPENSTACK_NOVNC_PUBLIC_BASE_URL` | `https://<CADDY_PUBLIC_HOST>/vnc-proxy` | 浏览器访问靶机控制台的外部统一基址 |
| `OPENSTACK_INSECURE` | `false` | 私有云自签 Keystone 证书时按需设为 `true` |
| `WEB_PUBLIC_URL` | `https://<CADDY_PUBLIC_HOST>` | Web 外部访问基址（Keycloak 回调使用） |
| `NEXT_PUBLIC_API_BASE_URL` | `https://<CADDY_PUBLIC_HOST>/api` | 前端 API 基址 |
| `KEYCLOAK_HOSTNAME` | `https://<CADDY_PUBLIC_HOST>` | Keycloak 外部地址 |
| `OIDC_ISSUER` | `https://<CADDY_PUBLIC_HOST>/realms/cyber-range` | OIDC Issuer |
| `NEXT_PUBLIC_OIDC_ISSUER` | `https://<CADDY_PUBLIC_HOST>/realms/cyber-range` | 前端 OIDC Issuer |
| `MCP_PUBLIC_URL` | `https://<CADDY_PUBLIC_HOST>/mcp` | MCP 外部入口 |
| `BILLING_SYNC_INTERVAL_MS` | `0` | 纯 OpenStack 场景默认关闭阿里云账单轮询 |
| `CLOUD_CREDENTIALS_ENCRYPTION_KEY` | `<64位十六进制密钥>` | 云账号凭据加密密钥 |
| `PLATFORM_IMAGE_SECRET_KEY` | `<长随机密钥>` | 平台内部密钥 |

## 三、启动与校验命令

在 `deploy/current-system` 目录执行：

```bash
cd deploy/current-system

# 1. 语法与最终配置预览（使用离线镜像包）
docker compose \
  -f docker-compose.yml \
  -f docker-compose.images.yml \
  -f docker-compose.openstack.yml \
  config

# 2. 启动全套服务（包含内置 Caddy，无需 cloudflared 或 Let's Encrypt）
docker compose \
  -f docker-compose.yml \
  -f docker-compose.images.yml \
  -f docker-compose.openstack.yml \
  up -d

# 如需从当前源码直接构建而非使用离线镜像：
# docker compose -f docker-compose.yml -f docker-compose.openstack.yml up -d --build
```

检查服务状态：

```bash
docker compose -f docker-compose.yml -f docker-compose.images.yml -f docker-compose.openstack.yml ps
curl -kfsS "https://${CADDY_PUBLIC_HOST:-localhost}/healthz"
```

## 四、noVNC 反向代理与 TLS / HTTP 模式说明

`Caddyfile.openstack` 通过 `(cyber_range_routes)` 统一挂载所有路由：

- `/vnc-proxy/*`：`handle_path` 剥离 `/vnc-proxy` 前缀后转发至 `{$OPENSTACK_NOVNC_UPSTREAM}`，透传 `Host`、`X-Real-IP`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`X-Forwarded-For`、`X-Forwarded-Prefix`，并禁用缓冲与读写超时以保障 WebSocket 控制台稳定。
- `/api/admin/image-imports/*`：独立放宽请求体大小（默认 `50GB`）与 `2h` 读写超时，支持大镜像流式上传。
- **内网自签 TLS（默认推荐）**：访问 `https://<CADDY_PUBLIC_HOST>`，Caddy 自动签发内部 CA 证书并持久化在 `${CYBER_RANGE_DATA_DIR}/caddy-data`，无需公网域名或 Let's Encrypt HTTP-01 验证。
- **内网纯 HTTP 测试模式**：保留的 `:80` 站点块允许在无证书信任配置的内网联调阶段直接通过 `http://<CADDY_PUBLIC_HOST>` 访问（此时将 `WEB_PUBLIC_URL`、`OIDC_ISSUER`、`OPENSTACK_NOVNC_PUBLIC_BASE_URL` 等前缀设为 `http://`）。
- **生产强制 HTTPS 或企业证书**：可将 `Caddyfile.openstack` 的 `:80` 块改为 `redir https://{$CADDY_PUBLIC_HOST}{uri} permanent`，并将 `tls internal` 替换为挂载的 `tls /etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem`。

## 五、备份与恢复操作

### 1. 手动执行原子备份

```bash
cd deploy/current-system
./scripts/openstack-backup.sh \
  --data-dir /data/cyber-range \
  --retention-days 14 \
  --keep-min 3
```

备份目录 `${CYBER_RANGE_DATA_DIR}/backups/<UTC时间戳>/` 包含：

- `postgres.dump`（平台主库 `pg_dump --format=custom`）
- `keycloak-postgres.dump`（Keycloak 库 `pg_dump --format=custom`）
- `opentofu-workspaces.tar.gz`（OpenTofu 核心状态目录）
- `teaching-attachments.tar.gz`（本地教学实操附件与教师 WriteUp）
- `deployment-manifest.json` 与 `deploy-config/`（仅非密文配置与脱敏后的键清单，**不包含**真实密码/AK/SK）
- `SHA256SUMS`（全部产物的 SHA-256 校验清单）

如需在本地原子落盘后追加 OpenStack Cinder 卷快照（需宿主机已配置 OpenStack CLI 凭据）：

```bash
./scripts/openstack-backup.sh \
  --data-dir /data/cyber-range \
  --cinder-volume <cinder-volume-id>
```

### 2. 配置每日定时备份（Cron 示例）

```cron
30 2 * * * CYBER_RANGE_DATA_DIR=/data/cyber-range /opt/cyber-range/deploy/current-system/scripts/openstack-backup.sh --retention-days 14 --keep-min 3 >> /var/log/cyber-range-backup.log 2>&1
```

### 3. 演练校验与安全恢复

恢复前**务必先执行 `--dry-run`** 验证 `SHA256SUMS` 与 tar 路径安全性：

```bash
./scripts/openstack-restore.sh --latest --data-dir /data/cyber-range --dry-run
```

确认无误后执行正式恢复（会先停止写入容器，备份现有目录为 `*.pre-restore-<timestamp>`，原子切换目录并恢复 PostgreSQL 与 Keycloak 数据库）：

```bash
./scripts/openstack-restore.sh --latest --data-dir /data/cyber-range --yes
docker compose -f docker-compose.yml -f docker-compose.images.yml -f docker-compose.openstack.yml up -d
```
