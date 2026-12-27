---
name: e2e-sync
command: e2e-sync
description: 提交前同步检查并更新受影响的 E2E 测试（专为低 token / 便宜模型设计）。仅读写命中的 `test/e2e/**` 场景并定向单跑，严禁修改业务代码，也不做 commit。命中纯样式/注释/无行为变更时直接放行；遇到真产品 bug 或缺失 `data-testid` 时输出 ≤15 行交接卡并停手。
---

# E2E Sync（提交前低成本 E2E 同步）

在执行 `commit` 之前运行：**只核对并同步本次改动命中的 `active` E2E 场景**。专为干净会话 + 便宜模型设计，最大化省 token。

## 硬边界（强制）

- **严禁修改业务代码**（`src/**`、`mobile/src/**`、`scripts/**`、`docs/**` 一律只读）；只允许修改命中的 `test/e2e/scenarios/*.scenario.ts`、`test/e2e/sdk/selectors.ts`（仅当产品源码已存在对应 `data-testid`）和必要时的 `test/e2e/modules.manifest.json`。
- **不做 commit**：留待用户自行 commit 或随后跑 `/commit`。
- **省 token 纪律**：禁止全仓搜索、禁止读 `scripts/harness/*` 源码、禁止调用 `snap()` 全量 AX 快照倾倒进上下文、禁止把整份 raw 日志喂进回复。

## 执行步骤

### 1. 一键定位（秒级，零启动 Electron）

```bash
node scripts/harness/e2e-sync-guard.mjs --working --json
```

按输出 `status` 分流：
- `selector-broken`：列出断裂的 `data-testid`（`selectorViolations`）→ **停手**，提示切回开发模型补锚点（不得删掉断言绕过）。
- `ok`（且 `needsSync` 为空）：直接回复「无需调整 E2E（已检 N 项，paused 跳过 M 项）」并结束。
- `needs-sync`：进入第 2 步，**只处理 `needsSync` 里列出的场景**（`pausedHits` 一律跳过）。

> 若本批改动明确是纯样式 / 注释 / 内部重构、无用户可见行为变化：跳过改写，只在最终回复建议提交信息加一行 `E2E-Waiver: <理由>`（或暂缓给下次攒批时加 `E2E-Pending: <模块>`）。

### 2. 极小上下文阅读

只读两样东西：
1. `git diff -- <item.touchedFiles...>`（只看受影响业务文件的 diff，不读整文件）；
2. 命中的那 1–2 个 `item.file`（`*.scenario.ts`）。

### 3. E2E SDK 速查（无需翻源码）

- **租约铁律**：`beginRun(harness.paths, harness.instance, '<label>')` 必须写在 `harness.createSession(...)` **之前**（否则 `POST /trace/run` 推进 `state.runId`，会导致 `afterEach` 的 `sessionDelete` 被拒）。
- **页面执行**：优先 `harness.eval((arg) => ..., arg)`（强类型、复用单 CDP 连接、跳过 AX 全量抓取），别拼 `JSON.stringify` 字符串。
- **等待**：一律用 `waitFor(pred, { timeoutMs: 15_000, intervalMs: 100, label })`（`test/e2e/sdk/waits.ts`），禁短固定 `sleep`。
- **清理**：用 `Scope`（`trackSession` / `trackPrompt` / `trackTerminal` / `trackRace` / `defer`）并在 `afterEach` 调用 `dispose()`；严禁 `localStorage.clear()`（会清掉 `__CS_HARNESS_UID_*`）。
- **选择器**：只用 `SELECTORS`（`test/e2e/sdk/selectors.ts`）里的 `data-testid` / `data-*`；禁新增 Tailwind 类名链、`svg.lucide-*`、`.tab-in/.tab-out` 或双语 placeholder 正则。
- **视觉/布局**：`harness.layout()` 验几何神谕，`captureVisualEvidence(harness, run, '<name>')` 落盘带 SHA-256 的 PNG。

### 4. 只跑受影响场景 + 秒级校验

按 `item.config` **只跑改到或命中的单文件**（禁止跑 `npm run test:e2e` 全量 18 个）：

```bash
npx vitest run --config <item.config> <item.file>
node scripts/harness/e2e-selectors-guard.mjs
npm run typecheck:tests
```

（涉及 `mobilePrompts` / `mobilePages` 时确保用 `vitest.e2e.mobile.config.ts`；其余 `desktop-shared` 用 `vitest.e2e.desktop.config.ts`，`desktop-isolated` 用 `vitest.e2e.isolated.config.ts`。）

### 5. 失败分流（严禁盲改烧 token）

- **定位符 / 时序 / 断言与新需求漂移** → 修改对应 `*.scenario.ts`，重跑该单文件直到通过。
- **真产品 bug 或业务源码缺 `data-testid`** → 只读取失败 run 的 `report.md`、`errors.ndjson` 与截图路径（通常 < 3 KB），**立刻停手**，输出 ≤ 15 行交接卡交回开发模型：

```text
状态：阻断（需开发模型处理）
场景：<scenario file>
症状：<1 句话 + errors.ndjson 签名>
证据：<report.md / 截图路径>
建议：<缺哪个 data-testid 或哪个产品行为异常>
```

### 6. 收尾汇报（≤ 10 行）

列出：
- `e2e-sync-guard` 命中场景与处置（已更新 / 无需改动 / 建议 `E2E-Waiver:` / `paused` 跳过）
- 定向实测结果（通过文件与耗时，注明「仅定向运行受影响场景，未跑全量」）
- 静态校验：`e2e-selectors-guard` 与 `typecheck:tests` 结果
- 若改动触及 `src/renderer/src`、`mobile/src`、`test/e2e/sdk/selectors.ts` 且新增了 `data-testid`，提示用户确认是否已一并纳入本次提交。
