# 镜像中心与容器镜像（19 工具）

本页覆盖平台镜像资产、镜像标签字典、云镜像快照目录（阿里云 ECS / OpenStack Glance）、本地镜像导入任务及容器镜像目录（ACR / 平台容器资产）。

## 平台镜像资产与标签（12 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `platform_image_list` | 查询平台镜像（`view=platform`）或我的镜像（`view=mine`） | read / low | 获取 `platformImageAssetId` 与当前云厂商 `imageId` 的唯一权威入口 |
| `platform_image_collect` | 管理员将云镜像快照收录为平台/私有资产 | write / medium / **user_required** | 仅管理员；`visibility=private` 收录到我的镜像，省略则收录到平台镜像 |
| `platform_image_rename` | 修改平台镜像资产显示名称 | write / medium / **user_required** | 仅改显示名，不修改底层云镜像 |
| `platform_image_publish` | 将本人可用私有镜像发布为平台可见 | write / medium / **user_required** | 仅所有者；发布后同空间用户可见 |
| `platform_image_unpublish` | 将已发布镜像回退为私有可见性 | write / medium / **user_required** | 保留镜像与底层云快照；不可用移除替代 |
| `platform_image_remove` | 移除平台目录收录条目（保留底层云镜像） | destructive / high / **user_required** | 仅删平台收录记录，不删云镜像 |
| `platform_image_delete_owned` | 删除本人导入或打包的云镜像及平台记录 | destructive / high / **user_required** | 不可逆；仅所有者对来源可核验的本人镜像生效 |
| `platform_image_tag_list` | 查询当前工作空间镜像标签字典 | read / low | 返回 `{ id, name }` 列表 |
| `platform_image_tag_create` | 管理员创建新镜像标签定义 | write / medium / **user_required** | 仅管理员；工作空间内名称唯一，不自动关联镜像 |
| `platform_image_tag_delete` | 管理员删除镜像标签定义并解除全空间关联 | destructive / high / **user_required** | 仅管理员；保留镜像与云资源，遵循二阶段确认 |
| `platform_image_tags_set` | 按完整 `tagIds` 替换指定镜像的全部标签关联 | write / medium / **user_required** | `tagIds: []` 清空关联；禁止重复 ID；普通用户不得改他人镜像 |
| `platform_container_image_list` | 查询当前工作空间已收录的容器镜像资产 | read / low | 仅返回已脱敏资产元数据，不返回仓库凭据或私密引用 |

## 云镜像目录、导入任务与 ACR 容器目录（7 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `image_catalog_list` | 查询已同步的云公共/自定义镜像快照目录 | read / low | `scope=public` 或 `custom`；自定义目录仅限当前云账号 |
| `image_catalog_sync` | 从当前云账号刷新公共或自定义镜像目录缓存 | write / medium / not_required | 不创建/删除云镜像；OpenStack 下同步 Glance 镜像 |
| `image_catalog_custom_delete` | 永久删除指定自定义云镜像（可选回收归属快照） | destructive / high / **user_required** | `deleteOwnedSnapshots=true` 仅回收平台新打包且来源完整的快照，拒绝共享/外部快照 |
| `image_import_job_list` | 查询调用者可见的本地镜像导入任务状态 | read / low | 不返回预签名上传 URL |
| `image_import_job_retry` | 重试状态为 `failed` 的本地镜像导入任务 | write / medium / **user_required** | 可能产生云端导入镜像；重试前先核实原任务失败原因 |
| `acr_image_catalog_list` | 管理员查询阿里云工作空间上次同步的 ACR 目录 | read / low | 仅阿里云空间管理员；检查 `state` 与分页 `total` |
| `acr_image_catalog_sync` | 管理员发起阿里云 ACR 企业版镜像目录同步 | write / medium / not_required | 仅发起目录同步，随后用 `acr_image_catalog_list` 回读状态 |

## 容器镜像与导入边界

- 本地上传镜像文件（qcow2/raw/vhd）与 Harbor 仓库推送/镜像收录在平台 Web 镜像中心与对象存储（OSS/Swift）完成；MCP 负责只读查询、目录同步、收录管理与失败导入重试。
- `platform_container_image_list` 反映当前工作空间已收录容器资产；OpenStack Harbor 仓库连接配置通过 `openstack_account_save` 的 `providerConfig.containerRegistry` 管理。
