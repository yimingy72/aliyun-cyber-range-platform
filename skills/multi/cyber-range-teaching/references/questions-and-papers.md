# 教学题库与试卷（2 工具）

本页说明教学题库与试卷的只读查询契约，以及实操题 Flag/环境绑定与组卷的平台 Web 边界。

## 工具清单

| 工具 | 作用 | 风险/确认 | 关键参数与边界 |
|---|---|---|---|
| `teaching_question_list` | 查询当前可见的理论题与实操题列表 | read / low | `type`: `single_choice` / `multiple_choice` / `true_false` / `practical`；`visibility`: `all` / `mine` / `public`；支持 `search` 与分页 |
| `teaching_paper_list` | 查询当前可见的教学试卷列表、版本与发布状态 | read / low | `visibility`: `all` / `mine` / `public`；支持 `search` 与分页 |

## 实操题与组卷边界

- **只读盘点**：支持按 `type=practical` 快速盘点实操题清单，或按 `visibility=mine` / `public` 区分本人维护与平台共享题库/试卷。
- **Web 控制台写操作边界**：创建/编辑题目、配置实操题静态/动态 Flag、绑定靶场拓扑模板或单机镜像环境、编写解析/Writeup（WP）、组卷与发布新版本试卷，均在平台 Web 教学控制台操作。
- 若实操题需要底层拓扑模板或镜像资产支撑，可先分别通过 [`cyber-range-topology`](../../cyber-range-topology/SKILL.md)（`range_template_list`）与 [`cyber-range-cloud`](../../cyber-range-cloud/SKILL.md)（`platform_image_list`）核查可用资源，再在 Web 端完成题目绑定。
