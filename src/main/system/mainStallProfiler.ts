/**
 * mainStallProfiler — 主进程重度 Event Loop 停顿的按需低频 V8 CPU 采样器。
 *
 * 设计约束：
 *  - 常态零开销：默认完全不启动 Profiler，不驻留 inspector Session；
 *  - 触发策略：首次观测到重度主进程停顿（>= 2000ms）后，以 20ms 低采样率启动一段
 *    75s 观察窗（略宽于两拍 30s 采样周期，附 10 分钟冷却）以捕获连发停顿（如搜索跳转后的
 *    第二段 15s 停顿）；亦可由环境变量 `CS_MAIN_STALL_PROFILE=1` 主动预布防（每 10 分钟
 *    周期滚动清空旧采样，防 V8 原生采样缓存无界增长）；
 *  - 隐私与安全：仅输出脱敏后的前 8 个热点帧（函数名 + 末两级文件名 + 行号 + 命中数），
 *    剥离 URL 凭据、Windows 盘符与用户主目录名，绝不落盘绝对路径或正文；任何 inspector
 *    不可用/异常一律静默降级，绝不抛错影响宿主。
 */

import * as inspector from 'node:inspector';

import { perfLoggingEnabled } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import { log } from '../log/logger';
import { STALL_ATTRIBUTION_LAG_MS } from './mainActivity';

export const SEVERE_STALL_ARM_MS = 2_000;
/** 略宽于 2 × PERF_MAIN_SAMPLE_MS（60s），避免 setInterval 毫秒级漂移导致 autoStopTimer 抢在第 3 拍采样前丢弃已采堆栈。 */
export const STALL_PROFILE_WINDOW_MS = 75_000;
export const STALL_PROFILE_COOLDOWN_MS = 10 * 60_000;
/** `CS_MAIN_STALL_PROFILE=1` 常驻模式下的周期滚动间隔，避免长时间无停顿时 V8 采样内存持续累积。 */
export const STALL_PROFILE_ENV_ROLLOVER_MS = 10 * 60_000;
export const STALL_PROFILE_SAMPLE_US = 20_000;
export const STALL_PROFILE_TOP_FRAMES = 8;

export interface CpuProfileNodeLike {
  id: number;
  hitCount?: number;
  callFrame: {
    functionName: string;
    url: string;
    lineNumber: number;
  };
}

export interface CpuProfileLike {
  nodes: CpuProfileNodeLike[];
  samples?: number[];
  timeDeltas?: number[];
}

export interface StallHotFrame {
  fn: string;
  file: string;
  line: number;
  hits: number;
  estMs: number;
}

export interface StallProfileSummary {
  totalSamples: number;
  activeSamples: number;
  idleSamples: number;
  gcSamples: number;
  programSamples: number;
  hotFrames: StallHotFrame[];
}

export interface InspectorSessionLike {
  connect(): void;
  disconnect(): void;
  post(method: string, params?: Record<string, unknown>, cb?: (err: Error | null, res?: unknown) => void): void;
}

export interface MainStallProfilerDeps {
  createSession?: () => InspectorSessionLike;
  logger?: Pick<typeof log, 'info' | 'warn'>;
  now?: () => number;
  windowMs?: number;
  cooldownMs?: number;
  envRolloverMs?: number;
  sampleIntervalUs?: number;
  /** 默认在 VITEST 环境跳过真实 inspector，防止测试残留句柄；单测传入自定义 session 时自动启用。 */
  allowInTest?: boolean;
  env?: { CS_MAIN_STALL_PROFILE?: string; VITEST?: string };
}

/** 仅保留脱敏后的末两级路径段（剥离 URL 凭据/协议、Windows 盘符与用户主目录名），杜绝日志泄露本机用户名/凭据/绝对路径。 */
export function sanitizeProfileUrl(rawUrl: string): string {
  if (!rawUrl) return '<anonymous>';
  let cleaned = rawUrl.trim();
  if (!cleaned) return '<anonymous>';
  if (cleaned.startsWith('node:')) return cleaned.split('?')[0]!.split('#')[0]!;
  // 先去掉 query/hash 与 scheme://[userinfo@]host 前缀中的凭据信息，避免 user:pass@host 残留。
  cleaned = cleaned.split('?')[0]!.split('#')[0]!;
  cleaned = cleaned.replace(/^file:\/\/\/?/i, '');
  cleaned = cleaned.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?/i, '');
  cleaned = cleaned.replace(/\\/g, '/');
  // 剥离 Windows 盘符（如 C:/...）及常见用户主目录前缀（/Users/<name>/、/home/<name>/），防浅层路径泄露用户名。
  cleaned = cleaned.replace(/^[A-Za-z]:\//, '');
  cleaned = cleaned.replace(/^\/?(?:Users|home)\/[^/]+(?:\/|$)/i, '');
  const parts = cleaned.split('/').filter((seg) => Boolean(seg) && !/^[A-Za-z]:$/.test(seg));
  if (parts.length === 0) return '<anonymous>';
  return parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/');
}

