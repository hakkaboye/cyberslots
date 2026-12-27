# BP-BROWSER-021：探测失败被当成判定事实、敏感标记收集过早，密码框漏入审批闸

- **症状**：单帧快照增量探测 `DOM.describeNode` 瞬态失败时，把 `password: false` 写进 `domInfo` 并提交缓存；同一文档后续快照命中 `loaderSig` 缓存不再重探，密码框 UID 不进入 `ref.sensitiveUids`，`fill({ uid })` 在自动模式下可能绕过逐次敏感审批。另一路径：`sensitiveUids` 在 `enrichLiveFormStates` **之前**收集，运行期才探测出的动态密码框永远漏收。
- **根因**：把「探测失败 / 尚未探测」当作「确定不是敏感字段」写入长期缓存；敏感标记在最终节点状态（含实时表单补全）确定之前就落账，属于证据收集顺序与失败语义错误，不是功能设计遗漏。
- **修复模式**：
  - 瞬态探测失败一律不写入判定缓存（`.catch(() => undefined)` 跳过该项），留待下次快照重探；禁止以默认安全值（`password: false` 等）伪造探测结论。
  - 敏感标记必须在 `enrichLiveFormStates` 完成之后从最终节点树统一收集，再随快照原子提交；`enrichLiveFormStates` 必须显式接收本轮局部 `domInfo`（`domInfoOverride`），不得直读尚未提交的旧 `ref.domInfo`。
  - 纵深防御：`enrichLiveFormStates` 的 `.el-select` / `.ant-select` 分支读取选中值前拒绝 `type="password"` 的 `<input>`，即使页面动态把 `type` 改成 `password` 也不回传明文。
- **错误示例**：`DOM.describeNode` 失败分支 `.catch(() => ({ backendNodeId, traits: { password: false } }))` 并写入 `domInfo`；`if (n.sensitive) ref.sensitiveUids.add(uid)` 写在 `enrichLiveFormStates` 之前；`enrichLiveFormStates` 直接读 `ref.domInfo?.get(backendNodeId)` 判断 `isPwd`。
- **正确实现**：`src/main/browser/browserDomTools.ts`（失败不缓存、enrich 后统一收集 `stagedSensitiveUids`、局部暂存 + 原子提交）、`src/main/browser/snapshotStateEnrich.ts`（`domInfoOverride` 参数与密码输入复核）、`src/main/browser/snapshotJournal.ts`（`commitSnapshotIfCurrent` 代次守卫）。
- **回归锚点/守卫**：`src/main/browser/snapshotJournal.test.ts`（`enrichLiveFormStates` 用 `domInfoOverride` 判密码且不探测、`DOM.describeNode` 失败不入缓存下轮重探、并发提交被拒抛 `SnapshotTargetStaleError`）、`src/main/browser/browserDomTools.test.ts`；契约 879；代码提交 `3c356c674`。
- **相关**：BP-BROWSER-013（探测/验证异常 fail-open）同属「探测失败不得按默认结论放行」，本条聚焦敏感字段判定缓存与收集时序。
