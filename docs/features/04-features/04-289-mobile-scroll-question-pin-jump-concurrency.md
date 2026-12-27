# 4.289 移动端吸顶提问胶囊定位事务与后台历史续载并发拉扯根治 + 胶囊去闪烁

## 背景与问题

移动端用户反馈在长对话场景下存在定位撕扯与界面闪烁问题：
> 「我刚进入对话，加载出最后一条提问的气泡我就点击，虽然最终能正确定位到提问位置，但过程的对话感觉一股力量在上滑一股力量在下拉，会有闪动。」

该场景对应于移动端渐进式长列表加载与定位平滑滚动交互并发的边缘态。

### 根因分析（功能设计遗漏收口）

经过代码级调用链核实，定位撕扯与界面闪动由四组并发对抗机制共同引发：

1. **调度并发下推内容**：
   - 移动端高延迟网络下首屏先呈现尾部 80 条消息；首屏上屏后，`SessionPage` 安排了 900ms 的 `loadAllOlder` 批量前插续载以及 260ms 的 `queueAutoLoad` 逐页前插。
   - 用户在首屏刚出现（<900ms）即点击吸顶胶囊触发定位事务（`beginJumpToMessage`，持续约 400~900ms），自动续载的响应恰好落在定位平滑滚动的飞行窗口内。
   - 每页前插历史将容器内容整体向下推送，导致目标提问节点的物理坐标瞬时下沉。

2. **定位锁内跳过前插补偿 + 预算耗尽硬吸附反跳**：
   - 定位事务激活期间（`jumpLockRef.current.active`），`SessionPage.tsx` 的 `messages` 布局效应为防止前插补偿与定位目标平滑动画冲突，直接跳过了常规的前插零位移补偿（`capturePrependAnchor`）。
   - 目标节点坐标被前插下推后，`assertJumpPosition` 触发 `retargetJump` 试图重新对齐目标；当重定向预算（`JUMP_MAX_RETARGETS = 6`）耗尽后，状态机退化为瞬时硬吸附（`snapJumpTo`）。
   - 硬吸附直接改写 `scrollTop`，与在途原生平滑滚动（`scrollTo({ behavior: 'smooth' })`）在反方向上对抗，产生强烈的「上一股力、下一股力」视口上下拉扯撕裂感。

3. **无关 ResizeObserver 撑高空烧重定向预算**：
   - `assertJumpPosition` 挂接在视口容器的 ResizeObserver 上；在定位事务飞行中，流式正文滴漏（drip text）、尾部数据合并（refetch echo）等任何与本次定位目标无关的内容高度撑高，也会无差别触发 `assertJumpPosition`。
   - 由于缺乏落点漂移门控，无关撑高频繁重启平滑动画并过早耗尽 6 次重定向预算，直接加速了向硬吸附反跳的恶化。

4. **吸顶胶囊重挂重播入场动画与位移振荡**：
   - 吸顶提问胶囊（`QuestionPin.tsx`）在定位飞行中，随着视口滚动跨越历史提问节点，`pinned.id` 频繁切换导致 `key={pinned.id}` 重新挂载，反复触发 `question-pin-in` 入场动画。
   - 同时，上推位移 `push` 在视口阈值附近来回变化，胶囊自身不断产生几何抖动，构成了脱离滚动视口之外的第二个独立闪烁源。

---

## 落地设计

针对上述四处机理缺陷，实施系统性闭环收口改造：

### 一、后台自动续载排程与在途双闸门冻结 + 释放恢复（`mobile/src/pages/SessionPage.tsx`）

1. **自动续载意图显式打标**：
   - `loadOlder` 与 `loadAllOlder` 函数签名增加可选参数 `{ auto?: boolean }`（缺省为 `false`）；
   - 仅 `queueAutoLoad` 调度链路与首屏 900ms 批量 kick 传入 `auto: true`。

2. **排程入口与定时器双闸门**：
   - `queueAutoLoad(delay)` 排程入口：若定位锁处于激活状态（`jumpLockRef.current.active`），直接拒绝安排 `setTimeout`，将待恢复标记置位 `pendingOlderLoadRef.current = true` 后立即返回；
   - `queueAutoLoad` 定时器回调与首屏 900ms 定时器回调：在派发执行前再次复检定位锁，若已激活同样记录 pending 并退出，防御「定时器先入队、定位锁后激活」的时序交叠。

