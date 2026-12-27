/**
 * SessionMcpRouter — 共享宿主引擎（OpenCode / DSH）的纯代次路由与准入索引。
 *
 * 状态所有权（唯一）：
 *   1. 按 `(engine, hostGen)` 签发并轮换宿主级 Bearer token（宿主机换代即刻失效旧代 token，
 *      并 abort 全部旧代在途调用，防旧宿主进程借新绑定串台，P0-7 / Blocker 10）；
 *   2. 维护四元组 `(engine, hostGen, engineSessionId, adapterEpoch)` → `cyberslotsSessionId`
 *      与当前允许的内置 MCP server 集合（策略全由外部 `resolveSessionMcpAccess` 派生，
 *      本类绝不做第二份策略真源）；
 *   3. 维护全部在途工具调用的 `AbortController`，权限撤销、会话退役、宿主换代、应用退出时
 *      同步 abort，确保「拒新调用 + 撤在途调用」原子落地；
 *   4. 严格 fail-closed：未知 token、未知会话、只读 `sidechat`、`engine-child` 或未授权
 *      server 一律拒绝，绝不放行。
 *
 * 安全定位（P0-7）：`(engine, hostGen)` token 仅证明来自受管宿主连接，`_meta` / header 中的
 * `engineSessionId` 由诚实引擎透传；本路由层守住会话边界与代次隔离，不伪称防本机恶意进程伪造。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { EngineId } from '@shared/types';
import type {
  GatewayAuthResult,
  GatewayBeginCallResult,
  GatewayRoute,
  McpGatewayAuthorizer,
  SharedMcpEngineId,
} from '../../infra/builtinMcpHttpGateway';
import type { SessionMcpRole } from './sessionMcpAccess';

export type { SharedMcpEngineId };

const DIRECT_EPOCH_FLOOR_MAX = 4096;

export interface DirectIssuedToken {
  readonly id: string;
  readonly tokenId: string;
  readonly serverName: string;
  readonly token: string;
  readonly callTimeoutMs: number;
}

export type IssueDirectSessionResult =
  | { readonly ok: true; readonly leaseSeq: number; readonly tokens: DirectIssuedToken[] }
  | { readonly ok: false; readonly reason: 'stale_epoch' | 'forbidden_role' };

export interface SessionMcpKey {
  readonly engine: SharedMcpEngineId;
  readonly hostGen: number;
  readonly engineSessionId: string;
  readonly adapterEpoch: number;
}

export interface SessionMcpBinding extends SessionMcpKey {
  readonly cyberslotsSessionId: string;
  readonly role: SessionMcpRole;
  readonly allowedBuiltinServers: ReadonlySet<string>;
  readonly revision: string;
}

export type RouterBeginCallResult =
  | {
      readonly ok: true;
      readonly binding: SessionMcpBinding;
      readonly callId: string;
      readonly controller: AbortController;
      readonly release: () => void;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: 'unauthorized' | 'missing_session_id' | 'session_not_registered' | 'server_denied';
      readonly message: string;
    };

type InFlightCall =
  | {
      readonly kind: 'shared';
      readonly callId: string;
      readonly engine: SharedMcpEngineId;
      readonly hostGen: number;
      readonly engineSessionId: string;
      readonly adapterEpoch: number;
      readonly cyberslotsSessionId: string;
      readonly serverName: string;
      readonly controller: AbortController;
    }
  | {
      readonly kind: 'direct';
      readonly callId: string;
      readonly tokenId: string;
      readonly leaseSeq: number;
      readonly engine: EngineId;
      readonly adapterEpoch: number;
      readonly cyberslotsSessionId: string;
      readonly serverName: string;
      readonly controller: AbortController;
    };

interface DirectTokenRecord {
  readonly tokenId: string;
  readonly token: string;
  readonly cyberslotsSessionId: string;
  readonly engine: EngineId;
  readonly adapterEpoch: number;
  readonly leaseSeq: number;
  readonly serverName: string;
  readonly role: SessionMcpRole;
  policyDisabled: boolean;
}

function bindingMapKey(engine: SharedMcpEngineId, hostGen: number, engineSessionId: string): string {
  return `${engine}\0${hostGen}\0${engineSessionId}`;
}

const SHARED_MCP_CANCEL_REQUIRES_SID: Readonly<Record<SharedMcpEngineId, boolean>> = {
  opencode: false,
  dsh: true,
};

export class SessionMcpRouter implements McpGatewayAuthorizer {
  /** `engine → { hostGen, token }`（每个引擎同一时刻仅允许最新一代宿主 token 有效）。 */
  private readonly hostTokens = new Map<SharedMcpEngineId, { hostGen: number; token: string }>();
  /** `engine\0hostGen\0engineSessionId → binding`。 */
  private readonly bindings = new Map<string, SessionMcpBinding>();
  /** `token → DirectTokenRecord`（直连引擎每会话每 server 独立 Bearer token）。 */
  private readonly directTokensByToken = new Map<string, DirectTokenRecord>();
  /** `cyberslotsSessionId → maxAdapterEpochExclusive`（有界 LRU 4096 项）。 */
  private readonly directEpochFloor = new Map<string, number>();
  private nextDirectLeaseSeq = 0;
  /** `callId → InFlightCall`（判别联合隔离 shared 与 direct）。 */
  private readonly inFlight = new Map<string, InFlightCall>();

  /** 为 `(engine, hostGen)` 签发（或复用当前代次）宿主 token；换代立即失效旧代并 abort 旧代在途。 */
  issueHostToken(engine: SharedMcpEngineId, hostGen: number): string {
    const existing = this.hostTokens.get(engine);
    if (existing && existing.hostGen === hostGen) return existing.token;
    if (existing && hostGen < existing.hostGen) {
      throw new Error(`stale hostGen ${hostGen} < active ${existing.hostGen} for ${engine}`);
    }
    if (existing) {
      this.purgeHostBindingsAndCalls(engine, (gen) => gen < hostGen);
    }
    const token = randomBytes(16).toString('hex');
    this.hostTokens.set(engine, { hostGen, token });
    return token;
  }

  /** 读取当前活跃代次的 hostGen 与 token（供配置投影使用）。 */
  activeHostToken(engine: SharedMcpEngineId): { hostGen: number; token: string } | undefined {
    return this.hostTokens.get(engine);
  }

  /** 校验宿主 Bearer token，命中返回对应 `hostGen`，无效/过代返回 undefined。 */
  validateHostToken(engine: SharedMcpEngineId, token: string): number | undefined {
    if (!token) return undefined;
    const entry = this.hostTokens.get(engine);
    if (!entry || entry.token !== token) return undefined;
    return entry.hostGen;
  }

  /**
   * 登记或升级会话路由绑定：
   *   · 拒绝过期（更小）的 `adapterEpoch`；
   *   · 若同键已有旧代绑定，先 abort 旧代全部在途调用再原子替换。
   */
  registerSession(binding: SessionMcpBinding): boolean {
    if (!binding.engineSessionId || !binding.cyberslotsSessionId) return false;
    const key = bindingMapKey(binding.engine, binding.hostGen, binding.engineSessionId);
    const prev = this.bindings.get(key);
    if (prev && prev.role !== 'engine-child' && binding.adapterEpoch < prev.adapterEpoch) {
      return false;
    }
    if (prev && prev.adapterEpoch !== binding.adapterEpoch) {
      this.abortMatchingCalls(
        (c) =>
          c.kind === 'shared' &&
          c.engine === binding.engine &&
          c.hostGen === binding.hostGen &&
          c.engineSessionId === binding.engineSessionId &&
          c.adapterEpoch === prev.adapterEpoch,
      );
    }
    this.bindings.set(key, {
      ...binding,
      allowedBuiltinServers: new Set(binding.allowedBuiltinServers),
    });
    return true;
  }

  /** 显式登记引擎内部子会话（如 OpenCode `session.created.parentID`）：一期最小权限 = 零内置 MCP。 */
  registerEngineChild(
    engine: SharedMcpEngineId,
    hostGen: number,
    childEngineSessionId: string,
    parentCyberslotsSessionId: string,
    parentAdapterEpoch = 0,
  ): void {
    if (!childEngineSessionId) return;
    const key = bindingMapKey(engine, hostGen, childEngineSessionId);
    const existing = this.bindings.get(key);
    if (existing && existing.role !== 'engine-child') return;
    this.bindings.set(key, {
      engine,
      hostGen,
      engineSessionId: childEngineSessionId,
      adapterEpoch: parentAdapterEpoch,
      cyberslotsSessionId: parentCyberslotsSessionId,
      role: 'engine-child',
      allowedBuiltinServers: new Set(),
      revision: 'engine-child',
    });
  }

  /**
   * 热更新已登记会话的允许内置 MCP 集合：
   *   · 仅匹配当前 `adapterEpoch`（拒收迟到旧代更新）；
   *   · 立即 abort 已被撤销的 server 上的全部在途调用。
   */
  updateSessionAccess(input: {
    engine: SharedMcpEngineId;
    hostGen: number;
    engineSessionId: string;
    adapterEpoch: number;
    allowedBuiltinServers: ReadonlySet<string>;
    revision: string;
  }): boolean {
    const key = bindingMapKey(input.engine, input.hostGen, input.engineSessionId);
    const prev = this.bindings.get(key);
    if (!prev || prev.role === 'engine-child' || prev.adapterEpoch !== input.adapterEpoch) return false;
    const nextAllowed = new Set(input.allowedBuiltinServers);
    this.bindings.set(key, {
      ...prev,
      allowedBuiltinServers: nextAllowed,
      revision: input.revision,
    });
    this.abortMatchingCalls(
      (c) =>
        c.kind === 'shared' &&
        c.engine === input.engine &&
        c.hostGen === input.hostGen &&
        c.engineSessionId === input.engineSessionId &&
        c.adapterEpoch === input.adapterEpoch &&
        !nextAllowed.has(c.serverName),
    );
    return true;
  }

  /** 退役匹配的会话绑定并立即 abort 其全部在途调用。 */
  retireSession(filter: {
    engine?: SharedMcpEngineId;
    hostGen?: number;
    engineSessionId?: string;
    adapterEpoch?: number;
    cyberslotsSessionId?: string;
  }): void {
    const matchesBinding = (b: SessionMcpBinding): boolean =>
      (filter.engine === undefined || b.engine === filter.engine) &&
      (filter.hostGen === undefined || b.hostGen === filter.hostGen) &&
      (filter.engineSessionId === undefined || b.engineSessionId === filter.engineSessionId) &&
      (filter.adapterEpoch === undefined ||
        (b.role === 'engine-child'
          ? b.adapterEpoch <= filter.adapterEpoch
          : b.adapterEpoch === filter.adapterEpoch)) &&
      (filter.cyberslotsSessionId === undefined || b.cyberslotsSessionId === filter.cyberslotsSessionId);

    for (const [k, b] of [...this.bindings]) {
      if (matchesBinding(b)) this.bindings.delete(k);
    }
    this.abortMatchingCalls(
      (c) =>
        c.kind === 'shared' &&
        (filter.engine === undefined || c.engine === filter.engine) &&
        (filter.hostGen === undefined || c.hostGen === filter.hostGen) &&
        (filter.engineSessionId === undefined || c.engineSessionId === filter.engineSessionId) &&
        (filter.adapterEpoch === undefined || c.adapterEpoch === filter.adapterEpoch) &&
        (filter.cyberslotsSessionId === undefined || c.cyberslotsSessionId === filter.cyberslotsSessionId),
    );
  }

  /** 宿主退出/停机换代：立即吊销该代次（或全部代次）token、清绑定、abort 在途调用。 */
  retireHost(engine: SharedMcpEngineId, hostGen?: number): void {
    const entry = this.hostTokens.get(engine);
    if (hostGen === undefined || (entry && entry.hostGen === hostGen)) {
      this.hostTokens.delete(engine);
    }
    this.purgeHostBindingsAndCalls(engine, (gen) => hostGen === undefined || gen === hostGen);
  }

  /**
   * 工具调用准入与追踪登记（fail-closed）：
   *   1. 校验宿主代次 token；
   *   2. 校验 `claimedEngineSessionId` 在当前代次已登记；
   *   3. 校验非只读/非内部子会话且目标 `serverName` 在允许集内；
   *   4. 分配 `callId` 与可随时被撤单的 `AbortController`。
   */
  beginCall(input: {
    engine: SharedMcpEngineId;
    token: string;
    claimedEngineSessionId?: string;
    serverName: string;
  }): RouterBeginCallResult {
    const hostGen = this.validateHostToken(input.engine, input.token);
    if (hostGen === undefined) {
      return { ok: false, status: 401, code: 'unauthorized', message: 'Invalid or retired MCP gateway token' };
    }
    const sid = input.claimedEngineSessionId?.trim() ?? '';
    if (!sid) {
      return {
        ok: false,
        status: 403,
        code: 'missing_session_id',
        message: 'Missing engine session identifier for MCP tool call',
      };
    }
    const binding = this.bindings.get(bindingMapKey(input.engine, hostGen, sid));
    if (!binding) {
      return {
        ok: false,
        status: 403,
        code: 'session_not_registered',
        message: `Session "${sid}" is not registered for ${input.engine} MCP routing (fail-closed)`,
      };
    }
    if (binding.role === 'sidechat' || binding.role === 'engine-child' || !binding.allowedBuiltinServers.has(input.serverName)) {
      return {
        ok: false,
        status: 403,
        code: 'server_denied',
        message: `MCP server "${input.serverName}" is not permitted for this session (${binding.role})`,
      };
    }
    const callId = randomUUID();
    const controller = new AbortController();
    const record: InFlightCall = {
      kind: 'shared',
      callId,
      engine: input.engine,
      hostGen,
      engineSessionId: sid,
      adapterEpoch: binding.adapterEpoch,
      cyberslotsSessionId: binding.cyberslotsSessionId,
      serverName: input.serverName,
      controller,
    };
    this.inFlight.set(callId, record);
    let released = false;
    return {
      ok: true,
      binding,
      callId,
      controller,
      release: () => {
        if (released) return;
        released = true;
        this.inFlight.delete(callId);
      },
    };
  }

