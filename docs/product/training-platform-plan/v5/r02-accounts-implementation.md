# R0.2 平台用户流程实施记录

日期 2026-11-15。当前为本地未提交源码，容器、真实隔离身份服务及浏览器视觉验证由主任务统一完成。

| 用户流程 | 当前实现与位置 |
| --- | --- |
| 查找与返回 | `platform-accounts-screen.tsx` 的单行列表按用户名、姓名、角色、班级、固定空间、状态、创建时间组织，用户名链接详情。搜索、筛选、页码及每页数量进入当前列表 URL，详情返回仅接受相应列表的白名单查询 |
| 独立用户详情 | `app/admin/workbench/accounts/[accountId]/page.tsx` 与 `platform-account-detail-screen.tsx` 提供稳定路由，复用原 `platform-account-detail-dialog.tsx` 的资料、角色范围、班级、身份操作与审计逻辑。旧弹窗调用合同继续可用 |
| 资料与授权 | 编辑姓名保持同一 userId。授予前确认目标、角色及范围，提交所选角色 revision，保存和撤销后重新读用户详情。原最后有效管理员/教师、本人启停/改密和外部禁用核验继续由原服务合同保护 |
| 开通与恢复 | `platform-account-create-dialog.tsx` 先保存 operationId，再请求创建或纳管。结果未知时锁定原载荷，重试沿用同一 operationId。列表独立“账号操作记录”窗口保留查询失败的原操作，刷新后可重新查询。只有操作成功且存在 userId 才提供用户详情链接 |
| 凭据交付 | 沿用 `IdentityOperationPanel` 的显式领取与独立凭据窗口，不进入普通列表或详情资料。关闭后清除显示内容 |
| 离开与失权 | `use-account-draft.tsx` 复用 `use-unsaved-changes.tsx`，与角色编辑共用取消、链接离开、同文档历史遍历和 beforeunload 保护。详情按真实身份与权限上下文重建，失权取消旧请求并清除详情与短操作。读失败停止修改并保留相关重试入口 |

`lib/platform-management-navigation.ts` 由账号和角色详情共用，只允许相应工作台列表路径与已知查询字段，拒绝外部 URL、跨列表路径、反斜线和片段。

新增定向用例位于 `platform-account-detail-screen.test.tsx` 和 `platform-management-navigation.test.ts`，涵盖两主题入口、合法返回、修改保留、保存重读、角色影响及 revision、失权取消、未知开通恢复、开通未完成时不链接不存在账号、原载荷幂等重试。主机 Node 的 Web Storage 实现与 jsdom 冲突，快速检查使用 `NODE_OPTIONS=--no-experimental-webstorage`。

最终容器定向测试、两主题实际桌面渲染、真实隔离 Keycloak 流程和应用内浏览器后退行为仍待主任务验证。此记录不将 jsdom 通过视作完整业务或视觉验收，不含真实云资源或公网部署。


## 同文档历史遍历保护

追加日期 2026-11-15。`admin/layout.tsx` 的 `AdminNavigationBoundary` 在持久管理布局中安装公共保护。账号短表单与角色编辑共用主题 `AdminDialog`，保留草稿直到明确选择放弃。

- 浏览器提供 Navigation API 且同文档 `traverse` 事件可取消时，调用 `preventDefault()`，确认后用原历史项 key 调用 `traverseTo()`，仅放行这次目标。取消不移动历史，干净表单正常遍历。
- 事件不可取消或浏览器缺少该 API 时，利用 Navigation entry index 或公共 History state 的自有位置字段计算准确距离。先恢复原项再提示，确认后按原距离遍历。保留全部现有 state 字段，不读取 Next 私有树，不创建哨兵或额外历史条目。
- 同一浏览器缺少 Navigation API 且旧目标条目没有自有位置时，标准 `popstate` 无法提供方向或被取消。此时停止应用消费这次路由事件，保留当前编辑器并明确提示地址栏已切换，确认则加载用户选择的目标。取消可继续编辑，无法保证恢复原历史项，页面内返回仍可正常确认。现代 Chromium 主路径不依赖此限制分支。
- 跨文档关闭或刷新仍使用浏览器 `beforeunload` 能力，同文档确认全部复用主题对话框。

新增 `lib/admin-navigation-guard.test.ts` 覆盖标准取消/确认、一次放行、准确多项距离、取消后多次返回、前进、刷新旧条目、缺失位置信息和原 state 保留。`components/admin/use-unsaved-changes.test.tsx` 覆盖两主题对话框、保留草稿、确认链接、干净返回、卸载和错误。按主任务要求未在主机执行这些行为测试，容器执行与真实浏览器 back/forward 由主任务验收。


2026-11-15 浏览器复核修复。主任务真实 Chromium 发现角色创建后替换详情，再取消一次后退、确认第二次后退时仍被重新拦截。`Navigation.traverseTo().finished` 可以先于 `popstate` 完成，原成功清理提前移除了目标放行标记。现仅在失败时清理，成功标记由匹配的 `popstate` 消费一次。新增回归保留真实创建、replace、取消、确认顺序，并显式延迟 popstate 到 finished 之后。使用 r02 Web 镜像的隔离容器，复制最终两个源码后运行 guard 定向 9 项全部通过。主任务继续重建最终 Web 镜像并复验真实浏览器。


2026-11-15 授权版本恢复与批量兼容。单人授予收到角色版本冲突后清除原确认，提供“重新核对角色”读取当前角色和中文功能目录，保留仍合法的目标范围，展示最新功能、适用范围与版本，重新确认后按新 revision 提交。读取失败不会写入部分结果或恢复提交资格；原范围失效时保持草稿并要求显式选择合法范围，不自动扩大。

批量授予逐项读取当前角色，按本批确认的名称、说明、功能集合和可用范围核对定义。仅授权关系导致 revision 递增时，逐项使用新 revision 继续；定义变化则停止当前及后续未完成项并保留逐项结果，关闭后刷新角色候选供重新核对。重试只处理未完成项。`platform-account-detail-screen.test.tsx` 新增三项恢复用例，`platform-account-batch-dialog.test.tsx` 六项覆盖连续授权 revision 1→2、四类定义变化停止及失败项重试。隔离 r02 Web 镜像容器复制最终四个受影响源码/测试后，两套十八项全部通过，容器退出码 0，日志 `.tmp/r02-20261115/account-grant-web-tests.log`。最终 Web 镜像与实际角色授权流程由主任务继续复验。

## 最终统筹验证（2026-11-15）

本批API/Web镜像构建及当前源码一致性核对通过；API/隔离PG与HTTP4套42项、Web14套156项、MCP认证4套23项通过。真实隔离Keycloak浏览器19项与两主题1100/1600共16页通过，测试账号已确认停用。原“待验证”及首轮失败为历史状态；详见本批完整证据（本机留档）<!-- ../../../reviews/2026-11-15-r02-validation.md -->。未提交/未部署，不代表全部第一阶段或最终视觉验收。下一步R0.3，细粒度原资源页面适配等剩余边界按验证报告保留。
