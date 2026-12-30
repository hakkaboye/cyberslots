/**
 * computerSecretTaintGuard —— Wave 4 Step 4.1e 桌面控制全局黑屏与跨 release 防重放叶子模块（通道 E）。
 *
 * 架构红线（严守 check-deps D8/D17 与 arch-budget-guard 400 分支上限）：
 * - `ComputerService.ts` 贴近 400 分支上限（396/400），本叶子承载全部全局黑屏与 `taintedGeneration()`
 *   双检逻辑，令 `ComputerService.ts` 保持零净增分支；
 * - 仅依赖 `../infra/secretContextRegistry`（D17 纯叶子）与 `../i18n`；
 * - 任一受保护浏览器上下文进入 tainted 态时：
 *   1. `onTainted` 同步递增 `streamGen`、暂停并通知全部 `streamSubs({ paused: true, reason: 'locked' })`、
 *      清空全部内存截图/树/校验/去重/缩放缓存、调用 `broker.rejectAll()` 撤销全部挂起 `computer:*` 审批卡、
 *      立即 `pushState()` 刷新净化态；
 *   2. `getState` 省略 `screenshot`；`buildPreview` 入口直接阻断（绝不复用 `this.screenshot` 缓存）且抓取后复核 `taintedGeneration()`；
 *   3. `verifyScreenChange` 入口与抓取后均校验，命中直接跳过不产像素变化率且不回写校验缓存；
 *   4. `streamTick`、`captureNow`、`captureScreenJpeg`、`run('screenshot'|'tree'|'list_windows'|'wait_for_window')`
 *      均在入口记 `genBefore = taintedGeneration()`，并在写入任何缓存及返回结果前复核
 *      `!hasAnyTaintedContext() && genBefore === taintedGeneration()`，彻底杜绝「抓取期间 taint → releaseContext → 旧图复活」竞态。
 */

import { L } from '../i18n';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';

export interface ComputerTaintCleanupHost {
  bumpStreamGen(): void;
  pauseActiveStreamForTaint(): void;
  clearAllCaptureAndUiCaches(): void;
  rejectAllPendingApprovals(): void;
  pushState(): void;
}

/** 判定当前全进程是否存在任意存活 tainted 上下文（桌面全局黑屏态）。 */
export function isComputerTainted(
  registry: SecretContextRegistry | undefined,
): boolean {
  return Boolean(registry?.hasAnyTaintedContext());
}

/** 读取当前污点单调代次（无 registry 时返回 0）。 */
export function captureComputerTaintGen(
  registry: SecretContextRegistry | undefined,
): number {
  return registry ? registry.taintedGeneration() : 0;
}

/** 判定异步采集窗口是否全程干净：当前无 tainted 上下文且期间未发生过任何 taint/release 变更。 */
export function isComputerTaintWindowClean(
  genBefore: number,
  registry: SecretContextRegistry | undefined,
): boolean {
  if (!registry) return true;
  return !registry.hasAnyTaintedContext() && registry.taintedGeneration() === genBefore;
}

/** `ComputerService.getState()` 截图字段净化：存在任意 tainted 上下文时恒省略 `screenshot`。 */
export function guardedComputerStateScreenshot(
  screenshot: string | undefined,
  registry: SecretContextRegistry | undefined,
): string | undefined {
  return isComputerTainted(registry) ? undefined : screenshot;
}

/** 桌面流循环入口判定：锁屏或任意受保护上下文 tainted 时统一进入 `paused/locked`。 */
export function isComputerStreamLockedOrTainted(
  locked: boolean,
  registry: SecretContextRegistry | undefined,
): boolean {
  return locked || isComputerTainted(registry);
}

/** 桌面流异步抓帧返回后的废帧判定（代次变化、无订阅者、或期间经历 taint/release）。 */
export function shouldDropComputerStreamFrame(
  myStreamGen: number,
  currentStreamGen: number,
  subCount: number,
  taintGenBefore: number,
  registry: SecretContextRegistry | undefined,
): boolean {
  if (myStreamGen !== currentStreamGen || subCount === 0) return true;
  return !isComputerTaintWindowClean(taintGenBefore, registry);
}

