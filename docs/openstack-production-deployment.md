# OpenStack 生产部署与离线内网运维手册

本手册面向高校、政企与专网环境，提供教学竞赛平台在 **OpenStack 私有云底座（含完全断网离线内网场景）** 的生产级前置规划、权限最小化、宿主机与网络调优、离线一体化交付安装、内部 CA 与 Keycloak 配置、备份恢复以及大规模并发压测验收指南。

配套交付脚本与模板：

- 离线交付打包脚本：[scripts/openstack/build-offline-bundle.sh](../scripts/openstack/build-offline-bundle.sh)
- 内部自签/客户 CA 证书工具：[scripts/openstack/generate-internal-tls.sh](../scripts/openstack/generate-internal-tls.sh)
- 离线内网一键安装脚本：[scripts/openstack/install-offline-bundle.sh](../scripts/openstack/install-offline-bundle.sh)
- OpenStack 侧 Harbor + Swift 部署套件：[scripts/openstack/harbor/deploy-harbor-on-openstack.sh](../scripts/openstack/harbor/deploy-harbor-on-openstack.sh) / [harbor.yml.tmpl](../scripts/openstack/harbor/harbor.yml.tmpl)
- 零重建一键切换 IP/域名脚本：[scripts/deploy/rebind-public-url.sh](../scripts/deploy/rebind-public-url.sh)
- Keycloak Realm 幂等同步脚本：[scripts/deploy/sync-keycloak-realm.sh](../scripts/deploy/sync-keycloak-realm.sh)
- 内网部署前自检医生：[scripts/deploy/preflight-check.sh](../scripts/deploy/preflight-check.sh)
- 环境变量模板：[scripts/openstack/.env.openstack.example](../scripts/openstack/.env.openstack.example)
- 现有系统部署与恢复参考：[当前系统部署说明](../deploy/current-system/README.md)、[Keycloak 单客户端与 MCP OAuth 迁移](./operations/keycloak-unified-migration.md)、[平台备份与恢复](./operations/platform-oss-recovery.md)

---

## 1. 部署架构与网络边界

平台控制面以 Docker Compose 容器栈运行在一台独立宿主机（或 OpenStack 管理项目内的平台专用 VM）上，核心组件包括：

| 服务 | 镜像 | 职责 |
| --- | --- | --- |
| `postgres` / `keycloak-postgres` | `postgres:16-alpine` | 业务数据库与 Keycloak 身份数据库 |
| `keycloak` | `cyber-range-keycloak:26.8.2` | OIDC 统一登录、令牌签发、Token Exchange |
| `api` / `provisioner-worker` / `billing-worker` | `cyber-range-api:<tag>` | 平台 API、OpenTofu 编排调度、生命周期与计费/资源巡检 |
| `web` | `cyber-range-web:<tag>` | 教学、竞赛与管理前端控制台 |
| `mcp` | `cyber-range-mcp:<tag>` | OIDC 保护的 Streamable HTTP MCP 网关 |
| `caddy` (`caddy-direct`) | `caddy:2.10-alpine` | 统一 HTTPS 入口、Keycloak/API/Web/MCP 及可选 noVNC 反向代理 |
| `platform-ingress-gateway`（可选 profile） | `cyber-range-api:<tag>` | 远程 OpenStack 靶机动态 TCP 端口映射网关（`--profile ingress-gateway`） |

> **容器镜像仓库解耦架构（OpenStack 侧 Harbor + Swift）**：平台控制面 Compose 栈**不再内置 `registry:2` 容器**，平台仅负责调度、用户/班级管理、教学与考试竞赛等上层能力。容器镜像仓库统一部署在各 **OpenStack 集群侧独立基础服务/网关 VM** 上（默认部署 **Harbor v2.x**，提供图形化项目/镜像/标签管理，存储后端对接 **OpenStack Swift**），并在平台「基础配置 → OpenStack 云账号 → 容器镜像仓库」按云账号独立配置接入（实现多套 OpenStack 集群凭据、项目与 CA 证书完全隔离）。

网络连通性要求：

1. **浏览器 / 学员终端 → 平台宿主机**：TCP `443`（以及可选 `80` 跳转 HTTPS）。若使用内网 noVNC 控制台代理，统一复用平台 `443` 端口下的 `/vnc-proxy/*` WebSocket 路由（对应 `OPENSTACK_NOVNC_PUBLIC_BASE_URL`），无需向学员网段暴露 OpenStack 控制面。
2. **平台宿主机 → OpenStack API 端点 & Harbor**：仅需平台宿主机单向访问 Keystone、Nova、Glance、Neutron、Cinder、可选 Swift、noVNC Proxy（如 `6080`）以及该 OpenStack 集群侧的 **Harbor HTTPS API**（用于连通性检测、目录同步与删除制品）。
3. **靶场容器宿主机 VM → OpenStack 侧 Harbor**：靶场容器宿主机直接在 OpenStack 内网通过 **HTTPS** 拉取/推送同集群侧 Harbor 镜像（无需跨越广域网回源平台宿主机），并在云账号配置中填入 Harbor 的 CA 证书后由 cloud-init 自动写入 `/etc/docker/certs.d/<pullHost>/ca.crt`。

### 1.1 平台与 OpenStack 分开部署（推荐生产架构）

当平台控制面部署在 OpenStack 集群之外的独立物理机/宿主机（例如独立运维机或业务区主机），而 OpenStack 仅作为外部 IaaS 底座接入时，需规划并打通以下 **5 条最小权限网络链路**：

| # | 链路方向 | 协议 / 端口 | 生产安全基线与配置要点 |
| --- | --- | --- | --- |
| ① | 平台容器（`api` / `provisioner-worker` / `billing-worker`） → OpenStack 控制面 | HTTP(S) `5000`/`8774`/`9696`/`9292`/`8776`/`8080` | 仅填 Keystone v3 地址与项目 `member` 受限 AppCred（`--restricted` + `access_rules`），自动发现服务目录；禁止给平台授予 `admin` 角色。 |
| ② | 浏览器 → 平台 Caddy `/vnc-proxy/*` → OpenStack `nova-novncproxy` | HTTPS `443`/`8443` → HTTP `6080`（WebSocket） | 在平台配置 `OPENSTACK_NOVNC_UPSTREAM=<openstack-ctrl>:6080` 与 `OPENSTACK_NOVNC_PUBLIC_BASE_URL=https://<platform-host>/vnc-proxy`；学员终端不直连 OpenStack 控制面。 |
| ③ | 浏览器 / 平台宿主机 → OpenStack Swift TempURL | HTTP(S) `8080` (`/v1/AUTH_<project>/...`) | 镜像分段上传（SLO）与虚拟机镜像导出均使用短期签名 TempURL 直传/直下；需确保 `IMAGE_IMPORT_ALLOWED_ORIGINS` 与 Swift CORS/Temp-URL-Key 已正确配置。 |
| ④ | 学员终端 / 平台宿主机 → Neutron 外部网 Floating IP 网段 | TCP/UDP（按安全组与 DNAT 规则） | 虚拟机公网入口与容器预留端口 FIP/DNAT 均分配自 Neutron 外部网络（如 `public-ext`）；靶机安全组仍屏蔽 `169.254.169.254/32` 裸非 root 元数据访问。 |
| ⑤ | **平台控制面 ↔ 容器宿主机管理面（核心链路）** | **TCP `2376`（强制 mTLS） + 代理高端口 `30000-44999` + 双向 HTTPS** | **推荐方案（FIP + 严格源 IP 安全组 + mTLS）**：在 `PoolInfrastructureContract` 启用 `externalPlatformMode: true` 与 `externalNetworkId`，为容器宿主机管理网卡绑定 Floating IP；其 Neutron 安全组对 TCP `2376` 与 Caddy 代理端口（`30000-44999`）**仅放行外部平台固定出口源 IP（`platformSourceCidrs: ["<platform-ip>/32"]`，严禁 `0.0.0.0/0`）**，叠加双向 mTLS 证书校验；容器宿主机出向通过 `https://<platform-ip>:<port>` 访问一次性引导回呼接口与私有 HTTPS Registry（`privateRegistryEndpoint`），并在金镜像与 cloud-init 中注入平台内部根 CA（`/usr/local/share/ca-certificates/cyber-range-platform-ca.crt` 与 `/etc/docker/certs.d/<registry>/ca.crt`）。 |

**分开部署与 OpenStack 侧 Harbor + Swift 联动要点**：
- 容器镜像仓库（默认 **Harbor v2.x**）部署在 OpenStack 集群侧独立基础服务/网关 VM 上，后端通过 `storage_service.swift` 对接 OpenStack Swift（默认容器 `cyber-range-harbor`），镜像层直接持久化在 Swift 中，平台宿主机零镜像存储压力；
- **必配 `storage_service.redirect.disabled: true`**：默认 Swift storage driver 会在拉取镜像层时返回 307 重定向到 OpenStack 内部 Swift 端口（`8080`），关闭重定向后由 Harbor 统一流式下发，容器宿主机仅需访问 Harbor HTTPS 端点；
- 容器宿主机侧 `/var/lib/docker` **必须**保持在宿主机本地盘或 Cinder XFS（`pquota`）卷上，严禁挂载 Swift；共享单容器宿主机（`shared_single`）在巡检期间当 `/var/lib/docker` 使用率超过阈值（默认 `80%`，可通过 `OPENSTACK_CONTAINER_HOST_IMAGE_GC_THRESHOLD_PERCENT` 调整）时会自动触发安全的未使用镜像清理（`docker image prune`），防止长期运行撑满磁盘；
- **按 OpenStack 云账号独立配置 Harbor / OCI 仓库**：在平台「基础配置 → OpenStack 云账号 → 容器镜像仓库（Harbor / OCI）」中分别填写：
  - `仓库类型`：`Harbor`（默认，走 Harbor v2 API 同步与检测）或 `通用 OCI Registry`（走标准 OCI Distribution v2 + Bearer Token 交换）；
  - `仓库地址（url）`：平台后端可达的 Harbor HTTPS 地址（如 `https://harbor.school.edu.cn` 或经 WireGuard 隧道可达的 `https://10.37.129.10`）；
  - `宿主机拉取地址（pullHost，可选）`：OpenStack 容器宿主机 VM 实际在 OpenStack 内网执行 `docker pull`/`push` 的 `host[:port]`（留空自动取自 `url`）；
  - `默认项目名（project）`：如 `cyber-range`，容器快照提交推送自动规范为 `<pullHost>/<project>/<repo>:<tag>`；
  - `用户名 / 密码`：推荐使用 Harbor 项目级 Robot 账号，密码在落库前经 `CLOUD_CREDENTIALS_ENCRYPTION_KEY` AES-256-GCM 加密存储，接口响应永不回传明文；
  - `CA 证书 PEM`：可选，自动随 cloud-init 写入容器宿主机的 `/etc/docker/certs.d/<pullHost>/ca.crt`。