3. **在途 auto 批提交期安全弃置**：
   - 在 `enqueueWindowUpdate` 提交前置检查中：若定位锁已激活且本批属于 `auto: true` 自动续载，置位 `pendingOlderLoadRef.current = true` 并直接返回 `null` 弃置本批应用；
   - 弃置走既有 `applied === false -> finally -> queueAutoLoad(...)` 通路自然收口；
   - 分页游标始终由当前窗口内最老消息 ID（`olderPageAnchorId`）现场推导，弃置不会导致游标漂移或历史数据丢失。

4. **事件驱动的释放恢复**：
   - 在定位事务退出中枢 `cancelJump` 中，按终态原因分流处理：
     - `done` / `user-intent` / `scroll-bottom`：若持有 `pendingOlderLoadRef.current`，原子清空标记并调用 `queueAutoLoad(0)` 立即恢复后台分页链；
     - `restart`：保持 pending 标记不变，由新事务结束接续恢复；
     - `hidden` / `session-switch` / `unmount`：丢弃 pending 标记（切回前台由既有 foreground sync 重新对账）。

5. **豁免边界守卫**：
   - 目标节点缺失触发的定位自救 `loadOlder()`（F/K4 场景）与用户滚顶/顶部按钮的手动 `loadOlder()` 严禁携带 `auto`，全量豁免冻结与弃置，确保关键交互与异常自愈通路畅通。

### 二、不可避免前插的同帧零位移补偿（`SessionPage.tsx`）

在锁内 `messages` 布局效应中，针对未被弃置的救援页或手动前插页：
- 不再盲目跳过前插补偿，而是同帧复用当前 pass 已经捕获的 `prependAnchorKey`、`prependAnchorTop`、`prependFallbackHeight` 与 `prependViewportAnchor` 局部锚点；
- 优先通过目标 item 相对内容顶部的偏移（`itemTopInContent`）执行零位移补偿，锚点缺失时回退 `scrollHeight` 差值补偿；
- 补偿改写在同一布局 pass 内完成，然后再执行 `assertJumpPosition()`，从根本上杜绝前插引发的目标节点下沉与反向撕扯。

### 三、`assertJumpPosition` 真实落点漂移门控（`SessionPage.tsx`）

- 引入常量 `JUMP_DRIFT_MIN_PX = 4px`；
- `assertJumpPosition` 在重新对齐前，首先基于目标节点真实几何与视口边界计算本次钳位后的目标落点（`jumpTargetFor`）；
- 将新落点与上次瞄准落点对比，仅当绝对差值 $\ge 4\text{px}$ 时才调用 `retargetJump`；
- 小于 4px 的微小抖动或无关 RO 撑高仅静默刷新 `aimTop/aimHeight` 记录，不重启平滑动画、不消耗 6 次重定向预算。

### 四、吸顶提问胶囊 `jumping` 展示态去闪烁（`mobile/src/components/QuestionPin.tsx`）

1. **展示态属性传递**：
   - `QuestionPinProps` 增加可选属性 `jumping?: boolean`；
   - `SessionPage` 在 `beginJumpToMessage` 时置 `setJumping(true)`、在 `cancelJump` 时置 `setJumping(false)`，下发纯展示状态。

2. **动画与上推冻结**：
   - 胶囊组件内部维护 `frozenPushRef`；在 `jumping === true` 期间冻结上推位移 `push`，维持进入定位瞬间的相对位置；
   - 通过 `!jumping && shownPush === 0 ? 'question-pin ' : ''` 屏蔽 `question-pin-in` 入场动画，节点即便随滚动切换也坚决不重播入场动效；
   - 内部依然持续响应消息变化以保持 `pinned` 与目标 push 最新，定位释放后一次性对齐，根除飞行期间自身的频繁抽搐。

### 五、真 DOM 探针首屏即点扩展（`probes/_mobile-scroll/drive-pin.cjs`）

扩展真实浏览器控制探针，支持 `instant` 模式：
- 滚动容器与胶囊一出现立即点击（不等 900ms 续载完成）；
- 注入视觉瞬移监测点（`__maxAnchorJump` 追踪旁观节点屏幕偏移）；
- 断言定位飞行全程 scrollTop 序列单调无反向段、无 >60px 单帧硬吸附跳变、终态落点稳定落在 12±8px 契约区间。

### 六、前插零位移补偿改锚视口首个可见项（边界回合重折叠改座欠补根治）

