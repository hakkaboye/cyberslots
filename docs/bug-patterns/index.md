# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 [README.md](README.md)。
> **体量硬红线（由 `scripts/doc-budget-guard.mjs` 门禁守卫）**：活跃表上限 **30 行**、本文件 ≤ 24 KB、全库 ID 唯一；Top 5 高频为下方活跃表按「次数」的严格投影；已稳定覆盖或 90 天未复发条目一律迁入独立归档文件 [archive.md](archive.md)（严禁在本文件末尾内嵌归档大表）。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---:|---|---|
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 |
| BP-WORKTREE-010 | 自建 node_modules 软链混入 ls-files 未跟踪致携带误报 | 3 | worktree | `ls-files` 未跟踪消费口按 `listSharedDepLinks` 剔除软链，禁只靠尾斜杠 ignore |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 |
## 活跃模式

| BP-PROC-023 | 脱敏与隐私扫描各写正则，转义/多方案漏脱敏且互判假红 | 2 | process | freeze 与 guard 共用同一 O(n) 扫描器与 JSON 视角；表驱动断言原文必红、脱敏后必绿 | ✅ 契约 912 + 单测锚点（`evidenceSecurity.test.ts` 86 例） | 2026-12-27 |
| BP-PROC-024 | 手写 JS/JSX 剥注释或 trailer 倒扫，边界样例修一冒一 | 2 | process | 剥注释与锚点提取直接用 ts.createSourceFile AST；trailer 用 git interpret-trailers --parse | ✅ 契约 912 + `e2e-selectors-guard --selftest` / `evidenceSecurity.test.ts` | 2026-12-27 |
| BP-SESSION-004 | 并发淘汰间复活再淘汰，旧收尾按引用清态致快照覆写 [] | 1 | session | SessionState 单调 evictGen 传入收尾，不符只返状态不清表/数组；净淘汰核 activeWrites=0 | ✅ 单测锚点（`messageStoreColdRead.test.ts` evictGen 门控用例） | 2026-12-28 |
| BP-ENG-060 | 透传的用户配置被当自有临时文件退出误删/跨代互删 | 1 | engine | 显式拆 `path`/`ownedPath`，外部透传 `ownedPath` 恒 undefined；自有临时名带 epoch+seq | ✅ 单测锚点（`directMcpGateway.test.ts` / `claude.plugin.test.ts`） | 2026-12-28 |
| BP-REMOTE-010 | 共享冷读绑定首订阅者 signal，A 断连致 B 响应被静默吞 | 1 | remote | 订阅者独立 signal + `refCount` 归零才 abort 并同步摘表；仅自身 `signal.aborted` 才吞取消 | ✅ 单测锚点（`messageStoreColdRead.test.ts` `runShared` / `isConnClosedAbort`） | 2026-12-28 |
| BP-MOBILE-002 | 定位飞行期内容增高未补偿、向上跳冲过目标上方再回拉，落点对过程错 | 2 | mobile | 内容变化在产生处同帧补 `scrollTop` 再续飞；`direction='up'` 禁超目标上方；闸门按入口逐档接线 | ✅ 契约 893 + 单测锚点（`SessionPage.questionJump.test.tsx` P/Q/R） | 2026-12-26 |
| BP-WORKTREE-010 | 自建 node_modules 软链混入 ls-files 未跟踪致携带误报 | 3 | worktree | `ls-files` 未跟踪消费口按 `listSharedDepLinks` 剔除软链，禁只靠尾斜杠 ignore | ✅ 契约 393/886 单测锚点 | 2026-12-26 |
| BP-WORKTREE-011 | lockfile 双向全等把源仓增量装包判成依赖漂移拒链 | 2 | worktree | 依赖闸口改 `source ⊇ checkout` 单向超集满足 + 防遮蔽守卫；检出所需包改版/降级/遮蔽才 fail-closed | ✅ 契约 886 单测锚点（`sharedDeps.test.ts` / `WorktreeMerge.test.ts`） | 2026-12-26 |
| BP-MOBILE-001 | 触屏手势 2→1 错峰抬指/touchcancel 误提交关闭，异步回包无代次串会话 | 1 | mobile | 续接手势标 `fromPinch` 只抑制合成 click；`touchcancel` 仅回弹；一律单调请求序号 + 会话/存活复核 | ✅ 契约 888 + 单测锚点（`Lightbox.test.tsx` / `ImageFileLightbox.test.tsx` / `SessionPage.imageLightbox.test.tsx`） | 2026-12-25 |
| BP-ENG-057 | OMP 恢复预检只认首行 session，title-first 会话误判缺失 | 1 | engine | 预检与分叉共用头部解析，允许首行定宽 title 槽后定位 session 头；真实 title-first 夹具锚定 | ✅ 契约 876 + 单测锚点（`compactionHistory.test.ts` / `SessionManager.seedDowngrade.test.ts`） | 2026-12-25 |
| BP-UI-031 | 捕获 drop 清 state 卸载落区，React onDrop 静默失效 | 1 | ui | 捕获 drop 清理延后下一宏任务（setTimeout 0），新拖入/drop/dragend 取消挂起；复用共享守卫 | ✅ 单测锚点（`sessionLinkUi.test.tsx`） | 2026-12-25 |
| BP-BROWSER-021 | 探测失败缓存 password:false 且敏感 UID 收集过早，密码框漏审批闸 | 1 | browser | 瞬态探测失败不写判定缓存；敏感标记在 enrich 完成后统一收集再提交 | ✅ 契约 879 + 单测锚点（`snapshotJournal.test.ts`） | 2026-12-24 |
| BP-BROWSER-020 | 隐藏/弹出未清 dockRect，后台切 tab、重建或回嵌按旧矩形把已隐藏网页重弹 | 2 | browser | 隐藏、popOut/popIn 与换窗迁移统一清 dockRect/dockCssRect（留 lastKnownDockCssRect）、跳过 popped、dom-ready/did-navigate 清孤儿 | ✅ 契约 877 + 单测锚点（`webBounds.test.ts`） | 2026-12-25 |
| BP-ENG-056 | Electron 下 stat/realpath 命中 `.asar` 子路径：归档句柄永久泄漏且 mtime 失真 | 2 | engine | `.asar` 子路径跳过 stat，指纹只锚外层归档本体；探测缓存键纳入最终解析来源 | ✅ 单测锚点（`cliVersionProbe.test.ts` / `resolveDsh.node.test.ts` / `cliExecutable.test.ts`） | 2026-12-24 |
| BP-ENG-055 | 异步链路嵌同步探测，配置页冻结主进程 | 1 | engine | 命令解析与版本门一并异步化；用禁 spawnSync 回归守住计划与快照 | ✅ 契约 860 + 单测回归 | 2026-12-23 |
| BP-ENG-054 | 目录缓存用完成时新 revision/代次给旧快照背书 | 2 | engine | 入口快照定 revision/代次，回调复核同源再写缓存；无快照回退入口起点 revision | ✅ 契约 872 + 单测（`engineCatalogFacade` / `KapServerHost`） | 2026-12-23 |
| BP-ENG-051 | 终端增量投影按静态字符串处理，丢字/吞输出/跨代串数据 | 2 | engine | 独立 ANSI 状态机 + incarnation/entrySeq 游标 + 当前 proc/owner 原子收口 | ✅ 契约 865 + 单测/真实 PTY（`terminalText.test.ts` 等） | 2026-12-22 |
| BP-BROWSER-018 | 白帧/冻结旧帧/截断签名被当正常截图证据 | 1 | browser | 二次仍 blank/stale 必 fail-closed，重拍走真实 invalidate；视觉签名只取视口可见直接文本节点，截断标 skipped | ✅ 契约 867 + 单测锚点（screenshotTool / screenshotProvenance / pageEnvironment.visualSignature） | 2026-12-22 |
| BP-UI-030 | Markdown 选区行号失败回退 L1，且去重漏比正文静默吞选区 | 1 | ui | AST source position 映射真实行号，缺失不伪造；代码选区去重纳入正文快照 | ✅ 单测锚点（`FilePreviewPanels.selection.test.tsx` / `mdPlugins.test.ts`） | 2026-12-22 |
| BP-UI-032 | 销毁 xterm 后 Viewport/IME 裸 setTimeout 与 rAF 读空 renderer 抛 TypeError | 1 | ui | 销毁前调 `disposeXtermSafely`：置空 `syncScrollArea`、以 window 为 receiver 取消 `_refreshAnimationFrame`、复位组字双标志 | ✅ 契约 891 + 单测锚点（`terminalTheme.test.ts` / `TerminalPanel.keepAlive.test.tsx`） | 2026-12-26 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 | ✅ 单测锚点（codex replay / `engineCliUpdate.test.ts`） | 2026-12-16 |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 | ✅ 单测锚点（`crossTreeConfirm` / `useEscClose` / `zIndex` / `layerContract`）+ `z-layer-guard` Z5 | 2026-12-22 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 | ✅ 单测锚点（`opencode.replay` 冻住 `Date.now()`） | 2026-12-07 |
| BP-ENG-052 | 后台账本 pending 永久卡死与未登记任务假计数、无标题公告 | 1 | engine | TTL 早醒重排最近 deadline；keyed 结算必传 key 禁匿名补偿，清 alive 迁墓碑 | ✅ 单测锚点（`backgroundLedger.test.ts` 等）+ 契约 654 | 2026-12-22 |
| BP-ENG-050 | shell 拼接截断含空格路径/参数 | 2 | engine | 最终 spawn 边界转义清 args；%* shim 二次展开 | ✅ 契约 408/652 + 单测 | 2026-12-22 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 | ✅ 单测锚点 | 2026-12-16 |
| BP-ENG-058 | 活跃 ACP 回合内子代理完成通知只靠回合末补结，长回合卡死在途态与后台徽标 | 1 | engine | 独立只读 peek 游标随既有 tailer 轮询消费完成通知；限真实 prompt 回合且 expectContinuation=false，回合末幂等去重 | ✅ 单测锚点（`antigravityTranscriptWatch.test.ts` / `AntigravityAdapter.continuation.test.ts`） | 2026-12-26 |
| BP-PROC-021 | 构建/部署脚本校验完即放行：末尾 exit(0) 覆盖失败码、产物新鲜度只看 mtime | 2 | process | 校验失败写 process.exitCode 且收尾保留；新鲜度加 version/channel 指纹对账，禁只比 mtime | ⚠️ 部分锚点（`test/mobileGuard.test.ts` 指纹单测；退出码靠 deploy 实跑） | 2026-12-26 |
| BP-PROC-022 | 测试框架自身把单次 run 递增快照算多次 flaky、ACK 后新日志判失败、回放缺 ID 卡在途或生孤儿卡 | 2 | process | flaky 按 runId 取终态去重；flush 快照 lastFlush 只查本次 token；回放按工具名复用未终结 ID 且空补丁沿用 lastToolCallId | ✅ 契约 912 + 单测锚点（`analyze.mjs --selftest` / `recorder.test.ts` / `scriptedAdapter.test.ts`） | 2026-12-27 |
| BP-SESSION-003 | fork 子会话把继承历史与父会话误判为本会话并跳过 session link 派单 | 1 | session | 文本种子/每回合现算事实/重播收缩统一声明 current_session_id 与 forked_from_session_id；session_list/outline/read 返回 hostSessionId 与 relationToHost | ✅ 契约 901 + 单测锚点（`sessionLinkRpc.test.ts` / `historySeed.test.ts` / `workspaceFacts.test.ts`） | 2026-12-28 |

## 历史归档入口

> 已归档模式（共 142 条）独立存放于 [archive.md](archive.md)，默认不加载；按需 grep 检索。