/** `SecretContextRegistry.onTainted` 在 `ComputerService` 侧的同步清场与撤卡协调器。 */
export function handleComputerSecretTainted(host: ComputerTaintCleanupHost): void {
  host.bumpStreamGen();
  host.pauseActiveStreamForTaint();
  host.clearAllCaptureAndUiCaches();
  host.rejectAllPendingApprovals();
  host.pushState();
}

/** 桌面全局黑屏态下的标准拒绝提示（不泄露任何受保护上下文标识）。 */
export function computerTaintBlockedMessage(): string {
  return L(
    '存在受保护测试凭据上下文，桌面截图、控件树与窗口枚举已暂停（上下文销毁后自动恢复）',
    'Desktop screenshot, accessibility tree, and window enumeration are blocked while a protected test-credential context is active (restores automatically once the context is closed)',
  );
}

/** `ComputerService.captureNow()` 带全局黑屏与跨 release 双检的封装。 */
export async function captureNowWithComputerTaintGuard<
  TScale extends { shotW: number; shotH: number },
>(opts: {
  isLocked: () => boolean;
  registry: SecretContextRegistry | undefined;
  captureJpeg: () => Promise<string | undefined>;
  getManualScale: () => TScale | undefined;
}): Promise<{ data: string; width: number; height: number } | undefined> {
  if (opts.isLocked() || isComputerTainted(opts.registry)) return undefined;
  const genBefore = captureComputerTaintGen(opts.registry);
  const data = await opts.captureJpeg();
  if (!data || !isComputerTaintWindowClean(genBefore, opts.registry)) return undefined;
  const sc = opts.getManualScale();
  return { data, width: sc?.shotW ?? 0, height: sc?.shotH ?? 0 };
}

/**
 * `ComputerService.buildPreview()` 预览图采集与复用污点守卫：
 * - 入口命中 tainted 立即返回 `undefined`（严禁复用 `this.screenshot` 缓存或触发抓屏！）；
 * - 若走现抓，在 `await captureScreenJpeg()` 返回后复核 `isComputerTaintWindowClean(genBefore)`。
 */