- **一键部署 OpenStack 侧 Harbor + Swift**：
  ```bash
  # 在 OpenStack 基础服务/网关 VM 上执行（支持离线包 --offline-installer 或在线版本 --harbor-version）
  # 先将 Swift 凭据写入 mode 0600 的 /root/harbor-swift.env（SWIFT_AUTHURL / SWIFT_USERNAME / SWIFT_PASSWORD / SWIFT_TENANT / SWIFT_DOMAIN / SWIFT_REGION）
  sudo bash scripts/openstack/harbor/deploy-harbor-on-openstack.sh \
    --hostname 10.37.129.10 \
    --storage swift \
    --swift-env-file /root/harbor-swift.env \
    --project cyber-range
  ```
  部署完成后脚本自动验证 `/api/v2.0/health`、幂等创建 `cyber-range` 项目与平台专用 Robot 账号，并输出可直接填入平台云账号设置的地址、项目名、凭据路径与 `ca.crt` 路径。

- **容器宿主机 `systemd-networkd` 与控制面防越权边界**：热插拔防抢占配置（`90-cyber-range-no-dhcp-hotplug.network`）须显式限定物理网卡（`Name=en* eth*` 且 `Kind=!*`），避免误管 Docker `veth*` 虚拟网卡导致桥接断开；`OPENSTACK_CONTAINER_CONTROL_PLANE_CIDRS` 应填写 OpenStack 控制面与管理网段，避免将外部学员/客户端源 IP 误加入控制面黑名单而拦截 FIP/DNAT 回包。

**Caddy 引导接口源 IP 收口（已内置于 `Caddyfile.openstack` 的 `@bootstrap_tls`）**：

当容器宿主机经由平台 Caddy 入口调用一次性 TLS 引导回呼接口 `/api/internal/openstack/container-hosts/bootstrap-tls` 时，`Caddyfile.openstack` 与 `Caddyfile.openstack.http` 已默认在 `/api/internal/*` 全局 `403` 拦截之前精确放行该路径，并通过 `CADDY_BOOTSTRAP_ALLOWED_IPS`（默认 `private_ranges`）收口来源 IP，其余所有 `/api/internal/*` 与 `/internal/*` 仍严格返回 `403`（同时保持平台 `OPENSTACK_TRUSTED_PROXY_IPS` 与 `OPENSTACK_BOOTSTRAP_ALLOWED_NAT_IPS` 对齐）：

```caddyfile
@bootstrap_tls {
    path /api/internal/openstack/container-hosts/bootstrap-tls
    remote_ip {$CADDY_BOOTSTRAP_ALLOWED_IPS:private_ranges}
}
handle @bootstrap_tls {
    rewrite * /internal/openstack/container-hosts/bootstrap-tls
    reverse_proxy api:3001 {
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-Proto {http.request.scheme}
    }
}
```

### 1.2 对接远程 OpenStack（跨机房 / 跨网段 / 公网）与多套集群接入

当单套平台需要对接位于不同机房/跨网段/公网的远程 OpenStack，或在同一平台内同时接入多套 OpenStack 工作空间时，按以下 6 项配置即可做到零串台、高韧性接入：

1. **Keystone 目录广告内网 IP → 配置 `endpointOverrides`**：
   - 在云账号高级配置中填写 `endpointOverrides`（支持 `identity`、`compute`、`network`、`image`、`volumev3`、`objectStore`），平台 API 客户端与全部 3 类 OpenTofu 根模板（企业靶场、单机共享网络、单机批次）都会自动渲染 `provider "openstack" { endpoint_overrides = { ... } }`（自动将 `objectStore` 映射为 `"object-store"`），彻底避免 OpenTofu `plan/apply/destroy` 误连远程内网地址。
2. **远程宿主机 TLS 引导回调与 OpenStack 侧 Harbor 接入**：
   - `CADDY_BOOTSTRAP_ALLOWED_IPS`（默认 `private_ranges`）：追加远程 OpenStack 容器宿主机出口公网/NAT CIDR（多个网段用空格分隔，例如 `private_ranges 203.0.113.0/24`），仅放行精确路径 `/api/internal/openstack/container-hosts/bootstrap-tls`；
   - 容器镜像仓库部署在各自 OpenStack 集群侧（Harbor + Swift），在对应云账号的 `providerConfig.containerRegistry` 中配置 Harbor 地址、宿主机内网拉取地址、项目名、凭据及 CA 证书即可，平台 Caddy 不再承载 `/v2/*` 反代。
3. **远程 Swift 浏览器不可直连 → 配置 `swiftPublicBaseUrl` / `swiftBrowserDirect`**：
   - 若远程 Swift 有公网/反代域名，在云账号高级配置填写 `swiftPublicBaseUrl`（优先于全局 `OPENSTACK_SWIFT_PUBLIC_BASE_URL`）；
   - 若远程 Swift 仅对平台后端可达、学员/管理员浏览器无法直连，关闭 `swiftBrowserDirect`（设为 `false`，前端勾选「浏览器无法直连 Swift 时改走平台流式代理」），平台将强制对镜像导出走 `stream_proxy`、镜像导入 `auto` 策略走平台后端流式透传（不让浏览器直连 Swift SLO）。
4. **多套远程 OpenStack 的 noVNC 控制台 → 动态 `/vnc-proxy/*` 反代**：
   - 若远程 OpenStack 控制面 `nova-novncproxy` 无公网域名或需统一收口至平台入口，在对应云账号高级配置填写 `novncUpstreamUrl`（支持 `http://` 与 `https://` 上游，如 `https://novnc-dc2.example.com:6080`）。打开 VNC 时平台会签发短效 `cr_vproxy` HttpOnly Cookie，由 Caddy `/vnc-proxy/*` 先剥离客户端伪造头再经 `GET /internal/openstack/vnc-proxy-auth` 校验签名与防 SSRF/元数据地址后动态反代；未配置动态上游时自动兼容回退全局 `OPENSTACK_NOVNC_UPSTREAM`；若远程 noVNC 已有公开域名，也可继续使用 `novncPublicBaseUrl` 直连。
5. **多套 OpenStack 容器宿主机池隔离与免填 UUID 自动发现**：
   - 在云账号高级配置中可按工作空间独立设置 `containerHostPool`（管理网/子网/安全组/金镜像 ID、`registryPullHost`、`bootstrapEndpointUrl`、`platformSourceCidrs`、`externalPlatformMode` 等，未填项逐项回退全局环境变量），系统对 `registryPullHost`/`bootstrapEndpointUrl` 强校验禁止填写 `localhost`/`127.0.0.1`/`::1` 或容器短名（如 `registry:5000`/`api:3001`），并对 `platformSourceCidrs` 拒绝 `0.0.0.0/0` 与 `::/0`；
   - 运行时容器宿主机池严格按 `cloudWorkspaceId` 分区隔离，多套 OpenStack 绝不串台；
   - 若未手工填写管理网/子网/安全组/金镜像 UUID，驱动会按约定名称自动探测并复用（`cr-chost-mgmt-net`、`cr-chost-mgmt-subnet`、`cr-chost-mgmt-sg`、镜像属性 `cyber_range_role=container_host` 或名称含 `container-host`），管理网/子网/安全组缺失且凭据具备 Neutron 权限时可按需幂等自动创建（严格绑定 `platformSourceCidrs` `:2376` 入站限制）。
6. **跨公网/广域网连接 `:2376` 超时与重试调优**：
   - `api` 与 `provisioner-worker` 均支持以下环境变量：
     - `OPENSTACK_DOCKER_API_TIMEOUT_MS`（默认 `30000`）：常规 Docker mTLS API 请求超时；
     - `OPENSTACK_DOCKER_IMAGE_TIMEOUT_MS`（默认 `900000`，15 分钟）：跨广域网拉取/推送大镜像超时；
     - `OPENSTACK_CONTAINER_HOST_BOOT_TIMEOUT_MS`（默认 `300000`，5 分钟）：容器宿主机冷启动等待 ACTIVE 与 Docker mTLS 就绪超时；
   - 幂等 Docker API 请求（`GET`、`/_ping` 及 `/images/create` 建连前网络抖动）自动进行指数退避重试，cloud-init `bootstrap-tls` 回调自动进行 12 次退避重试以覆盖跨网段冷启与 DHCP/路由收敛延迟。

---

## 2. 最低 OpenStack 版本与服务/扩展清单

推荐 OpenStack 发行版：**Yoga (2022.1) / Zed / 2023.1 Antelope / 2024.1 Caracal 及以上**。核心依赖以各服务 API 版本与扩展为准：

| OpenStack 服务 | 最低版本 / Microversion | 必需/可选 | 核心用途与低版本降级说明 |
| --- | --- | --- | --- |
| **Keystone** | Identity API **v3** | 必需 | 项目认证、Service Catalog 发现、Application Credential（支持 `access_rules` 最小权限限制） |
| **Nova** | Compute API **v2.1**，推荐 `max_version >= 2.57` | 必需 | 虚拟机/容器宿主机创建、重启、快照、重建与控制台接入（关键 microversion 见下表） |
| **Glance** | Image API **v2** | 必需 | 镜像检索、导入、自定义元数据属性（`hw_disk_bus`/`hw_vif_model`/`hw_machine_type`） |
| **Neutron** | Networking API **v2.0** | 必需 | 租户网络、子网、路由器、端口、安全组与 Floating IP 管理（关键扩展见下表） |
| **Cinder** | Block Storage API **v3** | 必需 | 数据盘、卷快照及可选卷启动（推荐 Ceph RBD 后端） |
| **Swift** | Object Store API v1 + **`tempurl`** + **SLO** | 可选 | 教学附件、大镜像分片上传与平台加密备份存储；无 Swift 时自动降级至本地持久化卷/Cinder 挂盘 + API 流式代理 |
| **Skyline** | OpenStack Dashboard（默认启用） | 推荐 | 替代传统 Horizon 作为 OpenStack 运维管理控制台（`enable_skyline: "yes"`、`enable_horizon: "no"`，优先监听 `80` 端口，端口冲突时改用 `9999` 端口） |

> **OpenStack 管理控制台选型口径**：新部署与生产交付默认启用 **Skyline**，**不再默认启用 Horizon**。在 Kolla-Ansible 等部署工具的 `globals.yml` 中显式设置 `enable_skyline: "yes"` 与 `enable_horizon: "no"`；独立控制节点优先使用 `80` 端口（若控制节点 `80` 端口已被其他反代占用，则监听 `9999` 端口）。

