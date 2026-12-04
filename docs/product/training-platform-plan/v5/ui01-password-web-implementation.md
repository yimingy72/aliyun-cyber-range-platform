# UI01 第一步前端实施记录

2026-11-17 · 本地源码返修与受影响容器定向验证完成，真实 API/Keycloak 联调及两主题实页验证由主会话继续。分支 `codex/unified-workbench-p0-p2`，未提交、未推送、未部署公网。

最新用户决定D39已明确，普通学员保存密码由当前绑定班级且获独立读取功能的老师及平台管理员查看，读取按当前班级/空间和普通目标保护核验。D39覆盖本文早期普通学员原接收人限制记录。工作人员继续原有敏感读取边界。

## 目标用户与可演示出口

获权老师和平台管理员完成单人创建、单人重置后，在原结果中查看平台此次成功保存的密码，显示或隐藏、复制、按需下载。日常学员详情和工作人员详情可再次读取最近成功保存值。导入结果仍以逐行创建结果和必要错误为主体，精确选择可查看行后可查看/逐人复制，也可直接重复下载同一获权结果。

普通账号清单与操作记录不自动包含秘密。工作人员新建/重置的本次操作可自动打开受控密码区，历史操作先明确点击查看。学员账号操作回执由用户明确打开后，成功值在原对话框读取。

## 页面与调用方

- `apps/web/components/admin/account-password-record.tsx` 为共享短密码区，沿正式 `Input`、`Button`、`AdminNotice`、`AdminActionNotice` 和主题边框/文字。密码列表有界滚动，用户名、真实班级和设置时间同区显示，设置时间缺失明确显示未记录。
- 学员单建和单人账号动作分别接 `teaching-learner-create-dialog.tsx`、`teaching-learner-account-dialog.tsx`。关闭后可再次查看，不标记领取、不消费，也不展示截止或倒计时。原未知提交查询、相同意图重发、明确失败、身份编号核验和删除分项结果保留。
- `teaching-learner-detail-dialog.tsx`、`platform-account-detail-dialog.tsx` 提供独立查看入口，专用读取接口返回当前真实授权结果。查看能力与写入按钮分别处理。打开账号变更时清掉原密码区，详情版本/身份变化重新挂载受控区。
- `identity-operation-panel.tsx` 取消一次领取状态和额外凭据弹窗。新建工作人员的实际调用方为 `platform-accounts-screen.tsx`，仅增加本次密码操作编号状态与新文案，关闭操作记录后清理标记。UI02列表辨认、目标摘要、固定空间上下文、列宽和批量授权保留。
- `teaching-imports-screen.tsx` 取消旧恢复面板的挂载、查询、领取确认与期限轮询。查看区域位于工具栏之后，创建表保持原列与分页。选择携带准确操作编号，改选择即清除密码。刷新确认原交付编号变化或权限失效时清除对应选择。下载失败保留准确选择，再次下载仅重复读取。
- `teaching-learner-operations-dialog.tsx` 说明更新为操作查询与成功保存值查看。`platform-audit-screen.tsx` 给四个新密码读取/下载动作增加业务标签，历史领取审计标签继续表达历史领取事实。

## 数据与失败边界

专用读取使用 `POST` 和 `cache: no-store`。单人详情读取 `identity/accounts/:id/password-record` 或 `teaching/learners/:id/password-record`，本次操作沿原 `.../operations/:id/credential` 重复读取合同。导入查看 `teaching/imports/:id/password-records`，传精确 `operationIds`，下载沿原 XLSX 接口。单人可选下载采用 UTF-8 文本文件，内容为重新授权读取的同一记录，保留原始密码字符。

密码仅保留于打开组件的 React 内存，不进入浏览器存储、通用列表缓存、URL、普通结果、通知或日志。关闭、换目标、换身份、换空间、变更选择和卸载会清理状态并中止请求，忽略迟到读取/下载。复制与下载前再次读取，复制发现原操作已被新保存值替换时要求核对。Clipboard拒绝不显示成功，保留显示后手动复制入口。成功回执复用右下角通知，故障留在当前密码区。

显示文案为“平台最近设置的密码”，同时说明外部自行改密后保存值可能失效。无保存记录、密码操作待核验、选择变化、权限拒绝与暂不可读分别展示。无记录保留主动单人重置入口，读取、复制和下载均不发送密码重置请求。