1. **问题与根因分析（功能设计遗漏收口）**：
   - 用户反馈：「手机端现在还有问题，有时候手机端进入对话点击最后一个提问的气泡，然后自动滚到了稍微中间的位置，而且被上滑的距离还挺远的，3-5个屏幕以上。」
   - 根因分析：在渐进式加载的长会话中，首屏先加载尾部 80 条，后台分页链持续逐页前插（每 ~300ms 一页，持续数秒）。每页前插时 `capturePrependAnchor` 负责捕获锚点以在 `messages` 布局效应中执行零位移补偿。
   - 旧逻辑盲目获取已加载窗口的第一条渲染项（`content.querySelector('[data-item-key]')`）；当新前插的那一页**补全了窗口顶部被截断回合的头部**时，窗口首条的 `worked-*` 折叠组会按首个折叠项**重新改座到前插区域内部**。
   - 此时该组项的内容坐标位移远小于整页真实新增高度（实测真实 7488 条会话：页面长高 9739px，组项仅下移 4269px，**单页欠补 5470px**）。随着后台分页链每一页推进，每页欠补累加，导致用户刚通过胶囊跳回去的目标节点被不断向上甩开，实测累积漂移达 **10552px（约 15 屏）**，目标停在视口中间甚至更上方。
   - 属前插补偿锚点选取只按「窗口首项」规划、未按「视口可见项」规划的功能设计遗漏。

2. **视口首个可见项锚定（`mobile/src/pages/SessionPage.tsx`）**：
   - `capturePrependAnchor` 普通前插分支改取**视口内最上方可见渲染项**（`getBoundingClientRect().bottom > el.getBoundingClientRect().top + 1`，与 `sampleViewAnchor` 视口判据对齐）；
   - 若首个可见项恰好为窗口首条且属于折叠组或工具组（`worked-*` / `tools-*`，唯独该类项会在回合补全时改座或换 key），自动顺延一项；
   - 锚点缺失时安全回退 `scrollHeight` 差值补偿。

### 七、定位飞行期「先上窜再回拉」过程异常收口（2026-12-26，契约 893 · BP-MOBILE-002）

1. **问题与判据**：
   - 用户反馈：「有时候手机端，点击提问气泡，会感觉画面往上滑了很多又被拉下来了，虽然最终定位位置是对的，但过程不对。」
   - 前述一~六已把**落点**锁死（12±8px 落定、漂移门控、auto 批弃置、可见项锚定），但**过程轨迹**没有被任何判据约束：只要终态对位，中间允许出现「先冲过目标上方再被平滑拉回」的反向段。
   - 判据拆两半：**属功能设计遗漏**的是闸门只覆盖 `auto` 一档（被动滚动预取无闸门）与分支会话自成一套翻页实现（多入口不一致）；**属纯代码缺陷**（登记 BP-MOBILE-002、不重复计入功能流水）的是目标上方异步增高未同帧补偿、向上跳转补页后折叠改座产生负向补偿、非首项折叠组锚点欠补。

2. **闸门覆盖被动滚动预取（`mobile/src/pages/messageWindow.ts` / `sessionScrollHelpers.ts` / `useSessionMessages.ts` / `useJumpLock.ts`）**：
   - 新增 `isJumpScrollPrefetchLocked(lock)`：`lock.active && !lock.pagingOlder && lock.aimTop != null` 才算「目标已在当前 DOM 且正在平滑飞行」，此时被动滚动预取会以「半途前插」的形式打断飞行。
   - `runSessionOlderPageLoad` 增加 `isJumpScrollPrefetchLocked` / `onJumpScrollPrefetchPending` 以及提交期闸门 `gateDuringJump`（缺省仍与 `auto` 同值，避免改动既有语义）；只闸停 `trigger: 'scroll' && !manual`，**手动滚顶、目标缺失自救页（`loadOlder()` 无 auto/scroll）与未加载目标跨页补页一律放行**。
   - pending 记账拆成两路：`pendingOlderLoadRef`（auto 暖加载）与 `pendingScrollOlderLoadRef`（被动预取），`resetOnSwitch` 一并清零。
   - 释锁恢复在 `cancelJump` 末尾按实况判定：`restart` / `hidden` / `session-switch` / `unmount` 不恢复；auto 走既有 `queueAutoLoad(0)`；被动预取要求 `reason !== 'scroll-bottom'`、`scrollTop < 80` 且 `hasOlderMessages(w, minStart)`，才续 `loadOlder({ trigger: 'scroll' })`（用户已回底则绝不再拉历史）。
   - `runSessionOlderRangeLoad` 等待空闲因定位锁中止时补记 pending 且不计失败（回前台不再误判失败冷却）。

