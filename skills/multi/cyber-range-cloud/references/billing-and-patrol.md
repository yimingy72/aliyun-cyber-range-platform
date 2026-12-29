# 账单对账、专用 OSS 桶与 OpenStack 单价（20 工具）

本页覆盖平台计费账目、汇总/分组/明细、月账诊断、阿里云专用 OSS 导入桶费用归属、账单同步、CSV 导出及 OpenStack 内部估算价格表。所有工具仅限平台管理员。

## 账目、汇总与诊断（13 工具）

| 工具 | 作用 | 关键边界 |
|---|---|---|
| `billing_summary_get` | 查询统计窗口内平台与用户费用汇总概览 | 仅统计 `billingScope=platform_resources`；多币种看 `currencyTotals`，`provisional` 与 `resourcesWithoutBill` 不等于免费 |
| `billing_entry_list` | 按视图、用户、账期与出账状态查询账目列表 | `billStatus` 区分 `issued`/`partial`/`unissued`/`not_applicable`/`pending`；`pending` 不等于免费 |
| `billing_entry_get` | 查询准确 `entryId` 的资源组成、官方费用与操作历史 | `entryId` 必须来自 `billing_entry_list`；空金额不伪造零元 |
| `billing_monthly_diagnose` | 对 1–100 项同账号平台台账核对原账号官方分账月账 | 传 `billingCycle`（`YYYY-MM`）与去重 `ledgerIds`；只读诊断，不改写日账 |
| `billing_user_list` | 分页查询各平台用户在统计窗口内的费用汇总 | 检查 `page`/`pageSize`/`total` 完整性；多币种读取 `amounts` |
| `billing_user_summary_get` | 查询单个指定用户的费用、条目数与启动次数 | `userId` 必须来自 `billing_user_list` 真实返回 |
| `billing_user_group_list` | 查询用户启动维度的费用分组与关联实例 | 可按 `userId` 与时间窗口筛选，支持分页 |
| `billing_platform_group_list` | 查询平台归属公共资源的费用分组 | 支持分页与时间窗口 |
| `billing_user_item_list` | 查询指定用户在窗口内的云资源账单明细条目 | 需真实 `userId` |
| `billing_platform_item_list` | 查询平台归属资源在窗口内的账单明细条目 | 仅含已证明平台归属条目 |
| `billing_anomaly_list` | 查询已证明属平台但未能分配的异常账单 | 不含外部或账号混合金额；待细分/核验资源见 `billing_summary_get` 的 `reconciliationIssues` |
| `openstack_pricing_get` | 只读查看当前 OpenStack 工作空间的生效估算单价与历史版本 | OpenStack 使用 `billingSource=internal_estimate`；未配置时 `pricingStatus=unconfigured` |
| `billing_sync` | 按账期从云厂商 BSS 刷新当前空间账单（**user_required**） | 省略日期刷近 7 个完整账日；今天/未来日期进入 `deferredDates`，调用前须确认 |

## 阿里云专用 OSS 导入桶归属与 CSV 导出（7 工具）

| 工具 | 作用 | 风险/确认 | 关键边界 |
|---|---|---|---|
| `billing_oss_bucket_binding_list` | 查询当前空间的专用 OSS 桶归属声明与核验证据 | read / low | 不含凭据；绑定不等于已出账 |
| `billing_oss_bucket_bind` | 声明指定阿里云 OSS 桶专供平台使用并记录生效时间 | write / high / **user_required** | 须传 `dedicated: true`；混用桶不可声明；生效起点不得早于平台计费起点 |
| `billing_oss_bucket_create` | 创建阿里云私有 Standard 专用导入桶并自动建档 | write / high / **user_required** | 须传 `dedicated: true`；结果未知只查原桶，禁止循环新建 |
| `billing_oss_bucket_binding_end` | 结束准确 `ledgerId` 的专用桶归属声明 | write / high / **user_required** | 不删除桶或对象，保留历史已核验账单与审计 |
| `billing_export_platform_csv` | 导出窗口内平台费用汇总 CSV | read / medium / **user_required** | 仅在用户明确授权导出时调用 |
| `billing_export_users_csv` | 导出窗口内全部用户费用汇总 CSV | read / medium / **user_required** | 仅在用户明确授权导出时调用 |
| `billing_export_user_csv` | 导出单个用户在窗口内的费用明细 CSV | read / medium / **user_required** | 须真实 `userId` 且经用户明确导出授权 |

## 时间窗口与巡检边界

- 所有接受 `startAt` / `endAt` 的账单工具均强制要求：**两者同时省略或同时提供（`YYYY-MM-DD`），且 `startAt <= endAt`**；半填或倒置会被输入 Schema 直接拒绝。
- 后台资源巡检跟随账号配置、残留云资源告警查询与预览回收不在此 Skill 处理，请转至 [`cyber-range-platform`](../../cyber-range-platform/SKILL.md)（`resource_patrol_get`、`resource_patrol_manager_set`、`resource_alert_list`、`resource_alert_reclaim_preview`、`resource_alert_reclaim`）。
