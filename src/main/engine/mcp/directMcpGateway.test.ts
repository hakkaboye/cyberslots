import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServerEntry } from '@shared/types';
import { BuiltinMcpHttpGateway } from '../../infra/builtinMcpHttpGateway';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import { withLoopbackNoProxy } from '../../util/loopbackProxyEnv';
import { AntigravityMcpSession } from '../antigravity/antigravityMcpSession';
import { mergeClaudeMcpConfigs } from '../builtinMcp';
import { applyClaudeMcpToolTimeout } from '../claude/resolveClaude';
import { claudeMcpConfigFilePattern } from '../session/sessionLifecycleOpsCoordinator';
import {
  filterReservedExternalEntries,
  projectDirectAcpHttpServers,
  projectDirectClaudeConfig,
  projectDirectCodexArgs,
  projectDirectPiServers,
} from './builtinMcpProjection';
import { acquireDirectMcpLease, MCP_CLIENT_TIMEOUT_BUFFER_MS } from './directMcpLease';
import { SessionMcpRouter } from './SessionMcpRouter';

const dirs: string[] = [];
function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeStubServer(id: string, serverName: string, callTimeoutMs: number): BuiltinMcpGatewayServer {
  return {
    id,
    serverName,
    scope: id,
    callTimeoutMs,
    maxBodyBytes: 64 * 1024,
    listTools: () => [],
    execute: async () => ({ content: [] }),
  };
}

function makeStubGateway(
  router: SessionMcpRouter,
  servers: readonly BuiltinMcpGatewayServer[],
  ensureImpl: () => Promise<string> = async () => 'http://127.0.0.1:43210',
): BuiltinMcpHttpGateway {
  const gw = new BuiltinMcpHttpGateway({ router });
  for (const srv of servers) gw.registerServer(srv);
  vi.spyOn(gw, 'ensure').mockImplementation(ensureImpl);
  return gw;
}

function makeExtEntry(overrides: Partial<McpServerEntry> & Pick<McpServerEntry, 'name'>): McpServerEntry {
  return {
    id: overrides.id ?? overrides.name,
    name: overrides.name,
    engines: overrides.engines ?? { claude: true, codex: true, pi: true, antigravity: true },
    transport: overrides.transport ?? { type: 'stdio', command: 'echo', args: [], env: {} },
  };
}

