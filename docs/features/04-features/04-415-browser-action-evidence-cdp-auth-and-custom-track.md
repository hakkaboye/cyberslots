# 4.415 浏览器动作证据、回执与写屏障收口 + 日常浏览器 CDP 直连认证 + 自定义性能轨道

> 2026-12-24 落地：对照 `chrome-devtools-mcp`（1.17.0）与 `playwright-mcp`（0.0.88，上游 `microsoft/playwright@ba4fc36`）近期更新，挑选与 CyberSlots 现有浏览器层互补的能力，按「高内聚低耦合、公共能力尽量提取」分六阶段实施：前置 MCP 清单预算压缩 → 输入原语与多帧文本等待 → 日常浏览器 CDP 直连认证 → 快照元数据日志与原子提交 → 单一写屏障 / 终态回执 / 证据投影 → 自定义性能轨道。经 3 路只读红队 4 轮复审收敛至 0 P0 / 0 P1 / 0 P2。
>
> 关联：[契约 879 / 880](../../agents/browser-computer.md)、[避坑模式 BP-BROWSER-021](../../bug-patterns/BP-BROWSER-021.md)、代码提交 `1c20cfe1b`（CDP 直连认证）、`3c356c674`（动作证据/回执/写屏障/输入/快照/自定义轨道）、`268e3217b`（接缝包覆盖）。

## 背景与判据

- 上游增量：Chrome DevTools MCP 引入新版 Chrome 自动连接认证（`X-DevTools-Auth-Token` 握手捕获 / 复用 / 403 失效）、动作期间只返回新增 console 错误、`click` / `click_at` 鼠标按键、自定义性能轨道（`console.timeStamp` 与 `performance.measure`）；Playwright MCP 引入动作后「只返回变化与新增错误」等反馈闭环。
- CyberSlots 已有 52 个浏览器原语、三档工具清单、稳定 UID、隔离上下文、Trace / 覆盖率 / 视觉验证等能力，**不整体替换**；只补真实缺口，并沿四条边界收敛：**连接归连接、页面证据归采集器、动作语义归统一回执、Trace 归纯分析层**。
- 判据：**功能设计遗漏补齐 + 公共能力提取** —— 日常浏览器附着缺认证握手（Chrome 144+/147+ 的 `/json/version` 可能 404）、写动作超时/关页缺「结果未知」语义、多帧文本等待只看主文档、快照构建提前写共享状态、性能报告只有 CWV / TBT 没有自定义轨道。

## 一、前置 MCP 清单预算压缩

- `src/main/computer/policy.ts` 的 `HANDLE_PROP.handle.description` 与 `src/main/browser/navArgs.ts` 的 `NAV_WAIT_UNTIL_PROP.description` 精简重复文案（分别重复 7 次 / 5 次），为 `click` / `click_at` 新增 `button` 枚举与 `performance_analyze_insight` 新增 `custom-track` 段腾出字节预算；`src/main/engine/builtinMcpBudget.test.ts` 的 wire ≤45,000B / 展开 ≤65,000B / 单工具 ≤3,200B 硬闸维持不变（契约 621）。

## 二、输入原语与多帧文本等待

