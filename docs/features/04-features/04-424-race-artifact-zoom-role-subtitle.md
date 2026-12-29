# 4.424 裁判方案参考条行盒对齐与选手方案弹窗引擎模型信息

> [← 返回模块目录](README.md) / [按周变更索引](../00-changelog.md) / [模型赛马总纲](04-20-model-racing.md)
>
> 落地日期：2026-12-28 · 代码提交 `383f2812c`（`fix(race): 对齐裁判顶部选手方案参考条行盒并在方案弹窗展示引擎模型信息`）

## 1. 问题与根因

用户附赛马裁判视图截图反馈两点：

1. **「选手方案文字没和整行水平对齐」**：裁判/定稿顶部参考条 `JudgingContextStrip` 左侧的「选手方案」是 `text-[11.5px]` 裸 `<span>`（默认行高约 `17.25px`），旁侧 `[原方案]`、`[A/B/C 方案]`、`[对比 ⌄]` 按钮为 `text-[11px] + py-0.5`（非整数盒高约 `22.5px`），且 `对比` 按钮圆角为 `rounded-lg`。用户截图墨迹采样显示「选手方案」质心高出按钮文字约 1.0–1.1px，违反 UI 公理 A5（单行行盒共轴整数化）。
2. **「选手方案弹窗里应该显示引擎和模型等信息」**：点 `[A 方案]`、`[B 方案]` 等芯片打开的 `ArtifactZoom` 弹窗头部只有标题，看不出这份方案出自哪位选手、哪个引擎、哪个模型与思考档。

## 2. 实现与改动文件

- **`src/renderer/src/components/race/JudgePanel.tsx`**
  - `JudgingContextStrip` 中「选手方案」标签、`[原方案]`、`[A/B/C 方案]`、`[展开]`、`[对比 ⌄]` 全部统一为 `inline-flex h-6 shrink-0 items-center leading-none rounded-md`（`h-6` = 24px 整数行盒，`leading-none` 消除字体行高差异）；`preJudge` 摘要条统一 `h-6 leading-6`。
- **`src/renderer/src/components/race/ArtifactZoom.tsx`**
  - 新增可选 `engine?: EngineId` 与 `subtitle?: string` 属性，标题下方以无边框两行头渲染 `<EngineIcon size={12} />` + `subtitle`（`text-[11px] leading-4 text-ink-faint font-mono`，过长用 `<Tip onlyOverflow>` 悬浮，遵守 D2 禁 Box-in-Box）。
  - 导出共享纯函数 `formatRaceRoleSubtitle(cfg, modelLabel, defaultModelLabel)`，格式为 `${engineLabel} · ${modelLabel || defaultModelLabel}${effort ? ` · ${effort}` : ''}`，其中 `modelLabel` 走 `useEngineModelLabel`（Claude 别名自动显示真实映射模型名）。
- **全入口接入 `formatRaceRoleSubtitle`**
  - `JudgePanel.tsx`：`[A/B/C 方案]` 芯片、初审详情弹窗（`PreJudgeBanner`）、裁判最终方案放大弹窗（`ReviewStep`）；
  - `src/renderer/src/components/race/ArtifactsPreview.tsx`：选手卡头副标题（含引擎图标前缀）及「方案 / 反驳·辩护」放大弹窗；
  - `src/renderer/src/components/race/RaceStatusPill.tsx`：`roleConfigForArtifactKind` 按 `planA/B/C`、`rebuttalA/B/C`、`finalPlan`、`preJudge`、`audit` 映射角色配置，在输入框上方状态胶囊展开清单的「查看」放大弹窗中展示对应引擎/模型/思考档。

## 3. 验证

- 回归测试：`src/renderer/src/components/race/JudgePanel.preJudge.test.tsx` 增补无初审参考条用例（断言 `选手方案` 与 `[A 方案]` / `[B 方案]` / `[对比]` 均含 `h-6` / `items-center` / `leading-none`，并断言点击 `A 方案` / `B 方案` 弹窗分别显示 `Codex · gpt-5 · high` 与 `Kimi Code · k3 · max` 互不串角色）。
- 离屏 Electron 几何与墨迹探针（`dpr=1`）：DOM 布局盒全部 `height=24, deltaMid=0.00px`（≤ 0.5px 红线）；PNG 墨迹质心 `选手方案` 与 `A/B/C` 残差 ≤ 0.09px（均 ≤ 1.0px 墨迹红线）。
