# R1.1 单班导入页面实施记录

2026-11-16。源码已落盘，未提交、未部署公网。按根代理分工只记录页面与调用方，总进度由根代理同步。

## 交付流程

学员列表页和班级成员列表的页头提供“导入学员”。班级入口传固定classId，学员列表入口进入后选择具有当前创建及班级管理权限的有效班。返回地址经teachingReturnPath白名单处理，保留学员列表筛选和页码，或原班级成员tab与learnerPage。返回班级使用“返回班级”，学员列表使用“返回列表”。

独立页面`/admin/teaching/imports/new`复用正式页头、按钮、Select、文件Input、通知、表格、分页和离开保护。目标班与到期、模板下载、文件选择、预检、摘要和结果表保持紧凑布局。五列为行号、用户名、密码来源、处理结果、问题。预检加载、空数据、读取失败、API失败与权限错误保留表头。成功回执使用右下角通知。

`previewSingleClassImport`严格发送`POST /admin/teaching/classes/:classId/imports/preview`，仅含filename/contentBase64，固定原提交空间header并传AbortSignal。结果采用R1.1规格类型，最多500行上传结果按25行本地分页。普通学员列表仍使用原服务端分页。

原学员列表的同步导入details、确认创建和凭据显示调用已移除。旧API函数保留供R1.2统一退役及历史兼容。当前页面明确“预检尚未创建账号”，没有确认创建动作。

## 清理与失败恢复

页面实例按当前scope来源、核验profile.id、role、permissions、只读变化和响应式classId隔离。班级对象变化同样销毁文件与预检状态。换班、换文件、身份、权限、空间和只读变化时，中止原FileReader/预检请求并忽略迟到onload、成功与错误。文件及base64只在当前页面内存，未写日志、缓存或localStorage。

预检401/403/404/409清空文件、结果与原生文件输入，禁用继续预检，并提供重新核验班级。文件或策略错误保留在表格内容区域，用户可修改文件后重试。选择文件后离开沿用现有未保存保护。

新路由注册为学员子页alias，不新增菜单。导航能力检查同时要求module.teaching.access、teaching.class.read、teaching.class.manage及iam.user.create_learner，并继续要求同一真实授权范围，禁止拼接两个班级的权限。该页在工作台壳中高亮学员。

## 源码位置

- `apps/web/components/admin/teaching-import-screen.tsx`
- `apps/web/app/admin/teaching/imports/new/page.tsx`
- `apps/web/components/admin/teaching-learners-screen.tsx`
- `apps/web/lib/teaching-api.ts`
- `apps/web/lib/admin-modules.ts`
- `apps/web/components/admin/admin-workspace-shell.tsx`

## 验证记录

用`unified-workbench-p0-p2-web:r05-20261115`容器只读挂载当前Web components/lib/app，验证当前源码。最终受影响镜像构建与真实浏览器两主题验收由根代理统一执行。

- 当前源码的生产TypeScript定向检查通过。临时tsconfig仅在容器内排除现有`*.test.ts/tsx`，没有修改项目配置。直接全量tsc仍存在既有测试类型错误，未将其记为通过。
- 首轮迁移测试暴露4处旧筛选label适配错误与测试环境未提供scrollTo，已恢复学员筛选label并补齐浏览器方法stub。后续新增返回参数测试改为比较合法URL参数，以适配既有白名单参数排序。
- 最终定向5套108项通过，结果记录于`.tmp/r11-20261116/ui-tests.log`，包含teaching-workspace、teaching-learners-screen、teaching-api、admin-modules和工作台壳。恢复学员列表原有mounted保护后单独重跑15项通过，结果见`.tmp/r11-20261116/ui-learner-final.log`，与108项重叠不累加。
- Impeccable机械检测页面和学员列表输出空结果。视觉验收尚待最终镜像实际浏览器验证。

## 旧测试风险映射

原FileReader逆序、切空间中止、回到原空间忽略旧回调、迟到预检成功/失败、文件与结果清除断言已迁到独立页面。新增核验身份、permissions、role及只读变化，换文件中止预检，固定路由与换班清理、服务端撤权错误恢复、两个主题五列及分页。

原同步confirm和临时凭据显示测试随旧UI移除，替换为新页面与入口不调用legacy confirm、无确认按钮、无临时凭据、切换后无旧结果及成功通知的断言。既有单人账号操作与凭据测试保留，持久导入确认/关页恢复/凭据交付由R1.2验证。

## 下一步

等待根代理最终镜像和两主题实际页面验证，再交逐部分审核。R1.2后续接真实确认与持久批次，N05跨班范围保持未决。

## 2026-11-16 页面互审小修

文件选择改为正式Button中文“选择文件”，隐藏原生文件控件并展示当前文件名，过长名称截断且保留title。空密码来源改为“待随机生成”。说明行明确500名/1 MiB上限，以及预检不创建账号、不预留用户名、创建时仍复核。

保留明确释放FileReader ref的清理，clear/unmount先置空ref再abort，onload/onerror仅清自身ref。审阅方已撤回原“DONE后abort无法清result”判断，本项不记为已确认泄漏缺陷，也未新增该专项测试。

文件名及待生成文案断言已加入现有两主题用例，原FileReader逆序和迟到请求保护保留。修改后容器2套52项通过，最终代码复验记录于`.tmp/r11-20261116/ui-file-control-tests.log`。最终浏览器复验由根代理统一完成。

## 2026-11-16 1100宽度冲突结果列返修

根代理实际赛璐璐冲突截图发现问题列横向裁切。五列最小总宽由53rem收敛到45rem，用户名固定10rem、问题最小14rem，问题单元格及正文使用正常折行并允许长连续内容换行。处理结果展示列标识从action改result，避免误用共享操作列的靠右固定和数据密集主题最小10.5rem规则，API行action字段及语义保持原合同。

行号仍由共享列定义统一表头及正文右对齐。未修改共享表格或全局主题CSS。原workspace用例定向复验日志为`.tmp/r11-20261116/ui-column-fit-tests.log`，1100宽度两主题实际DOM与截图由根代理最终镜像复验。

## 2026-11-16 同名班选择返修

导入目标候选沿现有单人创建的“班级名（班级代码）”业务表达，仅在当前有权且有效候选中存在重名时附代码，唯一名称保持原样。选择值和预检请求继续使用稳定classId，未显示内部ID或空间资料。

新增两个同名、不同班级代码候选的选择用例，验证选择第二班后预检请求准确指向第二班ID。容器定向38项通过，日志为`.tmp/r11-20261116/ui-duplicate-class-tests.log`。本项源码已冻结，最终两主题实际页面验证由根代理统一完成。
