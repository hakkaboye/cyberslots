/**
 * DirectMcpSessionLease — 直连引擎（Pi / Antigravity / Claude / Codex）的内置 MCP 网关 RAII 租约。
 *
 * 严格区分三类结果：
 *   1. `readOnly` / 无允许内置 server / `stale_epoch` → 返回空租约（`fallbackToStdio = false`，
 *      `stale_epoch` 严禁回退 stdio 且零 `compatAudit` 噪音，fail-closed）；
 *   2. `!gateway || !router` 或 `gateway.ensure()` 抛错 → `fallbackToStdio = true` 并留痕 `compatAudit`；
 *   3. 正常签发 → 持有该 `(sessionId, engine, adapterEpoch, leaseSeq)` 的独立 per-server token 列表，
 *      支持 `syncAccess()`（热禁用/恢复）、`abortInFlight()`（取消/看门狗）、`revoke()`（退出/销毁）。
 */

import type { EngineId, McpServerEntry } from '@shared/types';
import type { BuiltinMcpHttpGateway } from '../../infra/builtinMcpHttpGateway';
import { compatAudit } from '../compatAudit';
import type { SessionMcpAccessSnapshot } from './sessionMcpAccess';
import type { SessionMcpRouter } from './SessionMcpRouter';

/** 客户端超时缓冲（ms）：确保客户端超时恒大于服务端 `callTimeoutMs`，避免误掐断慢审批/agent_wait（契约 750）。 */
export const MCP_CLIENT_TIMEOUT_BUFFER_MS = 15_000;

export interface DirectMcpEndpoint {
  /** 与 BuiltinMcpGatewayServer.id 对齐（如 'browser' / 'computer' / 'agents' / 'sessions' / 'terminal'）。 */
  readonly id: string;
  readonly serverName: string;
  readonly url: string;
  readonly token: string;
  readonly clientTimeoutMs: number;
}

export interface DirectMcpSessionLease {
  readonly cyberslotsSessionId: string;
  readonly engine: EngineId;
  readonly adapterEpoch: number;
  readonly leaseSeq: number;
  readonly endpoints: readonly DirectMcpEndpoint[];
  readonly externalEntries: readonly McpServerEntry[];
  readonly staleEpoch: boolean;
  readonly fallbackToStdio: boolean;
  readonly isRevoked: () => boolean;
  syncAccess(allowedBuiltinServers?: ReadonlySet<string>): void;
  abortInFlight(): number;
  revoke(): void;
}

function createEmptyLease(input: {
  cyberslotsSessionId: string;
  engine: EngineId;
  adapterEpoch: number;
  staleEpoch?: boolean;
  fallbackToStdio?: boolean;
  externalEntries?: readonly McpServerEntry[];
  revoked?: boolean;
}): DirectMcpSessionLease {
  let revoked = input.revoked ?? true;
  return {
    cyberslotsSessionId: input.cyberslotsSessionId,
    engine: input.engine,
    adapterEpoch: input.adapterEpoch,
    leaseSeq: 0,
    endpoints: [],
    externalEntries: input.externalEntries ?? [],
    staleEpoch: input.staleEpoch === true,
    fallbackToStdio: input.fallbackToStdio === true,
    isRevoked: () => revoked,
    syncAccess: () => undefined,
    abortInFlight: () => 0,
    revoke: () => {
      revoked = true;
    },
  };
}

export interface AcquireDirectMcpLeaseDeps {
  readonly cyberslotsSessionId: string;
  readonly engine: EngineId;
  readonly adapterEpoch: number;
  readonly gateway?: BuiltinMcpHttpGateway;
  readonly router?: SessionMcpRouter;
  readonly resolveAccess: () => SessionMcpAccessSnapshot;
}

