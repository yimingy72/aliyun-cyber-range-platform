# R0.3 班级与学员 API 适配

日期为2026-11-15。实施目录为`unified-workbench-p0-p2`工作树，源码未提交、未部署公网。开工快照为`.tmp/r03-20261115`。本条记录覆盖R0.3后端前置能力，容器及真实隔离数据库验证由本批统一执行。

## 使用流程和实现

教师在固定业务空间内创建班级，自动成为任课老师，可选同空间且具有有效教学权限的工作人员协作。管理员创建必须明确选择至少一位有效负责老师。创建短表单通过`operationId`重试原请求，审计回执与建班在同一既有授权锁事务内持久化，同一请求返回原班级，改名、换期限、换老师、换空间或换操作者复用原ID均被拒绝。重试重新检查当前权限，班级已删除或操作者失权时不会另建。

- `GET /admin/teaching/classes/teachers/candidates?search=...`提供建班前候选，返回`{items,truncated}`，与既有班级候选同一有效权限判断。候选读取可用于只读空间内的教师筛选，实际建班仍须可写空间。候选查询不授予额外范围。
- `POST /admin/teaching/classes`保留`name/expiresAt`，增加可选`operationId/teacherIds`。教师自动加入本人，管理员不隐式绑定本人。`TeachingClassService.create`保留原位置参数，新增最后一个可选对象。
- `GET /admin/teaching/classes?page=1&pageSize=25`返回`{items,total,page,pageSize}`，支持名称/代码`search`，状态`active/expired/pending/takeover`，管理员附加`teacherId/scope=all`。分页落在数据库，待接管判断继续检查老师真实有效能力。未传分页参数时保留旧数组合同。
- `GET /admin/teaching/classes/:id?includeLearners=0`省略完整成员载荷，稳定班级详情使用独立分页成员接口。旧请求继续保留原成员字段。
- `GET /admin/teaching/learners?page=1&pageSize=25`支持`classId/status/search/scope`，返回分页对象。SQL先锚定当前入班记录，无当前记录时才采用最新历史记录，再过滤、计数和分页，避免历史班级老师在调班后继续看到学员。数据读取使用同一可重复读快照。旧无分页请求保留数组合同。
- `GET /admin/teaching/learner-operations`新增`userId/pageSize`，保持原分页对象及`no-store`，学员详情可只查询获权目标回执。原逐操作鉴权、凭据单次领取、原操作核验及专用身份后台凭据合同继续复用。

创建学员只须填写用户名。省略`displayName`时服务端采用去除首尾空格后的同值，显式旧显示名继续保留。旧学号和邮箱数据及兼容API字段保留，新的用户目标表单移除。共享`normalizeLearnerUsername`接受Unicode Han与既有字母、数字和`._@-`，继续统一NFKC、去除首尾空格和小写，同班规范化查重、跨班同名和技术用户名生成不变。flag匹配没有调用这套规范化。

班级期限缩短继续要求版本、影响token及明确确认，未整合的任务和实例数量改为`null`，`taskIntegration`继续为`not_implemented`。详情展示真实有效老师、当前学员状态与身份同步回执，原最后有效老师交接、自解绑确认、固定空间、调班稳定ID与密码合同继续复用。

## 数据与权限

新增迁移为`packages/database/prisma/migrations/20261115010000_learner_chinese_username/migration.sql`。原数据库CHECK只接受ASCII，若只修改HTTP校验会在外部建号后无法写入入班记录，因此本迁移为中文建号的必要前置。迁移仅替换`ClassEnrollment_current_alias_required`中的字符范围，沿用规范化等式和豁免条件，不更新ID、subject、alias、归属或历史数据，不移除同班唯一、单当前班、关闭记录不可重开与空间约束。PostgreSQL不支持Unicode Script属性，SQL使用与当前Node22运行时Han属性一致的明确码点范围。未来升级运行时Unicode字符集时须同步审阅数据库范围。

新增中文别名后无法直接退回旧ASCII约束，否则旧约束验证会失败。回退应用前须保留本迁移和身份记录，不能删除、改名或重建已有中文账号来迁就回退。此迁移显式使用BEGIN/COMMIT包裹DROP/ADD约束，验证失败时保留原约束，不涉及真实Keycloak身份重建。

没有引入新角色、权限、密码库或身份表。R0.4的教师启停、重置与实际删除账号仍按后续任务实施。

## 验证记录

新增M03 HTTP回归覆盖分页与真实范围、建班前候选、管理员明确负责人、并发幂等建班和冲突、中文单字段建号/默认显示名/同班查重/跨班同名、按目标回执、当前关系优先于较新历史以及调班后失权。共享身份规范化测试新增中文、全角兼容和扩展汉字输入，非法字符断言保留。期限影响断言验证未实现数量为null。

本批统一API最终镜像`unified-workbench-p0-p2-api:r03-20261115`构建通过。隔离数据库测试最终5套91项通过，覆盖`m03-class-management-http.e2e-spec.ts`、`m03-class-management-postgres.e2e-spec.ts`、`teaching-workspace-postgres.e2e-spec.ts`、`learner-identity-postgres.e2e-spec.ts`与`learner-identity.spec.ts`。日志为`.tmp/r03-20261115/api-build-final.log`和`api-tests-final.log`。本分工核对最终镜像内教学服务、HTTP测试与迁移文件的SHA256均与当前工作树一致，包含最后只读候选及查询形状保护，测试重复轮次不累加。

目录行为使用测试目录替身，数据库为真实隔离PostgreSQL。真实Keycloak、浏览器两主题及完整业务验收由主流程继续，以上不视为真实云或公网验证。源码仍未提交、未部署公网。后续界面与登录链证据写入批次验证记录，R0.4账号维护和后续教学任务尚未交付。


## 本批最终收尾

2026-11-15已完成API93项（基础91＋审核定向2）、Web129项、MCP23项定向验证，真实隔离Keycloak/浏览器21项，双主题28张正常及8张状态截图。最终源码、镜像、测试挂载来源和遗留边界以本批报告（本机留档）<!-- ../../../reviews/2026-11-15-r03-validation.md -->及机器记录为准；上述过程中待验证描述保留为历史过程。跨会话文本审核已完成，意见与证据映射见discussion-r03-20261115.md。未提交、未公网部署。
