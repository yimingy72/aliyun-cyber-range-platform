# OpenStack 跨工作空间存量数据与镜像迁移指南

本手册介绍如何将已有阿里云 / 腾讯云工作空间（以及历史墨攻镜像与 ACR 容器镜像）中的存量编排模板、题库/实操题、试卷、教学班级与考核任务平滑迁移到目标 OpenStack 工作空间。

> **核心安全原则**
> - 源工作空间全程只读，绝不修改或删除源工作空间数据。
> - 不迁移运行中的旧云虚拟机实例、计费账单、作答过程，也不直接跨空间复制 `class_managed` 活跃选课记录（避免触发 PostgreSQL `ClassEnrollment_one_current_user` 与 `enforce_learner_enrollment` 约束）；原班级学员名单自动导出至 `migration-report.json` 的 `learnerReenrollmentManifest`，供管理员在目标空间按标准学员导入流程重新入班。
> - 目标工作空间必须为可写的 OpenStack 工作空间（`provider = 'openstack'`、`isReadOnly = false`、具备有效 `accountUid` 且已配置 `ready` 状态的 OpenStack `CloudAccountContext`），且禁止同空间自迁移。
> - 所有迁移操作均支持 `--dry-run` 零写入预演与重复执行幂等跳过（`--on-conflict skip`）。

---

## 工具清单

| 组件 | 路径 | 职责 |
| :--- | :--- | :--- |
| 数据迁移引擎 | [workspace-migration.service.ts](../apps/api/src/migration/workspace-migration.service.ts) | 跨工作空间业务数据扫描、校验、拓扑重写与事务迁移 |
| 模板拓扑重写器 | [template-rewriter.ts](../apps/api/src/migration/template-rewriter.ts) | 重写 `cloudProvider`、`modulePathOrRef`、镜像 ID、容器镜像引用与清除 `ecs.*` 规格族 |
| 数据迁移 CLI | [migrate-workspace-data.mjs](../scripts/openstack/migrate-workspace-data.mjs) | 导出镜像映射模板、`--dry-run` 预演、执行迁移与输出 `migration-report.json` |
| 存量镜像搬迁脚本 | [migrate-images-to-openstack.sh](../scripts/openstack/migrate-images-to-openstack.sh) | 阿里云/墨攻 VM 镜像 → Glance/Swift SLO，ACR 容器镜像 → 平台内置私有 OCI Registry，自动生成 `image-mapping.json` |

---

## 迁移前置检查

1. 在平台管理后台确认目标 OpenStack 工作空间已就绪（`provider = openstack`、`isReadOnly = false`），且对应的 OpenStack `CloudAccountContext` 状态为 `ready`（已配置 Region、可用区与凭据）。
2. 如需编译运行迁移 CLI，先在仓库根目录构建依赖与 API：
   ```bash
   pnpm --filter @aliyun-cyber-range/database prisma:generate
   pnpm --filter @aliyun-cyber-range/scenario-runtime --filter @aliyun-cyber-range/iac-runner build
   pnpm --filter @aliyun-cyber-range/api build
   ```
3. 确认环境变量 `DATABASE_URL` 指向目标平台数据库，并提前做好数据库备份。

---

## 第一步：扫描源工作空间并导出镜像映射模板

使用 `--generate-mapping-template` 扫描源工作空间中所有被平台镜像资产、编排模板/版本、容器节点、实操题及教学任务引用的旧镜像 ID 和 `ecs.*` 规格族：

```bash
node scripts/openstack/migrate-workspace-data.mjs \
  --source-workspace <SOURCE_WORKSPACE_ID> \
  --generate-mapping-template \
  --output ./image-mapping.template.json
```

产出的 `image-mapping.template.json` 结构示例：

```json
{
  "schemaVersion": "1.0.0",
  "sourceWorkspaceId": "ws-aliyun-prod",
  "vmImages": {
    "m-2ze1234567890abcdef": {
      "imageId": "<REPLACE_WITH_OPENSTACK_GLANCE_UUID>",
      "name": "Ubuntu 22.04 Web Target",
      "osType": "linux",
      "architecture": "x86_64"
    }
  },
  "containerImages": {
    "registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0": "<REPLACE_WITH_PRIVATE_REGISTRY_REF>"
  },
  "flavorMapping": {
    "ecs.g7.large": "<OPTIONAL_OPENSTACK_FLAVOR_OR_DELETE_FOR_AUTO>"
  }
}
```

