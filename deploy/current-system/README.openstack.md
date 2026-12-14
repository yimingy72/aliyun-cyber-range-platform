# OpenStack 自部署运行套件说明

本套配置面向将综合靶场平台整套部署至 OpenStack 私有云宿主机的场景，保持仓库中既有 39 生产服务器的 Compose 与 Caddy 配置不变，通过独立覆写层和脚本提供：

- **统一 Cinder 数据盘持久化**：将 `postgres`、`keycloak-postgres`、`opentofu-workspaces`、`teaching-attachments`、`mogong`、`provider-mirror` 以及 Caddy 证书数据集中挂载至 `${CYBER_RANGE_DATA_DIR:-/data/cyber-range}`，不依赖仓库相对路径 `../../.local/*`。
- **教学附件零 OSS 强依赖**：默认启用 `TEACHING_ATTACHMENT_STORAGE=local` 与 `PLATFORM_RBAC_MODE=enforce`，实操题附件与教师 WriteUp 以流式原子落盘方式保存在本地持久化目录，不再依赖阿里云 OSS 桶。
- **HTTPS 默认收口 + noVNC WebSocket 反代**：`Caddyfile.openstack` 默认 `:443` 自签 HTTPS、`:80` 强制 308 跳转 HTTPS，避免 OIDC/Token/VNC 在 `:80` 明文裸奔；纯内网 HTTP 联调需显式切换至 `Caddyfile.openstack.http`。
- **本地/Cinder 定时备份与事务化安全恢复**：替代宿主机阿里云 OSS 备份，提供并发锁保护、完整 `SHA256SUMS` 与 tar 符号/硬链接逃逸校验、零密文环境变量键清单、保留期轮转、可选 Cinder 卷快照以及 DB 恢复失败自动回滚能力。

## 新增文件清单

- [docker-compose.openstack.yml](./docker-compose.openstack.yml)：OpenStack 宿主机 Compose 覆写层
- [Caddyfile.openstack](./Caddyfile.openstack)：生产默认 HTTPS + `:80` 308 重定向 + `/vnc-proxy/*` 与大镜像上传调优配置
- [Caddyfile.openstack.http](./Caddyfile.openstack.http)：仅限隔离内网联调使用的纯 HTTP 可选配置
- [scripts/openstack-backup.sh](./scripts/openstack-backup.sh)：带并发锁的原子备份与轮转脚本
- [scripts/openstack-restore.sh](./scripts/openstack-restore.sh)：带完整性校验、归档逃逸拦截与失败自动回滚的恢复脚本

## 一、前置要求与 Cinder 数据盘准备

1. **宿主机组件要求**：
   - Docker Engine >= 24.x
   - **Docker Compose >= 2.24.4**（`docker-compose.openstack.yml` 使用 `!override` 与 `!reset` 合并标签以收口 `postgres` 监听端口、禁用默认 `billing-worker` 构建及替换相对路径挂载）
   - `python3`（用于备份清单安全 JSON 序列化与恢复期 tar 成员/SHA-256 完整性校验）
2. **挂载 Cinder 数据盘**：在 OpenStack 中创建独立 Cinder 数据盘（建议 >= 200 GB），挂载至宿主机 `/data/cyber-range` 并写入 `/etc/fstab`。
3. **初始化目录与权限（UID/GID 与 SELinux）**：

```bash
export CYBER_RANGE_DATA_DIR=/data/cyber-range
sudo mkdir -p \
  "${CYBER_RANGE_DATA_DIR}/postgres" \
  "${CYBER_RANGE_DATA_DIR}/keycloak-postgres" \
  "${CYBER_RANGE_DATA_DIR}/opentofu-workspaces" \
  "${CYBER_RANGE_DATA_DIR}/teaching-attachments" \
  "${CYBER_RANGE_DATA_DIR}/mogong" \
  "${CYBER_RANGE_DATA_DIR}/provider-mirror" \
  "${CYBER_RANGE_DATA_DIR}/caddy-data" \
  "${CYBER_RANGE_DATA_DIR}/caddy-config" \
  "${CYBER_RANGE_DATA_DIR}/backups"

# postgres:16-alpine 容器内 postgres 用户默认 UID/GID 为 70:70
sudo chown -R 70:70 \
  "${CYBER_RANGE_DATA_DIR}/postgres" \
  "${CYBER_RANGE_DATA_DIR}/keycloak-postgres"

# 教学附件与备份目录限制宿主访问权限（API/Worker 容器默认以 root 运行；若自定义非 root UID，请对应 chown）
sudo chmod 700 \
  "${CYBER_RANGE_DATA_DIR}/teaching-attachments" \
  "${CYBER_RANGE_DATA_DIR}/backups"
```

- **RHEL / CentOS / Rocky / OpenEuler 开启 SELinux Enforcing 时**：请先为数据盘目录打上容器可读写标签，或改写对应挂载项加 `:Z`：

```bash
sudo chcon -Rt container_file_t "${CYBER_RANGE_DATA_DIR}"
```