- **统一点击参数**（`src/main/browser/inputClickOptions.ts`、`policyCoreSchemas.ts`、`policyValidation.ts`、`browserDomTools.ts`、`hitTestProbe.ts`）：`click` / `click_at` 公开 schema 新增可选 `button: "left" | "right" | "middle"`（默认 `left`，不暴露 `count`），内部统一归一为 `{ button, dblClick, clickCount: 1 | 2, force }` 与 `isPlainLeftSingleClick`；UID、CSS selector 与坐标点击共用同一份参数与中英文摘要 / 回执文案。
- **快捷路径守卫**：`<option>` 直选与零尺寸 `force` 的 DOM `el.click()` 回退只在左键单次时允许；守卫作为布尔参数下沉进 `Runtime.callFunctionOn` 注入函数，右键 / 中键 / 双击传 `allowDomShortcut=false` 时零副作用返回 `non-left-or-multi-option` / `non-left-or-multi-dom-click`（不再误报「元素已失效」）；`clickBrowserUid` 补 `pt.resolved` fail-closed 拦截。
- **多帧文本等待**（`src/main/browser/frameTools.ts`、`pageEval.ts`、`browserToolRunner.ts`）：新增 `waitForTextInFrames`，`visible` 任一存活帧命中即返回，`hidden` / `detached` 须所有存活帧明确缺席；每帧经 `WeakMap` 至多保留 1 条在途 `invokePageFn` 探测（快帧命中不被挂死 OOPIF 阻塞、慢帧不跨轮堆积 CDP 请求），每轮重新枚举 frame 覆盖晚挂载 iframe，瞬态导航错误不误判「已消失」；入口拒绝归一后为空的查询。
- **公共轮询与空白归一**（`pageEval.ts`）：抽出纯 `pollUntil`（`timeout === 0` 不限时、负数 / `NaN` 回落 30s、瞬态错误只在超时文案透出一次、前 500ms 50ms 后 100ms 两档间隔）与 `normalizeAsciiWhitespace`（只折叠 ASCII 空白，保留 NBSP `\u00a0`）；`policyValidation` 拒绝 `wait_for({ text, state: "stable" })`。
- **跨源坐标链**（`browserDomTools.ts`、`frameTools.ts`）：`resolveFrameChainOffset` 按 frame origin 跳过同源 local-root 重复叠加（`highestSameOriginAncestor` + `isConcreteOrigin`，opaque origin 不参与），`buildBrowserSnapshot` 传入 `frameOrigins`；`rectBrowserByUid` 与 `resolveSelectorTargetInFrames` 坐标链失败一律 fail-closed。

## 三、日常浏览器 CDP 直连认证

- **`src/main/browser/connection/devtoolsAuth.ts`**：
  - `validateDevToolsWsPath` 严格匹配 `/devtools/browser` 或 `/devtools/browser/<id>`（拒绝 URL 编码、控制字符、路径穿越、query / fragment 与多余段）。
  - 跳过 `/json/version`，直接以 `DevToolsActivePort` 的 `wsPath` 打开回环 WebSocket；`127.0.0.1` → `[::1]` 回退仅限 `ECONNREFUSED` / `EADDRNOTAVAIL` / `ENETUNREACH` 且未收到 HTTP 响应。
  - 整个连接 attempt 共享单一 `performance.now()` deadline（剩余 `<= 0` 直接拒绝，严禁把 `timeout: 0` 传给 `connectOverCDP` 或负数给 `handshakeTimeout`）；`followRedirects: false` + `maxPayload` 256 MiB；`unexpected-response` 立即 `resume()` + 安全 `terminate()`，绝不读取 / 拼接响应体。
  - `DevToolsAuthTokenStore`：活跃 token 上限 16 + 独立 per-key tombstone（上限 64）+ 严格 `!==` CAS；token 只在 WS `'open'` 且 attempt 仍为当前代次时写入；403 仅对「本次实际发送的 token」compare-and-delete 并保留 `seq` 墓碑，防旧 attempt 复活已删 token；token（含前 4 位）绝不进入日志、异常或工具结果。
  - `createManagedCdpTransport` 用 `'buffering' | 'draining' | 'live' | 'closed'` 单一 FIFO 状态机接管 Playwright `ConnectOverCDPTransport`：从创建起监听 WS，缓存回调安装前的消息与关闭原因，接管后按序恰好冲刷一次，忽略 Playwright `_onClose` 的 `undefined` 重置；`close()` 幂等，闭合态 `send()` 同步抛错并挂发送回调。
  - `connectOverCdpForHost` 作为零分支叶子供 `BrowserService` 调用；`cancelEverydayPendingAttach` 在 `stop()` 同步前置段取消在途握手。
- **`EverydayBrowserHost.ts` / `browserHostUtils.ts`**：`parseDevToolsActivePort` 保留并校验可选 `wsPath`（非法路径整文件视为无效）；新增轻量 `isLoopbackPortOpen` TCP 探活。带合法 `wsPath` 时 `ensure()` / `attachRunning()` 只做 TCP 探活并登记 `{ port, wsPath, profileDir }` 附着候选，不因 `/json/version` 404 跌落 `launch()`（避免撞单实例锁或重复授权弹窗），WS 403 直接透出授权失败；并发 `ensure()` 晚到的旧探活不得覆盖新代端口；`stop()` 关闭全部在途 socket，`cancelPendingAttach()` 只中止未 `OPEN` 的握手 socket。

## 四、快照元数据日志与原子提交

