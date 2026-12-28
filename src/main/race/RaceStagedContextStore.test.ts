import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RaceStagedContextStore } from './RaceStagedContextStore';
import { buildAndFreezeStagedInputs, resolvePlanningAttachmentsSafe } from './raceStagedInputSupport';
import { validateRaceCreatePreconditions } from './raceReopenSupport';
import type { RaceCreateRequest, RaceGroup } from '@shared/race';
import type { SessionQueryPort } from '../app/sessionPort';

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-staged-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('RaceStagedContextStore & buildAndFreezeStagedInputs', () => {
  it('freezes, clones deeply, resolves safely, and invalidates LRU cache on delete/retain', () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const pdf = join(srcDir, 'spec.pdf');
    writeFileSync(pdf, 'pdf-content-bytes');
    const store = new RaceStagedContextStore(join(root, 'race-staged'));

    const pdfSha = createHash('sha256').update('pdf-content-bytes').digest('hex');
    const attFile = store.freezeAttachmentFile('race-1', pdf, 1, pdfSha);
    expect(store.resolveAttachmentPath('race-1', '../escape.pdf')).toBeNull();
    expect(store.resolveAttachmentPath('race-1', attFile)).toBeTruthy();

    store.save({
      version: 1,
      raceId: 'race-1',
      stagedContextBlock: '<originating_conversation-12345678>\nbody\n</originating_conversation-12345678>',
      stagedContextHash: 'h1',
      stagedTurnCount: 1,
      launchSupplement: 'extra',
      launchSupplementHash: 's1',
      attachmentManifest: [
        {
          id: 'race-1:att:1',
          index: 1,
          kind: 'document',
          source: 'direct',
          attFile,
          sha256: pdfSha,
        },
      ],
      createdAt: Date.now(),
    });

    const cloned = store.cloneBundle('race-1', 'race-2');
    expect(cloned?.raceId).toBe('race-2');
    const clonedPdf = store.resolveAttachmentPath('race-2', attFile)!;
    expect(readFileSync(clonedPdf, 'utf8')).toBe('pdf-content-bytes');

    // delete race-1 must evict race-1 from cache without harming race-2
    store.delete('race-1');
    expect(store.readStagedBundle('race-1')).toBeUndefined();
    expect(store.readStagedBundle('race-2')?.launchSupplement).toBe('extra');

    // retain keeps liveBundleRefs even when not in activeRaceIds
    const removed = store.retain(new Set(), new Set(['race-2']));
    expect(removed).not.toContain('race-2');
    expect(store.readStagedBundle('race-2')).toBeDefined();

    const removed2 = store.retain(new Set(), new Set());
    expect(removed2).toContain('race-2');
    expect(store.readStagedBundle('race-2')).toBeUndefined();
  });

  it('backfills both frozen images and documents for planning mode without double-sending snapshot files', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const snapImg = join(srcDir, 'snap.png');
    const directPdf = join(srcDir, 'req.pdf');
    const histDoc = join(srcDir, 'hist.docx');
    writeFileSync(snapImg, 'img-snap');
    writeFileSync(directPdf, 'pdf-direct');
    writeFileSync(histDoc, 'doc-hist');

    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const fakeSessions = {
      getMessages: () => [
        {
          kind: 'user',
          id: 'u1',
          turnId: 1,
          text: '历史需求',
          createdAt: 1,
          attachments: [snapImg, histDoc],
        },
      ],
    } as unknown as SessionQueryPort;

    const req: RaceCreateRequest = {
      mode: 'full',
      prompt: '做规划',
      cwd: srcDir,
      parentSessionId: 'host-1',
      attachments: [directPdf],
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'claude', modelId: 'sonnet' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      contextRecipe: {
        version: 1,
        mode: 'conversation',
        includedIds: ['u1'],
      },
    };

    const prepared = await buildAndFreezeStagedInputs({
      preparedId: 'prep-plan-1',
      req,
      sessions: fakeSessions,
      stagedStore: store,
    });

    expect(prepared.id).toBe('prep-plan-1');
    expect(prepared.attachmentManifest?.length).toBe(3);
    // snapshot 已按路径+sha 携带 snapImg 与 histDoc，直传 directPdf 必须回填进 prepared.attachments
    expect(prepared.attachments?.length).toBe(1);
    expect(prepared.attachments?.some((p) => p.endsWith('.pdf'))).toBe(true);
  });

  it('backfills inherited document attachments in user-only planning mode and clone mode', async () => {
    const root = makeTmp();
    const srcDir = makeTmp();
    const histPdf = join(srcDir, 'hist.pdf');
    writeFileSync(histPdf, 'hist-pdf-bytes');
    const store = new RaceStagedContextStore(join(root, 'race-staged'));
    const fakeSessions = {
      getMessages: () => [
        { kind: 'user', id: 'u1', turnId: 1, text: '附文档', createdAt: 1, attachments: [histPdf] },
      ],
    } as unknown as SessionQueryPort;

    const preparedUserOnly = await buildAndFreezeStagedInputs({
      preparedId: 'prep-uo-1',
      req: {
        mode: 'plan_only',
        prompt: '评审文档',
        cwd: srcDir,
        parentSessionId: 'host-1',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'claude', modelId: 'sonnet' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
        },
        contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1'] },
      },
      sessions: fakeSessions,
      stagedStore: store,
    });
    expect(preparedUserOnly.attachments?.length).toBe(1);
    expect(preparedUserOnly.attachments?.[0]).toContain('.pdf');

    const preparedClone = await buildAndFreezeStagedInputs({
      preparedId: 'prep-clone-1',
      req: {
        mode: 'plan_only',
        prompt: '克隆复跑',
        cwd: srcDir,
        parentSessionId: 'host-2',
        cloneFromBundleRef: 'prep-uo-1',
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5' },
          racerB: { engine: 'claude', modelId: 'sonnet' },
          judge: { engine: 'codex', modelId: 'gpt-5' },
        },
      },
      sessions: { getMessages: () => [] } as unknown as SessionQueryPort,
      stagedStore: store,
    });
    expect(preparedClone.attachments?.length).toBe(1);
    expect(preparedClone.attachments?.[0]).toContain('prep-clone-1-att');
  });

  it('excludes own prepared id from same-cwd write conflict check in build_audit', () => {
    const existing = new Map<string, RaceGroup>([
      [
        'prep-1',
        {
          id: 'prep-1',
          mode: 'build_audit',
          prompt: 'task',
          cwd: '/repo',
          stage: 'building',
          roles: {},
          sessions: {},
          annotations: [],
          finalPlanVersion: 1,
          repairRound: 0,
          maxRepairRounds: 2,
          createdAt: 1,
          updatedAt: 1,
        } as unknown as RaceGroup,
      ],
    ]);
    expect(() =>
      validateRaceCreatePreconditions(existing, {
        id: 'prep-1',
        mode: 'build_audit',
        prompt: 'task',
        sourcePlan: 'implement feature x',
        cwd: '/repo',
        roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'codex', modelId: 'm' } },
      }),
    ).not.toThrow();
  });

  it('rejects symlink escape, missing clone attachments, unavailable cross-host source, empty rawMessages, and preserves critique stripping', async () => {
    const root = makeTmp();
    const storeDir = join(root, 'race-staged');
    const srcDir = join(root, 'src');
    mkdirSync(storeDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    const outsideFile = join(root, 'secret.txt');
    writeFileSync(outsideFile, 'secret');
    const goodFile = join(srcDir, 'ok.txt');
    writeFileSync(goodFile, 'ok-data');
    const store = new RaceStagedContextStore(storeDir);

    // 1. Symlink escape on attDir
    const symAttDir = join(storeDir, 'sym-race-att');
    symlinkSync(srcDir, symAttDir);
    expect(() => store.freezeAttachmentFile('sym-race', goodFile, 1, 'a'.repeat(64))).toThrow(
      'race_attachment_unsafe_path',
    );

    // 2. Missing attachment during clone rolls back and throws
    const okSha = createHash('sha256').update('ok-data').digest('hex');
    const attFile = store.freezeAttachmentFile('src-race', goodFile, 1, okSha);
    store.save({
      version: 1,
      raceId: 'src-race',
      stagedContextBlock: 'block',
      attachmentManifest: [
        { id: 'src-race:att:1', index: 1, kind: 'document', source: 'direct', attFile, sha256: okSha },
      ],
      createdAt: Date.now(),
    });
    rmSync(join(storeDir, 'src-race-att', attFile), { force: true });
    expect(() => store.cloneBundle('src-race', 'dst-race')).toThrow('race_attachment_missing');
    expect(existsSync(join(storeDir, 'dst-race-att'))).toBe(false);

    // 3. Cross-host unavailable source rejected
    await expect(
      buildAndFreezeStagedInputs({
        preparedId: 'prep-cross-bad',
        req: {
          mode: 'build_audit',
          prompt: 'clone',
          cwd: srcDir,
          parentSessionId: 'host-2',
          cloneFromBundleRef: 'src-race',
          roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'codex', modelId: 'm' } },
        },
        sessions: {
          getMessages: () => [],
          hasSession: (id: string) => id !== 'archived-host',
          isArchived: () => false,
        } as unknown as SessionQueryPort,
        stagedStore: store,
        getRaceById: () => ({ id: 'src-race', parentSessionId: 'archived-host' } as RaceGroup),
      }),
    ).rejects.toThrow('clone source host unavailable');

    // 4. Empty rawMessages with non-empty channel-B selection rejected
    await expect(
      buildAndFreezeStagedInputs({
        preparedId: 'prep-empty-msg',
        req: {
          mode: 'audit_repair',
          prompt: '',
          cwd: srcDir,
          parentSessionId: 'host-1',
          contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] },
          roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'codex', modelId: 'm' } },
        },
        sessions: { getMessages: () => [] } as unknown as SessionQueryPort,
        stagedStore: store,
      }),
    ).rejects.toThrow();

    // 5. critiqueSourceMessageId resolves owning user turn and overrides includeAssistantIds
    const prepCrit = await buildAndFreezeStagedInputs({
      preparedId: 'prep-crit',
      req: {
        mode: 'build_audit',
        prompt: '评审',
        cwd: srcDir,
        parentSessionId: 'host-1',
        critiqueSourceMessageId: 'plan-msg-1',
        inheritedAttachmentTurnIds: [],
        contextRecipe: {
          version: 1,
          mode: 'conversation',
          includedIds: ['u1'],
          includeAssistantIds: ['u1'],
        },
        roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'codex', modelId: 'm' } },
      },
      sessions: {
        getMessages: () => [
          { kind: 'user', id: 'u1', turnId: 1, text: '需求一', createdAt: 1, attachments: [goodFile] },
          { kind: 'text', id: 'plan-msg-1', turnId: 1, text: '原方案正文不应双注', createdAt: 2, streaming: false, planDoc: true },
        ],
      } as unknown as SessionQueryPort,
      stagedStore: store,
    });
    expect(prepCrit.contextRecipe?.stripAssistantIds).toContain('u1');
    expect(prepCrit.contextRecipe?.includeAssistantIds).toBeUndefined();
    expect(prepCrit.attachmentManifest ?? []).toHaveLength(0);
    expect(store.readStagedBundle('prep-crit')?.stagedContextBlock).not.toContain('原方案正文不应双注');

    // 6. retain cleans stale tmp on kept id and removes expired json+att as a group
    const activeTmp = join(storeDir, 'src-race.json.tmp-stale');
    writeFileSync(activeTmp, 'tmp');
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(activeTmp, oldTime, oldTime);
    store.retain(new Set(['src-race']), new Set(), { maxAgeMs: 1_000, now: Date.now() });
    expect(existsSync(activeTmp)).toBe(false);
    expect(existsSync(join(storeDir, 'src-race.json'))).toBe(true);

    // 7. resolveSafeAttachmentPath rejects symlinked attachment file
    const symFileRace = 'sym-att-race';
    mkdirSync(join(storeDir, `${symFileRace}-att`), { recursive: true });
    symlinkSync(outsideFile, join(storeDir, `${symFileRace}-att`, '01_link.txt'));
    expect(() => store.resolveSafeAttachmentPath(symFileRace, '01_link.txt')).toThrow('race_attachment_unsafe_path');

    // 8. delete & retain abort safely when staged root itself is a symlink
    const realTargetDir = join(root, 'outside-target');
    mkdirSync(realTargetDir, { recursive: true });
    const preciousFile = join(realTargetDir, 'keep-me.json');
    writeFileSync(preciousFile, '{}');
    const symRoot = join(root, 'sym-staged-root');
    symlinkSync(realTargetDir, symRoot);
    const symStore = new RaceStagedContextStore(symRoot);
    symStore.delete('keep-me');
    symStore.retain(new Set(), new Set());
    expect(existsSync(preciousFile)).toBe(true);

    // 9. resolvePlanningAttachmentsSafe blocks symlinked sidecar file while preserving non-sidecar paths
    expect(() =>
      resolvePlanningAttachmentsSafe(
        { resolveStagedAttachmentPath: (id, att) => store.resolveSafeAttachmentPath(id, att) },
        {
          id: symFileRace,
          attachments: [join(storeDir, `${symFileRace}-att`, '01_link.txt')],
          attachmentManifest: [
            { id: `${symFileRace}:att:1`, index: 1, kind: 'document', source: 'direct', attFile: '01_link.txt', sha256: 'x' },
          ],
        },
      ),
    ).toThrow('race_attachment_unsafe_path');
    expect(
      resolvePlanningAttachmentsSafe(
        { resolveStagedAttachmentPath: (id, att) => store.resolveSafeAttachmentPath(id, att) },
        {
          id: symFileRace,
          attachments: [goodFile],
          attachmentManifest: [
            { id: `${symFileRace}:att:1`, index: 1, kind: 'document', source: 'direct', attFile: '01_link.txt', sha256: 'x' },
          ],
        },
      ),
    ).toEqual([goodFile]);
  });
});