### 2.1 Nova Microversion 要求与低版本降级

| Microversion | 能力 | 平台用途 | 低版本降级行为 |
| --- | --- | --- | --- |
| **`2.6`** | `POST /servers/{id}/remote-consoles`（`protocol=vnc`, `type=novnc`） | 获取浏览器免插件 noVNC 控制台 URL | `< 2.6`：回退至 legacy `os-getVNCConsole`（或关闭 Web VNC 控制台，改用 SSH/RDP 跳板入口） |
| **`2.45`** | `createImage` 响应体直接返回 `image_id` | 靶机快照保存后即时绑定平台镜像 ID | `< 2.45`：解析响应 `Location` Header 或按命名标签回查 Glance v2 列表 |
| **`2.57`** | `rebuild` 支持传入新 `user_data` | 靶机一键重置时重新注入一次性引导令牌与新密码 | `< 2.57`：不支持原地重置 `user_data`，降级为销毁并重新拉起靶机实例（或采用启动后安全拉取配置） |

### 2.2 Neutron 扩展清单与降级说明

| 扩展名 | 是否必需 | 用途 | 缺失时的降级策略与风险边界 |
| --- | --- | --- | --- |
| `floating-ip-port-forwarding` | 可选（强烈推荐） | 单 Floating IP 多端口 DNAT 映射，大幅节约校园网/专网公网 IP | **无此扩展时**：降级为每个对外入口 VM / 容器宿主机直接绑定独立 Floating IP（或部署单台入口转发 VM 承载多端口映射） |
| `tag` / `standard-attr-tag` | 可选 | 给网络、子网、路由、安全组、FIP 打平台归属标签，加速孤儿资源巡检 | **无此扩展时**：将平台归属 JSON/键值对写入资源的 `description` 字段并按统一前缀解析 |
| `port-security` | 必需（涉及多网段软路由与二层实验时） | 允许在靶场内部端口设置 `port_security_enabled=false` 并清空 `security_groups` | **为何需要**：pfSense / VyOS / OPNsense / Linux 路由器 VM 需转发非本机源 IP 流量；二层 ARP 欺骗/嗅探实验需关闭防欺骗过滤。<br>**安全边界**：仅对靶场隔离租户网络端口关闭，**严禁**对外部共享网络或管理网端口关闭。检查 ML2 配置：`/etc/neutron/plugins/ml2/ml2_conf.ini` 中 `extension_drivers = port_security`。 |

### 2.3 Swift（可选）与无 Swift 降级说明

- **启用 Swift 时的前置检查**：
  - Proxy Pipeline 必须启用 `tempurl` 中间件（生成带过期时间的签名 URL，支持浏览器/靶机直传与下载教学附件）；
  - 必须启用 `slo`（Static Large Objects）中间件（支持大体积镜像与平台加密备份的分片上传，默认每片 64–256 MB）。
- **无 Swift 时的降级方案**：
  - 在安装时传入 `--swift-enabled false`（默认值）；
  - `.env` 自动写入 `TEACHING_ATTACHMENT_STORAGE=local`、`TEACHING_ATTACHMENT_ENVIRONMENT=production` 与 `TEACHING_ATTACHMENT_LOCAL_ROOT=${CYBER_RANGE_DATA_DIR}/attachments`（生产建议将此目录挂载独立 Cinder 卷或高可用 NFS），经由平台 API 鉴权后流式读取与下载；
  - 平台备份写入 `${CYBER_RANGE_DATA_DIR}/backups` 并按第 7 节定时离线同步至独立存储卷。

### 2.4 一键前置环境探测命令

在交付前使用目标项目的 `openrc` 执行以下检查并归档结果：

```bash
# 1. 验证 Keystone v3 与服务目录
openstack catalog list

# 2. 检查 Nova 支持的最高 microversion（确认 >= 2.57；最低 >= 2.6）
openstack versions show --service compute

# 3. 检查 Neutron 扩展（确认 port-security，核对 floating-ip-port-forwarding 与 tag）
openstack extension list --network -c Alias -c Name \
  | grep -E 'port-security|floating-ip-port-forwarding|standard-attr-tag|\btag\b'

# 4. 检查 Swift 能力（若已部署 Swift）
swift capabilities 2>/dev/null | grep -E 'tempurl|slo' || echo "Swift not enabled (will use local/Cinder fallback)"
```

---

## 3. 最小权限、预建资源与安全凭据

### 3.1 仅需项目 `member` 角色（严禁长期赋予 `admin`）

平台在正常运行期间**仅需目标 OpenStack 项目的普通 `member` 角色**，不需要 `admin` 权限：

- 平台不在运行时动态创建/修改 Flavor；
- 平台不在运行时修改项目配额（Quota）；
- 平台不跨项目操作其他租户资源。

### 3.2 由 OpenStack 管理员提前创建 Flavor 与调整配额

建议在正式交付前，由云管理员预先创建标准靶机与容器宿主机 Flavor（示例）：

```bash
# 9 档标准公共规格（按 vCPU / 内存升序；平台支持自定义系统盘大小并按需自动启用 Cinder 从卷启动）
openstack flavor create --public --vcpus 1  --ram 1024  --disk 10  cr.1c1g
openstack flavor create --public --vcpus 1  --ram 2048  --disk 20  cr.1c2g
openstack flavor create --public --vcpus 2  --ram 2048  --disk 20  cr.2c2g
openstack flavor create --public --vcpus 2  --ram 4096  --disk 40  cr.2c4g
openstack flavor create --public --vcpus 4  --ram 4096  --disk 40  cr.4c4g
openstack flavor create --public --vcpus 4  --ram 8192  --disk 60  cr.4c8g
openstack flavor create --public --vcpus 4  --ram 16384 --disk 60  cr.4c16g
openstack flavor create --public --vcpus 8  --ram 16384 --disk 80  cr.8c16g
openstack flavor create --public --vcpus 16 --ram 32768 --disk 100 cr.16c32g
```

按最大并发班次（例如同时承载 100 名学员、每套拓扑 3 台 VM + 2 张子网 + 1 台路由）提前调高目标项目配额，建议留出 **30% 冗余**：

```bash
PROJECT_ID="<target-project-id>"
openstack quota set \
  --instances 400 \
  --cores 800 \
  --ram 1048576 \
  --volumes 400 \
  --gigabytes 20480 \
  --networks 250 \
  --subnets 500 \
  --routers 150 \
  --ports 1500 \
  --floating-ips 150 \
  --secgroups 300 \
  --secgroup-rules 3000 \
  "${PROJECT_ID}"
```

### 3.3 推荐 Application Credential 与 Keystone `access_rules` 示例

强烈建议使用 **受限 Application Credential（`--restricted`）** 替代个人账号密码，并通过 Keystone `access_rules` 精确收敛可执行 API 范围，禁止凭据被用于创建新凭据、提权或修改项目配额。

将以下内容保存为 `access_rules.json`（若未部署 Swift，可移除 `object-store` 条目）。

> **Nova / Cinder / Swift `service_type` 核对（OpenStack 2025.2 / Kolla-Ansible 实战验证）**：
> - 部分 OpenStack 发行版的 Compute Service Catalog URL 不带项目 ID（形如 `https://nova:8774/v2.1`），而另一些包含 `{project_id}` 段；下方示例同时兼容两种路径形态。
> - **Kolla-Ansible 2025.2 / Cinder 必查项**：Kolla-Ansible 默认在 `/etc/kolla/cinder-api/cinder.conf` 的 `[keystone_authtoken]` 段写入已废弃的 `service_type = volume`，而 OpenStack 2025.2 Service Catalog 仅注册 `volumev3` 与 `block-storage`，会导致 `keystonemiddleware` 报错 `service_type in [keystone_authtoken] is not a valid service type in the catalog` 并拒绝全部受限 Application Credential（返回 `401`）。生产启用受限 AppCred 前，需将 `cinder.conf` 中 `[keystone_authtoken] service_type` 改为 `volumev3`（或 `block-storage`）并重启 `cinder_api`；下方清单同时包含 `volume`、`volumev3`、`block-storage` 以兼容各发行版。
> - 若部署了 Swift 对象存储，必须在 Swift Proxy 的 `/etc/swift/proxy-server.conf` 的 `[filter:authtoken]` 段显式配置 `service_type = object-store`（否则 `keystonemiddleware` 会报 `Cannot validate request with restricted access rules. Set service_type in [keystone_authtoken]` 并返回 `401`）。