- **`src/main/browser/snapshotJournal.ts`**：只存元数据（`mainLoaderId` / `offset` / `maxChars` / `isDefaultFullShape` / `revision` / `captureSeq` / `contentHash`）与代次守卫，不复制快照正文；`isDefaultFullSnapshotShape` 把 `maxChars` 纳入有效默认值判据；`canUseSnapshotAsDiffBaseline` 禁止空 `mainLoaderId` 判同文档，`boxes: true` / 分页 / 非默认 `maxChars` 不作 diff 基线；`cloneUidRegistryForStage` + `commitSnapshotIfCurrent` 在同步块内一次性写回 `snapPage` / `domInfo` / `uidRegistry`（保留 `next` 单调水位）/ `sensitiveUids` / `lastSnapshotBoxes` / 正文与 revision，`captureSeq` 不一致返回 `false`。
- **`browserDomTools.ts`**：`buildBrowserSnapshot` 全流程改为局部暂存，`await` 期间清缓存 / 换页不再污染新桶，`targetUid` 过期也不提前破坏旧快照；提交被拒时抛 `SnapshotTargetStaleError` 而非返回失效文本；单帧 `DOM.describeNode` 瞬态失败不再写入 `password: false` 缓存（留待下次重探）。
- **`snapshotStateEnrich.ts`**：`enrichLiveFormStates` 新增可选 `domInfoOverride` 参数（传入本轮局部 `domInfo`，防止原子提交前直读旧 `ref.domInfo` 漏判密码框）；`.el-select` / `.ant-select` 分支读取选中文本前拒绝 `type="password"` 的 `<input>`；`sensitiveUids` 改为在 `enrichLiveFormStates` 完成之后从最终节点树统一收集（见 BP-BROWSER-021）。
- **`pageRuntime.ts` / `browserBuiltinPages.ts` / `BrowserService.ts`**：`clearSnapshotCaches` 统一递增 `captureSeq` 并收编 `resetRef` / `bindRefPage` / builtin 换页等手抄清理；新增 `dropSnapshotFullTextOnly`（`reclaimMemory` 只清全文不推进代次）与 `clearSnapshotBoxes`（`set_viewport` / `setPageViewport` / `clearViewportOverride` / `emulate` 视口与方向变更同步失效旧坐标）。

## 五、单一写屏障、终态回执、单调用取消与动作证据

