import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CUSTOM_ACP_CHAT_ONLY_CWD,
  resolveTrustTargetCwd,
} from '@shared/customAcp';
import { ACP_MANIFEST, BUILT_IN_ENGINE_IDS, isCustomAcpEngine } from '@shared/engines';
import { permissionSwitchEffect } from '@shared/permissionSwitchEffect';
import { deriveProjects } from '@shared/projects';
import { isDesktopSessionVisible, isRemoteVisible } from '@shared/remote';
import type { SessionMeta } from '@shared/types';
import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import { normalizeCronEngine } from '../../cron/cronRunSupport';
import {
  assertCustomAcpForkAllowed,
  assertCustomAcpReadyForRuntime,
  copyNativeForkUsageBaseline,
  ensureCreateSessionTrust,
  ensureSessionStartTrust,
  isLiveNonResumableCustomAcp,
  resolveCustomAcpProfileForCreate,
  resolveCustomAcpSwitchTarget,
  syncCustomAcpMetaOnInPlaceSwitch,
} from '../session/sessionCustomAcpGuards';

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'sess-1',
    engine: ACP_MANIFEST.id,
    title: 'ACP Test',
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...overrides,
  };
}

describe('Custom ACP Phase 1 安全闸、远端屏蔽与跨模块门禁回归', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cyberslots-acp-gates-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('零字面量判别与内置 8 引擎隔离：BUILT_IN_ENGINE_IDS 不含 acp', () => {
    expect(isCustomAcpEngine(ACP_MANIFEST.id)).toBe(true);
    expect(isCustomAcpEngine('codex')).toBe(false);
    expect(BUILT_IN_ENGINE_IDS).not.toContain(ACP_MANIFEST.id);
    expect(BUILT_IN_ENGINE_IDS).toHaveLength(8);
  });

  it('R-1 渲染/主进程纯聊天信任键：纯聊天即便已分配 scratch-chat 目录仍归一为 <chat-only>', () => {
    expect(resolveTrustTargetCwd(ACP_MANIFEST.id, 'chat', '')).toBe(CUSTOM_ACP_CHAT_ONLY_CWD);
    expect(resolveTrustTargetCwd(ACP_MANIFEST.id, 'chat', '/tmp/userData/scratch-chat/s1')).toBe(
      CUSTOM_ACP_CHAT_ONLY_CWD,
    );
    expect(resolveTrustTargetCwd(ACP_MANIFEST.id, 'work', '/repo/demo')).toBe('/repo/demo');
    expect(resolveTrustTargetCwd('codex', 'chat', '')).toBe('');
  });

  it('P0-1 + P1-4 非可恢复活会话第 2 轮放行、重启后无活进程只读拦截、活会话豁免空闲驱逐', () => {
    const fakeProfile = { id: 'p-live', label: 'LiveCLI', enabled: true };
    const origGetTargetState = customAcpProfileStore.getTargetState.bind(customAcpProfileStore);
    customAcpProfileStore.getTargetState = ((id: string | undefined) =>
      id === fakeProfile.id ? 'active' : 'deleted') as typeof customAcpProfileStore.getTargetState;
    try {
      const meta = makeMeta({
        customAcpEngineId: fakeProfile.id,
        engineSessionId: 'cli-sess-1',
        acpResumable: false,
      });
      // 活会话（hasLiveAdapter = true）放行第 2+ 轮
      expect(() => assertCustomAcpReadyForRuntime(meta, true)).not.toThrow();
      // 重启/退出后无活进程（hasLiveAdapter = false）必须拦截为只读
      expect(() => assertCustomAcpReadyForRuntime(meta, false)).toThrow();
      // 活会话豁免空闲 LRU 驱逐
      expect(isLiveNonResumableCustomAcp(meta)).toBe(true);
      expect(isLiveNonResumableCustomAcp(makeMeta({ acpResumable: true, engineSessionId: 's' }))).toBe(false);
    } finally {
      customAcpProfileStore.getTargetState = origGetTargetState;
    }
  });

  it('P0-2 信任闸：自定义 ACP 纯聊天强制校验且绝不被 workspaceAutoTrust 放行', async () => {
    const trustedCalls: Array<{ cwd: string; profileId?: string }> = [];
    let confirmCalls = 0;

    await expect(
      ensureCreateSessionTrust({
        engine: ACP_MANIFEST.id,
        cwd: '',
        extraRoots: [],
        xagentCrossEngineWork: false,
        workspaceAutoTrust: true, // 开启全局自动信任仍必须拦截自定义 ACP！
        profileId: 'qoder',
        isTrusted: async (_eng, cwd, pid) => {
          trustedCalls.push({ cwd, profileId: pid });
          return { trusted: false };
        },
        confirm: async () => {
          confirmCalls += 1;
        },
        createUntrustedError: (_e, cwd, pid) => new Error(`UNTRUSTED:${cwd}:${pid ?? ''}`),
      }),
    ).rejects.toThrow(`UNTRUSTED:${CUSTOM_ACP_CHAT_ONLY_CWD}:qoder`);
    expect(confirmCalls).toBe(0);
    expect(trustedCalls).toEqual([{ cwd: CUSTOM_ACP_CHAT_ONLY_CWD, profileId: 'qoder' }]);

    await expect(
      ensureSessionStartTrust({
        meta: makeMeta({ chatMode: 'chat', cwd: '/tmp/scratch-chat/s1', customAcpEngineId: 'qoder' }),
        isScratchChatDir: true,
        workspaceAutoTrust: true,
        isTrusted: async () => ({ trusted: false }),
        confirm: async () => {
          confirmCalls += 1;
        },
        createUntrustedError: (_e, cwd, pid) => new Error(`UNTRUSTED:${cwd}:${pid ?? ''}`),
      }),
    ).rejects.toThrow(`UNTRUSTED:${CUSTOM_ACP_CHAT_ONLY_CWD}:qoder`);
    expect(confirmCalls).toBe(0);
  });

  it('Phase 1 功能隔离：拒 Race / XAgent / Worktree / Sidechat / Cron，空会话切出清空残留字段', () => {
    expect(() =>
      resolveCustomAcpProfileForCreate({ engine: ACP_MANIFEST.id, cwd: rootDir, raceId: 'r1' }),
    ).toThrow();
    expect(() =>
      resolveCustomAcpProfileForCreate({ engine: ACP_MANIFEST.id, cwd: rootDir, derivedKind: 'xagent' }),
    ).toThrow();
    expect(() =>
      resolveCustomAcpProfileForCreate({ engine: ACP_MANIFEST.id, cwd: rootDir, worktree: { mode: 'new' } }),
    ).toThrow();

    expect(() => assertCustomAcpForkAllowed(makeMeta(), { sidechat: true })).toThrow();
    expect(() => assertCustomAcpForkAllowed(makeMeta(), { sidechat: false })).not.toThrow();

    const wtMeta = makeMeta({
      engine: 'codex',
      worktree: {
        branch: 'cs/test',
        entries: [
          {
            sourceRepo: rootDir,
            repoRoot: rootDir,
            branch: 'cs/test',
            path: rootDir,
            managed: true,
            baseCommit: 'abc123',
            baseBranch: 'main',
          },
        ],
      },
    });
    expect(() => resolveCustomAcpSwitchTarget(wtMeta, ACP_MANIFEST.id, { customAcpEngineId: 'q' }, false)).toThrow();

    // R-4：CronService 拒绝 acp 引擎
    const dummyTask = { id: 'cron-1', name: 'TestTask' };
    expect(normalizeCronEngine(ACP_MANIFEST.id, 'engine', dummyTask, 'upsert')).toBeUndefined();
    expect(normalizeCronEngine('codex', 'engine', dummyTask, 'upsert')).toBe('codex');

    // 空会话从 custom ACP 原地切回内置引擎：清理 customAcp*、acpResumable 与 usage baseline
    const meta = makeMeta({
      customAcpEngineId: 'qoder',
      customAcpEngineLabel: 'Qoder',
      customAcpConfigRevision: 2,
      acpResumable: true,
      customAcpPromptUsageBaseline: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 50 },
      customAcpPromptUsageBaselineMode: 'cumulative',
    });
    const patch = syncCustomAcpMetaOnInPlaceSwitch(meta, 'codex');
    expect(patch).toBeTruthy();
    expect(meta.customAcpEngineId).toBeUndefined();
    expect(meta.acpResumable).toBeUndefined();
    expect(meta.customAcpPromptUsageBaseline).toBeUndefined();
    expect(meta.customAcpPromptUsageBaselineMode).toBeUndefined();
  });

  it('P0-3 远端不可见 + deriveProjects 手机/桌面可见性分流 + P1-1/P2-3 权限切换文案轴', () => {
    const acpSess = makeMeta({ id: 'acp-1', cwd: '/proj/only-acp' });
    const codexSess = makeMeta({ id: 'codex-1', engine: 'codex', cwd: '/proj/codex' });
    expect(isRemoteVisible(acpSess)).toBe(false);
    expect(isDesktopSessionVisible(acpSess)).toBe(true);
    expect(isRemoteVisible(codexSess)).toBe(true);

    const desktopProjects = deriveProjects([acpSess, codexSess], [], { visibility: isDesktopSessionVisible });
    const remoteProjects = deriveProjects([acpSess, codexSess], [], { visibility: isRemoteVisible });
    expect(desktopProjects.map((p) => p.cwd)).toContain('/proj/only-acp');
    expect(remoteProjects.map((p) => p.cwd)).not.toContain('/proj/only-acp');
    expect(remoteProjects.map((p) => p.cwd)).toContain('/proj/codex');

    // P1-1 & P2-3：live-allow-once 升档 yolo 走 live-allow-once，降回 default 走 live-pending
    expect(permissionSwitchEffect(ACP_MANIFEST.id, 'yolo')).toBe('live-allow-once');
    expect(permissionSwitchEffect(ACP_MANIFEST.id, 'default')).toBe('live-pending');
  });

  it('H7b 原生 fork 仅 cumulative 口径（含存量无 mode 的 copilot）继承基线，per-turn 与历史种子不继承', () => {
    const baseline = { inputTokens: 100, cachedInputTokens: 10, outputTokens: 50 };
    // 默认 per-turn profile（qoder）原生 fork 不继承旧基线
    const perTurnMeta = makeMeta({
      customAcpEngineId: 'qoder-cli',
      customAcpPromptUsageBaseline: baseline,
    });
    expect(copyNativeForkUsageBaseline(perTurnMeta, { engineSessionId: 'forked' })).toEqual({});

    // 存量无 baselineMode 字段的 copilot 会话按预设目录解析为 cumulative，继承基线并补打 mode
    const legacyCopilotMeta = makeMeta({
      customAcpEngineId: 'copilot',
      customAcpPromptUsageBaseline: baseline,
    });
    expect(copyNativeForkUsageBaseline(legacyCopilotMeta, { engineSessionId: 'forked' })).toEqual({
      customAcpPromptUsageBaseline: baseline,
      customAcpPromptUsageBaselineMode: 'cumulative',
    });

    // 显式 cumulative mode 正常继承；非原生 fork（null）不继承
    const explicitCopilotMeta = makeMeta({
      customAcpEngineId: 'copilot',
      customAcpPromptUsageBaseline: baseline,
      customAcpPromptUsageBaselineMode: 'cumulative',
    });
    expect(copyNativeForkUsageBaseline(explicitCopilotMeta, { engineSessionId: 'forked' })).toEqual({
      customAcpPromptUsageBaseline: baseline,
      customAcpPromptUsageBaselineMode: 'cumulative',
    });
    expect(copyNativeForkUsageBaseline(explicitCopilotMeta, null)).toEqual({});
  });

  it('makeDummyExe smoke: 空测试目录清理', () => {
    const p = join(rootDir, 'x.sh');
    writeFileSync(p, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(p, 0o755);
    expect(p).toContain('x.sh');
  });
});