4. **离线 Provider Mirror 目录清单**：
   将离线 OpenTofu Provider 压缩包放置于 `${OPENSTACK_PROVIDER_MIRROR_HOST_PATH:-${CYBER_RANGE_DATA_DIR}/provider-mirror}`：
   - 覆写层已显式清空 `TENCENTCLOUD_PROVIDER_ZIP_PATH=""` 并设置 `PROVIDER_MIRROR_OPTIONAL_PROVIDERS=tencentcloud`，不再强依赖腾讯云 provider 压缩包。
   - OpenStack 必需压缩包示例路径：`registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_<OPENSTACK_PROVIDER_VERSION>_linux_amd64.zip`（与 `.env` 中 `OPENSTACK_PROVIDER_ZIP_PATH` 对应）。
   - 在基础 `scripts/docker/seed-provider-mirror.sh` 尚未合并 Track A 纯 OpenStack 跳过逻辑前，如启动仍校验默认阿里云 provider，请同时保留 `registry.opentofu.org/aliyun/alicloud/terraform-provider-alicloud_${ALICLOUD_PROVIDER_VERSION:-1.282.0-range.1}_linux_amd64.zip` 于同一 `provider-mirror` 目录中；合并后可按 `PROVIDER_MIRROR_OPTIONAL_PROVIDERS` 仅保留 OpenStack provider。

## 二、关键环境变量清单

复制仓库根目录的 `.env.example` 到 `deploy/current-system/.env` 后，补充/覆盖以下 OpenStack 运行参数（切勿提交 `.env` 到 Git）：

| 变量名 | 默认值 / 示例 | 说明 |
| :--- | :--- | :--- |
| `CYBER_RANGE_DATA_DIR` | `/data/cyber-range` | 宿主机 Cinder 数据盘挂载根目录 |
| `OPENSTACK_PROVIDER_MIRROR_HOST_PATH` | `${CYBER_RANGE_DATA_DIR}/provider-mirror` | 宿主机离线 OpenTofu provider mirror 路径 |
| `PLATFORM_RBAC_MODE` | `enforce` | 默认启用 RBAC 鉴权以正常使用教学与题库附件接口 |
| `TEACHING_ATTACHMENT_STORAGE` | `local` | 教学附件与教师 WP 存储模式；`local` 表示生产级本地持久化存储 |
| `TEACHING_ATTACHMENT_ENVIRONMENT` | `production` | 本地存储命名空间前缀（仅允许小写字母、数字和 `-`） |
| `TEACHING_ATTACHMENT_LOCAL_ROOT` | `/var/lib/cyber-range/teaching-attachments` | 容器内附件存储根目录（已绑定至数据盘） |
| `CADDY_PUBLIC_HOST` | `10.20.30.40` 或 `range.internal` | 浏览器访问平台的宿主机 IP 或内网域名 |
| `CADDY_OPENSTACK_CONFIG` | `./Caddyfile.openstack` | 默认生产 HTTPS + `:80` 308 跳转；内网纯 HTTP 测试显式改为 `./Caddyfile.openstack.http` |
| `CADDY_IMAGE_IMPORT_MAX_BODY` | `50GB` | `/api/admin/image-imports/*` 流式上传请求体上限 |
| `OPENSTACK_NOVNC_UPSTREAM` | `host.docker.internal:6080`（生产必填控制面 IP:6080） | OpenStack 控制面 `nova-novncproxy` 地址（生产建议设为如 `10.0.0.10:6080`） |
| `OPENSTACK_NOVNC_PUBLIC_BASE_URL` | `https://<CADDY_PUBLIC_HOST>/vnc-proxy` | 浏览器访问靶机控制台的外部统一基址 |
| `OPENSTACK_INSECURE` | `false` | 私有云自签 Keystone 证书时按需设为 `true` |
| `WEB_PUBLIC_URL` | `https://<CADDY_PUBLIC_HOST>` | Web 外部访问基址（Keycloak 回调使用） |
| `NEXT_PUBLIC_API_BASE_URL` | `https://<CADDY_PUBLIC_HOST>/api` | 前端 API 基址 |
| `KEYCLOAK_HOSTNAME` | `https://<CADDY_PUBLIC_HOST>` | Keycloak 外部地址 |
| `OIDC_ISSUER` | `https://<CADDY_PUBLIC_HOST>/realms/cyber-range` | OIDC Issuer |
| `NEXT_PUBLIC_OIDC_ISSUER` | `https://<CADDY_PUBLIC_HOST>/realms/cyber-range` | 前端 OIDC Issuer |
| `MCP_PUBLIC_URL` | `https://<CADDY_PUBLIC_HOST>/mcp` | MCP 外部入口 |
| `BILLING_SYNC_INTERVAL_MS` | `0` | 纯 OpenStack 场景默认关闭阿里云账单轮询，且 `billing-worker` 默认归入 `billing` profile 不启动 |
| `POSTGRES_PORT` | `5432` | 已收口绑定到 `127.0.0.1:${POSTGRES_PORT}:5432`，不对外部网卡暴露 |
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

# 2. 启动全套服务（包含内置 Caddy，默认不启动 billing-worker，无需 cloudflared 或 Let's Encrypt）
docker compose \
  -f docker-compose.yml \
  -f docker-compose.images.yml \
  -f docker-compose.openstack.yml \
  up -d

