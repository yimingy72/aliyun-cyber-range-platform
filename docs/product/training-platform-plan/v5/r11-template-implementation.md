# R1.1 学员导入模板实施记录

2026-11-16。任务R1.1的两列Excel模板已生成并完成文件结构、真实内容及两表视觉检查。上传预检接口、页面和R1.2持久执行分别由对应实施记录覆盖。当前工作未提交、未部署。

## 交付文件

唯一当前模板为[学员批量创建模板](../templates/学员批量创建模板.xlsx)，平台下载副本位于`apps/web/public/templates/learner-import-v1.xlsx`，两份字节一致。按电子表格技能保留的最终文件位于`outputs/r11-learner-import-template/学员批量创建模板.xlsx`。

- 文件大小为9616字节。
- SHA-256为`3c4d36da09bcc4444ed0b82ec94b1f82a629bb70005a17622658f3ef34fa760c`。
- 原六列文件的变更前快照保留于`.tmp/r11-20261116/before-changes.tar.gz`。

## 内容与使用流程

`学员导入`排在首位，第一行固定为`用户名`和`初始密码`，数据区空白。首行冻结，两列设置文本格式至第501行，支持500条数据。第2至26行为25个空白样式行，采用清晰列宽及交替行底色。超出样式行后可继续填入文本。

`填写说明`列出选班、填写、密码、凭据领取、班级期限、同名冲突、旧模板重下及最多500人等规则。中文用户名和带前导零用户名的说明、示例都在本表。示例用户名为“中文学员”和“001号学员”，示例密码留空。主表没有演示账号。

账号只要求用户名，中文允许，显示名默认同值。空密码为后续每人独立随机，自定义密码按原样及平台规则处理，不强制首次改密，账号期限继承班级。表内不增加姓名、学号、邮箱、角色、班级代码、空间或个人到期字段。

## 生成与检查

已完整读取电子表格技能及其创建流程、样式指南和API快速参考。通过`load_workspace_dependencies`定位捆绑Node和依赖，运行一次创建标记后，使用`@oai/artifact-tool`生成，未添加生产依赖。可重跑的构建脚本为`scripts/artifacts/r11-learner-import-template.mjs`，运行依赖软链接位于`.tmp/r11-template-runtime/node_modules`。

构建结束调用`workbook.recalculate()`、`inspect`和错误扫描，随后渲染、导出。已实际打开两张渲染图片查看表头、正文、中文、列宽、样例及空白数据区，文字清晰且没有截断。渲染支持文件如下。

- `outputs/r11-learner-import-template/learner-import.png`
- `outputs/r11-learner-import-template/instructions.png`
- `outputs/r11-learner-import-template/workbook-inspection.ndjson`
- `outputs/r11-learner-import-template/formula-error-scan.ndjson`

保存后通过ZIP和XML只读检查，核对工作表名称和顺序、主表仅两表头非空、1002个文本格式单元格、冻结首行、无公式、宏、外链及合并单元格，验证三份模板哈希一致。结果保留在`outputs/r11-learner-import-template/verification.json`。

另从实际模板复制生成临时解析夹具`.tmp/r11-template-runtime/fixtures/learner-import-real.xlsx`。夹具包含`001`、中文用户名、两个空密码和一个前后各两空格的自定义密码，仅用于测试。已交给API实施代理验证真实模板解析。

LibreOfficeDev 26.8.0.0.alpha0实际打开该夹具并导出CSV后，逐字段核对表头及三条数据，确认`001`、中文、空密码列和密码前后空格原样保留。记录位于`outputs/r11-learner-import-template/libreoffice-fixture-verification.json`。

## 证据边界与后续

Artifact渲染器对纯数字文本`001`的预览曾显示为`1`，当时检查导出XML的实际字符串仍为`001`。最终说明表示例采用“001号学员”，纯数字用户名由临时夹具及LibreOffice读回验证，最终两表渲染重新检查通过。额外PDF检查存在本地字体提取限制，以Artifact图片作为本次视觉记录。

本记录覆盖模板生成、Excel文件结构、实际内容与两表视觉检查。真实Excel桌面交互、500行上传及服务端预检等入口行为由R1.1联调验证补齐。R1.2的建号、随机密码生成、凭据领取和期限执行尚待后续实现，说明表描述已确认的目标业务流程。下一步使用交付模板及临时夹具接入真实解析预检，独立互审后随本批统一更新实际进度。
