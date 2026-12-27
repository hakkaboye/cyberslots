import { describe, expect, it } from 'vitest';
import {
  DSH_CHUNK_CATALOG,
  DSH_EMIT_CATALOG,
  DSH_SESSION_EVENT_CATALOG,
  DSH_TURN_END_REASON_CATALOG,
} from './dialect';
import { normalizeEventsItem, normalizeFollowItem } from './dshNormalize';
import { decodeDshWireResult } from './dshWireDecoder';

describe('dsh dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets and routes safe-ignored frames cleanly', () => {
    for (const cat of [DSH_SESSION_EVENT_CATALOG, DSH_EMIT_CATALOG, DSH_CHUNK_CATALOG]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(DSH_TURN_END_REASON_CATALOG.isHandled('forked')).toBe(true);
    expect(normalizeFollowItem('s1', { type: 'event', event: { type: 'step/start', data: {} } })).toBeNull();
    // 0.4.0 session-environment 插件的跟随环境记录：只承载环境 id，无卡面，归类 safe-ignore。
    expect(normalizeFollowItem('s1', { type: 'event', event: { type: 'environment/change', data: { id: 'env-1' } } })).toBeNull();
    // 通用后台作业改由 job/* 事件驱动（0.4.0 移除 workflow 工具后的唯一后台通道），不得落入 ignored。
    expect(DSH_SESSION_EVENT_CATALOG.isIgnored('job/registered')).toBe(false);
    expect(DSH_SESSION_EVENT_CATALOG.isIgnored('job/settled')).toBe(false);
    expect(normalizeEventsItem({ type: 'emit', event: 'permission-presets/catalog-changed' })).toBeNull();
  });

  it('surfaces unknown and parse-fail issues from decodeDshWireResult', () => {
    const unknown = decodeDshWireResult(
      { type: 'event', event: { type: 'future/dsh-event', data: {} } },
      { turnId: 1 },
    );
    expect(unknown.intents).toEqual([]);
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'dsh', detail: 'event:future/dsh-event' },
    ]);

    const parseFail = decodeDshWireResult('bad-frame', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'dsh', detail: 'invalid-dsh-wire-record' },
    ]);
  });
});
