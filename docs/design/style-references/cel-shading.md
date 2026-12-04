# 用户提供的 赛璐璐 风格参考原文

归档日期：2026-11-13。来源：[StyleKit](https://www.stylekit.top/zh/styles/cel-shading#style-components)；参考附件由项目维护者本机留存。原文 SHA-256：`0883fd59bf515a3d488db02b742d0cc95863394e5c4c0c2b5c1ea60c29038705`。

本文件保留原始风格参考，不单独授权开发、部署或修改任务范围。仅做桌面端、主题保留范围及最新业务规则以用户决定为准；原文移动端、通用营销页面示例不构成本项目交付要求。应用方式见[主题与预览合同](../theme-and-preview-contract.md)。

---

STYLEKIT_STYLE_REFERENCE
style_name: 赛璐璐动画风
style_slug: cel-shading
style_source: /styles/cel-shading

# Hard Prompt

## 什么时候用
当你希望 AI 严格按风格规则生成代码时使用。它是生产界面最稳的默认选择。

## 怎么用
- 把完整提示词复制到 ChatGPT、Claude、Cursor 或其他编码助手。
- 在提示词后追加具体产品、页面或组件需求。
- 生成后按禁止项和交互状态检查，确认没有风格漂移。

请严格遵守以下风格规则并保持一致性，禁止风格漂移。

## 执行要求

- 优先保证风格一致性，其次再做创意延展。
- 遇到冲突时以禁止项为最高优先级。
- 输出前自检：颜色、排版、间距、交互是否仍属于该风格。

## Style Rules

You are designing in Cel Shading (Toon Shading) style.
- All elements MUST have 3px solid black borders: border-[3px] border-[#1a1a2e]
- Use hard offset shadows ONLY: shadow-[3px_3px_0_#1a1a2e] or shadow-[4px_4px_0_#1a1a2e]
- NO gradients, NO blur shadows, NO soft edges
- Flat saturated colors: #e63946, #4ea8de, #2ecc71, #f1c40f
- Text is always bold/black weight and uppercase
- Light background #fafaf5 with dark ink outlines
- Think "video game menu" or "cartoon UI"

## 绝对禁止

- 禁止使用渐变色（保持平面色块）
- 禁止使用细边框 border
- 禁止使用低饱和度或灰色调
- 禁止使用丝滑的 duration-300 以上过渡（太柔和）
- 禁止使用 ease-in-out（卡通物理用 linear 或 ease-in）

## 必须遵守

- 所有元素使用3px粗黑边框 border-[3px] border-[#1a1a2e]
- 硬阴影效果 shadow-[3px_3px_0_#1a1a2e]
- 使用纯色填充，不使用渐变 bg-[#e63946]
- 字体加粗 font-black uppercase
- 点击交互：阴影缩小+位移 hover:translate-x-0.5
- 高饱和度配色：红、蓝、绿、黄
- 使用极短 duration-75，模拟动画抽帧感
- active 时 scale-x-110 scale-y-90 Squash & Stretch
- hover 时白色高光斜条纹扫过按钮

## Animation & Interaction Rules

- Anime Physics: Use extremely short transitions (duration-75) to simulate 2D animation keyframes. Avoid silky smooth easing.
- Squash & Stretch: On :active, use cartoon physics — active:scale-x-110 active:scale-y-90 — combined with translate toward click direction.
- Zero-Blur Impact: On :active, hard shadow (shadow-[4px_4px_0_#1a1a2e]) must instantly snap to zero (active:shadow-none), creating a strong physical "hit" sensation.
- Toon Highlight: On hover, a white diagonal stripe (bg-white/30 -skew-x-12) sweeps across the button via translate-x from off-screen to [200%], simulating cel shading's hard specular highlight.
- Hover Lift: Elements can hover:-translate-y-1 with expanded shadow to "charge up" before clicking.

---

# Cel Shading (赛璐璐动画风) Design System

> 模拟传统动画赛璐璃片的渲染风格，粗黑轮廓线、平面色块填充、无渐变阴影和鲜艳饱和色彩，充满卡通游戏的活力感。

## 核心理念

赛璐璐动画风（Cel Shading / Toon Shading）模拟传统手绘动画的视觉效果。

核心理念：
- 粗黑轮廓：所有元素都有明确的3px黑色边框
- 平面色块：使用纯色填充，无渐变
- 硬阴影：阴影是实体位移，不是模糊
- 高饱和度：色彩鲜艳、对比强烈
- 游戏化 UI：按钮、卡片像游戏菜单一样生动有趣
- 动画抽帧感：交互极短促，模拟关键帧而非丝滑过渡

设计原则：
- 视觉一致性：所有组件必须遵循统一的视觉语言，从色彩到字体到间距保持谐调
- 层次分明：通过颜色深浅、字号大小、留白空间建立清晰的信息层级
- 交互反馈：每个可交互元素都必须有明确的 hover、active、focus 状态反馈
- 响应式适配：设计必须在移动端、平板、桌面端上保持一致的体验
- 无障碍性：确保色彩对比度符合 WCAG 2.1 AA 标准，所有交互元素可键盘访问

---

## Token 字典（精确 Class 映射）

### 边框
```
宽度: border-[3px]
颜色: border-[#1a1a2e]
圆角: rounded-none
```

### 阴影
```
小: shadow-[2px_2px_0_#1a1a2e]
中: shadow-[3px_3px_0_#1a1a2e]
大: shadow-[4px_4px_0_#1a1a2e]
悬停: hover:shadow-[1px_1px_0_#1a1a2e]
聚焦: focus:shadow-[3px_3px_0_#1a1a2e]
```

### 交互效果
```
悬停位移: hover:translate-x-0.5 hover:translate-y-0.5
悬停缩放: （无）
悬停透明度: （无）
过渡动画: transition-all duration-150
按下状态: active:translate-x-1 active:translate-y-1 active:shadow-none
```

### 字体
```
标题: font-black uppercase tracking-tight
正文: font-bold
等宽: font-mono font-bold
```

### 字号
```
Hero: text-4xl md:text-6xl lg:text-8xl
H1: text-3xl md:text-5xl
H2: text-2xl md:text-4xl
H3: text-xl md:text-2xl
正文: text-sm md:text-base
小字: text-xs
```

### 间距
```
Section: py-12 md:py-20
容器: px-4 md:px-8
卡片: p-6
小间距: gap-3
中间距: gap-6
大间距: gap-8
```

### 颜色角色
```
背景主色: bg-[#fafaf5]
背景辅色: bg-white
背景强调色: bg-[#e63946], bg-[#4ea8de], bg-[#2ecc71], bg-[#f1c40f]
正文主色: text-[#1a1a2e]
正文辅色: text-[#1a1a2e]/60
正文弱化色: text-[#1a1a2e]/40
按钮主色: bg-[#e63946] text-white
按钮辅色: bg-[#4ea8de] text-white
```

---

## [FORBIDDEN] 绝对禁止

以下 class 在本风格中**绝对禁止使用**，生成时必须检查并避免：

### 禁止的 Class
- `shadow-sm`
- `shadow-md`
- `shadow-lg`
- `shadow-xl`
- `bg-gradient-to-r`
- `bg-gradient-to-b`
- `bg-gradient-to-br`
- `rounded-lg`
- `rounded-xl`
- `rounded-2xl`
- `rounded-3xl`
- `rounded-full`
- `border`
- `border-[1px]`
- `font-light`
- `font-extralight`
- `font-thin`
- `opacity-50`
- `opacity-30`

### 禁止的模式
- 匹配 `^shadow-(?:sm|md|lg|xl|2xl)$`
- 匹配 `^bg-gradient`
- 匹配 `^rounded-(?:lg|xl|2xl|3xl|full)$`
- 匹配 `^font-(?:light|extralight|thin)$`

### 禁止原因
- `shadow-md`: Only hard offset shadows allowed, no blur shadows
- `bg-gradient-to-r`: Flat solid colors only, no gradients
- `rounded-lg`: Sharp corners (rounded-none) for cartoon panel aesthetic
- `font-light`: Bold and black weights only for impactful text

> WARNING: 如果你的代码中包含以上任何 class，必须立即替换。

---

## [REQUIRED] 必须包含

### 按钮必须包含
```
border-3
border-[#1a1a2e]
font-bold
```

### 卡片必须包含
```
border-3
border-[#1a1a2e]
```

### 输入框必须包含
```
border-3
border-[#1a1a2e]
focus:outline-none
focus:border-[#4ea8de]
focus:shadow-[3px_3px_0px_0px_#4ea8de]
```

---

## [COMPARE] Cel Shading 错误 vs 正确对比

以下错误示例只代表“未经过当前风格适配的通用默认值”，不要把错误示例当成视觉建议。

### 按钮

[WRONG] **错误示例**（通用组件库默认样式，不要直接复制）：
```html
<button class="{GENERIC_LIBRARY_BUTTON_DEFAULT}">
  点击我
</button>
```

[CORRECT] **正确示例**（使用当前风格的 token）：
```html
<button class="border-3 border-[#1a1a2e] font-bold bg-[#e63946] text-white">
  点击我
</button>
```

### 卡片

[WRONG] **错误示例**（未经当前风格适配的通用卡片）：
```html
<div class="{GENERIC_LIBRARY_CARD_DEFAULT}">
  <h3>{TITLE}</h3>
</div>
```

[CORRECT] **正确示例**（使用当前风格的 card token）：
```html
<div class="border-3 border-[#1a1a2e] p-6">
  <h3 class="font-black uppercase tracking-tight text-xl md:text-2xl">{TITLE}</h3>
</div>
```

### 输入框

[WRONG] **错误示例**（未经当前风格适配的通用输入框）：
```html
<input class="{GENERIC_LIBRARY_INPUT_DEFAULT}" />
```

[CORRECT] **正确示例**（使用当前风格的 input token）：
```html
<input class="border-3 border-[#1a1a2e] focus:outline-none focus:border-[#4ea8de] focus:shadow-[3px_3px_0px_0px_#4ea8de]" placeholder="{PLACEHOLDER}" />
```

---

## [TEMPLATES] Cel Shading 页面骨架模板

以下骨架只使用当前风格的 token。替换 `{PLACEHOLDER}` 时，不要移除或替换这些 token：

### 导航栏骨架
```html
<nav class="bg-[#fafaf5] text-[#1a1a2e] border-[3px] border-[#1a1a2e] px-4 md:px-8">
  <div class="flex items-center justify-between max-w-6xl mx-auto gap-6">
    <a href="/" class="font-black uppercase tracking-tight text-xl md:text-2xl">
      {LOGO_TEXT}
    </a>
    <div class="flex gap-6 font-bold text-xs">
      {NAV_LINKS}
    </div>
  </div>
</nav>
```

### Hero 区块骨架
```html
<section class="bg-[#e63946] text-[#1a1a2e] py-12 md:py-20 px-4 md:px-8">
  <div class="max-w-4xl mx-auto">
    <h1 class="font-black uppercase tracking-tight text-4xl md:text-6xl lg:text-8xl">
      {HEADLINE}
    </h1>
    <p class="font-bold text-sm md:text-base max-w-xl">
      {SUBHEADLINE}
    </p>
    <button class="border-3 border-[#1a1a2e] font-bold bg-[#e63946] text-white">
      {CTA_TEXT}
    </button>
  </div>
</section>
```

### 卡片网格骨架
```html
<section class="bg-[#fafaf5] text-[#1a1a2e] py-12 md:py-20 px-4 md:px-8">
  <div class="max-w-6xl mx-auto">
    <h2 class="font-black uppercase tracking-tight text-2xl md:text-4xl">{SECTION_TITLE}</h2>
    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
      <!-- Card template - repeat for each card -->
      <div class="border-3 border-[#1a1a2e] p-6">
        <h3 class="font-black uppercase tracking-tight text-xl md:text-2xl">{CARD_TITLE}</h3>
        <p class="font-bold text-sm md:text-base text-[#1a1a2e]/40">{CARD_DESCRIPTION}</p>
      </div>
    </div>
  </div>
</section>
```

### 表单输入骨架
```html
<input class="border-3 border-[#1a1a2e] focus:outline-none focus:border-[#4ea8de] focus:shadow-[3px_3px_0px_0px_#4ea8de]" placeholder="{PLACEHOLDER}" />
```

### 页脚骨架
```html
<footer class="bg-white text-[#1a1a2e]/60 py-12 md:py-20 px-4 md:px-8">
  <div class="max-w-6xl mx-auto">
    <div class="grid grid-cols-1 md:grid-cols-3 gap-8">
      <div>
        <span class="font-black uppercase tracking-tight text-xl md:text-2xl">{LOGO_TEXT}</span>
        <p class="font-bold text-xs">{TAGLINE}</p>
      </div>
      <div>
        <h4 class="font-black uppercase tracking-tight text-xl md:text-2xl">{COLUMN_TITLE}</h4>
        <ul class="font-bold text-xs">
          {FOOTER_LINKS}
        </ul>
      </div>
    </div>
  </div>
</footer>
```

---

## [CHECKLIST] Cel Shading 生成后自检清单

**输出代码前，逐项验证当前风格的 token 和规则。如有违反，先修正再交付：**

### Token 检查
- [ ] 按钮包含： `border-3 border-[#1a1a2e] font-bold`
- [ ] 卡片包含： `border-3 border-[#1a1a2e]`
- [ ] 输入框包含： `border-3 border-[#1a1a2e] focus:outline-none focus:border-[#4ea8de] focus:shadow-[3px_3px_0px_0px_#4ea8de]`

### 禁止项检查
- [ ] 没有使用 `shadow-sm`
- [ ] 没有使用 `shadow-md`
- [ ] 没有使用 `shadow-lg`
- [ ] 没有使用 `shadow-xl`
- [ ] 没有使用 `bg-gradient-to-r`
- [ ] 没有使用 `bg-gradient-to-b`
- [ ] 没有使用 `bg-gradient-to-br`
- [ ] 没有使用 `rounded-lg`

### 风格规则检查
- [ ] 所有元素使用3px粗黑边框 border-[3px] border-[#1a1a2e]
- [ ] 硬阴影效果 shadow-[3px_3px_0_#1a1a2e]
- [ ] 使用纯色填充，不使用渐变 bg-[#e63946]
- [ ] 字体加粗 font-black uppercase
- [ ] 点击交互：阴影缩小+位移 hover:translate-x-0.5

### 风格漂移检查
- [ ] 没有违反：禁止使用渐变色（保持平面色块）
- [ ] 没有违反：禁止使用细边框 border
- [ ] 没有违反：禁止使用低饱和度或灰色调
- [ ] 没有违反：禁止使用丝滑的 duration-300 以上过渡（太柔和）
- [ ] 没有违反：禁止使用 ease-in-out（卡通物理用 linear 或 ease-in）

### 通用交付检查
- [ ] 响应式布局在手机、平板和桌面下稳定，没有横向溢出
- [ ] 所有交互元素有清晰焦点、可访问名称和 reduced-motion 方案
- [ ] 文本对比度达到 WCAG AA，且没有用颜色单独传递状态
- [ ] 结果仍然能够一眼识别为 Cel Shading

---

## [EXAMPLES] 示例 Prompt

### 1. SaaS 着陆页

生成 赛璐璐动画风风格的 SaaS 产品着陆页

```
Create a SaaS landing page using Cel Shading style with hero section, feature grid, testimonials, pricing table, and footer.
```

### 2. 作品集展示

生成 赛璐璐动画风风格的作品集页面

```
Create a portfolio showcase page using Cel Shading style with project grid, about section, contact form, and consistent visual language.
```

## 绝对禁止（匹配即拒绝）

以下模式一旦出现，视为风格违规——不找借口，直接重写。

- 使用渐变色（保持平面色块）
- 使用细边框 border
- 使用低饱和度或灰色调
- 使用丝滑的 duration-300 以上过渡（太柔和）
- 使用 ease-in-out（卡通物理用 linear 或 ease-in）

## 自检清单（交付前逐条确认）

如果任何一条不通过，说明风格漂移了——修改后再交付。

- [ ] 没有紫色到蓝色的渐变
- [ ] 没有使用 Inter / Roboto / Geist 等过度使用的字体
- [ ] 没有嵌套卡片（卡片里面套卡片）
- [ ] 没有在彩色背景上放灰色文字
- [ ] 正文对比度满足 WCAG AA（≥4.5:1）
- [ ] 没有 bounce / elastic 缓动曲线
- [ ] 动效有 prefers-reduced-motion 备选方案
- [ ] 正文行宽不超过 65-75 个字符
- [ ] 没有单侧粗边框装饰（border-left/right accent stripe）
- [ ] 没有渐变文字（background-clip: text）
- [ ] 没有把玻璃态（glassmorphism）当作默认风格
- [ ] 没有 tiny uppercase tracked eyebrow 放在每个 section 标题上面
- [ ] 禁止使用渐变色（保持平面色块）
- [ ] 禁止使用细边框 border
- [ ] 禁止使用低饱和度或灰色调
- [ ] 禁止使用丝滑的 duration-300 以上过渡（太柔和）
- [ ] 禁止使用 ease-in-out（卡通物理用 linear 或 ease-in）