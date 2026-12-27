import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { errorSignature } from './common.mjs';
import { analyzeSelectorsSource, collectTestIdsFromSource, stripComments } from './e2e-selectors-guard.mjs';
import { evaluateE2eSync, parseCommitTrailersText } from './e2e-sync-guard.mjs';
import { assertSafeBundleTarget, exportSanitizedBundle, freezeProfileLogs, redactEvidenceText } from './evidence-freeze.mjs';
import { scanEvidenceBundle } from './evidence-guard.mjs';
import { ROOT } from './common.mjs';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function scanText(text: string): Promise<{ ok: boolean; rules: string[] }> {
  const dir = await makeTempDir('cs-evsec-');
  const file = join(dir, 'run-1', 'report.md');
  await mkdir(resolve(file, '..'), { recursive: true });
  const bytes = Buffer.from(text, 'utf8');
  await writeFile(file, bytes);
  await writeFile(
    join(dir, 'bundle-index.json'),
    JSON.stringify({
      version: 1,
      files: [{ file: 'run-1/report.md', size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }],
    }),
  );
  const res = await scanEvidenceBundle(dir);
  return { ok: res.ok, rules: res.violations.map((v: { rule: string }) => v.rule) };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('evidence security invariants (freeze → guard symmetry)', () => {
  // 契约：① 敏感原文 guard 必红；② 经 freeze 脱敏后 guard 必绿且不含泄露值。
  const secretCases: Array<[string, string, string]> = [
    ['bearer-plain', 'Authorization: Bearer realSecretToken123', 'realSecretToken123'],
    ['bearer-quoted', 'Authorization: Bearer "secret123"', 'secret123'],
    ['bearer-colon', 'Authorization: Bearer abc:def123', 'def123'],
    ['bearer-hash', 'Authorization: Bearer tok#12345', '12345'],
    ['bearer-partial-redacted', 'Authorization: Bearer <redacted>realSecret', 'realSecret'],
    ['bearer-trailing-space', 'Authorization: Bearer <redacted> secret', 'secret'],
    ['bearer-trailing-comma', 'Authorization: Bearer <redacted>,secret', 'secret'],
    ['basic-plain', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['basic-quoted', 'Authorization: Basic "dXNlcjpwYXNz"', 'dXNlcjpwYXNz'],
    ['basic-partial', 'Authorization: Basic <redacted>real', 'real'],
    ['digest-multi', 'Authorization: Digest username="alice",response="deadbeef"', 'deadbeef'],
    ['negotiate-plain', 'Authorization: Negotiate YIIxyz123', 'YIIxyz123'],
    ['dotted-token', 'obj.token="secret123"', 'secret123'],
    ['dotted-password', 'foo.bar.password=secret123', 'secret123'],
    ['x-api-key', '{"x-api-key":"secret123"}', 'secret123'],
    ['x_api_key', '{"x_api_key":"secret123"}', 'secret123'],
    ['x-auth-token', '{"x-auth-token":"secret123"}', 'secret123'],
    ['auth-header', '{"auth-header":"secret123"}', 'secret123'],
    ['proxy-auth', '{"proxy-authorization":"rawproxy123"}', 'rawproxy123'],
    ['set-cookie', '{"set-cookie":"sid=abc"}', 'sid=abc'],
    ['cookies-plural', '{"cookies":"sid=abc"}', 'sid=abc'],
    ['csrf-token', '{"csrf_token":"secret123"}', 'secret123'],
    ['db-password', '{"db_password":"secret123"}', 'secret123'],
    ['camel-host-secret', '{"hostSecret":"secret123"}', 'secret123'],
    ['camel-my-token', 'myToken=secret123', 'secret123'],
    ['pairing-escaped', 'pairingCode=\\"123456\\", other=\\"hello\\"', '123456'],
    ['pairing-triple-escaped', 'pairingCode=\\\\\\"123456\\\\\\", other=\\\\\\"hello\\\\\\"', '123456'],
    ['pairing-single-quoted', "'pairingCode': '123456'", '123456'],
    ['pairing-unclosed', 'pairingCode="123456', '123456'],
    ['pairing-inner-quote', 'pairingCode: "ab\\"cd1234"', 'cd1234'],
    ['dirty-quote-unquoted', 'token=foo"bar', 'bar'],
    ['nested-json-password', '{"msg":"{\\"password\\":\\"mySecretPassword\\"}"}', 'mySecretPassword'],
    ['nested-json-api-key', '{"log":"{\\"nested\\":{\\"api-key\\":\\"myKey12345\\"}}"}', 'myKey12345'],
    ['dual-private-key', '-----BEGIN RSA PRIVATE KEY----- -----BEGIN EC PRIVATE KEY-----', 'BEGIN EC PRIVATE KEY'],
    ['url-session-token', 'https://x.test/cb?session_token=secret123&foo=bar', 'secret123'],
    ['platform-stripe', 'key=sk_live_1234567890abcdef', '1234567890abcdef'],
    ['platform-gitlab', 'tok=glpat-1234567890abcdef', '1234567890abcdef'],
    ['win-double-backslash', '{"path":"C:\\\\Users\\\\RUNNER~1\\\\x"}', 'RUNNER~1'],
    ['win-d-a', 'D:\\a\\repo\\src\\index.ts', 'D:\\a\\repo'],
    ['macos-var-folders', '/private/var/folders/ab/cd/T/run', '/var/folders/ab'],
    ['posix-home', '/home/alice/project/foo.ts', '/home/alice'],
    ['token-array-raw', '{"token":["secretA","secretB"]}', 'secretA'],
    ['token-obj-raw', '{"token":{"inner":"secretObj"}}', 'secretObj'],
    ['token-arr-of-obj', '{"token":[{"a":"secret1"},{"b":"secret2"}]}', 'secret1'],
    ['token-arr-obj-then-raw', '{"token":[{"a":"<redacted>"},"secret2"]}', 'secret2'],
    ['plain-arr-raw', 'log: token=["secret1","secret2"]', 'secret1'],
    ['plain-arr-obj', 'token=[{"a":"secret1"}]', 'secret1'],
    ['basic-escaped-quote', 'Authorization: Basic "abc\\"def"', 'def'],
    ['bearer-quoted-tail-space', 'log: Bearer "<redacted>" secret', 'secret'],
    ['bearer-comma-quoted-secret', 'Authorization: Bearer <redacted>, "secret"', 'secret'],
    ['compound-auth-key', '{"my_auth":"secret123","fooAuth":"secret456","myJwt":"secret789","signingKey":"secret000"}', 'secret456'],
    ['json-escaped-bearer', '{"header":"Authorization: Bearer \\"secret123\\""}', 'secret123'],
    ['json-escaped-basic', '{"msg":"Authorization: Basic \\"dXNlcjpwYXNz\\""}', 'dXNlcjpwYXNz'],
    ['json-escaped-negotiate', '{"msg":"Authorization: Negotiate \\"YIIxyz123\\""}', 'YIIxyz123'],
    ['json-escaped-newline-bearer', '{"msg":"Bearer secret123\\nnext line"}', 'secret123'],
    ['json-double-nested-bearer', '{"msg":"{\\"header\\":\\"Authorization: Bearer \\\\\\"secret123\\\\\\"\\"}"}', 'secret123'],
    ['json-key-path', '{"/home/alice/secret":1}', '/home/alice'],
    ['json-key-bearer', '{"Bearer realSecret123":1}', 'realSecret123'],
    ['json-key-stripe', '{"sk_live_1234567890abcdef":1}', '1234567890abcdef'],
    ['json-key-jwt', '{"eyJaaaaaaaa.bbbbbbbb.cccccccc":1}', 'eyJaaaaaaaa'],
    ['json-key-private', '{"-----BEGIN RSA PRIVATE KEY-----":1}', 'BEGIN RSA PRIVATE KEY'],
    ['json-sensitive-child-key-path', '{"token":{"/home/alice/secret":"<redacted>"}}', '/home/alice'],
    ['bearer-empty-trailing', '{"msg":"Bearer \\"\\" secret123"}', 'secret123'],
    ['bearer-empty-plain-trailing', 'Bearer "" secret123', 'secret123'],
  ];

  it.each(secretCases)('%s: guard 必红且 freeze 脱敏后 guard 必绿', async (_name, input, leak) => {
    const rawScan = await scanText(input);
    expect(rawScan.ok, `raw input must be rejected: ${input}`).toBe(false);

    const frozen = redactEvidenceText(input, { devHome: '/tmp/dev-home-test' });
    expect(frozen, `frozen output leaked secret: ${frozen}`).not.toContain(leak);

    const frozenScan = await scanText(frozen);
    expect(frozenScan, `frozen output falsely rejected: ${frozen}`).toEqual({ ok: true, rules: [] });
  });

  // 契约：③ 合法脱敏产物与非敏感字段/JSON 容器零误报，且保留非敏感上下文。
  const cleanCases: Array<[string, string]> = [
    ['counts-and-flags', '{"tokenCount":42,"maxTokens":4096,"pairingEnabled":true,"authMode":"oauth","storageKey":"k1","secretLength":12,"pairingCode":null}'],
    ['dotted-tokencount', 'meta.tokenCount=42'],
    ['empty-object-container', '{"token":{}}'],
    ['empty-array-container', '{"token":[]}'],
    ['redacted-object-container', '{"token":{"a":"<redacted>"}}'],
    ['redacted-array-container', '{"token":["<redacted>"]}'],
    ['bearer-in-brackets', 'Authorization: Bearer <redacted>]'],
    ['bearer-then-redacted-field', 'Authorization: Bearer <redacted>, token="<redacted>"'],
    ['query-in-parens', '(/cb?token=<redacted>)'],
    ['query-in-braces', '{url: /cb?token=<redacted>}'],
    ['query-keeps-other-param', 'https://x.test/cb?token=<redacted>&foo=bar'],
    ['header-json-redacted-bearer', '{"header":"Authorization: Bearer <redacted>"}'],
    ['json-escaped-redacted-bearer', '{"msg":"Authorization: Bearer \\"<redacted>\\""}'],
    ['json-escaped-empty-bearer', '{"msg":"Bearer \\"\\""}'],
    ['deep-obj-json-escaped-bearer', JSON.stringify({ a: { b: { c: { d: { e: { f: { g: { h: JSON.stringify({ msg: 'Authorization: Bearer "<redacted>"' }) } } } } } } } })],
    ['log-json-redacted-auth-ok', 'log {"auth":"Bearer <redacted>","ok":1}'],
    ['publickey-and-cursor', '{"publicKey":"asymKeyValue","nextPageToken":"cursor-123"}'],
  ];

  it.each(cleanCases)('%s: 合法内容与已脱敏容器零误报', async (_name, input) => {
    expect(await scanText(input)).toEqual({ ok: true, rules: [] });
  });

  it('保持无跨字段吞没、保留 URL 后续参数、防 ReDoS 且修复 errorSignature', () => {
    expect(redactEvidenceText('pairingCode=\\"123456\\", other=\\"hello\\"')).toBe('pairingCode=\\"<redacted>\\", other=\\"hello\\"');
    expect(redactEvidenceText('https://x.test/cb?token=secret123&foo=bar')).toBe('https://x.test/cb?token=<redacted>&foo=bar');
    expect(errorSignature(new Error('pairingCode=\\"123456\\"'))).not.toContain('<path>');
    expect(errorSignature(new Error('Authorization: Bearer "secret123"'))).not.toContain('secret123');
    expect(errorSignature(new Error('Authorization: Basic "dXNlcjpwYXNz"'))).not.toContain('dXNlcjpwYXNz');

    const t0 = performance.now();
    redactEvidenceText(`pairingCode="${'\\'.repeat(30_000)}a`);
    redactEvidenceText(`Authorization: Bearer a${'\t'.repeat(50_000)}x`);
    redactEvidenceText(`auth=Bearer a${' '.repeat(50_000)}x`);
    redactEvidenceText(`{"token":${'['.repeat(10_000)}${']'.repeat(10_000)}}`);
    redactEvidenceText(`{"token":${'['.repeat(20_000)}${'}'.repeat(20_000)}`);
    redactEvidenceText(`${'{'.repeat(10_000)}${'['.repeat(10_000)}${'}'.repeat(10_000)}`);
    redactEvidenceText(`${'{['.repeat(10_000)}${'}'.repeat(10_000)}`);
    expect(performance.now() - t0).toBeLessThan(300);
    expect(errorSignature(new Error('__CS_RD_0__ token="secret"'))).not.toContain('"<redacted>" token');
  });

  it('assertSafeBundleTarget 放行本地 <ROOT>/.dev/test-runs/*/upload 并拒绝危险目标', () => {
    const repoRuns = join(ROOT, '.dev', 'test-runs', 'gate-r5-virtual');
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'upload') })).not.toThrow();
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(ROOT, 'src') })).toThrow(/unsafe/i);
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'run-1') })).toThrow(/subdirectory/i);
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'plan.json') })).toThrow(/subdirectory/i);
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'RUN-1') })).toThrow(/subdirectory/i);
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'Collected-Logs') })).toThrow(/subdirectory/i);
    expect(() => assertSafeBundleTarget({ runsDir: repoRuns, bundleDir: join(repoRuns, 'PLAN.JSON') })).toThrow(/subdirectory/i);
  });

  it('拒绝软链读写、非对象 manifest、伪造 external、detail 泄露与危险 bundleDir 覆写', async () => {
    const root = await makeTempDir('cs-evpath-');
    const secretFile = join(root, 'secret.txt');
    await writeFile(secretFile, 'TOP_SECRET');
    const prof = join(root, 'prof');
    await mkdir(join(prof, 'userdata', 'logs'), { recursive: true });
    await symlink(secretFile, join(prof, 'bootstrap.log'));
    await symlink(secretFile, join(prof, 'userdata', 'logs', 'main-2026-01-01.jsonl'));
    const runsDir = join(root, 'runs');
    await mkdir(join(runsDir, 'run-1'), { recursive: true });
    expect((await freezeProfileLogs({ profileDir: prof, profile: 'p1', runsDir, devHome: root })).length).toBe(0);

    await expect(exportSanitizedBundle({ runsDir, bundleDir: join(runsDir, 'run-1'), devHome: root })).rejects.toThrow(/unsafe|subdirectory/i);
    await expect(exportSanitizedBundle({ runsDir, bundleDir: runsDir, devHome: root })).rejects.toThrow(/unsafe/i);

    const fakeBundle = join(root, 'bundle-sym');
    await symlink(runsDir, fakeBundle);
    await expect(exportSanitizedBundle({ runsDir, bundleDir: fakeBundle, devHome: root })).rejects.toThrow(/symlink/i);
    expect((await scanEvidenceBundle(fakeBundle)).ok).toBe(false);

    // 非对象合法 JSON manifest（[] / "hello" / null）必须保持原样并被 evidence-guard 必红。
    const badMfRuns = join(root, 'bad-mf-runs');
    const badMfBundle = join(root, 'bad-mf-bundle');
    for (const [name, content] of [['run-arr', '[]'], ['run-str', '"hello"'], ['run-null', 'null']]) {
      await mkdir(join(badMfRuns, name), { recursive: true });
      await writeFile(join(badMfRuns, name, 'manifest.json'), content);
    }
    await exportSanitizedBundle({ runsDir: badMfRuns, bundleDir: badMfBundle, devHome: join(root, 'dev-home') });
    const badMfRes = await scanEvidenceBundle(badMfBundle);
    expect(badMfRes.violations.filter((v: { rule: string }) => v.rule === 'manifest-invalid-json').length).toBe(3);

    // safeDetailPath 必须脱敏 JWT / 私钥头 / 配对票据，零原秘钥回显。
    const leaked = join(root, 'leaked-detail');
    await mkdir(join(leaked, 'run-1'), { recursive: true });
    const lmf = JSON.stringify({
      artifactRecords: [
        { file: '/tmp/eyJaaaaaaaa.bbbbbbbb.cccccccc', size: 1, sha256: '0'.repeat(64) },
        { file: '/tmp/cyberslots-pair:v1:SECRET_TICKET_123', size: 1, sha256: '0'.repeat(64) },
        { file: '-----BEGIN RSA PRIVATE KEY-----', size: 1, sha256: '0'.repeat(64) },
      ],
    });
    await writeFile(join(leaked, 'run-1', 'manifest.json'), lmf);
    await writeFile(
      join(leaked, 'bundle-index.json'),
      JSON.stringify({
        version: 1,
        files: [{ file: 'run-1/manifest.json', size: Buffer.byteLength(lmf), sha256: createHash('sha256').update(lmf).digest('hex') }],
      }),
    );
    const leakedRes = await scanEvidenceBundle(leaked);
    const joinedDetails = leakedRes.violations.map((v: { detail: string }) => v.detail).join('\n');
    expect(joinedDetails).not.toContain('eyJaaaaaaaa');
    expect(joinedDetails).not.toContain('SECRET_TICKET_123');
    expect(joinedDetails).not.toContain('BEGIN RSA PRIVATE KEY');

    // 伪造 external:true 但文件不在 <external>/ 下不得绕过摘要校验。
    const forged = join(root, 'forged');
    await mkdir(join(forged, 'run-1'), { recursive: true });
    const mf = JSON.stringify({
      artifactRecords: [
        { file: 'artifacts/shot.png', external: true },
        { file: '<external>/foo\\..\\bar.png', external: true },
      ],
    });
    await writeFile(join(forged, 'run-1', 'manifest.json'), mf);
    await writeFile(
      join(forged, 'bundle-index.json'),
      JSON.stringify({
        version: 1,
        files: [{ file: 'run-1/manifest.json', size: Buffer.byteLength(mf), sha256: createHash('sha256').update(mf).digest('hex') }],
      }),
    );
    const forgedRes = await scanEvidenceBundle(forged);
    expect(forgedRes.violations.filter((v: { rule: string }) => v.rule === 'artifact-missing').length).toBe(2);
  });
});

