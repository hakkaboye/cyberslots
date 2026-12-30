# 4.426 会话级轻量 Git 收口：分支胶囊、提交计划与安全推送（2026-12-27）

> [← 返回模块目录](README.md) / [按周变更索引](../00-changelog.md)

## 1. 背景与定位

隔离工作区（worktree）此前已有完整的合流链路（见 [4.122](04-122-git-worktree-isolation-and-safe-merge.md)），但**普通 Git 工作区**缺少轻量入口：想知道当前分支与领先数、勾选几个文件、写句提交信息、顺手推上去，只能切终端。

本模块上线会话级「轻量 Git 收口」（Git Ship）：**只读探测 → 提交计划 → 提交 → 推送**四段粗粒度 `session` 级 IPC，全程不出应用，且与 worktree 合流共用同一套仓库写互斥闸。设计红线：

- **绝不 `--no-verify`**：提交全链路走常规 Git 钩子，界面不提供「跳过钩子」按钮；
- **绝不静默改真实索引**：按勾选路径提交时用独立临时 `GIT_INDEX_FILE`，失败/崩溃对真实 `.git/index` 零残留；
- **提交与推送严格拆开**：推送持有独立 token，不长期占用仓库写互斥闸；
- **路径不信任前端**：写入口一律以服务端重算的合法检出白名单校验 `checkoutKey`。

## 2. 交互入口（桌面）

| 入口 | 位置 | 行为 |
|---|---|---|
| `GitBranchChip` | 顶栏分支胶囊 | 普通 Git 工作区显示当前分支（宽屏图标 + 短分支名 `max-w-[128px]`，640–719 `max-w-[96px]`，更窄收为纯图标）；点击打开只读 `GitBranchPopover`（可复制分支名）。worktree 会话仍直连 `WorktreeMergePanel`，保留既有冲突/待合流高亮口径 |
| `ChangesShipFooter` | 变更 Tab 底部 | 常驻轻提交/推送栏，即使 `changes.length === 0`（只剩未推送提交或探测失败）仍保持挂载；主按钮 `Commit...` 在 `↑ N` 推送按钮之前 |
| `ChangesRailShipRow` | 变更导轨 | 同一收口入口的行条形态 |
| `GitCommitDialog` | App 根单挂载 | `mode: 'commit' \| 'push'` 双模式；多仓会话可切「统一 / 分仓」提交信息；可一键「填入会话标题」 |

`GitCommitDialog` 的自律项：`mode="window"` + `closeOnBackdrop={false}`；单一无边框 textarea（3 行自适应至 6 行，`Ctrl/Cmd+Enter` 提交且守 IME 组合态）；提交执行中（`busy === 'commit'`）吞掉关闭与 Esc——无 `git:cancel` IPC，不做假取消。

## 3. 提交信息区固定底部、文件列表内部滚动（2026-12-29）

**判据：功能设计遗漏补齐（对话框纵向空间分配漏了「列表变长」这一常态）** —— 提交信息输入框原本与文件变更列表同处一个纵向滚动容器，改动文件较多时输入框随列表滚出视口，用户只能反复上下滚动才能边看变更边写提交信息。

- **滚动区收窄**：`data-testid="git-commit-scroll-body"` 保留 `scroll-quiet min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-5 py-3`，只装仓库文件卡片、非 Git 文件提示与 shadow 未收录提示。
- **固定区下沉**：`mode === 'commit' && ctrl.plan` 时，整块提交信息区（标签、统一/分仓切换、填入会话标题按钮、`textarea`、快捷键提示与已选文件数汇总）移出滚动容器，作为 `shrink-0 border-t border-line/60 px-5 pt-3` 固定块（`data-testid="git-commit-message-pinned"`、`data-scroll-divider=""`）停靠在 `DialogFooter` 上方。
- **D3 去叠线**：固定块自带顶部分隔线，故 `DialogFooter` 改为 `scrollDivider={!(mode === 'commit' && ctrl.plan)}` 与固定块互斥；`push` 模式与加载/报错无 `plan` 态维持原有 `scrollDivider`，列表与底栏之间该有的分隔线不丢。
- **行为口诀**：**顶栏、提交信息区、按钮栏固定不动，只有中间文件列表滚**；文件再多输入框也不离视口，切「分仓」后各仓输入框随上方卡片滚动、底部切换栏与统计汇总仍固定。