保留未知密码操作的最小明确处理，提示重新设置将覆盖当前密码，用户主动点击后才沿原操作继续。该动作的身份版本/受理/核验保护保留，不再使用到期领取或凭据恢复产品文案。尚未开始创建的原行可显式更新待建密码，成功后读取沿新合同。

## 定向验证

使用现有 `unified-workbench-p0-p2-web:r12-20261116` 镜像，将当前 `apps/web/components` 和 `apps/web/lib` 只读挂载到 `/app/apps/web` 对应目录运行验证。测试为容器真实执行的组件/API客户端合同验证，未把mock回归写成正式API或视觉验收。

- 11套147项通过。包括共享密码区两主题组件渲染、正常工作人员创建入口、单建/单重置、再次读取、关闭/换目标/选择清理、迟到响应、Clipboard拒绝、下载前撤权、无记录、精确导入选择、重复下载及故障只读重试。
- 保留UI02列表/详情/批量授权，以及身份版本、撤权清底层对象、原未知提交、原操作核验、明确失败与目录删除保护断言。更新旧一次领取/倒计时断言，取消面板的测试改验业务页不再调用或挂载该产品入口。
- 容器内生产源码类型检查通过。临时配置继承原项目并排除测试文件，不改项目配置。原项目全量测试类型问题沿UI02记录保留。
- Impeccable静态检测8份本次UI文件返回 `[]`，`git diff --check -- apps/web` 通过。该检查不替代实际渲染。

日志位于 `.tmp/ui-repair-20261117/ui01-web-tests-final.log`、`ui01-web-types.log`、`ui01-web-design-detect.json`。初次测试仍沿旧领取选择器/一次消费预期失败，按已确认新产品合同同步为重复读取，原有效身份与权限断言保留。首次容器类型命令误用 `/workspace` 路径未执行，改为该镜像真实 `/app` 后通过。

## 剩余与下一步

主会话需对最终源码重建Web/API/worker并对齐运行版本，接真实隔离数据库和Keycloak完成单建、单重置、导入选人读取/下载、旧无值、拒绝/待核验、跨旧期限重复读取、撤权及两主题1100/1600桌面实页验证。浏览器截图保持密码隐藏，不记录真实密码。最终镜像ID、运行哈希和浏览器证据由主会话追加。

主动批量重置属于UI01第二步，本部分没有可用按钮或假操作。旧未挂载恢复组件和历史API类型保留在源码用于历史追溯，其业务入口已取消。原靶场业务页面与全局样式未修改，无真实云和公网操作。

## 2026-11-17 网络异常提示收尾

主会话复看发现共用密码区仍将普通 `Error.message` 直接显示，原生 `TypeError('Failed to fetch')` 会露出英文。修正 `passwordReadError()` 的最终回退，仅保留 `AdminApiError` 的业务提示，其他异常统一显示“密码读取失败，请检查网络后重试读取。”读取、复制前核验和下载前核验共用此处理，没有增加改密动作。

补充原生 `TypeError` 的初次读取与下载前读取失败测试，验证中文提示、同记录读取重试、没有文件生成或账号操作，并保留安全API业务错误文本。容器内密码组件套件10项通过，生产源码类型检查及本次文件diff检查通过。本次按主会话要求未重复全套147项。日志为 `.tmp/ui-repair-20261117/ui01-web-network-error-tests.log` 和 `ui01-web-network-error-types.log`。

最终 `account-password-record.tsx` SHA-256为 `4357ad5f1b7e89cd230b8101ea2fae51aed668fc36c5d9904f39544c1764ca34`，测试文件为 `16484a6f0c3295fb20bb90a562756915ef3463941ceb2ace13ef21bbefdfd88c`。运行镜像尚待主会话增量构建并验证。

## 2026-11-17 密码独立拒绝与资料失权区分

主会话真实核对发现，原密码区把所有403都交给整对象失权回调，导致“资料可读、本人并非原密码接收人”的学员详情也被清空。与后端统一精确 `PASSWORD_READ_FORBIDDEN` 合同，仅在操作者身份、目标当前班级/空间读取范围及稳定身份核验通过后，因独立密码查看功能或原接收人不符返回该403。