/** McpGatewayAuthorizer：按 route + token 做入口鉴权（零明文 token 出域）。 */
  authorizeGateway(route: GatewayRoute, token: string): GatewayAuthResult {
    if (!token) return { ok: false };
    if (route.kind === 'shared') {
      const hostGen = this.validateHostToken(route.engine, token);
      if (hostGen === undefined) return { ok: false };
      return {
        ok: true,
        authScopeKey: `shared:${route.engine}:${hostGen}`,
        cancelRequiresSessionId: SHARED_MCP_CANCEL_REQUIRES_SID[route.engine],
        instructionsMode: 'initialize',
        engineForInstructions: route.engine,
      };
    }
    const record = this.lookupValidDirectToken(token, route.serverName);
    if (!record) return { ok: false };
    return {
      ok: true,
      authScopeKey: `direct:${record.tokenId}`,
      cancelRequiresSessionId: false,
      instructionsMode: 'system-prompt',
      policyDisabled: record.policyDisabled,
    };
  }

  /** McpGatewayAuthorizer：按 route + token 准入并登记在途调用。 */
  beginGatewayCall(input: {
    route: GatewayRoute;
    token: string;
    claimedEngineSessionId?: string;
  }): GatewayBeginCallResult {
    if (input.route.kind === 'shared') {
      const res = this.beginCall({
        engine: input.route.engine,
        token: input.token,
        claimedEngineSessionId: input.claimedEngineSessionId,
        serverName: input.route.serverName,
      });
      if (!res.ok) return res;
      return {
        ok: true,
        cyberslotsSessionId: res.binding.cyberslotsSessionId,
        authScopeKey: `shared:${res.binding.engine}:${res.binding.hostGen}`,
        engineSessionId: res.binding.engineSessionId,
        callId: res.callId,
        controller: res.controller,
        release: res.release,
      };
    }
    if (!input.token) {
      return { ok: false, status: 401, code: 'unauthorized', message: 'Invalid or retired MCP gateway token' };
    }
    const record = this.directTokensByToken.get(input.token);
    if (!record || record.adapterEpoch < this.getDirectEpochFloor(record.cyberslotsSessionId)) {
      return { ok: false, status: 401, code: 'unauthorized', message: 'Invalid or retired MCP gateway token' };
    }
    // direct 路由永不信任请求自报 sessionId，且严禁跨 server 或只读 sidechat 越权调用。
    if (
      record.serverName !== input.route.serverName ||
      record.role === 'sidechat' ||
      record.role === 'engine-child' ||
      record.policyDisabled
    ) {
      return {
        ok: false,
        status: 403,
        code: 'server_denied',
        message: `MCP server "${input.route.serverName}" is not permitted for this session (${record.role})`,
      };
    }
    const callId = randomUUID();
    const controller = new AbortController();
    this.inFlight.set(callId, {
      kind: 'direct',
      callId,
      tokenId: record.tokenId,
      leaseSeq: record.leaseSeq,
      engine: record.engine,
      adapterEpoch: record.adapterEpoch,
      cyberslotsSessionId: record.cyberslotsSessionId,
      serverName: record.serverName,
      controller,
    });
    let released = false;
    return {
      ok: true,
      cyberslotsSessionId: record.cyberslotsSessionId,
      authScopeKey: `direct:${record.tokenId}`,
      callId,
      controller,
      release: () => {
        if (released) return;
        released = true;
        this.inFlight.delete(callId);
      },
    };
  }

  /** 为直连引擎会话签发一组 per-session / per-server Bearer token；同 (sid, engine) 新租约自动吊销旧租约。 */
  issueDirectSession(input: {
    readonly cyberslotsSessionId: string;
    readonly engine: EngineId;
    readonly adapterEpoch: number;
    readonly role: SessionMcpRole;
    readonly servers: readonly { readonly id: string; readonly serverName: string; readonly callTimeoutMs: number }[];
    readonly allowedBuiltinServers: ReadonlySet<string>;
  }): IssueDirectSessionResult {
    if (input.role === 'sidechat' || input.role === 'engine-child') {
      return { ok: false, reason: 'forbidden_role' };
    }
    const floor = this.getDirectEpochFloor(input.cyberslotsSessionId);
    if (input.adapterEpoch < floor) {
      return { ok: false, reason: 'stale_epoch' };
    }
    const leaseSeq = ++this.nextDirectLeaseSeq;
    // 吊销同 (sid, engine) 先前活跃直连租约（支持 respawnForPermissions 同代重签）。
    this.revokeDirectTokens(
      (r) =>
        r.cyberslotsSessionId === input.cyberslotsSessionId &&
        r.engine === input.engine &&
        r.leaseSeq < leaseSeq,
    );
    const tokens: DirectIssuedToken[] = [];
    for (const srv of input.servers) {
      if (!input.allowedBuiltinServers.has(srv.serverName)) continue;
      const tokenId = randomUUID();
      const token = randomBytes(24).toString('hex');
      const record: DirectTokenRecord = {
        tokenId,
        token,
        cyberslotsSessionId: input.cyberslotsSessionId,
        engine: input.engine,
        adapterEpoch: input.adapterEpoch,
        leaseSeq,
        serverName: srv.serverName,
        role: input.role,
        policyDisabled: false,
      };
      this.directTokensByToken.set(token, record);
      tokens.push({
        id: srv.id,
        tokenId,
        serverName: srv.serverName,
        token,
        callTimeoutMs: srv.callTimeoutMs,
      });
    }
    return { ok: true, leaseSeq, tokens };
  }

  /** 热同步直连租约的启用集合：移除项置 policyDisabled=true 并立刻 abort 其在途调用；租约内重开则置回 false。 */
  updateDirectSessionAccess(input: {
    readonly cyberslotsSessionId: string;
    readonly engine: EngineId;
    readonly adapterEpoch: number;
    readonly leaseSeq: number;
    readonly allowedBuiltinServers: ReadonlySet<string>;
  }): void {
    const disabledTokenIds = new Set<string>();
    for (const record of this.directTokensByToken.values()) {
      if (
        record.cyberslotsSessionId !== input.cyberslotsSessionId ||
        record.engine !== input.engine ||
        record.adapterEpoch !== input.adapterEpoch ||
        record.leaseSeq !== input.leaseSeq
      ) {
        continue;
      }
      const allowed = input.allowedBuiltinServers.has(record.serverName);
      record.policyDisabled = !allowed;
      if (!allowed) disabledTokenIds.add(record.tokenId);
    }
    if (disabledTokenIds.size > 0) {
      this.abortMatchingCalls((c) => c.kind === 'direct' && disabledTokenIds.has(c.tokenId));
    }
  }

  /** 仅中止某直连租约在途工具调用（保留 token 供下回合/重启复用，严禁在正常 turn.ended 调用）。 */
  abortInFlightForDirectLease(input: {
    readonly cyberslotsSessionId: string;
    readonly engine: EngineId;
    readonly adapterEpoch: number;
    readonly leaseSeq: number;
  }): number {
    return this.abortMatchingCalls(
      (c) =>
        c.kind === 'direct' &&
        c.cyberslotsSessionId === input.cyberslotsSessionId &&
        c.engine === input.engine &&
        c.adapterEpoch === input.adapterEpoch &&
        c.leaseSeq === input.leaseSeq,
    );
  }

  /** 吊销单个直连租约的全部 token 与在途调用。 */
  revokeDirectLease(input: {
    readonly cyberslotsSessionId: string;
    readonly engine: EngineId;
    readonly adapterEpoch: number;
    readonly leaseSeq: number;
  }): void {
    this.revokeDirectTokens(
      (r) =>
        r.cyberslotsSessionId === input.cyberslotsSessionId &&
        r.engine === input.engine &&
        r.adapterEpoch === input.adapterEpoch &&
        r.leaseSeq === input.leaseSeq,
    );
  }

  /** 检查指定直连租约是否仍未被 revoke / retire（用于异步写盘前后复核）。 */
  isDirectLeaseActive(input: {
    readonly cyberslotsSessionId: string;
    readonly engine: EngineId;
    readonly adapterEpoch: number;
    readonly leaseSeq: number;
  }): boolean {
    for (const r of this.directTokensByToken.values()) {
      if (
        r.cyberslotsSessionId === input.cyberslotsSessionId &&
        r.engine === input.engine &&
        r.adapterEpoch === input.adapterEpoch &&
        r.leaseSeq === input.leaseSeq
      ) {
        return true;
      }
    }
    return false;
  }

  /** 推进会话直连代次水位并吊销 `< maxAdapterEpochExclusive` 的全部 token 与在途调用（唯一水位写口）。 */
  retireDirectSession(input: {
    readonly cyberslotsSessionId: string;
    readonly maxAdapterEpochExclusive: number;
  }): void {
    const prev = this.directEpochFloor.get(input.cyberslotsSessionId) ?? 0;
    const nextFloor = Math.max(prev, input.maxAdapterEpochExclusive);
    this.setDirectEpochFloor(input.cyberslotsSessionId, nextFloor);
    this.revokeDirectTokens(
      (r) =>
        r.cyberslotsSessionId === input.cyberslotsSessionId &&
        r.adapterEpoch < nextFloor,
    );
  }

  /** 彻底删除会话时吊销全部活跃 token（保留 directEpochFloor 由 4096 LRU 自然淘汰，防删除窗口在途旧代签发）。 */
  forgetDirectSession(cyberslotsSessionId: string): void {
    this.revokeDirectTokens((r) => r.cyberslotsSessionId === cyberslotsSessionId);
  }

  /** 应用退出/disposeAll：吊销全部活跃直连 token 与在途调用，但保留 directEpochFloor 拦截停机后迟到构建。 */
  retireAllDirectSessions(): void {
    this.directTokensByToken.clear();
    this.abortMatchingCalls((c) => c.kind === 'direct');
  }

  /**
   * 仅中止某会话当前在途的内置 MCP 调用（保留会话路由绑定）：
   * 用于回合中断/收尾兜底 —— 防止引擎放弃工具结果但未断开 HTTP 长连接时，
   * 孤儿 `agent_wait` 延迟写回并误将 `returnedToParent` 置真（契约 641 / 714）。
   */
  abortInFlightForSession(filter: {
    readonly engine: SharedMcpEngineId;
    readonly hostGen: number;
    readonly engineSessionId: string;
    readonly adapterEpoch?: number;
  }): number {
    if (!filter.engineSessionId || filter.hostGen < 0) return 0;
    return this.abortMatchingCalls(
      (c) =>
        c.kind === 'shared' &&
        c.engine === filter.engine &&
        c.hostGen === filter.hostGen &&
        c.engineSessionId === filter.engineSessionId &&
        (filter.adapterEpoch === undefined || c.adapterEpoch === filter.adapterEpoch),
    );
  }

  /** 应用关停：立即 abort 全部在途调用。 */
  abortAllInFlight(): void {
    for (const call of [...this.inFlight.values()]) {
      this.inFlight.delete(call.callId);
      call.controller.abort();
    }
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  bindingFor(engine: SharedMcpEngineId, hostGen: number, engineSessionId: string): SessionMcpBinding | undefined {
    return this.bindings.get(bindingMapKey(engine, hostGen, engineSessionId));
  }

  private lookupValidDirectToken(token: string, serverName: string): DirectTokenRecord | undefined {
    const record = this.directTokensByToken.get(token);
    if (!record) return undefined;
    if (record.serverName !== serverName || record.role === 'sidechat' || record.role === 'engine-child') {
      return undefined;
    }
    if (record.adapterEpoch < this.getDirectEpochFloor(record.cyberslotsSessionId)) return undefined;
    return record;
  }

  private getDirectEpochFloor(sessionId: string): number {
    const val = this.directEpochFloor.get(sessionId);
    if (val === undefined) return 0;
    this.directEpochFloor.delete(sessionId);
    this.directEpochFloor.set(sessionId, val);
    return val;
  }

  private setDirectEpochFloor(sessionId: string, floor: number): void {
    this.directEpochFloor.delete(sessionId);
    this.directEpochFloor.set(sessionId, floor);
    while (this.directEpochFloor.size > DIRECT_EPOCH_FLOOR_MAX) {
      const oldest = this.directEpochFloor.keys().next().value;
      if (oldest === undefined) break;
      this.directEpochFloor.delete(oldest);
    }
  }

  private revokeDirectTokens(pred: (record: DirectTokenRecord) => boolean): void {
    const revokedTokenIds = new Set<string>();
    for (const [token, record] of [...this.directTokensByToken]) {
      if (!pred(record)) continue;
      this.directTokensByToken.delete(token);
      revokedTokenIds.add(record.tokenId);
    }
    if (revokedTokenIds.size > 0) {
      this.abortMatchingCalls((c) => c.kind === 'direct' && revokedTokenIds.has(c.tokenId));
    }
  }

  private purgeHostBindingsAndCalls(engine: SharedMcpEngineId, matchGen: (gen: number) => boolean): void {
    for (const [k, b] of [...this.bindings]) {
      if (b.engine === engine && matchGen(b.hostGen)) this.bindings.delete(k);
    }
    this.abortMatchingCalls((c) => c.kind === 'shared' && c.engine === engine && matchGen(c.hostGen));
  }

  private abortMatchingCalls(pred: (call: InFlightCall) => boolean): number {
    let aborted = 0;
    for (const call of [...this.inFlight.values()]) {
      if (!pred(call)) continue;
      this.inFlight.delete(call.callId);
      call.controller.abort();
      aborted++;
    }
    return aborted;
  }
}