3. **飞行期未补偿位移同帧补齐（`useJumpLock.ts` / `useSessionScroll.ts` / `sessionSharedRefs.ts`）**：
   - `ScrollCallbacks` 新增同步版 `syncViewAnchorNow()`（取消在途 rAF 立即采样），`JumpCallbacks.assertJumpPosition` 增加 `alreadyCompensatedDelta` 入参。
   - `useSessionScroll` 的锁内 `messages` 布局效应把 `applyPrependCompensation` 的 `appliedDelta` 原样传给 `assertJumpPosition`；后者扣除已补偿量得到目标上方**未补偿**增量（`prevAim <= preCompScrollTop + JUMP_TOP_PAD + 4` 才认账），交 `retargetJump(compensateDelta)` 先同帧写 `scrollTop` 再 `scrollTo({ behavior: 'smooth' })` 续飞，`jumpTick` 同样在 `canCompensate` 分支走该路径（图片 / Mermaid / HTML 预览 / 慢速工具卡迟到增高）。
   - 所有程序化写 `scrollTop` 的位置（瞬移、硬上限收口、settle/hold 对齐、反向钉位）统一同步刷新 `programmaticScrollTopRef` 与 `lock.lastTop`，并把 `sampleViewAnchor()` 换成 `syncViewAnchorNow()`，避免「写入已发生、锚点仍是上一帧」的二次误判。

4. **向上跳转绝不回拉（`JumpLock.direction`）**：
   - `JumpLock` 新增 `direction: 'up' | 'down' | 'unknown'`，`beginJumpToMessage` 按目标与当前 `scrollTop` 关系判定；`pagingOlder` 或目标尚未进 DOM 一律记 `up`（跨页补齐天然是向上）。
   - `retargetJump` 在 `direction === 'up'` 且投影落点 `projectedTop < target - 2` 时**直接同帧钉到 `target` 并返回**，不再起平滑动画 —— 这就是「补页补出目标后边界回合瞬间折拢、负向补偿把 `scrollTop` 砸到目标上方」时的反向轨迹根除点；`assertJumpPosition` 的早退条件也补 `overshotUpward` 判据，冲过目标上方时必须重定向。

5. **跨页补齐的帧边界（`pagingDone`）**：
   - 新增 `lock.pagingDone`：目标消息已合入窗口但尚未完成 React 布局渲染时置位并继续 `scheduleJumpTick`，**保留** `pagingOlder` 直到同帧 `useLayoutEffect([messages])` 补偿完成，`finishJumpPaging` / `cancelJump` 才能解除并起表；`jumpTick` 见到 `pagingOlder && pagingDone` 直接走 `finishJumpPaging`，杜绝「过早耗掉飞行预算或记错瞄准基线」。

6. **前插锚点优先非折叠稳定项（`mobile/src/pages/prependAnchor.ts`）**：
   - 原实现只跳过 `i === 0` 的 `worked-*` / `tools-*`；边界回合以非折叠项开头时，组项落在 `i >= 1`，或 gap `preferredKey` 直接命中组项，仍会采到「会改座」的锚点而欠补。
   - 改为把组项一律收进 `groupFallbacks` 尾备选：先尽力采紧邻的非折叠稳定项，只有在稳定项不足 `PREP_ANCHOR_MAX` 时才用组项兜底。

7. **分支会话复用同一翻页实现（`mobile/src/components/SideChatOverlay.tsx`）**：
   - 删除 `SideChatOverlay` 内自建的 `loadOlder` 全量实现（race 重试、冷却、`commitOlderSlice` 拼装），整体改为调用 `runSessionOlderPageLoad`，以 `minStart: forkSeedCount` 传下界（内部对 `hasOlderMessages` / `fetchStart` / `clampOlderPageToMinStart` 统一生效），并按本层 refs 接线 `pendingScrollOlderLoadRef` / `isJumpScrollPrefetchLocked` / `prependSnapRef` 清理。
   - 净减 91 行，分支会话从此与主会话共用同一闸门、同一失败冷却与同一 pending 恢复口径；同时消掉 `arch-budget-guard` 因修复引入的分支数越界。