回归锚点 `src/renderer/src/components/git/GitCommitDialog.test.tsx`：断言滚动区与固定区的兄弟关系、`overflow-y-auto`/`shrink-0`、非 Git 提示仍留在滚动区内、`commit` 模式 footer 不再重复 `scrollDivider`、`push` 模式不渲染固定区且 footer 保留 `scrollDivider`。

## 4. 后端内核（主进程）

- **`src/main/worktree/gitShipProbe.ts` — 只读探测内核**：全程 `GIT_OPTIONAL_LOCKS=0` + 受 `gitReadSemaphore` 并发限流；`repoRoot`/`checkoutTop` 双键去重；探测失败按三态 fail-closed（不把「读不到」当成「干净」）；`-uall` 展开未跟踪目录；产出结构化 TOCTOU 签名与双领先指标（本地领先 / 待推送）；推送目标解析与 `pushBranch` 同源，避免两处口径漂移。
- **`src/main/worktree/repoWriteGate.ts` — 仓库写互斥闸与 worktree 写世代唯一真源**：规范化 `KeyedMutex`（键 `repoLockKey = canonical(path.resolve(checkoutTop, gitCommonDir))`）；`worktreeWriteEpoch` / `activeWorktreeWriters` 供合流预检判定写前/写后边界；`activePushBranches` 以 token 引用计数阻止并发删检出/删分支击穿在途网络 push。依赖方向单向：只依赖 `gitRunner` + `util/concurrency` + `workspacePaths`。
- **`src/main/worktree/gitShipOps.ts` — 提交与推送执行内核**：常规 Git 钩子全链路生效（禁 `--no-verify`）；勾选路径提交用独立临时 `GIT_INDEX_FILE`（失败/崩溃对真实索引零残留，含软链排除与 fail-closed 收口）；`commit` 与 `push` 严格拆开，push 持独立 token 不堵写闸。
- **`src/main/app/gitShipApp.ts` — 应用层编排**：只依赖 `GitShipSessionsPort`，严禁注入 `WorktreeAppService` / `ChangeTracker` / `SessionManager` 等私有字段；写入口以服务端 `effectiveWorkspaceRoots(meta)` 重算合法 `checkoutKey` 白名单，禁信 IPC 传入路径。

## 5. 通道与隔离

- `src/shared/ipc.ts`：`gitSessionStatus = 'git:session-status'`、`gitCommitPlan = 'git:commit-plan'`、`gitCommit = 'git:commit'`、`gitPush = 'git:push'`；`CyberSlotsApi` 同步四签名。
- `src/main/ipc/gitShip.ipc.ts` 注册四个 handler，经 `composition/application.ts` 注入编排服务，`src/main/ipc.ts` 汇总注册；`src/preload/index.ts` 透出 `window.cyberslots.gitSessionStatus|gitCommitPlan|gitCommit|gitPush`。
- **Dev Harness 隔离策略**（`src/main/devHarness/isolationPolicy.ts`）：`IPC.gitSessionStatus` 与 `worktreeCurrentBranch` / `worktreeMergePrecheck` 同族走自有会话受控只读放行；`IPC.gitCommitPlan` / `IPC.gitCommit` / `IPC.gitPush` 列入硬拒通道，沙盒会话不得改写磁盘。

## 6. 前端状态机与缓存

- **`src/shared-ui/hooks/useGitShipController.ts` — 跨端无头状态机**（桌面与后续复用面共用，仅依赖 `react` / `lucide-react` / `@shared/*`，禁 `window` / `useT` / `zustand`）：
  - `mode === 'push'` 只调 `fetchStatus(sid, { fresh: true })`，**绝不调 `fetchPlan`**；
  - 独立维护 `unifiedMessage` 与 `perCheckoutMessage[checkoutKey]`；
  - 逐检出追踪 `{ commitStatus, hash, pushStatus }`：部分成功后的重试绝不双提交已成功的检出；
  - 600ms 自动收场计时器绑定 `(sessionId, openGen)`，关窗或切会话立即作废。
