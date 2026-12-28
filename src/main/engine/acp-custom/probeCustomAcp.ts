/**
 * probeCustomAcp — 通用自定义 ACP 引擎双模式显式连通性探针。
 *
 * 模式：
 *  - `handshake`：仅执行 `initialize`（零外部模型/会话副作用），区分 `initialized` / `unsupported` / `not-found` / `spawn-failed`；
 *  - `session`：在 `initialize` 后显式尝试 `session/new`，区分 `session-ready` 与 `-32000 auth-required`。
 *
 * 安全红线：绝不透传明文 env，所有错误与 stderr 均经 `createCustomAcpRedactor` 脱敏。
 */

import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import type { CustomAcpProbeResult } from '@shared/customAcp';
import { customAcpProfileStore, type CustomAcpProfileStore } from '../../config/customAcpProfileStore';
import { ACP_METHOD } from '../acp/acpChannel';
import { acpInitialize } from '../acp/acpHandshake';
import { spawnAcpProcess, type AcpProcessExitInfo } from '../acp/acpProcess';
import { buildCustomAcpSpawnEnv, createCustomAcpRedactor } from './acpEnv';
import {
  classifyCustomAcpError,
  deriveCustomAcpModelAndEffort,
  parseCustomAcpInitialize,
  parseCustomAcpSessionOpen,
} from './dialect/jsonRpc';
import { NdjsonAcpChannel } from './ndjsonAcpChannel';

export interface ProbeCustomAcpOptions {
  readonly store?: CustomAcpProfileStore;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

export async function probeCustomAcpProfile(
  profileId: string,
  mode: 'handshake' | 'session',
  opts: ProbeCustomAcpOptions = {},
): Promise<CustomAcpProbeResult> {
  const store = opts.store ?? customAcpProfileStore;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const checkedAt = Date.now();
  const resolved = store.resolveForSpawn(profileId, { allowDisabled: true });
  if (!resolved.ok) {
    const status =
      resolved.code === 'not-found'
        ? 'not-found'
        : resolved.code === 'needs-rebind'
          ? 'needs-rebind'
          : resolved.code === 'deleted'
            ? 'deleted'
            : 'spawn-failed';
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status,
      error: resolved.message,
      checkedAt,
    };
    if (status !== 'deleted') {
      await store.updateProbeResult(result, store.getProfile(profileId)?.configRevision, store.getProfile(profileId)?.generation);
    }
    return result;
  }

  const redact = createCustomAcpRedactor(Object.values(resolved.decryptedEnv));
  let probeCwd = tmpdir();
  if (opts.cwd) {
    try {
      await access(opts.cwd);
      probeCwd = opts.cwd;
    } catch {
      /* fallback to tmpdir */
    }
  }
  const env = buildCustomAcpSpawnEnv({
    decryptedEnv: resolved.decryptedEnv,
    usesElectronNode: resolved.usesElectronNode,
  });

  let exitInfo: AcpProcessExitInfo | undefined;
  let channel: NdjsonAcpChannel | undefined;

  const proc = spawnAcpProcess({
    command: resolved.spawnSpec.command,
    args: resolved.spawnSpec.args,
    cwd: probeCwd,
    env,
    shell: false,
    rawStdioOnly: true,
    redactStderrLine: redact,
    logScope: 'engine.acp-custom',
    onExit: (info) => {
      exitInfo = info;
      const errMsg = info.error?.message ?? `Process exited (code=${String(info.code)}, signal=${String(info.signal)})`;
      channel?.notifyProcessExit(new Error(redact(errMsg)));
    },
  });

  if (!proc.child) {
    await proc.dispose();
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status: 'spawn-failed',
      error: 'Failed to open child stdio pipes',
      checkedAt,
    };
    await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
    return result;
  }

  channel = new NdjsonAcpChannel({
    stdin: proc.child.stdin,
    stdout: proc.child.stdout,
    close: () => proc.dispose(),
    logScope: 'engine.acp-custom',
    redact,
  });

  const stderrSummaryOf = (): string | undefined => {
    const tail = exitInfo?.stderrTail ?? proc.stderrTail;
    if (!tail.length) return undefined;
    return redact(tail.slice(-8).join('\n')).slice(0, 1000);
  };

  let protocolMismatch = false;
  try {
    const init = await acpInitialize(channel, {
      protocolVersion: 1,
      expectedProtocolVersion: 1,
      timeoutMs,
      clientInfo: { name: 'CyberSlots', version: '1.0.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      onProtocolMismatch: (actual) => {
        protocolMismatch = true;
        return new Error(`Unsupported ACP protocol version: ${String(actual)} (expected 1)`);
      },
    });
    const parsedInit = parseCustomAcpInitialize(init.raw);

    if (mode === 'handshake') {
      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: 'initialized',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        checkedAt,
      };
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    }

    try {
      const openRaw = await channel.request(ACP_METHOD.sessionNew, { cwd: probeCwd, mcpServers: [] }, timeoutMs);
      const opened = parseCustomAcpSessionOpen(openRaw);
      const derived = deriveCustomAcpModelAndEffort({
        models: opened.models,
        configOptions: opened.configOptions ?? [],
      });
      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: 'session-ready',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        ...(derived.model ? { modelCount: derived.model.available.length || (derived.model.current ? 1 : 0) } : {}),
        ...(derived.model?.current ? { currentModel: derived.model.current } : {}),
        ...(derived.model?.optionsMeta.length ? { availableModels: derived.model.optionsMeta.slice(0, 200) } : {}),
        ...(derived.effort ? { effortOptions: derived.effort.available, currentEffort: derived.effort.current } : {}),
        checkedAt,
      };
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    } catch (sessionErr) {
      const classified = classifyCustomAcpError(sessionErr);
      const stderrSummary = stderrSummaryOf();
      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: classified.isAuthRequired ? 'auth-required' : 'spawn-failed',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        error: redact(classified.message),
        ...(stderrSummary ? { stderrSummary } : {}),
        checkedAt,
      };
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    }
  } catch (err) {
    const classified = classifyCustomAcpError(err);
    const stderrSummary = stderrSummaryOf();
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status: protocolMismatch
        ? 'unsupported'
        : classified.isAuthRequired
          ? 'auth-required'
          : 'spawn-failed',
      error: redact(classified.message),
      ...(stderrSummary ? { stderrSummary } : {}),
      checkedAt,
    };
    await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
    return result;
  } finally {
    await channel.close().catch(() => undefined);
  }
}