8. **验证（按契约 417 未跑全量）**：
   - `typecheck:mobile`、`typecheck:tests`、`scope-guard`（12 个改动全在声明面内）、`run-seam-tests`（8 个生产文件未命中接缝包）与 12 文件 `oxlint`（0 error，存量 1 warning 不在本会话改动内）全绿。
   - 定向 Vitest 6 文件 **84/84 通过**：`SessionPage.questionJump.test.tsx` 22 例（新增 P / Q / R）、`messageWindow.test.ts` 22 例（新增 scroll 预取闸门与 range pending 记账）、`SideChatOverlay.scrollPin.test.tsx` 15 例（新增分支在途 scroll 预取闸停）、`SessionPage.onDemandScroll.test.tsx` 10 例（新增非首项 / gap 折叠组锚点）、`QuestionPin.test.tsx` 与 `SessionPage.stickyBottom.test.tsx` 全绿。
   - **待用户实测**：真机 PWA 下「长回复含 Mermaid / 图片 / HTML 预览」与「仍有更早消息的超长多阶段任务链」两类会话点击吸顶提问气泡，须单向平滑落位、全程无上冲再回拉。

---

## 研发规范沉淀

在根目录 `AGENTS.md` 沉淀固化 **第 279 条契约：移动端提问胶囊定位事务与后台续载并发互斥及防拉扯去闪烁契约（强制）**，并补齐前插零位移补偿改锚视口首个可见项规范。

2026-12-26 追加收口：契约正文已按领域拆分到 `docs/agents/mobile.md`，本次沉淀 **第 893 条契约：移动端提问胶囊定位飞行期过程轨迹与翻页闸门口径契约（强制）**（过程轨迹不得有反向段、闸门按入口逐档接线、主/分支会话共用同一翻页实现），可执行绑定登记在 `scripts/contract-verify.json`（`mobile/src/pages/SessionPage.questionJump.test.tsx` P/Q/R + `mobile/src/pages/messageWindow.test.ts` + `mobile/src/components/SideChatOverlay.scrollPin.test.tsx`）。

---

## 验证与测试

1. **单元测试回归（`mobile/src/pages/SessionPage.questionJump.test.tsx`）**：
   - 运行 15 个测试用例，全量绿灯通过：
     - **K1 首屏即点专项**：模拟高延迟渐进首屏只加载尾部 80 条，胶囊出现立即点击，飞行期 scrollTop 序列严格单调无反向段、单次写入位移无 >60px 瞬移、`smoothCalls` 增量 $\le 2$、落点命中 12±8px，定位释放后自动续载恢复且无定时器泄漏；
     - **K2 在途前插弃置与恢复**：通过可控在途闸（`olderGate`）构造「已 fetch 完成、提交前锁已激活」竞态，断言 auto 在途批在锁内被安全弃置，释放后重拉成功；
     - **K3 无关 RO 不空烧预算**：飞行中每 40ms 持续撑高尾部内容，断言重定向次数与 smoothCalls 零增长；
     - **K4 救援页不被误伤**：目标缺失触发的自救 `loadOlder()` 在锁内正常落地，无反向段且落位正确；
     - **L 边界回合补全折叠改座专项（新增）**：构造尾窗切口落在边界回合思考下段 `th2`、首项为截断折叠组 `worked-*` 的场景，后台前插补全头部致组项改座，断言补偿改锚视口可见项后目标提问全程不发生漂移；并通过契约 203 可失败性反向自检（临时回退盲目取窗口首项旧逻辑，断言精确报 4000px 偏差转红，还原后全绿）；
     - **既有 A ~ J 组测试**：基础定位、抗回底、抗半程撑高、手势让位、短会话、stale pin、高亮清理等全部保持绿灯。
   - 修复单测几何替身在 layoutEffect 提交当帧缓存顺序表过时缺陷，实现 `liveOrder` 实时 DOM 查询。

2. **真机控制探针（`probes/_mobile-scroll/_drive-drift.cjs`）**：
   - 真实 7488 条长会话 + 300ms 模拟高延迟网络 + 15 页连续后台前插：
   - 修复前：回跳落定后随分页链漂移 10610px；
   - 修复后：回跳落定后全程最大漂移彻底收敛至 **2px**，终态落点稳定在 12±1px。

3. **静态类型与工程门禁**：
   - `npm run typecheck`（Node + Web + Mobile + hooks-guard / check-reuse / ui-guard）零错误。
   - `npm run scope:check` 全量在允许面内通过。