共享密码区对该403只清秘密并保留局部业务原因，不触发整对象失权回调。其它401/403/404继续通知调用方清旧对象。读取、复制前重查和下载前重查共用此判断。没有增加详情重查请求或额外权限状态，也没有按提示文案判断权限。

容器内密码组件、学员列表/详情及学员账号操作3套48项通过。新增断言覆盖有资料权但无密码权时详情和原获权动作保留、密码区显示原接收人拒绝及重试入口；下载后独立拒绝立即清密码且不生成文件；401/其它403/404仍触发失权回调。原撤权清底层资料保护继续通过。生产源码类型检查和本次diff检查通过，日志为 `.tmp/ui-repair-20261117/ui01-web-password-permission-tests.log`、`ui01-web-password-permission-types.log`。

当前 `account-password-record.tsx` SHA-256为 `b4853bb14035960d1e72a1656d9ea8c6a62c28afaa5adb0e2945b1692b3c0766`。后端精确错误、最终Web/API镜像和真实拒绝路径仍由主会话对齐验证。本次未改详情布局或其他生产组件。

## 2026-11-17 实页目视后的重复内容收尾

对照主会话真实页面截图 `docs/reviews/ui01-evidence/ui01-cel-create-success.png` 和 `ui01-cel-import-passwords.png`，仅修改三处重复内容。单建结果的技术操作编号改为默认折叠，completed不再显示刷新开通状态；未完成状态继续保留原刷新、重试和身份核验。密码区每人默认显示业务用户名、班名和设置时间，classCode继续保留在复制和下载内容。导入completed且action为create的行仅显示密码状态，去掉与“已创建”重复的成功原因；失败、unknown、skip和reuse有意义原因保持。

容器内密码区、教学管理、导入结果3套54项通过，涵盖成功态编号折叠、完成后无刷新按钮、未完成原刷新保留、classCode默认不铺满且复制仍包含，以及其它行原因保留。生产源码类型及本次diff检查通过，日志为 `.tmp/ui-repair-20261117/ui01-web-content-trim-tests.log` 和 `ui01-web-content-trim-types.log`。主会话按本次最终源码增量构建并重拍关键页面，既有真实创建流程不重复执行。

| 最终生产文件 | SHA-256 |
| --- | --- |
| `account-password-record.tsx` | `2d345256b6c2fd4aa6cab0332884450380e6ceaf4c3e72fce0120edf36d3d380` |
| `teaching-learner-create-dialog.tsx` | `6913f19d546a7172edbcb586db25beb056d759e2113d099f8fbe375d7b84db23` |
| `teaching-imports-screen.tsx` | `1d4ac8efb77dfda5f65d2a998697f976a747efa1a99532bb58b35268b82b9dee` |

本次没有新增组件、业务动作或权限策略，UI01生产源码已冻结，未提交或部署公网。

## 2026-11-17 同账号调班/改业务用户名后的密码区清理

配合后端按稳定userId读取当前班级/业务用户名的合同，仅扩大学员详情现有密码区React key，加入当前班级ID（兼容原classes当前关系）和业务username，保留原id/token/workspace/writable上下文。详情正常刷新带回新班级或新别名后，旧密码组件卸载，秘密和迟到请求沿原机制清理，新区保持关闭，明确再次查看才读取当前信息。没有增加请求、轮询或异步权限状态。

容器内教学管理和密码组件2套38项通过，新增同ID换班与同ID改别名两条组件断言。测试沿已有详情重核验触发刷新，确认旧请求中止、旧密码消失、未自动再读，重新打开后仍按同一userId读取并显示当前班名/用户名及同一保存密码。生产源码类型及本次diff检查通过，日志为 `.tmp/ui-repair-20261117/ui01-web-password-context-tests.log`、`ui01-web-password-context-types.log`。

本次唯一生产源码变更为 `teaching-learner-detail-dialog.tsx` 的既有key，最终SHA-256为 `2336f114754422c79c862179a2c50241eaa42fa3b16163e2ea799916ccfb0823`。其它已冻结UI01源码保持。运行镜像与后端合同由主会话统一增量构建核验。

## 2026-11-17 平台用户详情的学员读取调用方

