# 4.428 克制的本地优先 GitHub Star 引导（顶部轻浮卡 + 关于页常驻入口）

> 代码提交 `e162532d2`。真源：`src/shared/starPrompt.ts`（纯逻辑）/ `src/main/app/starPrompt.ts`（状态机）/ `src/main/ipc/appUpdate.ipc.ts`（`registerStarPromptIpc`）/ `src/renderer/src/store/starPromptStore.ts` / `src/renderer/src/components/StarPromptBanner.tsx`。

## 1. 背景与判据

开源项目缺一个自荐入口，但常规「弹窗+倒计时」式引导最容易变成骚扰。本次落地一条**纯本地、可审计、随时可关**的引导链路：顶部单槽轻浮卡 + 设置 →「关于」页常驻静态按钮。判据：**新增功能**（不含任何网络请求）。

隐私红线（贯穿全部实现，可由代码直接核对）：

- 零网络请求、零遥测、零凭据探测：全流程只用本地计数判据，主进程**没有任何** HTTP/`gh`/CLI 探测调用。
- 唯一外链是用户主动点击后 `shell.openExternal` 打开的**纯裸仓库 URL**（`starRepoPageUrl` 只输出 `https://github.com/<owner>/<name>`，无 UTM / ref / 追踪查询串）。
- 落盘只有计数与状态枚举：`userData/star-prompt.json` 内无对话内容、无路径、无设备标识；`lastActiveDate` 只保留**最新一个**自然日用于判重，不留日期轨迹。

## 2. 阈值与频控（`src/shared/starPrompt.ts`）

- **双路径阈值**：常规 `activeDays ≥ 5 && completedTurns ≥ 30`；赛马捷径 `activeDays ≥ 3 && completedRaces ≥ 2`（`meetsStarPromptThreshold`）。
- **全生命周期硬上限 2 次**（`STAR_PROMPT_MAX_PROMPTS`）：达到后任何 `snooze` / 自动收起一律归入 `dismissed` 终态。
- **统一冷却**（`STAR_PROMPT_SNOOZE_MS` / `STAR_PROMPT_SNOOZE_MIN_NEW_TURNS`）：只要 `promptCount > 0`，无论 `pending` 还是 `snoozed`，都必须同时满足「距上次展示 ≥ 30 天」且「此后新增 ≥ 20 轮成功对话」。**直接退出应用不再点按钮也照样计冷却**（展示在绘制确认时已扣次）。
- **时机护栏**：启动保护 `STAR_PROMPT_STARTUP_GRACE_MS = 15s`（绝不在首屏/启动蒙层期弹出）、交付后安静沉降 `STAR_PROMPT_SETTLE_DELAY_MS = 2.5s`、卡片自动收起 `STAR_PROMPT_AUTO_HIDE_MS = 20s`。
- 用户决策单调不可互翻：`starred` / `dismissed` 为终态，升级版本、改文案都不复位（`applyStarPromptAction`）。

## 3. 三段式绘制确认（消除跨进程「未见先扣次」）

渲染层可能与主进程对「卡片是否真的上屏」判断不一致（窗口不可见、被更高优先级顶部通知抢占、页面 reload）。因此扣次被拆成三段：

1. `candidateReady`（主进程推候选快照，**不扣次**）→ 渲染层确认已拿到顶部单槽、文档可见、无模态后调 `claimReveal()`。
2. 主进程复核安静条件后下发临时 `revealToken`（**仍不扣次**）。
3. 卡片真实绘制且未被抢占/未失焦时，`useEffect` 回传 `confirmReveal(token)`；主进程校验令牌与活动代次后才递增 `promptCount`、写 `lastPromptedAt` / `turnsAtLastPrompt` 并原子落盘。

因此 `promptCount` 恒等于「用户真的看见过几次」，失焦切走、模态、reload 都不会白烧额度。行为口诀：**先上屏，再盖章**。

## 4. 计数来源与领域总线