export async function resolvePreviewImageWithComputerTaintGuard(opts: {
  registry: SecretContextRegistry | undefined;
  args: Record<string, unknown>;
  sessionId: string;
  screenshot: string | undefined;
  screenshotAt: number;
  screenshotSessionId: string | undefined;
  screenshotTarget: { kind: 'screen' } | { kind: 'window'; handle: number };
  previewReuseWindowMs: number;
  captureScreenJpeg: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  if (isComputerTainted(opts.registry)) return undefined;
  const genBefore = captureComputerTaintGen(opts.registry);
  try {
    const reqHandle = typeof opts.args.handle === 'number' ? opts.args.handle : undefined;
    const reuseMatches =
      reqHandle !== undefined
        ? opts.screenshotTarget.kind === 'window' && opts.screenshotTarget.handle === reqHandle
        : opts.screenshotTarget.kind === 'screen';
    const reuseWindowMs = reqHandle !== undefined ? 15_000 : opts.previewReuseWindowMs;
    if (
      opts.screenshot &&
      opts.screenshotSessionId === opts.sessionId &&
      reuseMatches &&
      opts.screenshotAt > 0 &&
      Date.now() - opts.screenshotAt < reuseWindowMs
    ) {
      return isComputerTaintWindowClean(genBefore, opts.registry) ? opts.screenshot : undefined;
    }
    const data = await opts.captureScreenJpeg();
    if (!data || !isComputerTaintWindowClean(genBefore, opts.registry)) return undefined;
    return `data:image/jpeg;base64,${data}`;
  } catch {
    return undefined;
  }
}

/**
 * `ComputerService.captureScreenJpeg()` 提交与缓存落位守卫：
 * 仅在抓取全程未发生 taint/release 变更时写入截图与坐标缩放缓存并返回 base64。
 */
export function commitCapturedScreenJpegIfClean<TScale>(opts: {
  genBefore: number;
  registry: SecretContextRegistry | undefined;
  b64: string;
  scale: TScale;
  sessionId?: string;
  recordManual?: boolean;
  writeSessionCache: (sessionId: string, dataUrl: string, scale: TScale) => void;
  writeManualScale: (scale: TScale) => void;
}): string | undefined {
  if (!isComputerTaintWindowClean(opts.genBefore, opts.registry)) return undefined;
  if (opts.sessionId) {
    opts.writeSessionCache(opts.sessionId, `data:image/jpeg;base64,${opts.b64}`, opts.scale);
  } else if (opts.recordManual) {
    opts.writeManualScale(opts.scale);
  }
  return opts.b64;
}

/**
 * `ComputerService.verifyScreenChange()` 写后视觉验证守卫：
 * - 入口存在 tainted 上下文时立即跳过（返回空串，绝不抓屏/抓窗）；
 * - 异步取帧后若期间发生 taint（含 taint → releaseContext），立即丢弃采样、不回写校验缓存并返回空串。
 */
export async function runVerifyScreenChangeWithTaintGuard(opts: {
  registry: SecretContextRegistry | undefined;
  isBg: boolean;
  lastWinShot: { handle: number } | undefined;
  clearLastWinShot: () => void;
  captureWindowSample: (handle: number) => Promise<Uint8Array | undefined>;
  captureScreenSample: () => Promise<Uint8Array | undefined>;
  getPrevSample: (targetKey: string) => Uint8Array | undefined;
  setLastSample: (targetKey: string, sample: Uint8Array) => void;
  diffPercent: (a: Uint8Array, b: Uint8Array) => number;
}): Promise<string> {
  if (isComputerTainted(opts.registry)) return '';
  const genBefore = captureComputerTaintGen(opts.registry);
  try {
    if (opts.isBg && opts.lastWinShot) {
      const handle = opts.lastWinShot.handle;
      const sample = await opts.captureWindowSample(handle);
      if (!isComputerTaintWindowClean(genBefore, opts.registry)) return '';
      if (!sample) {
        opts.clearLastWinShot();
      } else {
        const targetKey = `win:${handle}`;
        const prev = opts.getPrevSample(targetKey);
        opts.setLastSample(targetKey, sample);
        if (!prev || prev.length !== sample.length) return '';
        const pct = opts.diffPercent(prev, sample);
        const line = L(`[verify] 窗口像素变化 ${pct.toFixed(1)}%`, `[verify] Window pixel change ${pct.toFixed(1)}%`);
        return pct < 2
          ? L(
              `${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）`,
              `${line} (nearly unchanged; action may not have taken effect, consider screenshot to confirm)`,
            )
          : line;
      }
    }
    const sample = await opts.captureScreenSample();
    if (!sample || !isComputerTaintWindowClean(genBefore, opts.registry)) return '';
    const targetKey = 'screen';
    const prev = opts.getPrevSample(targetKey);
    opts.setLastSample(targetKey, sample);
    if (!prev || prev.length !== sample.length) return '';
    const pct = opts.diffPercent(prev, sample);
    const line = L(`[verify] 屏幕像素变化 ${pct.toFixed(1)}%`, `[verify] Screen pixel change ${pct.toFixed(1)}%`);
    return pct < 2
      ? L(
          `${line}（几乎无变化，动作可能未生效，建议 screenshot 确认）`,
          `${line} (nearly unchanged; action may not have taken effect, consider screenshot to confirm)`,
        )
      : line;
  } catch {
    return '';
  }
}

/** 观测类工具（screenshot/tree/list_windows/wait_for_window）通用跨 release 污点检查包装。 */
export async function guardComputerObserveCall<T>(opts: {
  registry: SecretContextRegistry | undefined;
  run: (isStillClean: () => boolean) => Promise<T>;
  onBlocked: () => T;
}): Promise<T> {
  if (isComputerTainted(opts.registry)) return opts.onBlocked();
  const genBefore = captureComputerTaintGen(opts.registry);
  const isStillClean = (): boolean => isComputerTaintWindowClean(genBefore, opts.registry);
  const out = await opts.run(isStillClean);
  if (!isStillClean()) return opts.onBlocked();
  return out;
}