/** 从 V8 CPU Profile 提炼前 N 个热点 JS 帧（零正文、零绝对路径）。 */
export function summarizeCpuProfile(
  profile: CpuProfileLike,
  maxFrames = STALL_PROFILE_TOP_FRAMES,
  sampleIntervalUs = STALL_PROFILE_SAMPLE_US,
): StallProfileSummary {
  const byId = new Map<number, CpuProfileNodeLike>();
  for (const node of profile.nodes) byId.set(node.id, node);

  const hitsByNode = new Map<number, { hits: number; us: number }>();
  const defaultDeltaUs = Math.max(1_000, sampleIntervalUs);
  if (Array.isArray(profile.samples) && profile.samples.length > 0) {
    for (let i = 0; i < profile.samples.length; i += 1) {
      const nodeId = profile.samples[i]!;
      const deltaUs =
        Array.isArray(profile.timeDeltas) && typeof profile.timeDeltas[i] === 'number' && profile.timeDeltas[i]! > 0
          ? profile.timeDeltas[i]!
          : defaultDeltaUs;
      const cur = hitsByNode.get(nodeId) ?? { hits: 0, us: 0 };
      cur.hits += 1;
      cur.us += deltaUs;
      hitsByNode.set(nodeId, cur);
    }
  } else {
    for (const node of profile.nodes) {
      if (node.hitCount && node.hitCount > 0) {
        hitsByNode.set(node.id, { hits: node.hitCount, us: node.hitCount * defaultDeltaUs });
      }
    }
  }

  let totalSamples = 0;
  let idleSamples = 0;
  let gcSamples = 0;
  let programSamples = 0;
  const frameAgg = new Map<string, { fn: string; file: string; line: number; hits: number; us: number }>();

  for (const [nodeId, stat] of hitsByNode) {
    const node = byId.get(nodeId);
    if (!node) continue;
    totalSamples += stat.hits;
    const fnName = node.callFrame.functionName || '(anonymous)';
    if (fnName === '(idle)' || fnName === '(root)') {
      idleSamples += stat.hits;
      continue;
    }
    if (fnName === '(garbage collector)') {
      gcSamples += stat.hits;
      continue;
    }
    if (fnName === '(program)') {
      programSamples += stat.hits;
      continue;
    }
    const file = sanitizeProfileUrl(node.callFrame.url);
    const line = Math.max(0, (node.callFrame.lineNumber ?? 0) + 1);
    const key = `${fnName}\0${file}\0${line}`;
    const prev = frameAgg.get(key);
    if (prev) {
      prev.hits += stat.hits;
      prev.us += stat.us;
    } else {
      frameAgg.set(key, { fn: fnName, file, line, hits: stat.hits, us: stat.us });
    }
  }

  const hotFrames = [...frameAgg.values()]
    .sort((a, b) => (b.us !== a.us ? b.us - a.us : b.hits - a.hits))
    .slice(0, maxFrames)
    .map((entry) => ({
      fn: entry.fn,
      file: entry.file,
      line: entry.line,
      hits: entry.hits,
      estMs: Math.round((entry.us / 1000) * 10) / 10,
    }));

  return {
    totalSamples,
    activeSamples: Math.max(0, totalSamples - idleSamples),
    idleSamples,
    gcSamples,
    programSamples,
    hotFrames,
  };
}

function defaultCreateSession(): InspectorSessionLike {
  return new inspector.Session() as unknown as InspectorSessionLike;
}

export class MainStallProfiler {
  private readonly createSession: () => InspectorSessionLike;
  private readonly logger: Pick<typeof log, 'info' | 'warn'>;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly envRolloverMs: number;
  private readonly sampleIntervalUs: number;
  private readonly allowInTest: boolean;
  private readonly env: { CS_MAIN_STALL_PROFILE?: string; VITEST?: string };
  private session?: InspectorSessionLike;
  private armedAt = 0;
  private lastArmedAt = Number.NEGATIVE_INFINITY;
  private autoStopTimer?: ReturnType<typeof setTimeout>;
  private disabled = false;
  private stopping = false;

  constructor(deps: MainStallProfilerDeps = {}) {
    this.createSession = deps.createSession ?? defaultCreateSession;
    this.logger = deps.logger ?? log;
    this.now = deps.now ?? perfNow;
    this.windowMs = deps.windowMs ?? STALL_PROFILE_WINDOW_MS;
    this.cooldownMs = deps.cooldownMs ?? STALL_PROFILE_COOLDOWN_MS;
    this.envRolloverMs = deps.envRolloverMs ?? STALL_PROFILE_ENV_ROLLOVER_MS;
    this.sampleIntervalUs = deps.sampleIntervalUs ?? STALL_PROFILE_SAMPLE_US;
    this.allowInTest = deps.allowInTest ?? Boolean(deps.createSession);
    this.env = deps.env ?? process.env;
  }

  private canRun(): boolean {
    if (this.disabled || !perfLoggingEnabled()) return false;
    if (this.env.VITEST && !this.allowInTest) return false;
    return true;
  }