- **单一写屏障**（`src/main/browser/sessionGate.ts`、`actionScope.ts`、`browserExecuteGate.ts`）：`trackWrite` 与 `trackPageBarrier` 收敛为 `SessionGate` 唯一 `WriteBarrier` 表；`isWriteLikeBrowserTool` 覆盖伪 `read` 工具（`hover` / `set_viewport` / `clear_console` / `handle_dialog` / `set_mock_enabled` / `clear_mocks` / `mock_route` / `emulate` / `select_page` / `show_page`）与带副作用参数（`code_coverage(start|stop|reload)`、`verify_page(matrix)`、`memory_snapshot(gc|sampling|heap)`、`clear` / `stabilize` / `filePath` / `responseFilePath`）；非 `ActionScope` 写工具经 `withManagedBarrier` 托管并绑定 `execution.barrier`。
- **屏障不变量**：abort 只标记屏障、`actionSettled` 才摘除；`dialogHeld` 与 `isDispatched` 由 `ActionScope` 同步通知（`setDialogHeldListener` / `setDispatchedListener`）即时武装，消除 15ms 竞态窗与 `withLock` 早退漏转；`assertWriteAllowed` 在屏障 `aborted && !settled` 时放行纯元信息只读工具（`list_pages` / `get_capabilities` / `list_mocks` / `downloads`）与 `handle_dialog`（防死锁），`isPageBlocked` 仅对同会话自身未 abort 的托管屏障放行；`abortAll` 覆盖仅剩屏障的会话。
- **终态回执**（`src/main/browser/actionReceipt.ts`）：固定优先级 `pageClosed` → `OUTCOME_UNKNOWN` ＞ `dialogOpen && !settled && !abortSource`（pending，保留 `ok: !result.isError`）＞ `writeDispatched && !settled`（超时 / abort）→ `OUTCOME_UNKNOWN` ＞ `settled && succeeded && timedOut`（degraded 成功）＞ `result.isError`；`OUTCOME_UNKNOWN` 一律输出纯 JSON text content（`errorCode: "OUTCOME_UNKNOWN"` + `reobserve`），`isOutcomeUnknownPayloadText` 为唯一判定真源，`fill_form` 任一字段命中即升级整条回执；`OUTCOME_UNKNOWN` 与 `POLICY_DENIED` / `PAGE_*` / `CERTIFICATE_*` 等错误码加入 `SKIP_ERROR_CODE_SET`，不再对可能卡死或错配的页面注入实时环境探针。
- **单调用取消**（`src/main/infra/mcpLoopback.ts`、`browserExecuteGate.ts`）：`McpLoopbackCfg.forwardMeta` 显式开启后，HTTP（无 `callId`）/ `inProcessHostServer` / `gatewayServer` 三通道统一透传 `meta`（含单调用 `AbortSignal`），`BrowserService` 将其接入执行链；单调用 abort 只 `markCallAborted` 当前屏障、不 bump 会话 `epoch`、不误杀兄弟调用、不污染 `turnStale`；`approvalPageChangedText` 等拒绝出口标记 `markSkipErrorEnvProbe`，屏障阻断抛 `WriteBarrierBlockedError` 跳过环境探针。
- **动作证据投影**（`src/main/util/evidenceProjection.ts`、`src/main/webbrowser/webEvidenceProjection.ts`、`src/main/browser/actionEvidence.ts`、`pwDebugCollector.ts`、`netCapture.ts`、`webSessionPartition.ts`、`webAgentBridgeHost.ts`、`BuiltinBrowserHost.ts`、`BrowserService.ts`）：
  - 共享纯类型与脱敏原语放 `util/evidenceProjection.ts`（零 Electron / Playwright / browser / webbrowser 依赖，遵守 D8），`webEvidenceProjection.ts` 把 builtin `WebTab` 同步投影为归一化结构，managed 侧由 `PwDebugCollector.evidenceProjection` 同步产出。
  - 基线只存标量、12 位 `urlHash` 与 `errorTag`（脱敏 + detach），**绝不存原始 URL / secret**；console / network 清理版本与部分清空 cutoff 分通道记账，`netSeq` / `netEvictedSeq` / `consoleEvictedSeq` 标记淘汰，console error `seq` 单调递增（不再按数组下标重排），`purgeNetEntryMeta` 清理 `netAbortedIds`，`handleDidNavigate` 重置 console 部分清空 cutoff，`ERR_ABORTED` 跳过 `netErrors` / `netErrorEntries`。
  - `ActionEvidenceTracker` 在动作开始拍同步基线、结束时读取增量（`consoleErrorsDelta` / `netErrorsDelta` / `complete` / `gaps`）；`BrowserService.onPageGone` 在 `pwDebug.detach` 前调用 `onPageClosing` 拍关闭前终态（builtin 跨进程导航仍存活 tab 时不误标 `page-closed`）；`releaseRefPages` 同样先拍终态。
  - 写动作成功且非 JSON 回执时，经 `appendEvidenceDeltaToResult` 追加 `[delta] consoleErrors=+N netErrors=+M`（证据缺口追加 `evidenceGaps=...`），JSON 载荷绝不被污染。

## 六、自定义性能轨道（`custom-track`）

