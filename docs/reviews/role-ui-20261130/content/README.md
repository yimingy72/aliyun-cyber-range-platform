# 教师题库、出题与组卷

2026-11-30 · B01、B02、B03、B05。任课教师在题库识别内容，在试卷选题窗比较固定版本的题干，勾选后回到卷面调分。保留平台／我的、理论／实操、试卷命名小窗和卷面宽窗。实操题在题干下同排放标签、实操环境、题目附件，随后填写 Flag 和 WP。

| 实页 | 赛璐璐 · 1100 | 数据密集 · 1440 |
| --- | --- | --- |
| 我的题库 | 原布局（本机留档）<!-- before-cel-1100-library.png --> · 调整后（本机留档）<!-- after-cel-1100-library.png --> | 调整后（本机留档）<!-- after-data-dense-1440-library.png --> |
| 我的试卷 | 原布局（本机留档）<!-- before-cel-1100-papers.png --> · 调整后（本机留档）<!-- after-cel-1100-papers.png --> | 调整后（本机留档）<!-- after-data-dense-1440-papers.png --> |
| 理论题、实操题 | 理论（本机留档）<!-- after-cel-1100-theory.png --> · 实操及参考材料（本机留档）<!-- after-cel-1100-practical.png --> | 理论（本机留档）<!-- after-data-dense-1440-theory.png --> · 实操及参考材料（本机留档）<!-- after-data-dense-1440-practical.png --> |
| 候选题与题干 | 勾选（本机留档）<!-- after-cel-1100-picker.png --> · 展开题干（本机留档）<!-- after-cel-1100-expanded.png --> | 勾选（本机留档）<!-- after-data-dense-1440-picker.png --> · 展开题干（本机留档）<!-- after-data-dense-1440-expanded.png --> |
| 短卷与长卷 | 两题卷面（本机留档）<!-- after-cel-1100-paper.png --> · 18 题滚动到底（本机留档）<!-- after-cel-1100-long-paper.png --> | 两题卷面（本机留档）<!-- after-data-dense-1440-paper.png --> · 18 题滚动到底（本机留档）<!-- after-data-dense-1440-long-paper.png --> |

四组实测覆盖两主题 × 1100、1440。赛璐璐 1100 的题名列从 171px 增至 223px，操作列从 188px 减至 168px。键盘可展开候选题干、勾选和取消，退出选题回到“添加题目”。换到无结果的搜索后，已选数量保留；已入卷题目显示不可取消的勾选。空卷弹窗高 332px／254px（赛璐璐／数据密集）。18 题长卷在 820px 高窗口内滚动 424px／64px，表头固定，页脚分别止于 785px／787px，列内三个操作均完整。四组测量（本机留档）<!-- measurements.json -->

浏览器用本机 13521 的教师身份与 API、独立生产模式 Web 镜像 `7fa1e79b2352`。目录、选题详情及 18 道候选来自该教师的实际数据。长题名、长标签和 HTTP 503 通过浏览器拦截模拟，撤除拦截后在原标题下重试并读到真实列表。WP 检查使用临时 Markdown，核对长预览的滚动和错误文件保留上次选择，截图遮去 Flag 输入内容。所有新卷与新题均止于编辑草稿。定向容器回归使用当前工作树的理论流程、出题及 WP 三个测试文件，67/67 通过，包括固定版本取题、跨页勾选、只读目录与返回保护。另一次只带本分项实现、混入同批学习测试的组合出现 2 个学习端失败，合入同批学习组件再跑后通过。

实现位于 `apps/web/components/admin/theory` 下的 `content-library.tsx`、`content-catalog.module.css`、`question-editor.tsx`、`question-wp.tsx`、`paper-editor.tsx`、`paper-editor.module.css`、`paper-question-picker.tsx`，定向断言在 `theory-workflow.test.tsx`。本分项源码未提交，13521 的整批切换和共用分页样式由集成验收记录跟踪。

## 试卷清单分值复核

2026-11-30 · B01。13521 的真实试卷中，数据密集主题显示“3题/100分”需要 60px，原分类列只有 57px 内容宽。调整后，该列在 1440 桌宽有 100px 内容宽；1100 桌宽下，赛璐璐与数据密集的卷名列仍分别有 200px、192px。各主题与桌宽均核对真实记录，并用浏览器替换一行统计，确认“12题/125.5分”“18题/3350.75分”与总分“3476.25”在单行完整显示，无整页横向溢出。目录定向测试 9/9 通过。候选生产镜像 `3d60af2003cc`，本分项未切换 13521。原页测量（本机留档）<!-- score-before.json --> · 修正后的四组测量（本机留档）<!-- score-after.json --> · 1100 赛璐璐小数（本机留档）<!-- score-cel-1100-decimal.png --> · 1440 数据密集小数（本机留档）<!-- score-data-dense-1440-decimal.png -->

最终 13521 的题库、试卷目录、选题和两题卷面已用真实教师账号复核。选题同页共 18 条，仅显示条数和每页选择，回卷时焦点回到添加题目。两版图可在对照页（本机留档）<!-- ../index.html -->切换。选题窗（本机留档）<!-- preview-cel-1100-picker.png --> · 两题卷面（本机留档）<!-- preview-data-dense-1440-paper.png --> · 完整显示的试卷分值（本机留档）<!-- preview-data-dense-1440-papers.png -->
