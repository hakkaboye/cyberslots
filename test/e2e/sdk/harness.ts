import type { Page } from 'playwright-core';

import type { CyberSlotsApi } from '../../../src/shared/ipc';
import type { SessionMeta } from '../../../src/shared/types';
import {
  act,
  callApi,
  connectCdp,
  createUidRegistry,
  evaluateFn,
  findInSnapshot,
  layoutLint,
  snapshot,
} from '../../../scripts/harness/cdp.mjs';
import { downProfile, harnessRequest, profilePaths, readLiveInstance, restartProfile, settleSession, upProfile } from '../../../scripts/harness/profile.mjs';

export interface HarnessInstance {
  pid: number;
  bootId: string;
  harnessPort: number;
  cdpPort: number;
  token: string;
  canonicalUserData: string;
  profileDir: string;
  sandboxDir: string;
}

/**
 * 与 `scripts/harness/cdp.mjs` 的 `NON_INVOKE_SAFE_METHODS` 保持 1:1（由 `harnessSdk.parity.test.ts` 守卫）。
 * 事件监听（on*）与单向/非 invoke-safe 方法一律从 `Harness.api` 类型面排除。
 */
export const HARNESS_NON_INVOKE_SAFE_METHODS = [
  'getPathForFile',
  'logWrite',
  'remoteQueueSync',
  'remoteQueueConsumed',
  'xagentComposerPresence',
] as const;

type NonInvokeSafeMethod = (typeof HARNESS_NON_INVOKE_SAFE_METHODS)[number];
type EventListenerMethod<K extends keyof CyberSlotsApi> = K extends `on${Uppercase<string>}${string}` ? K : never;

export type InvokeMethodName = {
  [K in keyof CyberSlotsApi]: CyberSlotsApi[K] extends (...args: never[]) => unknown
    ? K extends NonInvokeSafeMethod | EventListenerMethod<K>
      ? never
      : K
    : never;
}[keyof CyberSlotsApi];

type InvokeArgs<K extends InvokeMethodName & keyof CyberSlotsApi> = CyberSlotsApi[K] extends (...args: infer P) => unknown ? P : never;
type InvokeResult<K extends InvokeMethodName & keyof CyberSlotsApi> = CyberSlotsApi[K] extends (...args: never[]) => infer R ? R : never;

interface CachedCdpConnection {
  bootId: string;
  isConnected: () => boolean;
  run: <T>(fn: (page: Page) => Promise<T>) => Promise<{ value: T; errors: Array<{ source: string; error: Error }> }>;
  close: () => Promise<void>;
}

const connectionPool = new Map<string, CachedCdpConnection>();
const connectionPromises = new Map<string, Promise<CachedCdpConnection>>();
const ACTIONS_REQUIRING_SNAPSHOT = new Set(['click', 'fill']);

export class Harness {
  private constructor(
    readonly paths: ReturnType<typeof profilePaths>,
    public instance: HarnessInstance,
  ) {}

  static async up(profile = process.env.CS_HARNESS_E2E_PROFILE || 'e2e'): Promise<Harness> {
    const paths = profilePaths(profile);
    const instance = await upProfile(paths, { live: false });
    return new Harness(paths, instance as HarnessInstance);
  }

  static async attach(profile = process.env.CS_HARNESS_E2E_PROFILE || 'e2e'): Promise<Harness> {
    const paths = profilePaths(profile);
    const instance = await readLiveInstance(paths, { rendererReady: true });
    if (!instance) throw new Error(`Harness ${profile} is not running`);
    return new Harness(paths, instance as HarnessInstance);
  }

  private connectionKey(): string {
    return `${this.paths.profileDir}::${this.instance.bootId}`;
  }

  private async getConnection(): Promise<CachedCdpConnection> {
    const key = this.connectionKey();
    const existing = connectionPool.get(key);
    if (existing && existing.isConnected() && existing.bootId === this.instance.bootId) {
      return existing;
    }
    const inFlight = connectionPromises.get(key);
    if (inFlight) return inFlight;
    const creating = (async () => {
      if (existing) {
        connectionPool.delete(key);
        await existing.close().catch(() => undefined);
      }
      const created = await connectCdp(this.instance) as CachedCdpConnection;
      connectionPool.set(key, created);
      return created;
    })().finally(() => {
      connectionPromises.delete(key);
    });
    connectionPromises.set(key, creating);
    return creating;
  }

  async closeConnection(): Promise<void> {
    const prefix = `${this.paths.profileDir}::`;
    for (const [key, pending] of [...connectionPromises.entries()]) {
      if (key.startsWith(prefix)) {
        await pending.catch(() => undefined);
      }
    }
    for (const [key, conn] of [...connectionPool.entries()]) {
      if (key.startsWith(prefix)) {
        connectionPool.delete(key);
        await conn.close().catch(() => undefined);
      }
    }
  }