```json
[
  {
    "service": "identity",
    "path": "/v3/regions",
    "method": "GET"
  },
  {
    "service": "compute",
    "path": "/v2.1/**",
    "method": "GET"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/metadata",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/metadata",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/metadata/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/metadata/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/metadata/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/metadata/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/tags/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/tags/*",
    "method": "PUT"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/tags/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/tags/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/action",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/action",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/remote-consoles",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/remote-consoles",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/os-interface",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/os-interface",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/os-interface/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/os-interface/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/os-volume_attachments",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/os-volume_attachments",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/servers/*/os-volume_attachments/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/servers/*/os-volume_attachments/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/os-keypairs",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/os-keypairs",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/os-keypairs/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/os-keypairs/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/os-server-groups",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/os-server-groups",
    "method": "POST"
  },
  {
    "service": "compute",
    "path": "/v2.1/os-server-groups/*",
    "method": "DELETE"
  },
  {
    "service": "compute",
    "path": "/v2.1/*/os-server-groups/*",
    "method": "DELETE"
  },
  {
    "service": "network",
    "path": "/v2.0/**",
    "method": "GET"
  },
  {
    "service": "network",
    "path": "/v2.0/**",
    "method": "POST"
  },
  {
    "service": "network",
    "path": "/v2.0/**",
    "method": "PUT"
  },
  {
    "service": "network",
    "path": "/v2.0/**",
    "method": "DELETE"
  },
  {
    "service": "image",
    "path": "/v2/images",
    "method": "GET"
  },
  {
    "service": "image",
    "path": "/v2/images/**",
    "method": "GET"
  },
  {
    "service": "image",
    "path": "/v2/schemas/**",
    "method": "GET"
  },
  {
    "service": "image",
    "path": "/v2/images",
    "method": "POST"
  },
  {
    "service": "image",
    "path": "/v2/images/*",
    "method": "PATCH"
  },
  {
    "service": "image",
    "path": "/v2/images/*",
    "method": "DELETE"
  },
  {
    "service": "image",
    "path": "/v2/images/*/file",
    "method": "PUT"
  },
  {
    "service": "image",
    "path": "/v2/images/*/import",
    "method": "POST"
  },
  {
    "service": "image",
    "path": "/v2/images/*/tags/*",
    "method": "PUT"
  },
  {
    "service": "image",
    "path": "/v2/images/*/tags/*",
    "method": "DELETE"
  },
  {
    "service": "volume",
    "path": "/v3/**",
    "method": "GET"
  },
  {
    "service": "volume",
    "path": "/v3/*/volumes",
    "method": "POST"
  },
  {
    "service": "volume",
    "path": "/v3/*/volumes/*",
    "method": "PUT"
  },
  {
    "service": "volume",
    "path": "/v3/*/volumes/*",
    "method": "DELETE"
  },
  {
    "service": "volume",
    "path": "/v3/*/volumes/*/action",
    "method": "POST"
  },
  {
    "service": "volume",
    "path": "/v3/*/snapshots",
    "method": "POST"
  },
  {
    "service": "volume",
    "path": "/v3/*/snapshots/*",
    "method": "PUT"
  },
  {
    "service": "volume",
    "path": "/v3/*/snapshots/*",
    "method": "DELETE"
  },
  {
    "service": "volumev3",
    "path": "/v3/**",
    "method": "GET"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/volumes",
    "method": "POST"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/volumes/*",
    "method": "PUT"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/volumes/*",
    "method": "DELETE"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/volumes/*/action",
    "method": "POST"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/snapshots",
    "method": "POST"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/snapshots/*",
    "method": "PUT"
  },
  {
    "service": "volumev3",
    "path": "/v3/*/snapshots/*",
    "method": "DELETE"
  },
  {
    "service": "block-storage",
    "path": "/v3/**",
    "method": "GET"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/volumes",
    "method": "POST"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/volumes/*",
    "method": "PUT"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/volumes/*",
    "method": "DELETE"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/volumes/*/action",
    "method": "POST"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/snapshots",
    "method": "POST"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/snapshots/*",
    "method": "PUT"
  },
  {
    "service": "block-storage",
    "path": "/v3/*/snapshots/*",
    "method": "DELETE"
  },
  {
    "service": "object-store",
    "path": "/v1/**",
    "method": "GET"
  },
  {
    "service": "object-store",
    "path": "/v1/**",
    "method": "HEAD"
  },
  {
    "service": "object-store",
    "path": "/v1/**",
    "method": "PUT"
  },
  {
    "service": "object-store",
    "path": "/v1/**",
    "method": "POST"
  },
  {
    "service": "object-store",
    "path": "/v1/**",
    "method": "DELETE"
  }
]
```

使用具有目标项目 `member` 角色的服务用户创建受限 Application Credential（设置明确有效期，便于按年度轮换；注意 `python-openstackclient` 的 `--access-rules` 直接接收 JSON 文件路径，**不带 `@` 前缀**）：

```bash
openstack application credential create cyber-range-prod \
  --role member \
  --restricted \
  --expiration "2027-12-31T23:59:59" \
  --access-rules access_rules.json
```

> 凭据仅在创建时返回一次 `secret`，立即录入平台管理后台的 OpenStack 账号配置（平台使用 32 字节 AES-256-GCM 密钥 `CLOUD_CREDENTIALS_ENCRYPTION_KEY` 加密落库），勿明文写入脚本或提交至 Git。

### 3.4 接口类型（`public` / `internal`）与按服务覆盖端点地址

高校/政企私有云中，Keystone Service Catalog 返回的 `public` 端点经常指向不可达的外网 VIP、未解析域名或 NAT 地址。平台配置原则：

1. **接口选择**：当平台宿主机部署在 OpenStack 内部管理网时，优先将接口类型设为 **`internal`**（避免流量绕行外部负载均衡或触发内网回环阻断）；当平台宿主机仅能访问外部管理 VIP 时，使用 **`public`**。
2. **按服务覆盖端点地址（Endpoint Overrides）**：当个别服务在 Catalog 中地址错误或需要经过特定内网负载均衡时，在平台 OpenStack 账号配置中按服务键显式覆盖对应 URL（例如 `compute`、`network`、`image`、`volumev3`、`object-store`）。
3. **noVNC 控制台域名分离**：Nova 返回的 `novnc` 控制台地址常为控制节点内网 IP（如 `http://10.37.129.20:6080/vnc_auto.html?token=...`），学员浏览器无法直连。生产中应配置 `OPENSTACK_NOVNC_UPSTREAM=http://10.37.129.20:6080` 与 `OPENSTACK_NOVNC_PUBLIC_BASE_URL=https://<平台域名>/vnc-proxy`，由平台 Caddy 通过 `/vnc-proxy/*` 安全反向代理并统一走平台 HTTPS 证书。

---

## 4. 关键 OpenStack 宿主机与网络配置

### 4.1 Nova `[libvirt]` 必须配置 `num_pcie_ports = 24`

现代容器宿主机金镜像默认使用 `q35` 芯片组（`hw_machine_type=q35`），以支持 PCIe 设备直通与高效 virtio。但 libvirt 默认仅为 `q35` 虚拟机预留极少数量的空闲 PCIe Root Port，当多网段实验靶场向同一台容器宿主机动态热插多张 Neutron 网卡（NIC hot-plug）时，会直接触发：

```text
libvirt.libvirtError: internal error: No more available PCI slots
```

**生产强制配置**（在所有承载容器宿主机的 **Nova 计算节点** 上编辑 `/etc/nova/nova.conf`）：

```ini
[libvirt]
# 允许 q35 机型热插多张 Neutron 网卡与卷，防止多网段实验拓扑热插网卡失败
num_pcie_ports = 24
```

应用并验证：

```bash
sudo systemctl restart nova-compute
# 确认配置生效
sudo grep -E '^num_pcie_ports' /etc/nova/nova.conf
# 启动一台 q35 实例后检查 XML 中 pcie-root-port 数量
sudo virsh dumpxml <instance-uuid> | grep -c "model='pcie-root-port'"
```

### 4.2 VXLAN 租户网络 MTU 1450 与 `dockerd` / `ipvlan` 约束

当物理交换机 MTU 为标准 `1500` 时，Neutron VXLAN 隧道封装消耗 50 字节头开销，租户网络有效 MTU 为 **`1450`**（若底层使用 GENEVE 为 1442，GRE 为 1458）。

如果容器宿主机上的 `dockerd` 或容器 `ipvlan` 接口保持默认 MTU `1500`，会出现典型的 **PMTU 黑洞故障**：ICMP `ping` 正常，但 SSH 输出大文本、TLS 握手（Certificate 大包）或 HTTP 大响应永久挂起。

**强制约束**：

1. 容器宿主机金镜像 `/etc/docker/daemon.json` 必须配置 `"mtu": 1450`：

   ```json
   {
     "mtu": 1450,
     "storage-driver": "overlay2",
     "log-driver": "json-file",
     "log-opts": {
       "max-size": "50m",
       "max-file": "3"
     }
   }
   ```

2. 创建 `ipvlan`（L2/L3）子网接口时，其 parent 网卡（从 Neutron DHCP 获取到 `mtu 1450`）与容器内子接口 MTU 必须一致且不得大于 `1450`（若宿主机网卡未通过 DHCP 收到 MTU 1450，需在云端 Neutron `neutron.conf` 设置 `global_physnet_mtu = 1500` 及 `ml2_conf.ini` 中 `path_mtu = 1500`，或在宿主机启动脚本显式 `ip link set dev <iface> mtu 1450`）。
3. 连通性验证命令（在靶场容器内执行，1422 + 28 字节 IP/ICMP 头 = 1450）：

   ```bash
   ping -c 3 -M do -s 1422 <同网段或跨路由目标IP>
   ```

### 4.3 全节点 NTP 时间同步要求

**平台宿主机、OpenStack 控制节点、计算节点与存储节点**必须同步到同一内网 NTP/Chrony 服务器，时钟偏差严格控制在 **< 1 秒**（告警阈值 500 ms）。

时钟漂移会直接导致以下隐蔽生产故障：

- **Keystone Token 校验失败**：刚签发的 Token 因 `issued_at` 晚于计算节点时间或提前过期被拒（HTTP 401）；
- **Swift TempURL 失效**：预签名下载/上传 URL 依赖严格 UNIX 时间戳；
- **Keycloak OIDC JWT 验签失败**：`nbf` / `iat` / `exp` 校验不通过导致登录循环；
- **终端与一次性引导令牌失效**：短时签发的 Web 终端令牌或引导 Token 被判定为已过期。

验证命令（所有节点执行）：

```bash
chronyc tracking
chronyc sources -v
```

### 4.4 Nova 计算节点镜像预缓存（开课前预热）

上课或竞赛开赛瞬间若并发启动 50–200 台靶机，而计算节点本地 `/var/lib/nova/instances/_base` 尚未缓存对应镜像，会导致所有计算节点同时向 Glance 并发拉取数 GB 镜像，瞬间打满内网带宽与磁盘 IO。

**推荐预缓存方案**：

- **方案 A（Nova >= 2.81，推荐）**：开课前 30 分钟由云管理员触发 Host Aggregate 批量镜像预热：

  ```bash
  # 查看目标计算节点所在主机聚合
  openstack aggregate list
  # 将本次课程/竞赛所需的靶机镜像与容器宿主机镜像预热到计算节点
  openstack aggregate cache images <aggregate-name> <image-id-1> <image-id-2>
  ```

- **方案 B（低版本 Nova 兼容方案）**：开课前对每个目标镜像在各计算节点/可用区启动 1 台预热实例并等待 `ACTIVE` 后立即删除，以触发 `_base` 镜像缓存落地。
- **防止缓存被过早清理**：在计算节点 `/etc/nova/nova.conf` 中适当延长缓存回收周期：

  ```ini
  [DEFAULT]
  image_cache_manager_interval = 3600
  remove_unused_base_images = true
  remove_unused_original_minimum_age_seconds = 604800
  ```

### 4.5 Ephemeral 默认启动 vs Ceph / LVM 卷启动选型建议

| 启动方式 | 并发开机性能 | 典型适用场景 | 生产建议 |
| --- | --- | --- | --- |
| **Ephemeral 本地盘启动（默认）** | **极快**（配合计算节点 `_base` 缓存，qcow2 CoW 秒级克隆） | 教学实训、CTF 竞赛、大班并发开靶 | **默认强烈推荐**。靶机属于短生命周期易失环境，优先使用本地 NVMe/SSD Ephemeral 磁盘 |
| **Ceph RBD 卷启动 / Ephemeral RBD** | **快**（需 Glance 存 `raw` 格式以触发 Ceph CoW Clone） | 需跨节点热迁移或长期持久化实验环境 | 生产共享存储首选。务必确认 Glance 镜像为 `raw` 格式，避免每次启动触发 `qcow2 -> raw` 全量转换 |
| **LVM / iSCSI Cinder 卷启动** | **极慢（高并发雪崩）** | 仅适合单台持久化数据盘 | **严禁作为高并发靶机默认启动方式！** LVM 后端无 Glance CoW 克隆，每次卷启动都会从 Glance 完整拉取镜像并 `dd` 拷贝写入逻辑卷，并发超过 15–20 台即导致 Cinder 队列拥塞与大量开机超时 |