主会话发现平台用户详情将全部账号交给global密码reader，导致普通class_managed学员的learner_create/learner_password保存记录在该正常入口被拒绝。仅修正 `platform-account-detail-dialog.tsx` 既有密码组件参数，按accountLifecycle将class_managed交给已有learner按稳定userId读取，并传目标账号固定workspace；staff继续使用account reader。本页打开、辨认字段和操作保持，没有跳转、二次搜索或按业务报错文案判路由。

前端没有扩大任何权限或原接收人范围。后端同步承接合法global reset来源识别，并保留高权限目标、当前范围、独立查看能力和原设置人核验。全局成功回执仍走原operation读取，直接呈现API返回的当前业务信息。

容器内平台账号管理与UI02辨认回归2套33项通过，新增实际PlatformAccountDetailDialog入口的学员/工作人员两条断言，分别确认learner reader携带目标固定空间、staff account reader保持，以及原位账号详情和业务用户名。生产源码类型和本次diff检查通过，日志为 `.tmp/ui-repair-20261117/ui01-web-platform-learner-reader-tests.log`、`ui01-web-platform-learner-reader-types.log`。

本次唯一生产源码文件 `platform-account-detail-dialog.tsx` SHA-256为 `75efbbd207c1bc564727d2f540944b0c9e695caa12584f897dd218db545110df`。其它UI01及UI02源码保持冻结，后端合同和运行镜像由主会话统一增量验证。

## 2026-11-17 D39 当前管理范围读取普通学员密码

D39来自用户明确选择，普通学员密码由当前绑定老师和平台管理员按当前管理范围读取，统一使用独立功能键 `teaching.learner.password.read`。预置老师和平台管理员由后端配置该键，自定义角色须显式授予。普通目标保护、当前班级/空间、身份有效性和最新成功记录持续由服务端核验，原设置人信息保留作审计。工作人员继续原权限和接收人边界，密码重置能力没有改变。

UI01普通学员操作采用后端 `allowedActions.viewPassword`，兼容原 `claimCredential`；导入采用 `viewPasswords`，兼容 `claimCredentials`，明确false优先兼容值。导入逐行可选择状态来自当前read权限与目标状态，不再按接收人限制，状态收敛为available、pending、unavailable、forbidden。移除普通学员接收人限制描述。独立功能缺失的 `PASSWORD_READ_FORBIDDEN` 保留局部业务原因，真正身份/对象范围失权清理、同ID上下文key和界面精简保留。

角色目录本来通过API catalog动态显示，`teaching.*` 自动归入教学管理，现有自定义角色初始值仅来自原permissions。该生产组件无需修改，新增组件断言确认新功能落在教学管理、原自定义角色未自动勾选，用户可显式选择。没有新增管理员global来源或其他老师来源的确认步骤。

容器内密码区、学员账号操作、导入结果、教学管理与角色详情5套91项通过。新增当前服务端允许时跨设置人来源直接读取、viewPassword显式拒绝优先compat alias、缺独立读取功能局部拒绝，以及角色目录未自动加权断言。原工作人员限制和真正撤权清区断言保留。生产源码类型与本次diff检查通过，日志为 `.tmp/ui-repair-20261117/ui01-web-d39-tests.log`、`ui01-web-d39-types.log`。本次未改UI03 classes/learnersScreen和UI06 personal/shell/profile文件，主会话统一处理其交叉说明与进度。

| 本次最终生产文件 | SHA-256 |
| --- | --- |
| `apps/web/lib/teaching-api.ts` | `5223b533c9ffbe4fe29321d9de25a48fafc107cfb8d74aca2ac0d14593fbe5e2` |
| `teaching-learner-create-dialog.tsx` | `b80561e0b0e602b39bcb8d6ec3e9497dcddd8c3958b166309cab98812ec97955` |
| `teaching-learner-account-dialog.tsx` | `e5092a0a12789bd4441718abb1e38482125cff8f97e49e3c6b7e503deee11441` |
| `teaching-imports-screen.tsx` | `4cec0a0b0e3b025d01ef4f387de7c20ae4702f0647ba72698deee71d68d36766` |

D39实际API/Keycloak权限、预置/自定义角色和两主题页面由主会话对齐镜像后验证。前端源码和记录已冻结，尚未提交或部署公网。
