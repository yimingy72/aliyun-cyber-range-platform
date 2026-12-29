# 拓扑模板编排与图结构契约（9 工具）

本页覆盖多节点拓扑模板的完整生命周期与 `topologyGraph`（`schemaVersion: "2.0.0"`）编排约束。

## 工具清单

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `range_template_list` | 查询平台可见（`view=platform`）或本人私有（`view=mine`）模板 | read / low | 不接受已退役的 `view=all` |
| `range_template_get` | 读取单个模板详情与脱敏拓扑图 | read / low | 密码字段已脱敏；记下 `revision` 供后续乐观锁更新 |
| `range_template_create` | 根据完整 `topologyGraph` 编译并保存新私有模板 | write / medium / not_required | 需当前可执行的已验证工作空间；自动由后端注入地域与云厂商 |
| `range_template_update` | 更新模板 `name` 或 `description` 基础信息 | write / medium / not_required | 必传 `expectedRevision` 与 `updates`（至少含 name 或 description）；不修改拓扑 |
| `range_template_clone` | 将可见模板复制为归本人所有的可编辑私有模板 | write / medium / not_required | 复制后默认为私有未发布状态 |
| `range_template_topology_detect_and_save` | 编译校验完整 `topologyGraph` 并在全部通过后保存 | write / medium / not_required | 必传准确 `expectedRevision`，版本过期拒绝覆盖；自动保留未显式改动的脱敏密码 |
| `range_template_publish` | 校验已保存拓扑并发布为平台可见 | write / medium / **user_required** | 固定本次发布快照；调用前须确认目标模板 |
| `range_template_return_to_private` | 将已发布模板回退为私有可见 | write / medium / **user_required** | 隐藏于平台列表但不删除模板与拓扑 |
| `range_template_delete` | 删除本人拥有的靶场模板 | destructive / high / **user_required** | 存在活动编排实例引用时会被平台拒绝；不可逆 |

## `topologyGraph`（v2.0.0）编译硬约束

1. **禁止传入平台托管派生字段**：调用 `range_template_create` / `range_template_topology_detect_and_save` 时，严禁传入 `slug`、`topologySpec`、`scenarioTemplateSpec`、`compiledProvisionSpec`、`compiledSpec`、`defaultRegion`、`defaultZoneId`（strict schema 会直接拒绝）。
2. **网段与交换机**：主 VPC 固定 `10.0.0.0/16`，附加 `172.16.0.0/16` 与 `192.168.0.0/16`；所有 `switch` 节点 `cidr` 必须落在三段内且互不重叠，并显式提供 `aclRules`（无规则传 `[]`）与 `nat`（`{ snatEnabled, dnatMappings }`）。
3. **镜像身份解析**：每个 `ecs` 节点必须先通过 [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md) 的 `platform_image_list` 取得真实 `platformImageAssetId` 与 `imageId`：`image` 填展示名，`imageId` 与 `imageStrategy: { mode: "fixed", imageId }` 必须一致，`instanceTypeStrategy` 固定 `{ mode: "auto" }`。
4. **网卡与公网入口**：`ecs.privateIp` 必须等于第一张 NIC 的 `privateIp`；每张 NIC 必须有对应的 `switch → ecs` manual 连线。公网入口由 `switch.nat.dnatMappings` 唯一派生，全端口统一写 `1/65535`。
5. **自定义 DNS**：主机 `dns`（`servers` 1–4 个去重 IPv4、`nicIds` 必须属于该主机 NIC、可选 ASCII AD `domain`）与 `initScript` 严格分离。