### 4.6 老旧靶机镜像属性指南（WinXP / Win2003 / 老版本 Linux）

渗透测试与内网攻防课程常包含 Windows XP、Windows Server 2003、CentOS 6 等缺乏 VirtIO 驱动且不兼容 `q35` 芯片组的老旧靶机镜像。导入 Glance 时必须按系统代际设置正确的硬件模拟属性，否则会出现蓝屏（`0x0000007B`）、找不到硬盘或无网卡。

| 镜像类型 | `hw_machine_type` | `hw_disk_bus` | `hw_vif_model` | 其他推荐属性 |
| --- | --- | --- | --- | --- |
| **Windows XP / Server 2003** | `pc` (i440fx) | `ide` | `e1000` 或 `rtl8139` | `hw_video_model=vga`（或 `cirrus`，二者均可）、`os_type=windows`、`hw_qemu_guest_agent=no` |
| **Windows 7 / 2008 R2（未装 VirtIO）** | `pc` | `ide` 或 `sata` | `e1000` | `hw_video_model=vga`、`os_type=windows` |
| **老版本 Linux（内核 < 2.6.25 / CentOS 5）** | `pc` | `ide` | `e1000` | `os_type=linux` |
| **现代 Linux / 容器宿主机金镜像** | `q35` | `virtio`（或 `scsi` + `hw_scsi_model=virtio-scsi`） | `virtio` | `hw_qemu_guest_agent=yes`、`os_type=linux` |

示例：为老旧 Windows 2003 靶机设置 Glance 镜像属性：

```bash
openstack image set <win2003-image-id> \
  --property hw_machine_type=pc \
  --property hw_disk_bus=ide \
  --property hw_vif_model=e1000 \
  --property hw_video_model=vga \
  --property os_type=windows \
  --property hw_qemu_guest_agent=no
```

### 4.7 靶机与容器安全隔离基线

教学竞赛场景中，学员在靶机和题目容器内拥有主动渗透甚至 `root` 权限，必须落实以下五项隔离防线：

1. **封禁低权限进程与容器访问 `169.254.169.254`（Metadata 服务）**：
   - 在容器宿主机与 Linux 靶机完成 `cloud-init` 后，通过 `nftables` / `iptables` 禁止非特权用户及所有容器网段访问 `169.254.169.254/32`（同时在 Neutron 租户子网可选关闭非必要的 metadata 注入或限制仅管理口可达），防止学员利用 SSRF 或反弹 Shell 读取云实例元数据。
2. **容器独立 `netns` + `nftables` 隔离**：
   - 每道题目容器运行在独立网络命名空间（`netns`）并绑定专属实验网卡，宿主机及容器 `netns` 内加载最小化 `nftables` 策略：显式丢弃发往宿主机管理 IP、平台私有 Registry 管理口（除必要拉取阶段外）、OpenStack 控制面网段及其他学员租户网段的流量。
3. **`xfs + pquota` 磁盘配额限制**：
   - 容器宿主机的 Docker 数据目录（`/var/lib/docker`）挂载独立 XFS 分区并开启 `pquota` 挂载选项（`/etc/fstab` 中添加 `defaults,pquota`），为每个题目容器配置可写层容量上限（如 `--storage-opt size=5G`），防止恶意写满磁盘（如 `dd if=/dev/zero`）拖垮同宿主机上其他学员的实验环境。
4. **一次性引导令牌（One-time Bootstrap Token）**：
   - 容器宿主机与靶机初始化时向平台拉取引导脚本/配置必须使用短时、单次消费即作废的引导令牌，严禁在宿主机镜像中预置长期管理员 API Token。
5. **严禁将动态 Flag 写入 `user_data`**：
   - OpenStack `user_data` 会持久化在 Nova 数据库及 Metadata 服务中，任何能访问 `169.254.169.254/openstack/latest/user_data` 或通过 API 查看实例详情的主体都能直接读出明文。动态 Flag 必须通过启动后一次性安全通道注入目标文件/环境变量，绝不可写入 `user_data`。

---

## 5. 离线内网一体化交付包制作与安装

### 5.1 Dockerfile 镜像源参数化（支持内网镜像源与零回归）

核心镜像构建文件（`apps/{api,web,mcp}/Dockerfile`、`deploy/current-system/apps/{api,web,mcp}/Dockerfile` 与 `infra/keycloak/Dockerfile`）已全面支持构建参数覆盖，且默认值 100% 向后兼容公网 GitHub CI 与现有部署环境：

| 构建参数（`--build-arg`） | 默认值 | 内网/离线覆盖说明 |
| --- | --- | --- |
| `NODE_BASE_IMAGE` | `node:22-alpine` | 指向内网镜像仓库基础镜像（如 `registry.internal/library/node:22-alpine`） |
| `OPENTOFU_IMAGE` | `ghcr.io/opentofu/opentofu:1.13.1-minimal` | 指向内网镜像仓库中的 OpenTofu 镜像 |
| `KEYCLOAK_BASE_IMAGE` | `quay.io/keycloak/keycloak:26.8.2` | 指向内网镜像仓库中的 Keycloak 基础镜像 |
| `JDK_BASE_IMAGE` | `eclipse-temurin:21-jdk` | 指向内网镜像仓库中的 JDK 21 构建镜像 |
| `ALPINE_REPOSITORY` | `https://mirrors.aliyun.com/alpine` | 支持完整内网 URL（如 `http://10.37.129.10:8081/repository/alpine`）、纯主机名（如 `mirrors.aliyun.com`）；**传入空值 `ALPINE_REPOSITORY=` 时跳过重写 `/etc/apk/repositories`**，直接使用基础镜像自带或宿主机注入的离线源 |
| `PNPM_REGISTRY` | `https://registry.npmmirror.com` | 指向内网 Verdaccio / Nexus npm 代理源 |
| `PRISMA_ENGINES_MIRROR` | `https://registry.npmmirror.com/-/binary/prisma` | 指向内网 Prisma Engine 二进制镜像目录 |

内网私有源构建示例：

```bash
# 1. 构建 API 镜像
docker build \
  -f apps/api/Dockerfile \
  --build-arg NODE_BASE_IMAGE=registry.internal/library/node:22-alpine \
  --build-arg OPENTOFU_IMAGE=registry.internal/opentofu/opentofu:1.13.1-minimal \
  --build-arg ALPINE_REPOSITORY=http://mirror.internal/alpine \
  --build-arg PNPM_REGISTRY=http://nexus.internal/repository/npm-group/ \
  --build-arg PRISMA_ENGINES_MIRROR=http://nexus.internal/repository/prisma/ \
  -t cyber-range-api:2026-12-14 .

# 2. 构建通用 Web 镜像（一次构建、随处运行：无需传入任何客户 IP/域名 NEXT_PUBLIC_* 参数！）
# 所有平台 Dockerfile 均兼容无 buildx 环境（DOCKER_BUILDKIT=0）。
docker build \
  -f apps/web/Dockerfile \
  --build-arg NODE_BASE_IMAGE=registry.internal/library/node:22-alpine \
  --build-arg ALPINE_REPOSITORY=http://mirror.internal/alpine \
  --build-arg PNPM_REGISTRY=http://nexus.internal/repository/npm-group/ \
  --build-arg PRISMA_ENGINES_MIRROR=http://nexus.internal/repository/prisma/ \
  -t cyber-range-web:2026-12-14 .
```

> **前端零重建可移植架构（Build-Once `cyber-range-web`）**：`apps/web` 已彻底移除构建期 `NEXT_PUBLIC_*` 地址固化，统一在服务端请求期向浏览器注入最小公开白名单 `window.__PLATFORM_RUNTIME_CONFIG__`（并提供 `GET /runtime-config.json` 诊断端点）。前端 API 默认走同源 `/api`，OIDC Issuer 默认取运行期 `PLATFORM_PUBLIC_URL` 或浏览器当前 `window.location.origin`，OIDC Client ID 与认证模式均在运行期生效。同一份 `cyber-range-web` 镜像拷入任意内网 IP/域名/端口环境均可零重建直接启动；旧部署显式传入的 `NEXT_PUBLIC_*` 环境变量继续 100% 兼容。

### 5.2 在联网构建机制作离线交付包

在联网构建机确认所有平台服务镜像（`cyber-range-web:<tag>` 为通用无关地址镜像，一套离线交付包可复用部署到任意院校/专网环境）以及 OpenTofu `terraform-provider-openstack/openstack v3.5.1`（`linux_amd64`）离线压缩包均已就绪后执行：

```bash
# 先干跑核对清单（不调用 docker save、不落盘）
bash scripts/openstack/build-offline-bundle.sh \
  --output-dir ./dist/openstack-offline \
  --image-tag 2026-12-14 \
  --platform-version v2.5.0 \
  --provider-mirror-dir ./.local/openstack-provider-mirror \
  --include-golden-image ./artifacts/container-host-ubuntu2404.qcow2 \
  --seed-challenge-images ./artifacts/seed-challenges.tar \
  --dry-run

# 正式打包（产出单一 .tar.gz 及 .tar.gz.sha256）
bash scripts/openstack/build-offline-bundle.sh \
  --output-dir ./dist/openstack-offline \
  --image-tag 2026-12-14 \
  --platform-version v2.5.0 \
  --provider-mirror-dir ./.local/openstack-provider-mirror \
  --include-golden-image ./artifacts/container-host-ubuntu2404.qcow2 \
  --seed-challenge-images ./artifacts/seed-challenges.tar
```

> 若容器宿主机金镜像体积超过 10 GB，希望与主交付包分开拷贝，可附加 `--external-golden-image`：打包脚本会将金镜像的 SHA-256 校验值写入 `golden-image/*.sha256` 与 `bundle-manifest.json`，而不重复打入主 `.tar.gz`。

交付包标准目录结构：