- 成功回合只认显式正常收尾值 `end_turn`（拒绝 `failed` / `aborted` / `cancelled` / `error` / `background` / `max_tokens` / 未知值）。
- `attachStarPromptDomainBus` 订阅主进程领域总线：`dispatchedBySession` 改为**有界 FIFO 队列**（不覆写在途已绑定回合的 `errored`），`pendingBind` 带 `PENDING_BIND_TTL_MS = 10s` TTL —— 无 turn 的结构化斜杠命令、运行中改 Goal、派发失败都不会把后续 cron / compaction 的 `end_turn` 误计为用户成功回合。
- 赛马按 `raceId` 去重记账（`countedRaceIds`），人工放行（`overridden`）不重复计。
- 不安静时的候选按 `QUIET_RETRY_DELAY_MS = 5s` 有限退避重试（最多 4 次），出现新活动立即清零取消；`.corrupt-*` 备份用 `COPYFILE_EXCL` + 随机后缀重试并总量限 5 份，`persistSnapshot` 记忆化 `dirEnsured`，`readRepo()` 只缓存成功结果，退出期由 `registerQuitFlush` → `await service.flush()` 排空在途写。

## 5. 渲染层

- **顶部单槽最低优先级**：`topOverlayStore` 新增 `starPrompt` 档位（`TOP_OVERLAY_PRIORITY.starPrompt = 6`，低于 `appUpdate`），任何 Toast / 撤销 / 配置生效 / 通知 / 网页通知 / 更新公告活跃时自动排队让路，不与之叠卡。
- **倒数冻结**：悬停、失去槽位、`document.visibilityState !== 'visible'` 期间冻结剩余时长（悬停 15 秒后再等 15 秒才收起，而不是重新数满 20 秒）；被模态/窗口层占用（`useWindowLayerOpen`）时不申请 `claimReveal`。
- **Dock 让位**：内置浏览器 Dock 展开时卡片整体左移（250ms 轮询测量），钳制计入外层 `px-4`，保证卡片本体至少 320px。
- **关于页常驻入口**：`SettingsAboutPane` 头卡「去 GitHub 点 Star」按钮（`data-about-star-github`）与浮卡共用 `starPromptOpen`，点击即开裸仓库页并把状态推到 `starred` 终态；Harness 隔离下被拒（`CS_HARNESS_DENIED`）时静默 no-op。
- 双语 `starPromptTitle` / `starPromptBody` / `starPromptActionStar` / `starPromptActionLater` / `starPromptActionDismiss` / `starPromptAboutButton` 等键随 `i18n/domains/settings.ts` 同步（英文零中文残留）。

## 6. IPC 面

`src/shared/ipc.ts` 新增 8 个通道：`star-prompt:get` / `claim-reveal` / `confirm-reveal` / `open` / `snooze` / `dismiss` / `hide-card` 与主 → 渲染推送 `star-prompt:state`；`IpcRegisterContext` 增加可选 `domainBus` 与 `registerQuitFlush`，`src/main/index.ts` 在 `QuitFlow` 清理阶段 `await` 全部 flush。Dev Harness 白名单只放行只读的 `starPromptGet` / `starPromptState`，动作通道硬拒。

## 7. 测试与验收

- 定向单测 7 文件 **64 例全绿**：`src/shared/starPrompt.test.ts`（13，阈值/冷却/消毒/终止态/未来日期收敛）、`src/main/app/starPrompt.test.ts`（11，三段式与总线计数）、`src/main/ipc/appUpdate.ipc.test.ts`（8，IPC 接线与 `isQuiet` 覆盖面）、`src/renderer/src/store/starPromptStore.test.ts`（4）、`src/renderer/src/components/StarPromptBanner.test.tsx`（6）、`src/renderer/src/components/SettingsAboutPane.test.tsx`（16）、`src/renderer/src/store/topOverlayStore.test.ts`（6）。
- 契约 417：本功能**未跑全量**，仅定向文件；`typecheck` / `lint` / 接缝包由开发回合终态覆盖。

**待用户实测**（打包态才生效，开发态 `npm run dev` 刻意禁弹）：

1. 设置 →「关于」点「去 GitHub 点 Star」：只开 1 个标签页，地址为裸仓库页（无查询串），再次点击不会重复开双标签。
2. 冷启动后 **15 秒内不发弹**；随后完成一轮对话，回合结束约 2.5 秒后顶部居中浮出轻浮卡。
3. 悬停 15 秒卡片不收起，移开后再等约 15 秒自动收起；内置浏览器 Dock 拉宽时卡片左移且不被压塌。
4. 卡片出现后直接退出应用，`userData/star-prompt.json` 中 `promptCount` 已 +1、`lastPromptedAt` 有值；重启后再对话不再弹（需满 30 天且新增 ≥ 20 轮）。
5. 点「不再提示」后 `state` 变 `dismissed`，此后永不再弹。