> **关于 `flavorMapping`**：若不填写（或删除对应条目），数据迁移引擎会自动清除模板节点中阿里云专属 `ecs.*` 规格族绑定，将 `instanceTypeStrategy` 切换为 `mode: "auto"`，同时完整保留原有的 `cpu`、`memory` 与系统盘需求。

---

## 第二步：搬迁存量虚拟机镜像与 ACR 容器镜像

使用 [migrate-images-to-openstack.sh](../scripts/openstack/migrate-images-to-openstack.sh) 将导出的阿里云自定义镜像 / 墨攻镜像导入 OpenStack Glance（支持 Swift SLO 分段上传或流式上传），并将 ACR / 墨攻容器镜像推送至平台内置私有 OCI Registry，同时自动产出或追加写入 `image-mapping.json`。

### 2.1 准备镜像清单

**虚拟机镜像清单（`vm-images.json`，亦支持 `.csv`）：**

```json
[
  {
    "oldImageId": "m-2ze1234567890abcdef",
    "name": "Ubuntu 22.04 Web Target",
    "sourcePath": "/data/exports/ubuntu-web.vmdk",
    "format": "vmdk",
    "osType": "linux",
    "architecture": "x86_64",
    "bootMode": "BIOS",
    "systemDiskSize": 40,
    "compatibilityPreset": "legacy_os",
    "hwDiskBus": "ide",
    "hwVifModel": "e1000",
    "hwMachineType": "pc",
    "sha256": "<optional-expected-sha256>"
  }
]
```

**容器镜像清单（`container-images.json`，亦支持 `.csv`）：**

```json
[
  {
    "oldRef": "registry.cn-beijing.aliyuncs.com/cyber-range/dvwa:1.0",
    "targetRepo": "cyber-range/dvwa",
    "targetTag": "1.0"
  }
]
```

### 2.2 预演镜像搬迁（`--dry-run`）

```bash
bash scripts/openstack/migrate-images-to-openstack.sh \
  --vm-manifest ./vm-images.json \
  --container-manifest ./container-images.json \
  --mapping-file ./image-mapping.json \
  --target-registry registry.internal:5000 \
  --dest-cert-dir /etc/cyber-range/registry-ca \
  --dry-run
```

### 2.3 正式执行镜像搬迁并同步平台镜像中心

所有凭据**仅通过环境变量传递**，脚本会使用 `0600` 权限临时凭据文件并在退出时自动清理，绝不打印日志或写入 `image-mapping.json`：

```bash
export PLATFORM_API_BASE_URL="https://platform.internal/api"
export PLATFORM_API_TOKEN="<admin-bearer-token>"
export OPENSTACK_CLOUD_WORKSPACE_ID="<openstack-workspace-id>"
export SOURCE_REGISTRY_USERNAME="<acr-user>"
export SOURCE_REGISTRY_PASSWORD="<acr-pass>"
export TARGET_REGISTRY_USERNAME="<private-registry-user>"
export TARGET_REGISTRY_PASSWORD="<private-registry-pass>"

bash scripts/openstack/migrate-images-to-openstack.sh \
  --vm-manifest ./vm-images.json \
  --container-manifest ./container-images.json \
  --mapping-file ./image-mapping.json \
  --vm-upload-mode platform-api \
  --cloud-workspace-id "$OPENSTACK_CLOUD_WORKSPACE_ID" \
  --upload-strategy auto \
  --target-registry registry.internal:5000 \
  --dest-cert-dir /etc/cyber-range/registry-ca \
  --sync-container-registry
```

- **自动格式转换**：非 `qcow2` 镜像（如 `raw` / `vhd` / `vmdk`）默认自动调用 `qemu-img convert -O qcow2` 转换后再上传，并保留 `legacy_os` 硬件属性。
- **Swift SLO / 流式上传**：`--upload-strategy auto` 优先走平台 `/admin/image-imports` API 的 Swift SLO 分段上传，无 Swift 时自动降级为流式上传；也支持 `--vm-upload-mode glance-cli` 直接调用 `openstack image create`。
- **容器免 Docker Daemon 搬迁**：默认优先使用 `skopeo copy --dest-cert-dir` 直接在仓库间复制，未安装 `skopeo` 时自动回退到隔离 `DOCKER_CONFIG` 的 `docker pull/tag/push`。
- **断点续传**：已写入 `image-mapping.json` 的镜像在重试时会自动跳过（如需强制覆盖可传 `--force`）。