```text
cyber-range-openstack-offline-<version>-<tag>/
├── SHA256SUMS                         # 全部交付文件的 SHA-256 完整性清单
├── bundle-manifest.json               # 版本、镜像标签、Provider 校验与交付元数据
├── images/
│   ├── image-manifest.txt
│   ├── postgres-16-alpine.tar
│   ├── cyber-range-keycloak.tar
│   ├── cyber-range-api.tar
│   ├── cyber-range-web.tar
│   ├── cyber-range-mcp.tar
│   └── caddy-2.10-alpine.tar
├── provider-mirror/
│   └── registry.opentofu.org/terraform-provider-openstack/openstack/
│       ├── terraform-provider-openstack_3.5.1_linux_amd64.zip
│       └── terraform-provider-openstack_3.5.1_linux_amd64.zip.sha256
├── golden-image/                      # 可选：容器宿主机 qcow2 金镜像及 .sha256
├── seed-images/                       # 可选：私有 Registry 种子题目镜像包及 .sha256
├── templates/
│   └── .env.openstack.example
└── scripts/
    ├── generate-internal-tls.sh
    └── install-offline-bundle.sh
```

### 5.3 在离线内网平台宿主机一键安装

将 `.tar.gz` 与 `.tar.gz.sha256` 通过物理介质（光盘/摆渡盘）拷入离线平台宿主机后：

```bash
# 1. 核对压缩包整体摘要
sha256sum -c cyber-range-openstack-offline-v2.5.0-2026-12-14.tar.gz.sha256

# 2. 解压交付包
tar -xzf cyber-range-openstack-offline-v2.5.0-2026-12-14.tar.gz -C /opt/cyber-range-bundles

# 3. 先执行干跑校验（会完整校验 SHA256SUMS 防篡改并打印安装计划，不修改宿主机）
bash /opt/cyber-range-bundles/cyber-range-openstack-offline-v2.5.0-2026-12-14/scripts/install-offline-bundle.sh \
  --deploy-dir /opt/cyber-range/deploy/current-system \
  --public-host range.internal \
  --tls-mode internal-ca \
  --tls-san "DNS:range.internal,IP:10.37.129.105" \
  --openstack-novnc-upstream http://10.37.129.20:6080 \
  --swift-enabled false \
  --non-interactive \
  --dry-run

# 4. 正式执行一键安装
sudo bash /opt/cyber-range-bundles/cyber-range-openstack-offline-v2.5.0-2026-12-14/scripts/install-offline-bundle.sh \
  --deploy-dir /opt/cyber-range/deploy/current-system \
  --data-dir /data/cyber-range \
  --public-host range.internal \
  --tls-mode internal-ca \
  --tls-san "DNS:range.internal,IP:10.37.129.105" \
  --openstack-novnc-upstream http://10.37.129.20:6080 \
  --swift-enabled false \
  --non-interactive
```

安装脚本会自动完成：

1. 预检压缩包成员安全（拒绝绝对路径、`..`、符号链接/硬链接/设备节点）并严格核验 `SHA256SUMS` 与磁盘文件全集精确相等及必选成员齐全（任何文件篡改、新增未登记文件或删减必选条目均立即中止）；
2. 离线 `docker load` 全部平台服务镜像，补齐 `cyber-range-provisioner-worker:<tag>` 标签，并将 `KEYCLOAK_IMAGE` 默认设为 `cyber-range-keycloak:26.8.2`（自带 `kcadm.sh`，使 `keycloak-bootstrap` 零公网拉取即可离线运行）；启动前逐一核验所有必需离线镜像（含 `docker-compose.openstack.yml` 中 `billing-worker` 复用的 `cyber-range-api:<tag>`）；
3. 将 OpenTofu OpenStack Provider Mirror 部署至 `${CYBER_RANGE_DATA_DIR:-/data/cyber-range}/provider-mirror`；
4. 调用 `openssl rand` 生成全部高熵随机密钥（DB 密码、Keycloak 管理员与客户端密钥、32 字节 AES-256-GCM 加密密钥 `CLOUD_CREDENTIALS_ENCRYPTION_KEY` / `IDENTITY_CREDENTIAL_ENCRYPTION_KEY` / `OIDC_MCP_BROKER_KEY` 等），经临时文件 `umask 077` 原子写入权限 `0600` 的 `.env`，杜绝弱密码；
5. 按所选 `--tls-mode` 生成或导入 TLS 证书、渲染 Caddyfile（noVNC 路由统一为 `/vnc-proxy/*`）并对齐 Keycloak 主机名（`http-lab` 模式亦使用 `COMPOSE_PROFILES=direct-tls` 暴露 `:80`，绝不激活 `quick-tunnel` 拉取 `cloudflared`）；
6. 启动纯控制面平台栈 `docker-compose.yml` + `docker-compose.images.yml` + `docker-compose.openstack.yml`（不含内置 `registry` 容器），等待健康检查通过；若安装时显式传入了 `--private-registry <harbor-host>`，可选将 `seed-images/` 内的种子题目镜像幂等推送至 OpenStack 侧 Harbor 仓库。

---

## 6. 自签/内部 CA 证书与 Keycloak 主机名配置

### 6.1 离线 TLS 三种模式说明

| `--tls-mode` | 适用场景 | 证书来源与关键命令 |
| --- | --- | --- |
| `internal-ca`（默认推荐） | 完全断网、客户无现成企业 CA | 自动调用 `generate-internal-tls.sh` 生成 4096-bit 内部根 CA（10 年）+ 带 DNS/IP SAN 的服务端证书（825 天），私钥严格 `0600` |
| `custom-ca` | 政企/高校已有统一内部 PKI CA | 支持两种方式：<br>① 传入 `--custom-ca-cert` + `--custom-ca-key` 现场签发带 SAN 的服务端证书；<br>② 传入 `--custom-server-cert` + `--custom-server-key`（+ 可选 `--custom-ca-cert`）直接导入已签发证书 |
| `http-lab` | 仅限隔离实验室短期联调 | 明文 HTTP（使用 `COMPOSE_PROFILES=direct-tls` + 独立 `:80` Caddyfile，绝不拉取 `cloudflared`；私有 Registry 仅监听 `127.0.0.1:5000` 不对外网开放；不建议生产使用） |

单独运行证书工具示例（支持域名 + IP 双 SAN）：

```bash
bash scripts/openstack/generate-internal-tls.sh \
  --output-dir /data/cyber-range/tls \
  --host range.internal \
  --san "DNS:range.internal,IP:10.37.129.105"
```

### 6.2 分发内部根 CA 证书（消除浏览器告警 & 让容器宿主机信任私有 Registry）

- **Windows 学员/教师终端**：将 `/data/cyber-range/tls/ca.crt` 改名为 `cyber-range-ca.cer`，双击安装或由域控 GPO 统一下发至「本地计算机 → 受信任的根证书颁发机构」。
- **macOS 终端**：`sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt`。
- **Ubuntu / Debian 容器宿主机与运维终端**（平台宿主机已由 `install-offline-bundle.sh` 自动安装 `/etc/docker/certs.d/<registry>/ca.crt`）：
  ```bash
  sudo cp ca.crt /usr/local/share/ca-certificates/cyber-range-internal-ca.crt
  sudo update-ca-certificates
  # 让容器宿主机 Docker 客户端信任平台内置 HTTPS 私有 Registry（与平台 TLS 证书保持同一 CA）
  sudo mkdir -p /etc/docker/certs.d/range.internal:5000
  sudo cp ca.crt /etc/docker/certs.d/range.internal:5000/ca.crt
  ```

### 6.3 单一地址源 `PLATFORM_PUBLIC_URL`、一键切换 IP/域名与 Keycloak 同步

1. **单一地址源配置（推荐）**：只需在 `.env` 配置一个顶层变量 `PLATFORM_PUBLIC_URL`（如 `https://10.20.30.40:8443` 或 `https://range.school.edu.cn`，不含尾部斜杠），Compose 与后端服务会自动推导：
   - `KEYCLOAK_HOSTNAME=${PLATFORM_PUBLIC_URL}`
   - `OIDC_ISSUER=${PLATFORM_PUBLIC_URL}/realms/${KEYCLOAK_REALM:-cyber-range}`
   - `MCP_PUBLIC_URL=${PLATFORM_PUBLIC_URL}/mcp`
   - `OPENSTACK_NOVNC_PUBLIC_BASE_URL=${PLATFORM_PUBLIC_URL}/vnc-proxy`
   - `OPENSTACK_PORT_MAPPING_PUBLIC_HOST`（自动提取主机名/IP）与 `CORS_ORIGINS`（自动并入该 Origin）
   - `web` 镜像默认走同源 `/api` 并按运行期 `PLATFORM_PUBLIC_URL` / `window.location.origin` 动态拼接 OIDC Issuer（显式配置各子变量时仍以显式配置优先，100% 兼容存量部署）。
2. **Compose 内部通信保持服务名**（严禁改为 `localhost` 或外部 IP）：
   - `OIDC_JWKS_URL=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/certs`
   - `OIDC_TOKEN_ENDPOINT=http://keycloak:8080/realms/cyber-range/protocol/openid-connect/token`
   - `KEYCLOAK_ADMIN_BASE_URL=http://keycloak:8080`
   - `INTERNAL_API_BASE_URL=http://api:3001`（或 `PLATFORM_API_BASE_URL=http://api:3001`）
3. **反向代理头（非 443 端口必配）**：Caddy 转发 `/realms/*` 与 `/resources/*` 至 `keycloak:8080` 时同时透传 `X-Forwarded-Proto` 与 `X-Forwarded-Host {http.request.hostport}`，确保 `:8443` 等自定义端口不会在 OIDC Discovery（`token_endpoint`/`jwks_uri`）中丢失。
4. **部署前只读自检（`preflight-check.sh`）**：
   ```bash
   bash scripts/deploy/preflight-check.sh --env-file deploy/current-system/.env --data-dir /data/cyber-range
   ```
   自动检查 Docker/Compose 版本、`buildx`（无 buildx 时提示 `DOCKER_BUILDKIT=0`）、磁盘/内存、端口占用、`.env` 权限与弱密钥、TLS SAN 匹配以及升级场景下的数据库连通性。
5. **一键零重建切换 IP / 域名 / 端口（`rebind-public-url.sh`）**：
   ```bash
   # 先 dry-run 预览变更（零落盘、零重启）
   bash scripts/deploy/rebind-public-url.sh \
     --public-url https://10.20.30.40:8443 \
     --env-file deploy/current-system/.env \
     --sync-workspace-ingress \
     --dry-run

   # 正式切换（约 20s 完成，零 docker build，自动保留既有 CA 仅重签叶子证书、同步 Keycloak 并事务更新库内旧 issuer/URL）
   bash scripts/deploy/rebind-public-url.sh \
     --public-url https://10.20.30.40:8443 \
     --env-file deploy/current-system/.env \
     --sync-workspace-ingress
   ```
6. **幂等同步运行中 Keycloak Realm 配置（`sync-keycloak-realm.sh`）**：
   升级或手工调整后可随时单独执行（永不删用户、永不改用户密码、永不覆盖 Client Secret）：
   ```bash
   bash scripts/deploy/sync-keycloak-realm.sh \
     --public-url https://10.20.30.40:8443 \
     --env-file deploy/current-system/.env
   ```