describe('AST selector extraction & git native trailer parsing', () => {
  it('TypeScript AST 正确覆盖 JSX/TS/regex/撇号/空格等号等全部边角', () => {
    const code = [
      'const a = x! / 2; // <div data-testid="ghost-bang" />',
      'const b = obj.return / 2; // <div data-testid="ghost-prop" />',
      'const c = obj?.return / 2; /* <div data-testid="ghost-opt" /> */',
      'export default /"/; // <div data-testid="ghost-default" />',
      'if (cond) /"/.test(s); // <div data-testid="ghost-if" />',
      'const f = () => /"/; // <div data-testid="ghost-arrow" />',
      "export function C() { return <div><span>users' items</span><span>Get 'em</span><button data-testid = \"real-spaced\" /><span data-testid={`real-tpl`} /></div>; } // <div data-testid=\"ghost-apos\" />",
    ].join('\n');
    const ids = [...collectTestIdsFromSource(code, 'C.tsx')];
    expect(ids.sort()).toEqual(['real-spaced', 'real-tpl']);
    expect(stripComments(code, 'C.tsx')).not.toContain('ghost-');
    expect(analyzeSelectorsSource('export const SELECTORS = { bad: ;;; };').violations[0]?.rule).toBe('selectors-syntax-error');
    expect(analyzeSelectorsSource("export const SELECTORS = { bad: 'svg.lucide-x' };").violations[0]?.rule).toBe('lucide-svg');
  });

  it('git interpret-trailers 原生解析 + 严格零退化作用域', () => {
    expect(parseCommitTrailersText('feat: x\n\nE2E-Waiver: docs example\n\nCo-Authored-By: Bot <b@x.com>\n').waivers).toEqual([]);
    expect(parseCommitTrailersText('feat: x\nE2E-Waiver: quick fix\n').waivers).toEqual([]);
    expect(parseCommitTrailersText('feat: x\n\nE2E-Waiver: pure copy tweak\nCo-Authored-By: Bot <b@x.com>\n').waivers).toEqual(['pure copy tweak']);

    const manifest = {
      scenarios: [
        { id: 'sidebar.flow', module: 'sidebar-mission', status: 'active', file: 'test/e2e/scenarios/sidebarMission.scenario.ts', capability: 'desktop-shared', patterns: ['src/renderer/src/components/Sidebar.tsx'] },
      ],
    };
    const change = [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }];
    const okSel = { ok: true, violations: [] };
    for (const badWaiver of ['sidebar-mission, unknown: pure copy tweak', 'sidebr: pure copy tweak', 'Fix: TBD', 'foobar: reason', 'sidebar-mission', '*', 'sidebar-mission: a: TBD', 'sidebar-mission: a: TBD:', 'sidebar-mission: a: :']) {
      expect(evaluateE2eSync({ manifest, changes: change, selectorResult: okSel, waivers: [badWaiver] }).status, badWaiver).toBe('needs-sync');
    }
    expect(evaluateE2eSync({ manifest, changes: change, selectorResult: okSel, waivers: ['sidebar-mission: pure copy tweak'] }).status).toBe('waived');
    expect(evaluateE2eSync({ manifest, changes: change, selectorResult: okSel, waivers: ['pure copy tweak'] }).status).toBe('waived');
    expect(evaluateE2eSync({ manifest, changes: change, selectorResult: okSel, pendings: ['sidebar-mission, unknown: reason'] }).status).toBe('needs-sync');
    expect(evaluateE2eSync({ manifest, changes: change, selectorResult: okSel, pendings: ['sidebar-mission'] }).status).toBe('pending');
  });
});
