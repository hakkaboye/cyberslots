# 手机端回复图片直达全屏缩放与文件预览双指缩放

> 归属：[04-features/README.md](../README.md) · 移动端 / PWA 域 · 代码提交 `60446ecb4`（`feat(mobile): 恢复被并发会话暂存的移动端图片缩放与预览改动`）· 契约 888 / BP-MOBILE-001

## 背景与判据

手机端此前仅「用户自己发的图片缩略图 / 远端 Markdown 图 / Mermaid / 审批卡图片」接了全屏 `Lightbox`；Agent 回复里的本地图片链接（如 `light-compare.png`）与工作区文件抽屉里的图片、Markdown 内嵌图都是纯静态 `<img>`，且 PWA 全局声明 `user-scalable=no`，高分四宫格代码对比图在竖屏手机上完全无法双指放大读字。判据：**看图入口设计遗漏补齐 + 手势与异步生命周期缺陷收口**。

## 关键落地

1. **对话内图片链接直达全屏**（`mobile/src/components/workspace/ImageFileLightbox.tsx`、`mobile/src/pages/SessionPage.tsx`）
   - 命中白名单图片后缀（`png/jpg/jpeg/gif/webp`，不区分大小写）的文件引用直接全屏打开黑底 `Lightbox`，不再先弹 82vh 半屏抽屉；顶栏保留文件名、体积、「添加到对话」与「在工作区文件中查看」快捷入口，切换会话 / 归档视图即收起。
   - `resolveImageFileTargetPath` 单一真源：拒绝尾斜杠目录与纯 `?`/`#` 引用，双阶段自左向右扫描 `#`（先处理后缀含 `/` 或 `\` 的跨段 fragment，再按首个已知扩展名前缀判定 / 剥离 fragment），既保住 `docs/shot#1.png`、`docs/dir#1/shot.png#frag?v=2`、`C:\dir#1\shot.png#fig\1.png` 等合法含 `#` 路径，又拒绝 `docs/a.png#notes.md`、`docs/C#/notes.md#fig/shot.png` 等非图片引用并规范剥离 `?query` / `#fragment`。
   - `fs.resolve` → `fs.read` 两跳沿用工作区相对路径解析口径；失败弹可读 Toast 收起，超 2MB 展示专属体积提示（与后端 `IMAGE_INLINE_MAX_BYTES` 一致）；加载态按 `targetKey` 同步推导、离场 180ms 保留终态快照，绝不闪空/闪旧图；灯箱内「添加到对话」在灯箱自身 `footerNotice` 显示反馈，避免被 `z-50` Portal 压在全局 Toast 之下。

2. **共享手势几何与自适应倍率**（`mobile/src/components/imageZoomMath.ts`、`mobile/src/components/Lightbox.tsx`、`mobile/src/components/workspace/InlineImageZoom.tsx`）
   - 按图片 `naturalWidth / clientWidth` 与 `naturalHeight / clientHeight` 双轴计算上限：小图保底 `6×`，高分多格对比图最高 `12×`，突破旧 `4×` 天花板；双指以中点为锚点、双击 `2.5× ↔ 1×`、放大态单指平移、边界夹紧与 `0.35` 越界阻尼、倍率胶囊松手 900ms 自动隐去。
   - 修复真机 `touch-action: none` 下首击合成 `click` 抢跑关闭灯箱导致双击不可达：轻点延迟 `260ms` 过双击窗口（250ms）再判定；放大态（`scale > 1.05`）轻点绝不关闭，仅切换顶栏显隐。
   - 2→1 错峰抬指标记 `fromPinch` / `transitionCleared`，绝不误关灯箱、误开全屏或误翻顶栏；`touchcancel` 独立处理只做回弹与状态归零，绝不提交关闭 / 切图 / 开全屏；离场阶段保留视觉内联样式与 `chromeHidden` 保住下拉飞出与放大淡出动画；回弹 230ms 内被新手势打断时清掉内联 `opacity: '1'` 防压死放大态顶栏隐藏；`hasHeader` 态跳过子级关闭按钮的二次透明度叠加。

3. **文件预览抽屉与 Markdown 内嵌图**（`mobile/src/components/workspace/FilePreviewView.tsx`、`InlineImageZoom.tsx`、`MdPreviewImg.tsx`、`src/shared-ui/components/MdPreviewImgView.tsx`）
   - 工作区文件树点开图片在抽屉内直接双指缩放、双击放大与放大态平移；`1×` 轻点图片或顶栏「全屏查看」按钮进全屏 `Lightbox`，系统返回键按「全屏 → 抽屉预览 → 文件树 → 关闭」逐层退出。
   - `MdPreviewImgView` 新增可选 `onImageClick`（桌面端不传保持纯静态 `<img>` 零回归），点击时检查 `!e.defaultPrevented && !e.currentTarget.closest('a[href]')`，避免链接包裹图片双重触发跳转与灯箱；`PlanDocCard` / `ApprovalCard` / `RaceArtifactSheet` 补齐 `onOpenFileRef` 透传。
   - `.md` 预览按 `fileKey0` 同步派生 `currentData` / `currentGitBase` / `error`，切文件加载中与失败态均不消费上一文件数据；`enterEdit` 单调 `enterEditSeqRef` 防止截断文件全量读在途切文件卡死编辑按钮或 A→B→A 迟到回包劫持。

4. **异步与返回栈代次守卫**（`mobile/src/pages/session/useSessionActions.ts`、`mobile/src/components/workspace/WorkspaceFilesSheet.tsx`、`mobile/src/hooks/useBackIntercept.ts`、`mobile/src/pages/SessionPage.tsx`）
   - 抽屉打开链路统一单调 `openSheetSeqRef` + `mountedRef` + `activeSessionIdRef`，`fileRefOpen` 绑定 `sessionId` 与单调 nonce，切会话与卸载即作废在飞 `session.getMeta`，杜绝 A→B→A 串回。
   - `WorkspaceFilesSheet` 的 `detailReqSeqRef` 覆盖 `useBackIntercept` / `close()` / UI「← 返回」/`initialTab` 切换 / `rootsKey` 变更 / 卸载，并在 `openDetailFile` 的 `go()` 回调二次复核代次与存活，避免脏草稿确认框挂起期间在飞 `fs.resolve` 劫持待执行回调。
   - `useBackIntercept` 1→N 同帧切换补 `replaceState` 旧栈顶；`SessionPage` 的挂起 `onOpenInWorkspace` 回调经 `runAfterBackInterceptSettled(..., { expectClose: true })` 等待回退落定，并在其他抽屉入口 / 新文件引用 / 切会话 / 卸载时撤销。

## 验证与待实测

- **代码提交**：`60446ecb4`（26 个代码 / 测试文件，纯净代码 commit）。
- **实测检查（绑定终态）**：`npm run typecheck` 退出码 0（4 套 tsconfig + `hooks-guard` / `z-layer-guard` / `check-reuse` / `ui-guard` / `contract-verify` 等 30+ 静态守卫与自检全绿）；`oxlint` 26 文件 0 warnings / 0 errors；接缝包 `race-cross-end` + `top-rails-composer`（40 文件 / 565 用例 + 4 守卫）全绿；定向单测 13 文件 / 122 用例全绿（**未跑全量**，按契约 417）。
- **待用户真机实测**：部署移动端更新后在手机 PWA 验证 6×–12× 双指缩放、双击 2.5×↔1×、放大态平移与顶栏显隐、下拉/返回键关闭、顶栏「添加到对话」与「在工作区文件中查看」、抽屉内就地缩放、`.md` 内嵌图点击放大及 >2MB 图片体积提示。