7. 统一单客户端模式与主题更新细则参见 [Keycloak 单客户端与 MCP OAuth 迁移](./operations/keycloak-unified-migration.md)。

---

## 7. 备份与恢复方案（Swift 与 本地+Cinder 双模式）

### 7.1 模式 A：启用 OpenStack Swift 对象存储备份

当 OpenStack 已部署 Swift（启用 `tempurl` + `slo`）时：

- 在平台中配置独立备份容器（如 `cyber-range-backups`）与独立密钥目录；
- 备份内容覆盖：业务 PostgreSQL 快照、Keycloak PostgreSQL 快照、教学附件原文、镜像与拓扑目录、OpenTofu state 及加密元数据；
- 每份恢复点使用独立 AES-256-GCM 数据密钥加密封装，恢复演练流程与 [平台备份与恢复](./operations/platform-oss-recovery.md) 保持一致。

### 7.2 模式 B：无 Swift 降级模式（本地持久化卷 + 独立 Cinder 卷）

当内网 OpenStack 未部署 Swift 时，推荐为平台宿主机额外挂载一块独立 **Cinder 备份卷**（例如挂载至 `/mnt/cyber-range-backup`，与系统盘及 `/data/cyber-range` 物理隔离），并通过每日定时任务（`systemd timer` / `cron`）执行一致性备份：

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_ROOT="/mnt/cyber-range-backup/$(date -u +%Y%m%dT%H%M%SZ)"
DEPLOY_DIR="/opt/cyber-range/deploy/current-system"
DATA_DIR="/data/cyber-range"

umask 077
mkdir -p "${BACKUP_ROOT}"

# 1. 一致性导出业务数据库与 Keycloak 身份数据库
docker compose --env-file "${DEPLOY_DIR}/.env" -f "${DEPLOY_DIR}/docker-compose.yml" \
  exec -T postgres pg_dump -U postgres -Fc cyber_range > "${BACKUP_ROOT}/cyber_range.dump"
docker compose --env-file "${DEPLOY_DIR}/.env" -f "${DEPLOY_DIR}/docker-compose.yml" \
  exec -T keycloak-postgres pg_dump -U keycloak -Fc keycloak > "${BACKUP_ROOT}/keycloak.dump"

# 2. 打包加密密钥配置、TLS 证书、教学附件与私有 Registry 数据
tar -czf "${BACKUP_ROOT}/host-config-and-data.tar.gz" \
  "${DEPLOY_DIR}/.env" \
  "${DATA_DIR}/tls" \
  "${DATA_DIR}/caddy" \
  "${DATA_DIR}/attachments" \
  "${DATA_DIR}/registry"

# 3. 导出 OpenTofu Workspaces 命名卷（保存运行中靶场 state）
docker run --rm \
  -v cyber_range_openstack_opentofu-workspaces:/src:ro \
  -v "${BACKUP_ROOT}:/dst" \
  postgres:16-alpine \
  tar -czf /dst/opentofu-workspaces.tar.gz -C /src .