  /**
   * 复用会话级单条 CDP 连接执行页面操作，自动排空并汇总渲染进程异常。
   */
  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const key = this.connectionKey();
    const conn = await this.getConnection();
    let result: { value: T; errors: Array<{ source: string; error: Error }> };
    try {
      result = await conn.run(fn);
    } catch (error) {
      if (!conn.isConnected()) {
        if (connectionPool.get(key) === conn) connectionPool.delete(key);
        await conn.close().catch(() => undefined);
      }
      const harnessErrors = (error as { harnessErrors?: Array<{ source: string; error: Error }> } | null)?.harnessErrors;
      if (Array.isArray(harnessErrors) && harnessErrors.length > 0) {
        const extra = harnessErrors.map((item) => `${item.source}: ${String(item.error?.message ?? item.error)}`).join('; ');
        const base = error instanceof Error
          ? error.message
          : typeof (error as { message?: unknown } | null)?.message === 'string'
            ? String((error as { message: unknown }).message)
            : String(error);
        const Ctor =
          error instanceof TypeError ? TypeError
            : error instanceof ReferenceError ? ReferenceError
              : error instanceof SyntaxError ? SyntaxError
                : error instanceof RangeError ? RangeError
                  : error instanceof URIError ? URIError
                    : error instanceof EvalError ? EvalError
                      : Error;
        const enriched = new Ctor(`${base} (renderer errors: ${extra})`, { cause: error }) as Error & {
          code?: unknown;
          harnessErrors?: Array<{ source: string; error: Error }>;
        };
        if (error instanceof Error) {
          enriched.name = error.name;
          if (error.stack) enriched.stack = `${enriched.stack ?? enriched.message}\n--- cause ---\n${error.stack}`;
        }
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== undefined) enriched.code = code;
        enriched.harnessErrors = harnessErrors;
        throw enriched;
      }
      throw error;
    }
    if (result.errors.length > 0) {
      const details = result.errors.map((item) => `${item.source}: ${String(item.error?.message ?? item.error)}`).join('; ');
      const err = new Error(`Renderer errors: ${details}`) as Error & { harnessErrors?: Array<{ source: string; error: Error }> };
      err.harnessErrors = result.errors;
      const firstStack = result.errors[0]?.error?.stack;
      if (firstStack) err.stack = `${err.stack ?? err.message}\n--- renderer ---\n${firstStack}`;
      throw err;
    }
    return result.value;
  }

  /**
   * 在渲染进程执行强类型函数（跳过 AX 树抓取、复用 CDP 连接、杜绝拼串）。
   */
  async eval<T, A = undefined>(fn: A extends undefined ? (() => T | Promise<T>) : ((arg: A) => T | Promise<T>), arg?: A): Promise<T> {
    return this.withPage((page) => evaluateFn(page, fn, arg) as Promise<T>);
  }

  async api<K extends InvokeMethodName & keyof CyberSlotsApi>(method: K, ...args: InvokeArgs<K>): Promise<InvokeResult<K>> {
    return this.withPage((page) => callApi(page, method, args)) as Promise<InvokeResult<K>>;
  }

  async createSession(title: string): Promise<SessionMeta> {
    await this.api('trustConfirm', { engine: 'kimi', cwd: this.paths.demoRepo });
    const session = await this.api('sessionCreate', {
      engine: 'kimi',
      cwd: this.paths.demoRepo,
      modelId: 'kimi/k3.1-pro',
      permissionMode: 'default',
      title,
    });
    if ((await this.find('Skip tour')).matches > 0) await this.act('click-css', 'text=Skip tour');
    return session;
  }

  async settle(sessionId: string, turnId?: number, options: { timeoutMs?: number } = {}): Promise<{ settled: boolean; reason: string }> {
    return settleSession(this.instance, { sessionId, turnId, timeoutMs: options.timeoutMs ?? 0 });
  }

  async snap(options: { targetUid?: number; maxChars?: number } = {}): Promise<unknown> {
    return this.withPage(async (page) => snapshot(page, await createUidRegistry(), options));
  }

  async find(query: string): Promise<{ text: string; matches: number }> {
    return this.withPage(async (page) => findInSnapshot(page, await createUidRegistry(), query));
  }

  async act(action: string, ...args: unknown[]): Promise<unknown> {
    return this.withPage(async (page) => {
      if (!ACTIONS_REQUIRING_SNAPSHOT.has(action)) {
        return act(page, undefined, undefined, action, args);
      }
      const registry = await createUidRegistry();
      const current = await snapshot(page, registry);
      return act(page, registry, current.backendByKey, action, args);
    });
  }

  async layout(selector?: string): Promise<unknown> {
    return this.withPage((page) => layoutLint(page, selector));
  }

  async flush(): Promise<unknown> {
    return harnessRequest(this.instance, 'POST', '/logs/flush', {});
  }

  async state(): Promise<unknown> {
    return harnessRequest(this.instance, 'GET', '/state');
  }

  async restart(): Promise<void> {
    await this.closeConnection();
    this.instance = await restartProfile(this.paths, { live: false }) as HarnessInstance;
  }

  async down(): Promise<void> {
    await this.closeConnection();
    await downProfile(this.paths);
  }
}