# 如确需在混合云环境启用阿里云账单 worker：
# docker compose -f docker-compose.yml -f docker-compose.images.yml -f docker-compose.openstack.yml --profile billing up -d
```

检查服务状态：

```bash
docker compose -f docker-compose.yml -f docker-compose.images.yml -f docker-compose.openstack.yml ps
curl -kfsS "https://${CADDY_PUBLIC_HOST:-localhost}/healthz"
```

## 四、noVNC 反向代理与 TLS / HTTP 模式说明

- `/vnc-proxy/*`：`handle_path` 剥离 `/vnc-proxy` 前缀后转发至 `{$OPENSTACK_NOVNC_UPSTREAM}`，透传 `Host`、`X-Real-IP`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`X-Forwarded-For`、`X-Forwarded-Prefix`，并禁用缓冲与读写超时以保障 WebSocket 控制台稳定。**生产部署务必将 `OPENSTACK_NOVNC_UPSTREAM` 设为 OpenStack 控制面 `nova-novncproxy` 的真实 `<IP>:6080`**（默认值 `host.docker.internal:6080` 仅用于单机 all-in-one / 本地联调）。
- `/api/admin/image-imports/*`：独立放宽请求体大小（默认 `50GB`）与 `2h` 读写超时，支持大镜像流式上传。
- **生产默认 HTTPS 模式（[Caddyfile.openstack](./Caddyfile.openstack)）**：`:443` 使用持久化内部 CA（`tls internal`，证书落在 `${CYBER_RANGE_DATA_DIR}/caddy-data`），`:80` 强制 `308` 跳转 HTTPS；若需企业 CA 证书，将 `tls internal` 替换为挂载的 `tls /etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem`。
- **隔离内网纯 HTTP 测试模式（[Caddyfile.openstack.http](./Caddyfile.openstack.http)）**：仅在无证书信任配置的内网联调阶段显式设置 `CADDY_OPENSTACK_CONFIG=./Caddyfile.openstack.http`（同步将 `WEB_PUBLIC_URL`、`OIDC_ISSUER`、`OPENSTACK_NOVNC_PUBLIC_BASE_URL` 改为 `http://`）。

## 五、备份与恢复操作

### 1. 手动执行原子备份

```bash
cd deploy/current-system
./scripts/openstack-backup.sh \
  --data-dir /data/cyber-range \
  --retention-days 14 \
  --keep-min 3
```

关键保障：
- 内置独占并发锁（Linux 使用 `flock`，无 `flock` 时退回原子 `mkdir` 锁），防止 cron 重叠执行。
- 数据库备份直接读取运行中容器内 `POSTGRES_USER` / `POSTGRES_DB` 环境变量执行 `pg_dump --format=custom`，自动兼容自定义库名/用户名。
- 备份产物位于 `${CYBER_RANGE_DATA_DIR}/backups/<UTC时间戳>/`：
  - `postgres.dump`、`keycloak-postgres.dump`
  - `opentofu-workspaces.tar.gz`、`teaching-attachments.tar.gz`、可选 `caddy-data.tar.gz`
  - `deployment-manifest.json`（由 `python3` 安全序列化）及 `deploy-config/env-sanitized.txt`（**仅记录排序后的环境变量键名列表，绝不复制任何 value**）
  - `SHA256SUMS`（覆盖全部产物，原子 `mv` 发布）
- 可选 `--cinder-volume <id>` 在本地原子发布完成后触发 `openstack volume snapshot create`，回执记录在外部附注文件 `${CYBER_RANGE_DATA_DIR}/backups/<UTC时间戳>.cinder-snapshot.txt`，不破坏已封装目录的 `SHA256SUMS`。

### 2. 配置每日定时备份（Cron 示例）

```cron
30 2 * * * CYBER_RANGE_DATA_DIR=/data/cyber-range /opt/cyber-range/deploy/current-system/scripts/openstack-backup.sh --retention-days 14 --keep-min 3 >> /var/log/cyber-range-backup.log 2>&1
```

### 3. 演练校验与事务化安全恢复

恢复前**务必先执行 `--dry-run`**：校验 `SHA256SUMS` 路径合法性与必选产物完整性（防删行绕过），并逐成员检查所有 `.tar.gz`（对 `teaching-attachments.tar.gz` 拒绝任何 symlink/hardlink/设备节点，对 `opentofu-workspaces.tar.gz` 拒绝越界符号/硬链接与绝对/`..` 路径）：

```bash
./scripts/openstack-restore.sh --latest --data-dir /data/cyber-range --dry-run
```

确认无误后执行正式恢复（先严格停服 `api` / `provisioner-worker` / `keycloak` / `web` / `mcp`，预检数据库健康，再原子切换目录并执行 `pg_restore --single-transaction --exit-on-error`；若后续步骤失败会自动从 `*.pre-restore-*` 回滚目录）：

```bash
./scripts/openstack-restore.sh --latest --data-dir /data/cyber-range --yes
docker compose -f docker-compose.yml -f docker-compose.images.yml -f docker-compose.openstack.yml up -d
```
