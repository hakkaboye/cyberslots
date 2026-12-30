# 4.431 赛马战报分享图：典藏赛事海报骨架重设计

> 关联：赛马（模型竞速）· 战报分享图（纯矢量 SVG / 2× PNG）· 三主题
> 代码：[`src/shared/raceBattleReportSvg.ts`](../../../src/shared/raceBattleReportSvg.ts) · [`src/shared/raceBattleReportTheme.ts`](../../../src/shared/raceBattleReportTheme.ts) · [`src/shared/raceBattleReport.ts`](../../../src/shared/raceBattleReport.ts)

## 1. 背景与判据

战报分享图此前的骨架是「苹果极简 F1 领奖台」（`795694004`）：阶梯领奖台 + 大量圆角实体小卡片分区，视觉上仍接近「网页后台卡片堆叠」——挑战者两行、交锋与拦截双栏、交付接力各自被框起来，形成层层套框；同时挑战者只有绝对数值、没有相对胜出的差值，交锋与审计条目也只有文字没有引擎身份。

用户对照外部设计稿提出：**采用「典藏极简骨架」（零框套框 + 强字号反差），但必须保留完整战况信息，并在每个 Agent 名字前挂载 Agent 图标**。

判据：**视觉骨架重设计 + 信息面补齐（功能优化）** —— 不动赛马编排语义与战报数据契约字段（仅做纯增量扩展），也不属纯代码 bug。

## 2. 分享图骨架（`renderRaceBattleReportSvg`）

竖版 ~4:5 社交分享画幅，画布固定 `CANVAS_W = 760`（`OUTER_PAD = 24`、`INNER_PAD_X = 36`，内容区 640），高度按区块实际堆叠动态收口。整张画布**只有一个底色 + 极细分割线 + 字号反差**，无任何实体圆角卡片分区（零框套框）。

自上而下 7 个区块：

| 区 | 内容 | 关键约束 |
|---|---|---|
| 1 报头 | 居中宽距 `CYBERSLOTS` 报头 + 模式/日期副标 + 极克制状态签 | 金属质感渐变仅深色主题启用 |
| 2 任务 | 任务标题（多行收敛）+ 备注竖色条 | 备注不套框 |
| 3 主角 | 胜出 Agent（引擎图标 + 模型名 + P1 签）+ 右侧雕塑奖杯 | 奖杯与主角同区，零字样 |
| 4 融合 | 方案溯源占比分段条 + 带图标的图例 | 只读真实溯源，不参与计算 |
| 5 挑战者 | 排行列表（`OUT` 淘汰位不跳号） | 每行挂引擎图标 + 用时/费用差值 |
| 6 双栏 | 左「对决亮点（交锋 + 审计拦截）」｜右「交付流（状态标 + 修复圆点 + `+N` 溢出）」 | 中间仅一条细竖线 |
| 7 收口 | 开放式 4 项 KPI + 浅底高对比二维码 + 署名行 | 二维码底色恒为浅底 |

**全员 Agent 图标**：胜出选手、挑战者、融合占比图例、交锋双方、初审、裁判、执行与逐路审计员，一律复用共享 `renderEngineGlyphSvg`（跨平台零字体差异）。

## 3. 雕塑感香槟金冠军奖杯（`renderSculptedTrophySvg`）

纯矢量、零位图、零字母——**不出现 `F1` / `P1` 等字样**：三条扭转交织的拉丝金属飘带自阶梯底座盘升，配极淡柔光氛围晕与少量悬浮星芒；深色主题走香槟金、浅色主题降低光晕峰值强度，避免浅底糊成一片。

**门控**：`outcome === 'undelivered' | 'aborted'` 时不渲染奖杯与金粉（未交付 / 中止局不该有冠军视觉），仅真正交付、人工放行与进行中才呈现。

## 4. 真实数据层（`buildRaceBattleReportModel`）

全部派生自真实用量与轨迹，**零编造**：

- `BattleRacerItem` 新增纯数值字段 `durationMs` / `costUsd`（仅内部比较用，不对外暴露）。
- **胜出优势微标** `advantageBadges`：`快 X%` / `省 X%`。对比对象取**最近对手**（对手中最优值）避免虚高夸大；**差值 < 5% 不出标**；费用项在隐藏费用时不出标；数据不完整（任一缺失）不出标。
- **挑战者差值** `deltaDurationText` / `deltaCostText`：如 `+23s` / `+1m 12s` / `+¥1.22`；差值 < 1s 或 < 0.01 显示单位时不输出。
- **交锋身份透传**：`BattleMarkdownCritiqueItem` 增 `actorEngine` / `actorModelName` / `targetEngine` / `targetModelName`，使交锋条目可渲染引擎图标；标签改由 `displayIdentity` 派生，避免与看图口径分叉。

## 5. i18n

`BattleReportStrings` 新增 12 条海报专用键（中英同步），集中在 `raceBattleReport.ts` 的 `BATTLE_REPORT_STRINGS`：`posterEyebrow{Task,Fusion,Challengers,Highlights,Crew}`、`posterLabelClash`、`posterLabelAuditCatch`、`posterAuditFixedSub`、`posterCleanPassNote`、`posterFasterBadge`、`posterCheaperBadge`、`posterConsensus`。

## 6. 主题

沿用 `BATTLE_REPORT_THEMES` 三套（`onyx` 黑金 / `editorial-light` 暖白 / `pure-studio` 纯净）。奖杯、金粉、报头金属渐变、二维码浅底全部按主题调色，不新增第四套主题。

## 7. 回归守卫（`src/shared/raceBattleReportSvg.test.ts`）

- 断言从「P1 横向居中」翻转为「胜出主角位于挑战者列表**上方**」（`extractTextY`），并校验奖杯 SVG 片段内**无 `<text>`、无 `F1`/`P1` 字样**。
- 未交付局（无胜出）**不得出现奖杯**，且淘汰选手单行截断文本不与右侧 `—` 遥测碰撞。
- 保留交付流状态圆点落在右栏内、英文长回环保留可读等间距断言。

## 8. 验证

- 定向 `npx vitest run src/shared/raceBattleReportSvg.test.ts` → **3/3 通过**。
- `npx oxlint`（`raceBattleReportSvg.ts` / `raceBattleReportSvg.test.ts` / `raceBattleReportTheme.ts` / `raceBattleReport.ts`）→ **0 警告 0 错误**。
- 接缝包 `node scripts/run-seam-tests.mjs --files …raceBattleReport*` → **26 项 vitest + 2 项 scripts 全绿**。
- `NODE_OPTIONS=--max-old-space-size=4096 npx tsc --noEmit -p tsconfig.web.json` 与 `-p test/tsconfig.json` → **0 错误**。
- 按契约 417 **未跑全量** `test:full`。
- 样张以无头 Chrome + 真实 Canvas `measure` 渲染 2× PNG（中/英 × 三主题 × 2/3 选手 × 全流程/方案赛/执行审计/审修/未交付/人工放行）逐张目检。

## 9. 待用户实测

1. 打开任一已完赛赛马 → 「战报」→ 分别切换「黑金 / 暖白 / 纯净」主题与「备注 / 隐藏费用 / 显示二维码」，确认竖版海报滚动与缩放舒适、无重叠溢出。
2. 复制 / 下载 2× PNG 粘贴到微信 / X，确认文字与奖杯清晰度正常。
3. 手机扫描右下角二维码，确认跳转 GitHub 仓库。
