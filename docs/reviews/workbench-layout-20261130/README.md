# 工作台与靶场布局实页验收

2026 年 11 月 30 日，平台管理员 `m02-admin` 使用原预览账号登录。可从[本机工作台](http://127.0.0.1:13521/admin/workbench)、[单实例](http://127.0.0.1:13521/admin/instances)、[编排实例](http://127.0.0.1:13521/admin/ranges)或[平台用户](http://127.0.0.1:13521/admin/workbench/accounts)复查。

当前本机预览运行 Web `4d3b6b077bbc`。工作台、靶场和平台用户的四组实页验收对应 `85bdc85bf6b3`。新版只调整教师管理、教学实例两个组件，完成了这三个页面的四组复测和工作台复查。两组证据均覆盖赛璐璐、数据密集及 1100 × 900、1920 × 1080。待用户确认视觉。当前预览的工作台原图（本机留档）<!-- teaching/cel-1920/workbench.png -->

## 接续点

14:09 批次的自定义角色删除已在原报告完成本机验收，包括强制删除时撤销该角色授权、保留账号及其他授权。[角色删除验收](../role-removal-20261130/README.md)

14:57 左右的布局批次可由文件继续追溯。15:27 构建的 Web 镜像 `b75582636d93` 留下了 15:32 的四张 1440px 赛璐璐截图。其中 `range.png` 实际拍摄于镜像中心。15:42 的源码清单又涉及首页样式以及用户、班级、教师列表。接续时 Docker 引擎停在启动阶段，三个预览端口均拒绝连接。引擎恢复后，沿用原网关、数据库、Keycloak、API、dry-run worker 和演示空间。原首页（本机留档）<!-- home.png --> · 原资源表（本机留档）<!-- resources.png --> · 原镜像中心（本机留档）<!-- range.png --> · 原平台用户（本机留档）<!-- accounts.png -->

用户补充了这轮原始提示词，恢复记录中也已收录。两个构建清单显示，15:42 的工作台样式摘要已经变化，平台用户、班级和教师三个列表也新增了源码差异。15:35 的本机清理日志记录了已移除的 **32 个项目历史镜像标签**。脚本逐个排除运行中和已停止容器引用的镜像，删除前再次核对标签对应的镜像 ID。历史清理日志（本机留档）<!-- image-cleanup.json -->

## 实测发现与修复

| 触发条件 | 实页表现 | 修复位置 |
| --- | --- | --- |
| 1100px，赛璐璐首页实例表 | 「查看详情」右侧的三点按钮超出操作列 12px。单独扩大按钮列后，创建时间和回收时间各差 2px | 首页三张表按按钮组及完整日期预留宽度，其余空间由业务字段分配。[首页列定义](../../../apps/web/components/admin/workbench-home-screen.tsx) |
| 1100px，单实例列表 | 批次名称容器超出单元格，赛璐璐 8px，数据密集 33px | 移除批次名称容器的固定最小宽度，折叠按钮报告展开状态，长名称可聚焦查看。[单实例列表](../../../apps/web/components/admin/single-instances-screen.tsx) |
| 1920px，平台用户 | 数据密集主题下，视图标签和筛选组之间有 987px 自动外边距。长用户名由内层按钮截断，聚焦时读不到全名 | 使用公共工具栏的左侧筛选位置。名称按钮和首页资源链接直接承载截断、焦点和提示。[平台用户](../../../apps/web/components/admin/platform-accounts-screen.tsx) · [公共表格文字](../../../apps/web/components/admin/shared/admin-data-table.tsx) |
| 首页实例第 2 页，选日后刷新 | 当下仍看到第 2 页，但返回地址只带日期，刷新后回到第 1 页 | 日程选日和教学详情返回共用工作台地址规则，保留有效页码及日期。[日程](../../../apps/web/components/admin/teacher-workbench-schedule.tsx) · [返回地址](../../../apps/web/lib/platform-management-navigation.ts) |
| 平台用户选择含中文、拉丁字母和数字的角色名 | 选择框宽 192px 时，赛璐璐主题下最宽的实际名称距离箭头只有 2.66px | 角色筛选定宽 200px，逐项量测选中后的文字和箭头位置。[用户筛选样式](../../../apps/web/components/admin/platform-accounts-screen.module.css) |

## 数据与运行环境

本机隔离库 `r12_runtime` 的 `m02-space-a` 有 8 个模拟单实例、4 个模拟编排实例、3 份拓扑和 4 个平台镜像。11 月 30 日至 12 月 7 日每天各有一项练习和一项考核。实例处于模拟运行状态。业务 API 和 worker 均使用 `dry-run` 执行器。[演示数据脚本](../../../scripts/dev/seed-workbench-preview.cjs)

## 四组实页原图

截图保留浏览器的实际视口。单实例宽屏截图用灰色遮盖账号与密码单元格。

| 实页 | 赛璐璐 1100 | 赛璐璐 1920 | 数据密集 1100 | 数据密集 1920 |
| --- | --- | --- | --- | --- |
| 工作台首页与日程 | 原图（本机留档）<!-- verified/cel-1100/home.png --> | 原图（本机留档）<!-- verified/cel-1920/home.png --> | 原图（本机留档）<!-- verified/data-dense-1100/home.png --> | 原图（本机留档）<!-- verified/data-dense-1920/home.png --> |
| 首页实例表及分页 | 原图（本机留档）<!-- verified/cel-1100/instances.png --> | 原图（本机留档）<!-- verified/cel-1920/instances.png --> | 原图（本机留档）<!-- verified/data-dense-1100/instances.png --> | 原图（本机留档）<!-- verified/data-dense-1920/instances.png --> |
| 首页拓扑与镜像表 | 原图（本机留档）<!-- verified/cel-1100/materials.png --> | 原图（本机留档）<!-- verified/cel-1920/materials.png --> | 原图（本机留档）<!-- verified/data-dense-1100/materials.png --> | 原图（本机留档）<!-- verified/data-dense-1920/materials.png --> |
| 靶场单实例 | 原图（本机留档）<!-- verified/cel-1100/single.png --> | 原图（本机留档）<!-- verified/cel-1920/single.png --> | 原图（本机留档）<!-- verified/data-dense-1100/single.png --> | 原图（本机留档）<!-- verified/data-dense-1920/single.png --> |
| 靶场编排实例 | 原图（本机留档）<!-- verified/cel-1100/ranges.png --> | 原图（本机留档）<!-- verified/cel-1920/ranges.png --> | 原图（本机留档）<!-- verified/data-dense-1100/ranges.png --> | 原图（本机留档）<!-- verified/data-dense-1920/ranges.png --> |
| 正式编排中心 | 原图（本机留档）<!-- verified/cel-1100/official-topologies.png --> | 原图（本机留档）<!-- verified/cel-1920/official-topologies.png --> | 原图（本机留档）<!-- verified/data-dense-1100/official-topologies.png --> | 原图（本机留档）<!-- verified/data-dense-1920/official-topologies.png --> |
| 正式镜像中心 | 原图（本机留档）<!-- verified/cel-1100/official-images.png --> | 原图（本机留档）<!-- verified/cel-1920/official-images.png --> | 原图（本机留档）<!-- verified/data-dense-1100/official-images.png --> | 原图（本机留档）<!-- verified/data-dense-1920/official-images.png --> |
| 平台用户组合筛选 | 原图（本机留档）<!-- verified/cel-1100/accounts-filtered.png --> | 原图（本机留档）<!-- verified/cel-1920/accounts-filtered.png --> | 原图（本机留档）<!-- verified/data-dense-1100/accounts-filtered.png --> | 原图（本机留档）<!-- verified/data-dense-1920/accounts-filtered.png --> |

## 工作台首页与日程

真实管理员在每组都看到当日两项安排、未来七天每天两项安排。按开始或截止时间排序改变当日顺序，选择 12 月 1 日后仅显示该日的两项安排。首页运行实例按 10 条和 2 条分页。第 2 页选日、进入任务详情再返回、刷新、进入正式单机列表再返回，均回到同一天和同样的两条记录。首页实例第 2 页（本机留档）<!-- verified/cel-1100/page2.png -->

首页只显示一次「实例管理」标题。实例、拓扑和镜像各用一层主题边框包住标题、入口和表格，与上方日程对齐。首页固定每页 10 条，有第二页时才显示翻页按钮，原先的「共 0 条」「每页 10 条」已移除。正式管理列表提供总数和每页条数选择。首页资源表（本机留档）<!-- verified/cel-1100/instances.png -->

## 首页资源表与正式素材列表

两主题 1100px、补测的 1600px 桌面均将拓扑和镜像上下排列，1920px 时两表并排。赛璐璐 1920px 的实例名称从原批次改动前的 987px 收至终版 409px。1100px 下赛璐璐的创建时间、回收时间和操作列各为 144px，数据密集分别为 160、160 和 144px。

从首页标题右侧进入正式列表后逐项核对名称。编排中心的 3 份拓扑按名称搜索得到 1 条，换为无匹配关键词得到 0 条，清除后恢复 3 条。镜像中心同样得到 4、1、0、4 条。两处均能打开行菜单并返回工作台。首页素材两表（本机留档）<!-- verified/data-dense-1920/materials.png -->

## 靶场实例页

视觉基准取自 线上服务器 当时部署的 `d9b24df3`。留存的单实例、编排实例、编排中心、镜像中心源码及两份主题 CSS 与该提交逐字节一致。赛璐璐沿用原页头插画与概览条，页头高度由 170px 收至 144px，插画高度由 160px 收至 132px，右侧插画预留宽度由 33% 收至 30%。1100px 和 1920px 的单实例与编排实例实页均量得 144px 页头。数据密集沿用紧凑文字页头。赛璐璐单实例（本机留档）<!-- verified/cel-1920/single.png --> · 数据密集单实例（本机留档）<!-- verified/data-dense-1920/single.png -->

单实例清单的 8 行和编排实例清单的 4 行均完成名称搜索、无匹配和清除。单实例批次可以展开成员，再收回原行。1100px 的横向滚动发生在列表内，滚到末列后通过浏览器命中测试确认末行按钮可达；分页位置变化为 0px。两主题均打开菜单检查了视口边缘、键盘关闭和焦点返回。单实例批次操作（本机留档）<!-- verified/cel-1100/single-menu.png --> · 编排实例行操作（本机留档）<!-- verified/data-dense-1100/ranges-menu.png -->

## 平台用户筛选

平台用户列表有 10 行。用户名、启用状态和老师角色一起筛选得到 1 行，输入无匹配词得到空态，清除条件后恢复 10 行。切到学员用户后可按用户名和状态筛选，返回平台用户后恢复角色选择器。另在 1100px 赛璐璐下逐页用稳定账号 ID 核对，27 页共 531 行，对应 531 个不同账号，其中两个同名账号分别在册。真实教师直达平台用户时看到访问权限提示。两主题分别实测了访问结果。

四种组合的用户搜索、状态和角色控件实际宽度均为 240、120、200px。在包含“所有角色”的 8 个实际选项中，按渲染字宽选出最长的「UI05 本人实例资料只读」。选中文字与箭头的最小间距为赛璐璐 10.66px、数据密集 38.19px。赛璐璐展开筛选（本机留档）<!-- verified/cel-1100/role-filter.png --> · 赛璐璐最长选项（本机留档）<!-- verified/cel-1100/role-selected-longest.png --> · 数据密集展开筛选（本机留档）<!-- verified/data-dense-1920/role-filter.png --> · 数据密集最长选项（本机留档）<!-- verified/data-dense-1920/role-selected-longest.png --> · 学员末页（本机留档）<!-- verified/data-dense-1100/learners-last-page.png -->

## 长标题与读取失败

原演示记录用于正常路径。边界用例在本机浏览器的读取响应中替换长标题、名称及简介，保留原对象和实际组件。截断的资源链接、账号按钮和实例名称均可聚焦查看完整文字，日程保留完整标题。另在浏览器延迟一次实例读取并注入 HTTP 503，实例表头始终保留，拓扑和镜像继续显示 3、4 行，点击原表重试后恢复 10 行。工作台长标题（本机留档）<!-- verified/data-dense-1920/long-instance.png --> · 长用户名（本机留档）<!-- verified/cel-1100/long-account.png --> · 长批次名（本机留档）<!-- verified/data-dense-1100/long-single.png --> · 长编排名（本机留档）<!-- verified/cel-1920/long-range.png --> · 局部读取异常（本机留档）<!-- verified/cel-1100/error.png -->

## 相邻管理列表

在 `85bdc85bf6b3` 上补查题库、班级、教师、角色和靶场账单。五个页面在两主题和两桌宽下共 20 组，页面及主内容的横向溢出、表头与数据列的对齐偏差均为 0px。392 次启用行操作均可鼠标命中。每组题库的 18 个删除按钮均因题目已被试卷引用而禁用，键盘聚焦可读原因。逐页量测（本机留档）<!-- adjacent/measurements.json -->

| 页面与实页数据 | 赛璐璐 1100 | 赛璐璐 1920 | 数据密集 1100 | 数据密集 1920 |
| --- | --- | --- | --- | --- |
| 题库，18 题。完整题名命中 1 题，无匹配为 0，清除后恢复 18 题 | 原图（本机留档）<!-- adjacent/cel-1100/questions.png --> | 原图（本机留档）<!-- adjacent/cel-1920/questions.png --> | 原图（本机留档）<!-- adjacent/data-dense-1100/questions.png --> | 原图（本机留档）<!-- adjacent/data-dense-1920/questions.png --> |
| 班级，14 个 | 原图（本机留档）<!-- adjacent/cel-1100/classes.png --> | 原图（本机留档）<!-- adjacent/cel-1920/classes.png --> | 原图（本机留档）<!-- adjacent/data-dense-1100/classes.png --> | 原图（本机留档）<!-- adjacent/data-dense-1920/classes.png --> |
| 教师，3 位，筛选位置修正前 | 原图（本机留档）<!-- adjacent/cel-1100/teachers.png --> | 原图（本机留档）<!-- adjacent/cel-1920/teachers.png --> | 原图（本机留档）<!-- adjacent/data-dense-1100/teachers.png --> | 原图（本机留档）<!-- adjacent/data-dense-1920/teachers.png --> |
| 角色，8 个 | 原图（本机留档）<!-- adjacent/cel-1100/roles.png --> | 原图（本机留档）<!-- adjacent/cel-1920/roles.png --> | 原图（本机留档）<!-- adjacent/data-dense-1100/roles.png --> | 原图（本机留档）<!-- adjacent/data-dense-1920/roles.png --> |
| 靶场账单，12 笔 | 原图（本机留档）<!-- adjacent/cel-1100/billing.png --> | 原图（本机留档）<!-- adjacent/cel-1920/billing.png --> | 原图（本机留档）<!-- adjacent/data-dense-1100/billing.png --> | 原图（本机留档）<!-- adjacent/data-dense-1920/billing.png --> |

赛璐璐 1920px 的题目名称列由本批改动前的 1019px 收至 491px。逐页核对截图时，发现教师管理的搜索框在表格左边线右侧约 1200px，与班级、学员页的筛选位置不一致。教学侧单实例、编排实例的搜索也远离「当前实例／历史实例」标签。

## 教学列表修正

Web `4d3b6b077bbc` 的教师搜索和状态筛选从工具栏左边开始，「新建教师」靠右，四组实测的两侧偏移均为 0px。3 位教师按启用、禁用分别筛出 2 位、1 位，清除后恢复 3 位。教学实例搜索紧邻视图标签，赛璐璐间距 10px，数据密集 8px。首次复测发现，赛璐璐搜索提示占 196px，可用空间只有 192px。沿用 240px 框宽并缩短五个字段间的分隔符后，两主题的提示文字分别占 168／192px 和 144／196px。教师目录修正前（本机留档）<!-- adjacent/cel-1920/teachers.png --> · 修正后（本机留档）<!-- teaching/cel-1920/teachers.png -->

| 页面与数据来源 | 赛璐璐 1100 | 赛璐璐 1920 | 数据密集 1100 | 数据密集 1920 |
| --- | --- | --- | --- | --- |
| 教师管理，隔离库实页 | 原图（本机留档）<!-- teaching/cel-1100/teachers.png --> | 原图（本机留档）<!-- teaching/cel-1920/teachers.png --> | 原图（本机留档）<!-- teaching/data-dense-1100/teachers.png --> | 原图（本机留档）<!-- teaching/data-dense-1920/teachers.png --> |
| 教学单实例，本机历史记录样例 | 原图（本机留档）<!-- teaching/cel-1100/single-fixture.png --> | 原图（本机留档）<!-- teaching/cel-1920/single-fixture.png --> | 原图（本机留档）<!-- teaching/data-dense-1100/single-fixture.png --> | 原图（本机留档）<!-- teaching/data-dense-1920/single-fixture.png --> |
| 教学编排实例，本机历史记录样例 | 原图（本机留档）<!-- teaching/cel-1100/range-fixture.png --> | 原图（本机留档）<!-- teaching/cel-1920/range-fixture.png --> | 原图（本机留档）<!-- teaching/data-dense-1100/range-fixture.png --> | 原图（本机留档）<!-- teaching/data-dense-1920/range-fixture.png --> |

教学单机、编排的当前与历史接口在共享演示库返回 HTTP 200 和 0 条记录。核对实库空态后，仅在浏览器替换历史列表的读取响应，分别展示一条名称长 164 字符的已销毁实例。两页的四组测试均能用键盘读全名、打开详情，关闭后焦点回到同一行。首页和正式靶场的 8 个单实例、4 个编排实例均来自隔离库。教学侧通过真实 API 读取非空历史清单待有相应记录时核验。教学编排实库空态（本机留档）<!-- teaching/cel-1100/range-empty.png --> · 单实例名称提示（本机留档）<!-- teaching/cel-1100/single-name.png --> · 编排名称提示（本机留档）<!-- teaching/data-dense-1100/range-name.png --> · 单实例详情（本机留档）<!-- teaching/data-dense-1920/single-detail.png -->

## 容器回归与验收边界

工作台与靶场版本 `85bdc85bf6b3` 中的 19 个差异文件与基于 `375ef60c3cd7` 的构建清单逐项核对 SHA-256。该镜像在 `--network none` 容器中运行 33 个 Vitest 文件，637 项全部通过，失败、跳过和 TODO 均为 0。用例包含原账号按钮的键盘焦点、选日后的页码、工作台权限、正式资源清单、工具栏、分页及相邻教学列表。浏览器四组正常路径均无页面异常、无业务写请求。结束时 12 个模拟实例的关联开通作业仍为 0。逐文件与逐用例结果（本机留档）<!-- web-regression.json --> · 镜像、源码摘要与实页量测（本机留档）<!-- measurements.json -->

当前 Web `4d3b6b077bbc` 构建清单的 20 个文件均与工作树及运行容器的 SHA-256 一致。相对 `85bdc85bf6b3`，差异仅在教师目录、教学实例两个文件。新镜像在 `--network none` 容器中运行教学实例、公共表格和公共工具栏 3 个 Vitest 文件，25/25 通过。浏览器 12/12 组通过，另从工作台读到首页当页实例 10 行、拓扑 3 行、镜像 4 行。实测期间记录到的页面异常、HTTP 错误及业务写请求均为 0。新版定向回归（本机留档）<!-- teaching/web-regression.json --> · 新版实页结果与源码校验（本机留档）<!-- teaching/measurements.json -->

本次结论覆盖本机预览、隔离数据和上述读取路径。视觉偏好待用户在预览中确认。真实云启停、销毁及公网部署不属于本轮验收。固定空间靶机管理员代管他人实例的写权限在既有计划中独立跟踪。[后续开发计划](../../product/training-platform-plan/v5/09-development-backlog-and-spec-readiness.md)

GPT‑6.1 Sol（high）执行了定向回归和按步骤实页复测。主会话修改正式代码并核对实页截图。工作台与靶场布局验收时，Impeccable 扫描 26 个相关 UI 文件，报告 0 项。「云靶场平台概览」依据当时回传的镜像、筛选量测和正式资源往返结果完成文字复核。