  /** 当前是否正处于已武装采样状态（供 MainPerfMonitor 决定在节流边界也优先落盘已采堆栈）。 */
  isArmed(): boolean {
    return Boolean(this.session && !this.stopping);
  }

  /** 启动时检查 `CS_MAIN_STALL_PROFILE=1` 主动预布防（供定向抓包复现）。 */
  armIfRequested(): void {
    if (!this.canRun()) return;
    if (this.env.CS_MAIN_STALL_PROFILE?.trim() === '1') {
      this.arm('env', this.now());
    }
  }

  /** 收到一次主进程 stall 告警时驱动状态机：已在采则立刻落盘热点帧，否则重度停顿后预布防捕获连发停顿。 */
  onStall(maxLagMs: number, now = this.now()): void {
    if (!this.canRun()) return;
    if (this.session && !this.stopping) {
      if (maxLagMs >= STALL_ATTRIBUTION_LAG_MS) {
        this.flushAndStop(maxLagMs, now);
      }
      return;
    }
    if (maxLagMs >= SEVERE_STALL_ARM_MS && now - this.lastArmedAt >= this.cooldownMs) {
      this.arm('severe-stall', now);
    }
  }

  stop(): void {
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer);
      this.autoStopTimer = undefined;
    }
    const s = this.session;
    this.session = undefined;
    this.stopping = false;
    if (!s) return;
    try {
      s.disconnect();
    } catch {
      /* 静默断开 */
    }
  }

  private arm(reason: 'env' | 'severe-stall', now: number): void {
    if (this.session || this.disabled) return;
    let s: InspectorSessionLike | undefined;
    try {
      s = this.createSession();
      this.session = s;
      this.armedAt = now;
      this.lastArmedAt = now;
      s.connect();
      s.post('Profiler.enable', undefined, (enableErr) => {
        // 若外部已正常 stop()/重建 session，只静默退出，绝不误触发 failClosed 永久禁用采样器。
        if (this.session !== s) return;
        if (enableErr) {
          this.failClosed(s);
          return;
        }
        s!.post('Profiler.setSamplingInterval', { interval: this.sampleIntervalUs }, () => {
          if (this.session !== s) return;
          s!.post('Profiler.start', undefined, (startErr) => {
            if (this.session !== s) return;
            if (startErr) {
              this.failClosed(s);
            }
          });
        });
      });
      if (this.session !== s) return;
      if (reason === 'severe-stall') {
        this.autoStopTimer = setTimeout(() => {
          this.autoStopTimer = undefined;
          if (this.session === s) this.stop();
        }, this.windowMs);
        this.autoStopTimer.unref?.();
      } else if (this.envRolloverMs > 0) {
        // 常驻环境变量模式定时滚动重置 session，避免数小时无停顿累积巨型 V8 profile 引发二次停顿。
        this.autoStopTimer = setTimeout(() => {
          this.autoStopTimer = undefined;
          if (this.session !== s || this.stopping) return;
          this.stop();
          if (this.canRun() && this.env.CS_MAIN_STALL_PROFILE?.trim() === '1') {
            this.arm('env', this.now());
          }
        }, this.envRolloverMs);
        this.autoStopTimer.unref?.();
      }
      this.logger.info('perf.main', 'stall profiler armed', {
        reason,
        sampleIntervalUs: this.sampleIntervalUs,
        ...(reason === 'severe-stall' ? { windowMs: this.windowMs } : { rolloverMs: this.envRolloverMs }),
      });
    } catch {
      this.failClosed(s);
    }
  }

  private flushAndStop(triggerLagMs: number, now: number): void {
    const s = this.session;
    if (!s || this.stopping) return;
    this.stopping = true;
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer);
      this.autoStopTimer = undefined;
    }
    const durationMs = Math.max(0, Math.round(now - this.armedAt));
    try {
      s.post('Profiler.stop', undefined, (err, res) => {
        const profile = (res as { profile?: CpuProfileLike } | undefined)?.profile;
        if (this.session === s) {
          this.stop();
        } else {
          try {
            s.disconnect();
          } catch {
            /* 静默断开旧会话 */
          }
        }
        if (err || !profile) return;
        const summary = summarizeCpuProfile(profile, STALL_PROFILE_TOP_FRAMES, this.sampleIntervalUs);
        this.logger.warn('perf.main', 'event loop stall profile', {
          triggerLagMs: Math.round(triggerLagMs * 100) / 100,
          durationMs,
          ...summary,
        });
      });
    } catch {
      this.failClosed(s);
    }
  }

  private failClosed(target?: InspectorSessionLike): void {
    this.disabled = true;
    if (this.session === target) {
      if (this.autoStopTimer) {
        clearTimeout(this.autoStopTimer);
        this.autoStopTimer = undefined;
      }
      this.session = undefined;
      this.stopping = false;
    }
    try {
      target?.disconnect();
    } catch {
      /* 忽略 */
    }
  }
}
