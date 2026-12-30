/**
 * rpcRaceSeedHandlers — 手机端赛马发令全会话上下文候选轮次读取（`race.seedCandidates`）。
 *
 * 当手机聊天页因按需分页（契约 550）只持有尾部消息窗口时，发令抽屉打开经本只读 RPC
 * 直接由主进程对宿主完整消息库执行 `@shared/raceSeed.buildSeedItems`，1-RTT 返回精简后的
 * 全会话候选轮次（零原始 tool_call/thinking 大报文传输，与桌面端 `RaceSetup` 完全同构）。
 */

import { buildSeedItems, type SeedLang } from '@shared/raceSeed';
import type { RemoteRaceSeedCandidatesResult } from '@shared/remote';
import { RemoteError } from './deviceRegistry';
import type { RpcRaceHost } from './rpcRaceHandlers';
import {
  msgLang,
  readMessagesForRemote,
  readStampAsyncForRemote,
  requireRemoteSession,
  type RpcCtx,
} from './rpcShared';

export async function raceSeedCandidates(
  host: RpcRaceHost,
  params: Record<string, unknown>,
  ctx?: RpcCtx,
): Promise<RemoteRaceSeedCandidatesResult> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  let lang: SeedLang = msgLang(host.deps);
  if (params.lang !== undefined) {
    if (params.lang !== 'zh' && params.lang !== 'en') {
      throw new RemoteError(-32602, 'invalid_params: lang');
    }
    lang = params.lang;
  }

  let lastDegraded = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const preStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    const { messages: msgs, degraded } = await readMessagesForRemote(
      host.deps.sessions,
      meta.id,
      'foreground',
      ctx?.signal,
    );
    const postStamp = await readStampAsyncForRemote(host.deps.sessions, meta);
    if (degraded || postStamp !== preStamp) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      break;
    }
    return {
      totalMessages: msgs.length,
      items: buildSeedItems(msgs, '', lang),
    };
  }
  throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
}
