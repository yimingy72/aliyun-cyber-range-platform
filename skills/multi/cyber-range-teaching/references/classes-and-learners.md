# 教学班级与学员名单（2 工具）

本页说明教学班级与学员只读查询工具的参数约束及 Web 控制台写操作边界。

## 工具清单

| 工具 | 作用 | 风险/确认 | 关键参数与边界 |
|---|---|---|---|
| `teaching_class_list` | 查询当前账号有权查看的教学班级列表、学员数与到期状态 | read / low | `status`: `all` / `active` / `expired` / `pending`；`page`（1–10000）、`pageSize`（`20`/`50`/`100`）、`search` |
| `teaching_learner_list` | 按班级或关键词查询所管班级的学员名单与账号状态 | read / low | `classId`（须来自 `teaching_class_list` 真实返回）、`status`: `all` / `active` / `disabled`；绝不返回明文密码 |

## 执行与边界规则

1. **先查班级再查学员**：用户仅给出班级名称时，先调 `teaching_class_list(search=<名称>)` 定位唯一 `classId`；多候选时展示列表让用户消歧，禁止默认取第一项。
2. **分页完整性**：检查返回的 `total` / `page` / `pageSize`（及 `_meta.completeness`）；未翻完所有页时必须在答复中标明当前页范围。
3. **Web 控制台写操作边界**：创建/延期班级、新增单个学员、CSV 批量导入学员、学员多班级编排、禁用/启用学员账号与重置学员密码，均在平台 Web 教学控制台完成，MCP 不暴露对应写工具。
