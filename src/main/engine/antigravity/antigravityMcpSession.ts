/**
 * antigravityMcpSession — AntigravityAdapter 的内置 MCP 网关租约薄管理器。
 *
 * 为什么单独拆出（arch-budget 400/400 → 399）：
 *   1. 严格拆分 `revoke()`（进程退出/权限重拉/看门狗，保持 `disposed=false` 允许重签）
 *      与 `dispose()`（适配器终态，置 `disposed=true` 后永不再签）；
 *   2. `prepare()` 在入口与 `await acquireDirectMcpLease()` 后双检 `(disposed, seq)` 防并发迟到回写；
 *   3. `revokeIfProcessExited(exited)` 单行无分支供 `respawnForPermissions` `finally` 调用，
 *      封死 `this.respawning === true` 屏蔽 `onProcessExit` 时的新进程崩溃租约滞留。
 */

import type { McpServer } from '@agentclientprotocol/sdk';
import type { BuiltinMcpHttpGateway } from '../../infra/builtinMcpHttpGateway';
import { projectDirectAcpHttpServers } from '../mcp/builtinMcpProjection';
import { acquireDirectMcpLease, type DirectMcpSessionLease } from '../mcp/directMcpLease';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import type { SessionMcpRouter } from '../mcp/SessionMcpRouter';

export interface AntigravityMcpSessionConfig {
  readonly sessionId: string;
  readonly adapterEpoch: number;
  readonly readOnly: boolean;
  readonly gateway?: BuiltinMcpHttpGateway;
  readonly router?: SessionMcpRouter;
  readonly resolveAccess?: () => SessionMcpAccessSnapshot;
  readonly fallbackStdioServers?: () => McpServer[];
  readonly prewarmStdio?: () => void;
  readonly staticMcpServers?: readonly McpServer[];
}

export class AntigravityMcpSession {
  private disposed = false;
  private seq = 0;
  private httpSupported = false;
  private lease: DirectMcpSessionLease | undefined;
  private cachedServers: McpServer[];

  constructor(private readonly opts: AntigravityMcpSessionConfig) {
    this.cachedServers = opts.staticMcpServers ? [...opts.staticMcpServers] : [];
  }

  setHttpSupported(supported: boolean): void {
    this.httpSupported = supported;
  }

  async prepare(): Promise<McpServer[]> {
    if (this.disposed || this.opts.readOnly) {
      this.cachedServers = [];
      return [];
    }
    if (!this.opts.resolveAccess) {
      return this.cachedServers;
    }
    if (!this.httpSupported) {
      this.revoke();
      this.opts.prewarmStdio?.();
      this.cachedServers = this.opts.fallbackStdioServers?.() ?? [];
      return this.cachedServers;
    }
    const mySeq = ++this.seq;
    const lease = await acquireDirectMcpLease({
      cyberslotsSessionId: this.opts.sessionId,
      engine: 'antigravity',
      adapterEpoch: this.opts.adapterEpoch,
      gateway: this.opts.gateway,
      router: this.opts.router,
      resolveAccess: this.opts.resolveAccess,
    });
    if (this.disposed || mySeq !== this.seq) {
      lease.revoke();
      return [];
    }
    if (lease.fallbackToStdio) {
      this.revokeLeaseOnly();
      this.opts.prewarmStdio?.();
      this.cachedServers = this.opts.fallbackStdioServers?.() ?? [];
      return this.cachedServers;
    }
    if (lease.staleEpoch) {
      this.revokeLeaseOnly();
      this.cachedServers = [];
      return [];
    }
    this.revokeLeaseOnly();
    try {
      const projected = projectDirectAcpHttpServers(
        lease,
        lease.externalEntries,
        'antigravity',
      );
      this.lease = lease;
      this.cachedServers = projected;
      return this.cachedServers;
    } catch (err) {
      lease.revoke();
      this.cachedServers = [];
      throw err;
    }
  }

  mcpServersField(): { mcpServers?: McpServer[] } {
    return this.cachedServers.length > 0 ? { mcpServers: this.cachedServers } : {};
  }

  syncMcpAccess(): void {
    this.lease?.syncAccess();
  }

  abortInFlight(): number {
    return this.lease?.abortInFlight() ?? 0;
  }

  /** 吊销当前租约并清空缓存，但保持 `disposed = false` 供同代权限重拉重签。 */
  revoke(): void {
    this.seq += 1;
    this.revokeLeaseOnly();
    this.cachedServers = [];
  }

  /** 单行无分支辅助：供 `respawnForPermissions` `finally` 清理已退出新进程的滞留租约。 */
  revokeIfProcessExited(exited?: boolean): void {
    if (exited) this.revoke();
  }

  /** 适配器终态销毁：永久置 `disposed = true` 并吊销当前租约。 */
  dispose(): void {
    this.disposed = true;
    this.revoke();
  }

  private revokeLeaseOnly(): void {
    const old = this.lease;
    this.lease = undefined;
    old?.revoke();
  }
}

export function resolveAntigravityMcpSession(
  opts: {
    readonly mcpSession?: AntigravityMcpSession;
    readonly mcpServers?: readonly McpServer[];
  },
  readOnly: boolean,
): AntigravityMcpSession {
  if (opts.mcpSession) return opts.mcpSession;
  return new AntigravityMcpSession({
    sessionId: '',
    adapterEpoch: 0,
    readOnly,
    staticMcpServers: opts.mcpServers,
  });
}

export function isAntigravityProcessExited(proc: { readonly exited?: boolean } | undefined): boolean {
  return proc?.exited === true;
}