---

## 第三步：`--dry-run` 预演跨工作空间数据迁移

拿到完整的 `image-mapping.json` 后，先执行 `--dry-run` 预演（对数据库和附件目录零写入）：

```bash
node scripts/openstack/migrate-workspace-data.mjs \
  --source-workspace <SOURCE_WORKSPACE_ID> \
  --target-workspace <OPENSTACK_WORKSPACE_ID> \
  --image-mapping ./image-mapping.json \
  --local-attachment-root /var/lib/cyber-range/teaching-attachments \
  --copy-local-attachments \
  --dry-run \
  --report ./migration-dry-run-report.json
```

核对 `./migration-dry-run-report.json` 中的关键字段：
- `readyToExecute`：必须为 `true`（在默认 `--strict` 模式下，任何未映射的 VM 镜像 ID 或容器镜像引用都会被拦截并列在 `unmapped` 和 `errors` 中，绝不会把 `m-2ze...` 等旧云镜像 ID 静默带入 OpenStack）。
- `summary`：确认即将创建的镜像资产、编排模板/版本、题目/版本、试卷/版本、教学班级与考核任务数量。
- `attachmentSyncManifest`：确认实操题附件与教师 Writeup 的目标存储路径规划。

---

## 第四步：执行数据迁移并核验报告

预演通过后，移除 `--dry-run` 执行正式迁移（所有数据库写入在事务中执行，失败自动回滚）：

```bash
node scripts/openstack/migrate-workspace-data.mjs \
  --source-workspace <SOURCE_WORKSPACE_ID> \
  --target-workspace <OPENSTACK_WORKSPACE_ID> \
  --image-mapping ./image-mapping.json \
  --local-attachment-root /var/lib/cyber-range/teaching-attachments \
  --copy-local-attachments \
  --on-conflict skip \
  --report ./migration-report.json
```

迁移完成后检查 `./migration-report.json`：
1. `mode` 为 `"execute"`，`readyToExecute` 为 `true`，`errors` 为空。
2. `idMaps` 包含完整的旧 ID → 新 ID 对照表（模板、版本、镜像资产、附件、题目、试卷、班级、任务）。
3. 若源工作空间附件位于 OSS 而非本地存储，按 `attachmentSyncManifest` 中 `status = "pending_external_sync"` 的条目完成文件同步并核对 `sha256`（未同步落盘前 `TeachingQuestionAttachment.verifiedAt` 严格保持 `null`）。
4. 按 `learnerReenrollmentManifest` 在目标 OpenStack 班级通过标准学员导入流程重新导入学员。

---

## 第五步：验证重复执行幂等性与功能抽检

再次运行完全相同的迁移命令（可传入 `--previous-report ./migration-report.json`，即使不传也通过确定性迁移主键与唯一键保证幂等）：

```bash
node scripts/openstack/migrate-workspace-data.mjs \
  --source-workspace <SOURCE_WORKSPACE_ID> \
  --target-workspace <OPENSTACK_WORKSPACE_ID> \
  --image-mapping ./image-mapping.json \
  --previous-report ./migration-report.json \
  --on-conflict skip \
  --report ./migration-report-rerun.json
```

预期结果：
- `migration-report-rerun.json` 中所有业务实体的 `created` 均为 `0`，`skipped` 等于首次迁移的实体数，数据库零重复记录。
- 如希望在存在任何已迁移记录时严格失败，可改为 `--on-conflict error`。

最后在 OpenStack 工作空间管理台抽检：
1. 打开已迁移的编排模板，确认 `cloudProvider` 已为 `openstack`、`modulePathOrRef` 为 `infra/opentofu/modules/openstack-enterprise-range`，节点镜像已替换为 Glance UUID / 私有 Registry 引用，且已无 `ecs.*` 规格族残留。
2. 打开已迁移的实操题、试卷、教学班级与任务，确认附件可下载、实操环境模板与镜像来源均可用。