export async function acquireDirectMcpLease(
  deps: AcquireDirectMcpLeaseDeps,
): Promise<DirectMcpSessionLease> {
  const access = deps.resolveAccess();
  if (access.readOnly) {
    return createEmptyLease({
      cyberslotsSessionId: deps.cyberslotsSessionId,
      engine: deps.engine,
      adapterEpoch: deps.adapterEpoch,
    });
  }
  if (access.allowedBuiltinServers.size === 0) {
    // 非只读会话无内置 MCP 时仍保留用户外部 MCP 条目（守 sessionPolicy.allowExternalMcp）。
    return createEmptyLease({
      cyberslotsSessionId: deps.cyberslotsSessionId,
      engine: deps.engine,
      adapterEpoch: deps.adapterEpoch,
      externalEntries: access.externalEntries,
      revoked: false,
    });
  }
  if (!deps.gateway || !deps.router) {
    compatAudit.record(
      deps.engine,
      'protocol-mismatch',
      `direct MCP gateway unavailable for ${deps.engine}; falling back to stdio`,
      deps.cyberslotsSessionId,
    );
    return createEmptyLease({
      cyberslotsSessionId: deps.cyberslotsSessionId,
      engine: deps.engine,
      adapterEpoch: deps.adapterEpoch,
      fallbackToStdio: true,
    });
  }

  let origin: string;
  try {
    origin = await deps.gateway.ensure();
  } catch (err) {
    compatAudit.record(
      deps.engine,
      'protocol-mismatch',
      `direct MCP gateway ensure failed for ${deps.engine}; falling back to stdio`,
      err instanceof Error ? err.message : String(err),
    );
    return createEmptyLease({
      cyberslotsSessionId: deps.cyberslotsSessionId,
      engine: deps.engine,
      adapterEpoch: deps.adapterEpoch,
      fallbackToStdio: true,
    });
  }

  const servers = deps.gateway.listRegisteredServers().map((s) => ({
    id: s.id,
    serverName: s.serverName,
    callTimeoutMs: s.callTimeoutMs,
  }));
  const issued = deps.router.issueDirectSession({
    cyberslotsSessionId: deps.cyberslotsSessionId,
    engine: deps.engine,
    adapterEpoch: deps.adapterEpoch,
    role: access.role,
    servers,
    allowedBuiltinServers: access.allowedBuiltinServers,
  });
  if (!issued.ok) {
    // stale_epoch / forbidden_role：严格 fail-closed，绝不回退 stdio 且零 compatAudit 噪音。
    return createEmptyLease({
      cyberslotsSessionId: deps.cyberslotsSessionId,
      engine: deps.engine,
      adapterEpoch: deps.adapterEpoch,
      staleEpoch: issued.reason === 'stale_epoch',
    });
  }

  const endpoints: DirectMcpEndpoint[] = issued.tokens.map((t) => ({
    id: t.id,
    serverName: t.serverName,
    url: `${origin}/mcp/session/${encodeURIComponent(t.serverName)}`,
    token: t.token,
    clientTimeoutMs: t.callTimeoutMs + MCP_CLIENT_TIMEOUT_BUFFER_MS,
  }));

  const router = deps.router;
  let revoked = false;
  return {
    cyberslotsSessionId: deps.cyberslotsSessionId,
    engine: deps.engine,
    adapterEpoch: deps.adapterEpoch,
    leaseSeq: issued.leaseSeq,
    endpoints,
    externalEntries: access.externalEntries,
    staleEpoch: false,
    fallbackToStdio: false,
    isRevoked: () =>
      revoked ||
      (endpoints.length > 0 &&
        !router.isDirectLeaseActive({
          cyberslotsSessionId: deps.cyberslotsSessionId,
          engine: deps.engine,
          adapterEpoch: deps.adapterEpoch,
          leaseSeq: issued.leaseSeq,
        })),
    syncAccess: (allowedBuiltinServers) => {
      if (revoked) return;
      const allowed = allowedBuiltinServers ?? deps.resolveAccess().allowedBuiltinServers;
      router.updateDirectSessionAccess({
        cyberslotsSessionId: deps.cyberslotsSessionId,
        engine: deps.engine,
        adapterEpoch: deps.adapterEpoch,
        leaseSeq: issued.leaseSeq,
        allowedBuiltinServers: allowed,
      });
    },
    abortInFlight: () => {
      if (revoked) return 0;
      return router.abortInFlightForDirectLease({
        cyberslotsSessionId: deps.cyberslotsSessionId,
        engine: deps.engine,
        adapterEpoch: deps.adapterEpoch,
        leaseSeq: issued.leaseSeq,
      });
    },
    revoke: () => {
      if (revoked) return;
      revoked = true;
      router.revokeDirectLease({
        cyberslotsSessionId: deps.cyberslotsSessionId,
        engine: deps.engine,
        adapterEpoch: deps.adapterEpoch,
        leaseSeq: issued.leaseSeq,
      });
    },
  };
}