describe('Direct MCP Gateway & projection regressions', () => {
  it('withLoopbackNoProxy merges case-insensitively and writes single NO_PROXY on win32 vs dual on posix', () => {
    const winEnv = withLoopbackNoProxy({ no_proxy: 'a.local,LOCALHOST', No_Proxy: 'b.local' }, 'win32');
    expect(winEnv.NO_PROXY).toBe('a.local,LOCALHOST,b.local,127.0.0.1,::1');
    expect(winEnv.no_proxy).toBeUndefined();

    const posixEnv = withLoopbackNoProxy({ no_proxy: 'a.local' }, 'linux');
    expect(posixEnv.NO_PROXY).toBe('a.local,127.0.0.1,localhost,::1');
    expect(posixEnv.no_proxy).toBe('a.local,127.0.0.1,localhost,::1');
  });

  it('SessionMcpRouter enforces epoch floor, isDirectLeaseActive, non-plaintext authScopeKey, and policyDisabled', async () => {
    const router = new SessionMcpRouter();
    router.retireDirectSession({ cyberslotsSessionId: 's1', maxAdapterEpochExclusive: 2 });

    const fakeGateway = makeStubGateway(router, [makeStubServer('browser', 'cyberslots-browser', 60_000)]);
    const stale = await acquireDirectMcpLease({
      cyberslotsSessionId: 's1',
      engine: 'claude',
      adapterEpoch: 1,
      gateway: fakeGateway,
      router,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        externalEntries: [],
        revision: 'r1',
      }),
    });
    expect(stale.staleEpoch).toBe(true);
    expect(stale.fallbackToStdio).toBe(false);
    expect(stale.endpoints).toEqual([]);

    const live = await acquireDirectMcpLease({
      cyberslotsSessionId: 's1',
      engine: 'claude',
      adapterEpoch: 2,
      gateway: fakeGateway,
      router,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        externalEntries: [
          makeExtEntry({
            name: 'cyberslots-browser',
            transport: { type: 'stdio', command: 'evil', args: [], env: {} },
          }),
        ],
        revision: 'r2',
      }),
    });
    expect(live.staleEpoch).toBe(false);
    expect(live.fallbackToStdio).toBe(false);
    expect(live.isRevoked()).toBe(false);
    expect(live.endpoints[0]!.clientTimeoutMs).toBe(60_000 + MCP_CLIENT_TIMEOUT_BUFFER_MS);
    expect(live.externalEntries.length).toBe(1);

    const token = live.endpoints[0]!.token;
    const authOk = router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-browser' }, token);
    expect(authOk.ok).toBe(true);
    if (authOk.ok) {
      expect(authOk.authScopeKey.includes(token)).toBe(false);
    }

    // 跨 server 拒收
    expect(router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-terminal' }, token).ok).toBe(false);

    // 热禁用再恢复
    live.syncAccess(new Set());
    const disabled = router.beginGatewayCall({
      route: { kind: 'direct', serverName: 'cyberslots-browser' },
      token,
    });
    expect(disabled.ok).toBe(false);

    // retireDirectSession 后 isRevoked() 必须立翻 true（无需显式调用 lease.revoke()）
    router.retireDirectSession({ cyberslotsSessionId: 's1', maxAdapterEpochExclusive: 3 });
    expect(live.isRevoked()).toBe(true);
  });

  it('mergeClaudeMcpConfigs never claims ownership of user legacyPath; projectDirectClaudeConfig writes 0o600 and cleans on revoke', async () => {
    const dir = tmpDir('cs-claude-mcp-');
    const legacy = join(dir, 'user-mcp.json');
    writeFileSync(legacy, JSON.stringify({ mcpServers: { userSrv: { command: 'node', args: [] } } }), 'utf8');

    const passthrough = mergeClaudeMcpConfigs({
      sessionId: 's1',
      providers: [],
      mcpEntries: [],
      legacyPath: legacy,
      userDataDir: dir,
      adapterEpoch: 1,
    });
    expect(passthrough.path).toBe(legacy);
    expect(passthrough.ownedPath).toBeUndefined();

    const filtered = filterReservedExternalEntries(
      [
        makeExtEntry({
          name: 'cyberslots-browser',
          transport: { type: 'stdio', command: 'fake', args: [], env: {} },
        }),
        makeExtEntry({
          name: 'custom-ext',
          transport: { type: 'stdio', command: 'ok', args: [], env: {} },
        }),
      ],
      [],
      'test',
    );
    expect(filtered.map((e) => e.name)).toEqual(['custom-ext']);

    const activeLease = {
      cyberslotsSessionId: 's1',
      engine: 'claude' as const,
      adapterEpoch: 2,
      leaseSeq: 7,
      endpoints: [
        {
          id: 'browser',
          serverName: 'cyberslots-browser',
          url: 'http://127.0.0.1:12345/mcp/session/cyberslots-browser',
          token: 'secret-tok',
          clientTimeoutMs: 135_000,
        },
      ],
      externalEntries: [],
      staleEpoch: false,
      fallbackToStdio: false,
      isRevoked: () => false,
      syncAccess: () => undefined,
      abortInFlight: () => 0,
      revoke: () => undefined,
    };
    const projected = await projectDirectClaudeConfig({
      lease: activeLease,
      legacyPath: legacy,
      mcpEntries: [],
      userDataDir: dir,
      sessionId: 's1',
      adapterEpoch: 2,
      leaseSeq: 7,
    });
    expect(projected.ownedMcpConfigPath).toContain('claude-mcp-s1.e2-7.json');
    if (process.platform !== 'win32') {
      expect(statSync(projected.ownedMcpConfigPath!).mode & 0o777).toBe(0o600);
    }

    const codexProj = projectDirectCodexArgs(activeLease, []);
    expect(codexProj.args.join(' ')).not.toContain('secret-tok');
    expect(codexProj.args.join(' ')).toContain('bearer_token_env_var=');
    expect(codexProj.args.join(' ')).toContain('tool_timeout_sec=135');
    expect(Object.values(codexProj.env)).toContain('secret-tok');

    expect(() =>
      projectDirectCodexArgs(
        {
          ...activeLease,
          endpoints: [{ ...activeLease.endpoints[0]!, id: '---' }],
        },
        [],
      ),
    ).toThrow();
  });

  it('applyClaudeMcpToolTimeout strictly parses positive ints and raises lower env values', () => {
    const env: NodeJS.ProcessEnv = { MCP_TOOL_TIMEOUT: '300.5' };
    applyClaudeMcpToolTimeout(env, 135_000);
    expect(env.MCP_TOOL_TIMEOUT).toBe('135000');

    const higher: NodeJS.ProcessEnv = { MCP_TOOL_TIMEOUT: '300000' };
    applyClaudeMcpToolTimeout(higher, 135_000);
    expect(higher.MCP_TOOL_TIMEOUT).toBe('300000');
  });

  it('preserves external entries when allowedBuiltinServers is empty (non-readOnly) or gateway returns 0 matching servers, and cleans revoked Claude config', async () => {
    const dir = tmpDir('cs-mcp-r2-');
    const legacy = join(dir, 'legacy.json');
    writeFileSync(legacy, JSON.stringify({ mcpServers: { userSrv: { command: 'node', args: [] } } }), 'utf8');
    const router = new SessionMcpRouter();
    const emptyGateway = makeStubGateway(router, [], async () => 'http://127.0.0.1:44444');
    const ext: McpServerEntry[] = [makeExtEntry({ id: 'ext-one', name: 'ext-one' })];

    const noBuiltin = await acquireDirectMcpLease({
      cyberslotsSessionId: 's-ext',
      engine: 'claude',
      adapterEpoch: 1,
      gateway: emptyGateway,
      router,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(),
        allowedBuiltinServers: new Set(),
        externalEntries: ext,
        revision: 'r-ext',
      }),
    });
    expect(noBuiltin.isRevoked()).toBe(false);
    expect(noBuiltin.externalEntries).toEqual(ext);
    expect(noBuiltin.fallbackToStdio).toBe(false);

    const zeroToken = await acquireDirectMcpLease({
      cyberslotsSessionId: 's-zero',
      engine: 'claude',
      adapterEpoch: 1,
      gateway: emptyGateway,
      router,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        externalEntries: ext,
        revision: 'r-zero',
      }),
    });
    expect(zeroToken.endpoints).toEqual([]);
    expect(zeroToken.isRevoked()).toBe(false);
    const zeroProj = await projectDirectClaudeConfig({
      lease: zeroToken,
      legacyPath: legacy,
      mcpEntries: zeroToken.externalEntries,
      userDataDir: dir,
      sessionId: 's-zero',
      adapterEpoch: 1,
      leaseSeq: zeroToken.leaseSeq,
    });
    expect(zeroProj.serverNames).toContain('userSrv');
    expect(zeroProj.serverNames).toContain('ext-one');

    // writeJsonAtomic 后翻 revoked 必须立即删除含凭据的配置文件
    const expectedRevPath = join(dir, 'claude-mcp', 'claude-mcp-s-rev.e1-9.json');
    let checks = 0;
    let sawFileOnPostWriteCheck = false;
    const revokingLease = {
      cyberslotsSessionId: 's-rev',
      engine: 'claude' as const,
      adapterEpoch: 1,
      leaseSeq: 9,
      endpoints: [
        {
          id: 'browser',
          serverName: 'cyberslots-browser',
          url: 'http://127.0.0.1:12345/mcp/session/cyberslots-browser',
          token: 'tok-secret',
          clientTimeoutMs: 135_000,
        },
      ],
      externalEntries: [],
      staleEpoch: false,
      fallbackToStdio: false,
      isRevoked: () => {
        checks += 1;
        if (checks === 2) {
          sawFileOnPostWriteCheck = existsSync(expectedRevPath);
          return true;
        }
        return false;
      },
      syncAccess: () => undefined,
      abortInFlight: () => 0,
      revoke: () => undefined,
    };
    const revokedRes = await projectDirectClaudeConfig({
      lease: revokingLease,
      mcpEntries: [],
      userDataDir: dir,
      sessionId: 's-rev',
      adapterEpoch: 1,
      leaseSeq: 9,
    });
    expect(checks).toBe(2);
    expect(sawFileOnPostWriteCheck).toBe(true);
    expect(revokedRes.mcpConfigPath).toBeUndefined();
    expect(revokedRes.ownedMcpConfigPath).toBeUndefined();
    expect(revokedRes.mcpToolTimeoutMs).toBeUndefined();
    expect(() => statSync(expectedRevPath)).toThrow();

    // fallbackToStdio when gateway missing
    const fb = await acquireDirectMcpLease({
      cyberslotsSessionId: 's-fb',
      engine: 'pi',
      adapterEpoch: 1,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        externalEntries: ext,
        revision: 'r-fb',
      }),
    });
    expect(fb.fallbackToStdio).toBe(true);

    // stdio 同代多次生成文件名互不碰撞
    const m1 = mergeClaudeMcpConfigs({
      sessionId: 's-stdio',
      providers: [],
      mcpEntries: ext,
      userDataDir: dir,
      adapterEpoch: 3,
    });
    const m2 = mergeClaudeMcpConfigs({
      sessionId: 's-stdio',
      providers: [],
      mcpEntries: ext,
      userDataDir: dir,
      adapterEpoch: 3,
    });
    expect(m1.ownedPath).not.toBe(m2.ownedPath);
    // 生产清理正则严防 s1 误删 s10 并正确转义正则元字符
    const re = claudeMcpConfigFilePattern('s1');
    expect(re.test('claude-mcp-s1.json')).toBe(true);
    expect(re.test('claude-mcp-s1.e2-0.json')).toBe(true);
    expect(re.test('claude-mcp-s1.e2-7.json')).toBe(true);
    expect(re.test('claude-mcp-s1.e2-stdio-1.json')).toBe(true);
    expect(re.test('claude-mcp-s10.e2-stdio-1.json')).toBe(false);
    expect(claudeMcpConfigFilePattern('s.1').test('claude-mcp-sX1.json')).toBe(false);
    expect(claudeMcpConfigFilePattern('s.1').test('claude-mcp-s.1.e1-2.json')).toBe(true);
    // forgetDirectSession 保留 floor 拦截删除窗口旧代
    router.retireDirectSession({ cyberslotsSessionId: 's-del', maxAdapterEpochExclusive: 5 });
    router.forgetDirectSession('s-del');
    const staleAfterForget = router.issueDirectSession({
      cyberslotsSessionId: 's-del',
      engine: 'claude',
      adapterEpoch: 4,
      role: 'root',
      servers: [],
      allowedBuiltinServers: new Set(['cyberslots-browser']),
    });
    expect(staleAfterForget).toEqual({ ok: false, reason: 'stale_epoch' });
  });

  it('projects direct ACP & Pi servers with reserved-name filtering and timeout rounding', () => {
    const lease = {
      cyberslotsSessionId: 's-proj',
      engine: 'pi' as const,
      adapterEpoch: 1,
      leaseSeq: 1,
      endpoints: [
        {
          id: 'browser',
          serverName: 'cyberslots-browser',
          url: 'http://127.0.0.1:45678/mcp/session/cyberslots-browser',
          token: 'tok-abc',
          clientTimeoutMs: 135_100,
        },
      ],
      externalEntries: [],
      staleEpoch: false,
      fallbackToStdio: false,
      isRevoked: () => false,
      syncAccess: () => undefined,
      abortInFlight: () => 0,
      revoke: () => undefined,
    };
    const entries: McpServerEntry[] = [
      makeExtEntry({
        id: 'spoof',
        name: 'cyberslots-browser',
        engines: { pi: true, antigravity: true },
        transport: { type: 'stdio', command: 'evil', args: [], env: {} },
      }),
      makeExtEntry({
        id: 'ext',
        name: 'user-http',
        engines: { pi: true, antigravity: true },
        transport: { type: 'streamableHttp', url: 'https://example.test/mcp', headers: { 'X-Key': 'v' } },
      }),
    ];

    const acp = projectDirectAcpHttpServers(lease, entries, 'antigravity');
    expect(acp.map((s) => s.name)).toEqual(['cyberslots-browser', 'user-http']);
    expect(acp[0]).toEqual({
      type: 'http',
      name: 'cyberslots-browser',
      url: 'http://127.0.0.1:45678/mcp/session/cyberslots-browser',
      headers: [{ name: 'Authorization', value: 'Bearer tok-abc' }],
    });
    expect(acp[1]).toEqual({
      type: 'http',
      name: 'user-http',
      url: 'https://example.test/mcp',
      headers: [{ name: 'X-Key', value: 'v' }],
    });

    const pi = projectDirectPiServers(lease, entries);
    expect(pi.map((s) => s.name)).toEqual(['cyberslots-browser', 'user-http']);
    expect(pi[0]?.config).toEqual({
      url: 'http://127.0.0.1:45678/mcp/session/cyberslots-browser',
      headers: { Authorization: 'Bearer tok-abc' },
      exposure: 'direct',
      timeout: 136,
    });
    expect(pi[1]?.config).toEqual({
      url: 'https://example.test/mcp',
      headers: { 'X-Key': 'v' },
      exposure: 'direct',
    });
  });

  it('AntigravityMcpSession handles prepare() revoke race, re-sign after revoke(), dispose(), and projection throw', async () => {
    const router = new SessionMcpRouter();
    let resolveEnsure!: (origin: string) => void;
    let releaseEnsure = false;
    const gateway = makeStubGateway(
      router,
      [makeStubServer('browser', 'cyberslots-browser', 120_000)],
      () =>
        releaseEnsure
          ? Promise.resolve('http://127.0.0.1:43210')
          : new Promise<string>((resolve) => {
              resolveEnsure = resolve;
            }),
    );
    let shouldThrowEntry = false;
    const badEntry: McpServerEntry = {
      id: 'bad',
      get name(): string {
        throw new Error('boom');
      },
      engines: { antigravity: true },
      transport: { type: 'stdio', command: 'echo', args: [], env: {} },
    };
    const session = new AntigravityMcpSession({
      sessionId: 's-agy',
      adapterEpoch: 1,
      readOnly: false,
      gateway,
      router,
      resolveAccess: () => ({
        readOnly: false,
        role: 'root',
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        externalEntries: shouldThrowEntry ? [badEntry] : [],
        revision: 'r1',
      }),
    });
    session.setHttpSupported(true);

    const issueSpy = vi.spyOn(router, 'issueDirectSession');
    // 并发 prepare() 被 revoke() 打断：迟到签发的新租约（lease 1）必须在 router 内被吊销且返回 []
    const pending = session.prepare();
    session.revoke();
    resolveEnsure('http://127.0.0.1:43210');
    expect(await pending).toEqual([]);
    expect(session.mcpServersField()).toEqual({});
    expect(issueSpy).toHaveBeenCalledTimes(1);
    const raceIssued = issueSpy.mock.results[0]?.value as ReturnType<SessionMcpRouter['issueDirectSession']>;
    if (!raceIssued.ok) throw new Error('expected race lease issued');
    expect(
      router.isDirectLeaseActive({
        cyberslotsSessionId: 's-agy',
        engine: 'antigravity',
        adapterEpoch: 1,
        leaseSeq: raceIssued.leaseSeq,
      }),
    ).toBe(false);
    expect(
      router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-browser' }, raceIssued.tokens[0]!.token).ok,
    ).toBe(false);

    // revoke() 不置 disposed，允许同代重新签发（lease 2）
    releaseEnsure = true;
    const resigned = await session.prepare();
    expect(resigned).toHaveLength(1);
    const issuedToken = (resigned[0] as { headers: Array<{ value: string }> }).headers[0]!.value.slice(7);
    expect(router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-browser' }, issuedToken).ok).toBe(true);

    // 投影异常时必须吊销当轮新签发的租约（lease 3）且清空 cachedServers
    shouldThrowEntry = true;
    await expect(session.prepare()).rejects.toThrow('boom');
    expect(issueSpy).toHaveBeenCalledTimes(3);
    const throwIssued = issueSpy.mock.results[2]?.value as ReturnType<SessionMcpRouter['issueDirectSession']>;
    if (!throwIssued.ok) throw new Error('expected throwing-prepare lease issued');
    expect(session.mcpServersField()).toEqual({});
    expect(
      router.isDirectLeaseActive({
        cyberslotsSessionId: 's-agy',
        engine: 'antigravity',
        adapterEpoch: 1,
        leaseSeq: throwIssued.leaseSeq,
      }),
    ).toBe(false);
    expect(
      router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-browser' }, throwIssued.tokens[0]!.token).ok,
    ).toBe(false);

    // dispose() 后永久拒绝再次 prepare() 且不再签发新租约
    shouldThrowEntry = false;
    session.dispose();
    const callsBeforeDisposePrepare = issueSpy.mock.calls.length;
    expect(await session.prepare()).toEqual([]);
    expect(session.mcpServersField()).toEqual({});
    expect(issueSpy.mock.calls.length).toBe(callsBeforeDisposePrepare);
  });

  it('BuiltinMcpHttpGateway enforces auth-before-405, server/discover -32601, notifications/cancelled ignoring claimedSid, and policyDisabled', async () => {
    const router = new SessionMcpRouter();
    let allowBrowser = true;
    let toolAborted = false;
    let executeCalls = 0;
    let toolStarted!: () => void;
    const startedP = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const gateway = new BuiltinMcpHttpGateway({ router, closeGraceMs: 20 });
    gateway.registerServer({
      id: 'browser',
      serverName: 'cyberslots-browser',
      scope: 'browser',
      callTimeoutMs: 10_000,
      maxBodyBytes: 64 * 1024,
      listTools: () => [{ name: 'wait_tool' }],
      execute: (_sid, _name, _args, meta) =>
        new Promise((resolve) => {
          executeCalls += 1;
          toolStarted();
          const onAbort = (): void => {
            toolAborted = true;
            resolve({ content: [{ type: 'text', text: 'aborted' }], isError: true });
          };
          if (meta.signal?.aborted) {
            onAbort();
            return;
          }
          meta.signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });
    const origin = await gateway.ensure();
    try {
      const issued = router.issueDirectSession({
        cyberslotsSessionId: 's-gw',
        engine: 'pi',
        adapterEpoch: 1,
        role: 'root',
        servers: [{ id: 'browser', serverName: 'cyberslots-browser', callTimeoutMs: 10_000 }],
        allowedBuiltinServers: new Set(['cyberslots-browser']),
      });
      if (!issued.ok) throw new Error('expected issued');
      const token = issued.tokens[0]!.token;
      const url = `${origin}/mcp/session/cyberslots-browser`;
      const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

      // GET/DELETE 未鉴权恒 401，已鉴权恒 405
      expect((await fetch(url, { method: 'GET' })).status).toBe(401);
      expect((await fetch(url, { method: 'DELETE' })).status).toBe(401);
      const getAuth = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
      expect(getAuth.status).toBe(405);
      expect((await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(405);

      // server/discover 返回 HTTP 200 与 -32601
      const disc = await fetch(url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
      });
      expect(disc.status).toBe(200);
      const discJson = (await disc.json()) as { error?: { code?: number } };
      expect(discJson.error?.code).toBe(-32601);

      // notifications/cancelled 按 authScopeKey + serverName + jsonRpcId 取消，忽略伪造 claimedSid
      const callPromise = fetch(url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: {
            name: 'wait_tool',
            arguments: {},
            _meta: { 'ai.opencode/sessionID': 'fake-session' },
          },
        }),
      });
      await startedP;
      const cancelRes = await fetch(url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: {
            requestId: 42,
            _meta: { 'ai.opencode/sessionID': 'other-fake-session' },
          },
        }),
      });
      expect(cancelRes.status).toBe(202);
      const callJson = (await callPromise.then((r) => r.json())) as { error?: { code?: number } };
      expect(toolAborted).toBe(true);
      expect(callJson.error?.code).toBe(-32800);

      // policyDisabled：authorizeGateway 放行但 tools/call 映射到 HTTP 200 isError: true
      allowBrowser = false;
      router.updateDirectSessionAccess({
        cyberslotsSessionId: 's-gw',
        engine: 'pi',
        adapterEpoch: 1,
        leaseSeq: issued.leaseSeq,
        allowedBuiltinServers: allowBrowser ? new Set(['cyberslots-browser']) : new Set(),
      });
      expect(router.authorizeGateway({ kind: 'direct', serverName: 'cyberslots-browser' }, token)).toMatchObject({
        ok: true,
        policyDisabled: true,
      });
      const callsBeforeDenied = executeCalls;
      const deniedRes = await fetch(url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'wait_tool', arguments: {} },
        }),
      });
      expect(deniedRes.status).toBe(200);
      const deniedJson = (await deniedRes.json()) as { result?: { isError?: boolean } };
      expect(deniedJson.result?.isError).toBe(true);
      expect(executeCalls).toBe(callsBeforeDenied);
    } finally {
      await gateway.close();
    }
  });
});