- **`src/main/browser/performanceCustomTrack.ts`**：解析真实 Chromium Trace 形态 —— `console.timeStamp` 扩展轨道（`cat: "devtools.timeline"`、`name: "TimeStamp"`、`ph: "I"`，`args.data.{message,start,end,track,trackGroup,color,devtools}`；无 `track` 跳过、省略 `end` 标 `instant: true`、不可解析的 string mark 计 `incompleteEntries`），`blink.user_timing` 异步 `ph: "b"/"e"`（配对键兼容 `id2.global` / `id2.local` / `id`，跨 `pid` 可配；无 `meta` 普通全局事件满容量时优先淘汰且不误计 `omittedEntries`）与 `X` / 同步 `B` / `E`（普通 `B`/`E` 占位帧保证嵌套栈不错配）。
- **主线程消歧**（`resolveMainThreadForTrace`，`performanceTraceParse.ts` 收拢为单一真源）：优先最新主帧 `navigationStart` 命中的 `CrRendererMain`；其次 `TracingStartedInBrowser.args.data.frames[]` 顶层主帧（不含 `isInPrimaryMainFrame`，防 OOPIF 劫持）匹配存在 `CrRendererMain` 的进程（同源优先、其次非 `about:blank`）；多 tab 竞争无法消歧时返回 `ambiguous-main-thread` 并在报告 `warning` 提示，不再盲选首个 renderer。
- **隐私与边界**：detail 对象用 `Object.create(null)` 构造并跳过原型键，键名 / 轨道名 / 轨道组 / 字符串值统一经 `redactAndCutDetached` 脱敏与截断；`sliceCustomTrackReport` 对 `limit` / `offset` 夹紧并处理 `NaN`。
- **工具接线**（`performanceTool.ts`）：`PERF_ANALYZE_SECTIONS` 成为 schema 与 validator 单一真源，新增 `"custom-track"` 段与无冗述 `trackName` / `trackGroup` / `offset` 参数（各参数 1–200 字符 / 非负整数），复用既有 spill 管线，不新增第 53 个 MCP 工具。
- **接缝包**（`scripts/seam-packs.json`）：`browser-evidence-tools` 补入本轮新增 / 修改的实现文件与 18 个单测，改这些文件必跑证据链。

## 验证与待实测

- **检查（按契约 417 未跑全量）**：`typecheck:node` / `tsconfig.web.json` / `typecheck:mobile` / `typecheck:tests`（4GB 堆）0 错误；`hooks-guard`（1743 文件）、`check-deps`（0 违规 / 0 环）、`perf-hygiene-guard`、`arch-budget-guard`（新增越界 0 / 基线增长 0）全绿；定向 `oxlint` 0 警告 0 错误；接缝包 `browser-evidence-tools` **21 个测试文件 / 217 用例**全绿（含 `devtoolsAuth.test.ts`、`EverydayBrowserHost.test.ts`、`snapshotJournal.test.ts`、`actionEvidence.test.ts`、`performanceCustomTrack.test.ts`、`inputClickOptions.test.ts`、`sessionGate.test.ts`、`builtinMcpBudget.test.ts` 等），并曾跑通 `BrowserService.test.ts`（96/96）、`BrowserServiceBuiltin.test.ts`（46/46）、`BrowserServiceActionScope.test.ts`（30/30）、`bvtFeedbackRegressions.test.ts`（8/8）、`mcpLoopback.test.ts`、`pwDebugCollector.test.ts`、`netCapture.test.ts`。
- **对抗复审**：3 路只读红队 4 轮复审（协议/输入/多帧等待、快照/写屏障/Abort/回执、证据投影/Custom Track/门禁），终轮全部 `P0=0, P1=0, P2=0` 通过。
- **待用户实测**：
  - 日常浏览器（Chrome 144+/147+ 开启远程调试）：首次触发授权弹窗点「拒绝」应清晰报 403 且不崩溃、点「允许」后工具可用且重连不再重复弹窗；
  - 对普通按钮、`select > option` 与 iframe 内元素执行 `click({ button: "right" | "middle", dblClick: true })` 与 `wait_for({ text })`，确认右键 / 双击不改 `<option>` 选中态且跨帧文本可命中；
  - 触发 `alert` / `confirm` 的动作后 `handle_dialog({ action: "accept" })` 不卡死；取消在途写动作返回 `OUTCOME_UNKNOWN` JSON 而非普通文本，且 `list_pages` 仍可读；
  - 触发控制台 / 网络错误后执行写动作，确认纯文本回执尾部出现 `[delta]` 且 JSON 输出不被污染；
  - 在含 `console.timeStamp(...)` 或 `performance.measure(..., { detail: { devtools: { dataType: "track-entry", track } } })` 的页面执行 `performance_start_trace` → `performance_stop_trace` → `performance_analyze_insight({ section: "custom-track" })`，确认轨道条目与脱敏正常。

## 行为口诀

**「连接归连接：wsPath 直连 + 共享 deadline + token 仅 open 后 CAS；证据归采集器：基线只存标量与哈希，清空 / 淘汰分通道记账；动作语义归统一回执：写已派发未终态就是 `OUTCOME_UNKNOWN`，弹窗未结算放行 `handle_dialog`；Trace 归纯分析层：只认真实 `TimeStamp(ph:I)` 与异步 `b/e`，主线程不唯一就报 `ambiguous-main-thread`」**。