# 4. 生成恢复点校验清单
(cd "${BACKUP_ROOT}" && sha256sum * > SHA256SUMS)
```

**整机恢复步骤**：

1. 在新平台宿主机使用相同版本离线交付包完成基础安装（`--skip-start`），先恢复原 `.env`（保留全部加密密钥 `CLOUD_CREDENTIALS_ENCRYPTION_KEY` / `IDENTITY_CREDENTIAL_ENCRYPTION_KEY` / `PLATFORM_IMAGE_SECRET_KEY`）、`tls/`、`caddy/`、`attachments/` 与 `opentofu-workspaces` 卷；
2. 校验备份集 `sha256sum -c SHA256SUMS`；
3. 仅启动 `postgres` 与 `keycloak-postgres`，使用 `pg_restore --clean --if-exists` 恢复两座数据库；
4. 确认旧平台宿主机 `api` 与 `provisioner-worker` 已彻底停止（避免双写 OpenStack 资源），再启动新机全部容器并核验靶场状态刷新与登录。

---

## 8. 大规模并发开机压测清单与阶段 5 压测记录模板

正式开课或举办大型竞赛前，必须完成分级并发开机压测，提前暴露计算节点 IO、Neutron 端口创建、Nova 调度或配额瓶颈。

### 8.1 压测前检查清单

- [ ] OpenStack 项目配额已按峰值 **1.3×** 预留（`instances`、`cores`、`ram`、`ports`、`networks`、`routers`、`floating-ips`、`secgroups`）。
- [ ] 所有 Nova 计算节点已配置 `num_pcie_ports = 24` 并重启生效。
- [ ] 容器宿主机金镜像已确认 `dockerd` `"mtu": 1450`、`xfs + pquota`、屏蔽 `169.254.169.254` 及信任内部私有 Registry CA。
- [ ] 课程/竞赛目标镜像已提前在所有计算节点完成预缓存（`openstack aggregate cache images` 或预热验证）。
- [ ] 靶机启动后端确认为 Ephemeral 本地盘或 Ceph RBD（**未误用 LVM 卷启动**）。
- [ ] 平台宿主机与 OpenStack 节点 `chronyc tracking` 偏移 `< 1s`。
- [ ] 平台并发参数已与底层云能力匹配：`PROVISIONING_WORKER_RANGE_CONCURRENCY`（建议初始 10，按计算节点规模逐步上调）、`OPENTOFU_PARALLELISM`（建议 8–16）。
- [ ] 压测前已确认清理策略，压测结束后一键销毁全部压测实例并核对零孤儿资源。

### 8.2 阶段 5 按比例并发压测记录模板

建议按目标满载人数（例如 100 人）分五个比例梯度压测：**10% → 25% → 50% → 80% → 100%**。每个梯度完成后先观察系统恢复与销毁清理耗时，确认无报错再进入下一梯度。

| 压测批次 | 目标比例 | 并发靶场数 / VM 总数 | 拓扑类型（单机/多网段/容器） | 成功数 / 总数（成功率） | P50 / P95 / Max 就绪耗时 | OpenStack API 429/5xx 错误数 | 计算节点峰值 CPU / IO / 内存 | 销毁耗时 & 孤儿资源数 | 问题定位与调优动作 | 验收结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Stage-5.1 | 10% | 例如 10 / 30 | 多网段 + 容器 | `/10` (`%`) | `s / s / s` | `0` | `% / % / %` | `s / 0` | 待填写 | ☐ 通过 / ☐ 阻塞 |
| Stage-5.2 | 25% | 例如 25 / 75 | 多网段 + 容器 | `/25` (`%`) | `s / s / s` | `0` | `% / % / %` | `s / 0` | 待填写 | ☐ 通过 / ☐ 阻塞 |
| Stage-5.3 | 50% | 例如 50 / 150 | 多网段 + 容器 | `/50` (`%`) | `s / s / s` | `0` | `% / % / %` | `s / 0` | 待填写 | ☐ 通过 / ☐ 阻塞 |
| Stage-5.4 | 80% | 例如 80 / 240 | 多网段 + 容器 | `/80` (`%`) | `s / s / s` | `0` | `% / % / %` | `s / 0` | 待填写 | ☐ 通过 / ☐ 阻塞 |
| Stage-5.5 | 100% | 例如 100 / 300 | 多网段 + 容器 | `/100` (`%`) | `s / s / s` | `0` | `% / % / %` | `s / 0` | 待填写 | ☐ 通过 / ☐ 阻塞 |

**压测验收签字栏**：

- OpenStack 集群信息（版本 / 计算节点数 / 存储后端）：`____________________`
- 平台交付包版本与 `SHA256SUMS` 核验结果：`____________________`
- 压测通过标准：100% 满载梯度开机成功率 `>= 98%`（单次重试后 `100%`）、P95 就绪耗时满足开课 SLA、销毁后 OpenStack 残余实例/端口/路由/FIP 数为 `0`。
- 实施工程师 / 客户运维签字 / 日期：`____________________`

---

## 9. 生产常见故障速查

| 故障现象 | 根因排查 | 处置方式 |
| --- | --- | --- |
| 多网段容器宿主机挂第 4–5 张网卡失败，报错 `No more available PCI slots` | 计算节点未配置 `num_pcie_ports = 24` | 见 4.1 节，修改计算节点 `/etc/nova/nova.conf` 并重启 `nova-compute` |
| 容器内 `ping` 通但 HTTPS/SSH 卡死 | VXLAN MTU 1450 与 Docker 默认 MTU 1500 不匹配 | 见 4.2 节，配置 `/etc/docker/daemon.json` `"mtu": 1450` 并对齐 `ipvlan` parent MTU |
| 登录无限重定向或 Keycloak 报错 `Invalid redirect_uri` | `KEYCLOAK_HOSTNAME`、`OIDC_ISSUER`、`WEB_PUBLIC_URL` 或反代 `X-Forwarded-Proto` 不一致 | 见 6.3 节，核对 `.env` 与 Caddyfile 并确保非 443 端口写完整 URL |
| 突发大批量开机 10 分钟仍卡在 `BUILD` / `Creating volume` | 误用 LVM 卷启动或计算节点未预缓存镜像 | 切换为 Ephemeral/Ceph RBD 并按 4.4 节预缓存镜像 |
| WinXP / Win2003 靶机启动蓝屏或找不到硬盘 | 镜像默认沿用 `q35` + `virtio` | 见 4.6 节，设置 `hw_machine_type=pc`、`hw_disk_bus=ide`、`hw_vif_model=e1000` |
| 浏览器打开 noVNC 黑屏或 WebSocket 400/502 | 控制节点 noVNC 端口不可达、未配置 `OPENSTACK_NOVNC_UPSTREAM` 或时钟偏差过大 | 检查平台宿主机至控制节点 `6080` 连通性、Caddy `/vnc-proxy/*` 路由（`OPENSTACK_NOVNC_PUBLIC_BASE_URL`）及双方 NTP 同步 |

---

## 10. 云上平台 + 机房远程 OpenStack：统一平台端口映射与反向加密隧道

当综合靶场平台部署在云端（如阿里云 ECS / 学校 DMZ 出口服务器），而 OpenStack 算力集群位于校内/企业机房内网（无公网 IP、且无法改动机房核心路由器）时，可通过**「反向加密隧道 + 平台动态 TCP 端口映射网关（`platform-ingress-gateway`）」**实现零暴露机房内网、学员与教师仅需访问平台单一域名/公网 IP 即可直连所有靶机（SSH / RDP / Web / 容器 TCP / 编排 DNAT）。

### 10.1 整体网络拓扑

```text
  [学员 / 教师浏览器 & SSH/RDP 客户端]
        │
        ├── HTTPS 443 (Web UI / noVNC / HTTP 容器反代)
        └── TCP 30000-39999 (单机 VM SSH/RDP/自定义端口、单容器 TCP、编排 DNAT/节点 EIP)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  云上平台服务器（公网 IP / 域名，如 39.107.114.93 / range.school.edu）   │
│  ┌──────────────┐   ┌───────────────────────────┐   ┌─────────────┐  │
│  │ Caddy (443)  │   │ platform-ingress-gateway  │   │ API/Worker  │  │
│  │ Web/VNC/HTTP │   │ 动态监听 0.0.0.0:<高端口>    │◄──┤ Prisma 映射表│  │
│  └──────┬───────┘   └─────────────┬─────────────┘   └──────┬──────┘  │
│         └─────────────────────────┼────────────────────────┘         │
│                                   ▼                                  │
│                     WireGuard Hub (wg0: 10.250.0.1)                  │
│                     UDP 51820 入站监听（公网唯一隧道口）                 │
└───────────────────────────────────▲──────────────────────────────────┘
                                    │ 加密隧道（Spoke 主动向外拨号，PersistentKeepalive=25）
                                    │ 机房侧无需公网 IP、无需端口映射、无需改路由器
┌───────────────────────────────────┴──────────────────────────────────┐
│  机房内网 OpenStack 宿主机 / 跳板节点（NAT 后）                          │
│                     WireGuard Spoke (wg0: 10.250.0.2)                │
│                     自动配置 IP Forward + iptables MASQUERADE         │
│          ┌────────────────────────┴────────────────────────┐         │
│          ▼                                                 ▼         │
│  OpenStack 控制面管理网段                           OpenStack 浮动 IP 网段│
│  Keystone:5000 / Nova:8774 / Neutron:9696         例：10.37.129.0/24 │
│  Glance:9292 / Swift:8080 / noVNC:6080            (VM FIP / 容器宿主机)│
└──────────────────────────────────────────────────────────────────────┘
```

### 10.2 开放端口清单

| 位置 | 方向 | 协议/端口 | 用途 | 安全建议 |
| --- | --- | --- | --- | --- |
| 云上平台服务器 | 入站 | `TCP 443` | Web 管理台、学员端、noVNC WebSocket、容器 HTTP 反代 | 对师生开放 |
| 云上平台服务器 | 入站 | `TCP 30000-39999`（或自定义小段如 `32000-32099`） | `platform-ingress-gateway` 动态端口映射（SSH/RDP/Web/TCP 靶机） | 仅放行端口池区间；网关严格拒绝 `127/8`、`169.254/16`、`2376` 及控制面端口 |
| 云上平台服务器 | 入站 | `UDP 51820` | 方案 1：WireGuard 反向隧道 | 如机房有固定出口公网 IP，安全组限制仅允许该出口 IP |
| 云上平台服务器 | 仅本机 | `TCP 127.0.0.1:3099` | 网关健康检查 `/healthz`（严禁对公网或其他容器裸暴露） | 仅本机回环访问，网关默认每 1.5s 自动同步数据库映射表 |
| 机房内网 OpenStack 节点 | 出站 | `UDP 51820`（方案 1）或 `TCP 443`（方案 2） | 主动连接云上平台隧道 Hub | 机房侧**零入站端口** |

### 10.3 方案 1：WireGuard 反向加密隧道（推荐）

仓库已内置三段式一键脚本（位于 [scripts/openstack/tunnel/](../scripts/openstack/tunnel/setup-platform-wg-hub.sh)，私钥强制 `0600` 且绝不打印到终端）：

1. **在云上平台服务器初始化 WireGuard Hub**：
   ```bash
   sudo PLATFORM_PUBLIC_HOST=39.107.114.93 \
        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
        bash scripts/openstack/tunnel/setup-platform-wg-hub.sh
   ```
   记录输出的 `Hub Public Key` 与 `Hub Endpoint`（如 `39.107.114.93:51820`）。

2. **在机房内网 OpenStack 节点初始化 WireGuard Spoke**（主动向外连，无需改机房路由器）：
   ```bash
   sudo WG_HUB_PUBLIC_KEY='<步骤 1 输出的 Hub 公钥>' \
        WG_HUB_ENDPOINT='39.107.114.93:51820' \
        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
        bash scripts/openstack/tunnel/setup-openstack-wg-spoke.sh
   ```
   记录输出的 `Spoke Public Key`。

3. **回到云上平台服务器注册 Spoke 公钥**：
   ```bash
   sudo PLATFORM_PUBLIC_HOST=39.107.114.93 \
        OPENSTACK_MGMT_CIDR=192.168.100.0/24 \
        OPENSTACK_FIP_CIDR=10.37.129.0/24 \
        WG_SPOKE_PUBLIC_KEY='<步骤 2 输出的 Spoke 公钥>' \
        bash scripts/openstack/tunnel/setup-platform-wg-hub.sh
   ```

4. **在云上平台服务器一键端到端验收**：
   ```bash
   OPENSTACK_CONTROLLER_IP=192.168.100.10 \
   OPENSTACK_FIP_PROBE_IP=10.37.129.10 \
   bash scripts/openstack/tunnel/verify-tunnel.sh
   ```
   确认 WireGuard 握手正常、隧道延迟稳定、Keystone/Nova/Neutron/Glance 返回 HTTP 状态码，且 `ip route get 10.37.129.10` 指向 `dev wg0`。

### 10.4 方案 2：机房防火墙禁用 UDP 时的纯 TCP/HTTPS 反向隧道备选方案

若机房出口防火墙严格阻断 `UDP 51820`（仅允许 `TCP 443` 出站），可采用以下两种纯 TCP 承载方式，平台侧动态端口映射机制与业务代码**完全零改动**：

1. **推荐备选：`WireGuard over wstunnel`（WSS/TLS 443 封装 UDP）**：
   - 在云上平台 Caddy 的 `443` 端口反代专用 WebSocket 路径（例如 `/wg-tunnel`）到本机 `wstunnel server --restrict-to 127.0.0.1:51820 ws://127.0.0.1:18443`；
   - 在机房 OpenStack 节点运行 `wstunnel client -L udp://127.0.0.1:51820:127.0.0.1:51820 wss://range.school.edu/wg-tunnel`，再将 `wg0.conf` 中的 `Endpoint` 指向 `127.0.0.1:51820` 即可复用完整的三层路由能力（所有控制面 API 与浮动 IP 网段透明可达，建议将 `WG_MTU` 调至 `1360` 避免分片）。
2. **轻量备选：`frp`（TLS 443 + `sudp`/`tcpmux`）或 `autossh` 反向隧道**：
   - 仅当靶机数量较少、且只需要暴露控制面与少量固定转发口时使用；大规模动态浮动 IP 网段仍优先选 `WireGuard` 或 `WireGuard over wstunnel`。

### 10.5 启用平台动态端口映射与 `platform-ingress-gateway`

1. **配置环境变量（`.env`）**：
   ```env
   # 生产推荐分配充足端口段（如 30000-39999，需同步设置 OPENSTACK_PORT_MAPPING_PUBLISH_RANGE 或 Linux host 网络）；
   # 默认小段为 32000-32049（与 Compose 默认端口段一致，兼容 macOS Docker Desktop）
   OPENSTACK_PORT_MAPPING_RANGE_START=32000
   OPENSTACK_PORT_MAPPING_RANGE_END=32049
   OPENSTACK_PORT_MAPPING_PUBLIC_HOST=39.107.114.93
   ```
2. **启动 `platform-ingress-gateway` 服务**：
   - **Linux 生产环境（万级端口池 `30000-39999` 强烈推荐 `network_mode: host`）**：
     - 避免 Docker userland proxy 为每个端口派生进程；在覆盖 compose 中为 `platform-ingress-gateway` 设置 `network_mode: host`、移除 `ports:`，并将 `DATABASE_URL` 指向 `127.0.0.1:5432`、`OPENSTACK_PORT_MAPPING_GATEWAY_HEALTH_HOST=127.0.0.1`（保持健康检查端点仅本机可达，网关通过 1.5s 周期同步或 `SIGUSR1` 自动刷新映射）。
   - **macOS Docker Desktop / 小规模验证（默认 bridge + 小段端口）**：
     ```bash
     docker compose \
       -f deploy/current-system/docker-compose.yml \
       -f deploy/current-system/docker-compose.openstack.yml \
       --profile ingress-gateway up -d
     ```
3. **在 OpenStack 云账号配置中开启映射模式**：
   - 将对应工作空间的 `providerConfig.targetAccessMode` 设为 `'platform_port_mapping'`（默认 `'direct_fip'`，保持原有直连浮动 IP 行为完全兼容）；
   - 按需填写 `providerConfig.platformIngressHost`（如 `39.107.114.93` 或 `range.school.edu`，留空则自动回退 `OPENSTACK_PORT_MAPPING_PUBLIC_HOST` 或平台访问域名）；
   - 开启后：
     - **单实例 VM**：创建拿到浮动 IP 后自动映射默认 `SSH (:22)` / Windows `RDP (:3389)` 及启动时指定的 `extraMappedPorts`，运行中亦可通过 `POST/DELETE /admin/openstack/port-mappings` 动态追加或回收最多 5 个自定义端口；
     - **单容器 TCP 模式**：`tcp_port_forward` 自动映射宿主机高端口到平台统一入口；
     - **编排靶场**：OpenTofu 每次创建/更新自动同步全部 DNAT 外部入口与带独立 EIP 的 VM 节点，销毁/拓扑删除/孤儿清理后 `<2s` 内立即回收端口并断开旧连接。

### 10.6 带宽与端口容量规划参考

| 教学/竞赛场景 | 单学员并发带宽估算 | 100 人并发峰值带宽 | 建议端口池大小 | 备注 |
| --- | --- | --- | --- | --- |
| Linux SSH 命令行实训 | `20-100 Kbps` | `~10 Mbps` | `>= 200`（如 `32000-32499`） | 延迟敏感，优先 WireGuard 直连 |
| Web / CTF 容器 & HTTP 靶机 | `0.5-2 Mbps`（突发） | `50-150 Mbps` | `>= 500`（如 `32000-32999`） | 静态大文件建议开启压缩或内网缓存 |
| Windows RDP / noVNC 图形桌面 | `1-3 Mbps` | `100-300 Mbps` | `>= 500` | 云服务器公网出带宽与机房上行带宽需按峰值 1.5x 预留 |
| 综合多网段攻防演练（多 DNAT + 多节点） | `1-4 Mbps` | `150-400 Mbps` | `1000-10000`（`30000-39999`） | Linux 生产必须为网关启用 `network_mode: host` 并调高 `ulimit -n 65536` |