- **`src/renderer/src/hooks/useSessionGitStatus.ts`**：会话级共享查询（**无轮询**），以 `serializeGitWorktreeKey` 结构键 + `dirtyNonce` 触发刷新；`GitBranchChip` / `ChangesShipFooter` / `ChangesRailShipRow` 共用同一份快照；提交/推送成功与会话内存生命周期处 `invalidateSessionGitStatus` 失效。
- 纯函数与文案收口在 `src/shared/gitShip.ts`（`deriveChangesFooterState`、`canAutoPushRepo`、`needsExplicitPushTarget`、`usableChatTitleForCommit`、`commitSubjectOf`、`classifyGitShipError` 等）与 `src/shared/i18n/gitShip.ts`。

## 7. 关键文件

| 层 | 文件 |
|---|---|
| 共享契约 | `src/shared/gitShip.ts`、`src/shared/gitShip.test.ts`、`src/shared/i18n/gitShip.ts`、`src/shared/ipc.ts` |
| 探测/执行内核 | `src/main/worktree/gitShipProbe.ts`、`repoWriteGate.ts`、`gitShipOps.ts`、`gitRunner.ts` |
| 编排与通道 | `src/main/app/gitShipApp.ts`、`gitShipPort.ts`、`src/main/ipc/gitShip.ipc.ts`、`src/preload/index.ts` |
| 桌面 UI | `src/renderer/src/components/git/GitBranchChip.tsx`、`GitCommitDialog.tsx`、`GitRepoCard.tsx`、`ChangesShipFooter.tsx`、`ChangesRailShipRow.tsx`、`useSessionGitStatus.ts` |
| 跨端状态机 | `src/shared-ui/hooks/useGitShipController.ts` |

## 8. 验证

- 定向单测（契约 417，未跑全量）：`gitShip.test.ts` 11/11、`gitShipApp.test.ts` 2/2、`gitShipUi.test.tsx` 6/6、`GitCommitDialog.test.tsx` 2/2、`isolationPolicy.test.ts` 36/36。
- 守卫：`ui-guard` U13'（桌面弹窗顶底栏无硬线）0 违例、`check-deps` 0 违规 0 环、`ipc-surface-parity-guard` 通过（IPC / preload / main handler 三面计数一致）。
- **桌面实测（真机实例 + 真实 IPC，2026-12-29）**：
  - ① 分支胶囊：顶栏显示 `main`（普通 Git 工作区），点击浮层显示 `main` / `t3code-ship` / `↑2 unpushed`；点复制后剪贴板为 `main`、按钮图标切对勾、Toast 出「Branch name copied」。
  - ② 部分提交：只勾 `README.md` 提交得 `79939ed5`（`1 file changed, 2 insertions`），未勾选的 `ui-probe.txt` 仍以 `??` 留在工作区；面板 `dirtyCount` 与真实 `git status` 一致。
  - ③ 固定区：`git-commit-scroll-body` 带 `overflow-y-auto`、与 `git-commit-message-pinned`（`shrink-0 border-t`）为兄弟节点，`push` 模式不渲染固定区；两个文件默认均不勾选。
  - ④ 推送模式：确认弹窗只有 `↑2 unpushed` + 「无 `--force` / 不自动 pull」，无文件列表与提交信息框；`useGitShipController.test.tsx` 断言 `mode=push` 仅调 `fetchStatus({ fresh: true })` 绝不调 `fetchPlan`。真机推送走临时裸库（沙盒为浅克隆，裸库需 `receive.shallowupdate=true` 才接受），成功后弹窗自动关闭、本地领先归零；失败态（`shallow update not allowed`）在弹窗内以「Push failed / UNKNOWN」+ 可复制 stderr 呈现。
