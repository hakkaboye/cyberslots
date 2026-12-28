import { describe, expect, it } from 'vitest';

import {
  classifyProvenanceSource,
  distributePercentages,
  parseProvenanceTable,
  parseRebuttalHighlights,
  parseTradeoffHighlights,
  sanitizePublicBlock,
  sanitizePublicText,
} from './raceBattleReportParsers';

describe('sanitizePublicText', () => {
  it('redacts paths (POSIX, Windows backslash/forward-slash, UNC, file://), virtual URIs, IPs, and diverse secrets', () => {
    const raw = [
      'Fix `/home/alice/secret-repo/src/auth/login.ts`',
      'C:\\Users\\Bob\\work\\pay.ts',
      'C:/Users/user/private/order.ts',
      '\\\\corp-fs\\share\\secret\\cfg.yml',
      'file:///Users/testuser/repo/index.ts',
      'OPENAI_API_KEY=sk-proj1234567890',
      'DB_PASSWORD=supersecretpwd',
      'AKIAIOSFODNN7EXAMPLE',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijklm',
      'https://admin:topsecret@internal.local/api',
      '10.0.12.34:8080',
      'local://tmp-plan.md',
    ].join(' ');
    const cleaned = sanitizePublicText(raw);
    expect(cleaned).not.toContain('/home/alice');
    expect(cleaned).not.toContain('C:\\Users\\Bob');
    expect(cleaned).not.toContain('C:/Users/user');
    expect(cleaned).not.toContain('corp-fs');
    expect(cleaned).not.toContain('/Users/testuser');
    expect(cleaned).not.toContain('sk-proj1234567890');
    expect(cleaned).not.toContain('supersecretpwd');
    expect(cleaned).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain('topsecret');
    expect(cleaned).not.toContain('10.0.12.34');
    expect(cleaned).not.toContain('local://tmp-plan.md');
    expect(cleaned).toContain('login.ts');
    expect(cleaned).toContain('pay.ts');
    expect(cleaned).toContain('order.ts');
  });

  it('does not corrupt public https URLs containing /home/ while still redacting bare /home/user dirs and secrets', () => {
    const raw = 'Docs at https://example.com/home/public/guide and /home/alice plus ghp_1234567890abcdef';
    const cleaned = sanitizePublicText(raw);
    expect(cleaned).toContain('https://example.com/home/public/guide');
    expect(cleaned).not.toContain('/home/alice');
    expect(cleaned).not.toContain('ghp_1234567890abcdef');

    const keepPaths = sanitizePublicText('Path /home/dev/app.ts with GITHUB_TOKEN=ghp_1234567890abcdef', {
      redactPaths: false,
    });
    expect(keepPaths).toContain('/home/dev/app.ts');
    expect(keepPaths).not.toContain('ghp_1234567890abcdef');
  });
});

describe('distributePercentages', () => {
  it('always sums to exactly 100 using largest remainder method', () => {
    expect(distributePercentages([1, 1, 1])).toEqual([34, 33, 33]);
    expect(distributePercentages([2, 3, 1])).toEqual([33, 50, 17]);
    expect(distributePercentages([0, 0])).toEqual([0, 0]);
  });
});

describe('parseProvenanceTable', () => {
  it('parses Chinese design provenance tables, escaped pipes, and inline tradeoffs', () => {
    const plan = `
# 一、最终方案
1. 拆分状态机

# 二、设计溯源
| 设计点 | 来源 | 说明 |
| --- | --- | --- |
| 状态机代际隔离 | 选手 B | 防止并发 resume \\| 重入覆盖 |
| 双端单调投影 | 选手 A | 复用既有视图模型 |
| 计时窗与广播解耦 | 共识（A 与 B 一致） | 双方互相吸纳 |
| 兼容旧持久化字段 | 裁判补充 | 融合必需粘合 |
| 补充导出脱敏开关 | 用户批注 | 满足公开发布需求 |
| 审计轮次台账 | 选手 B | 支持回看 |

三、取舍说明：舍弃 A 的双份缓存设计，减少状态漂移风险。
`;
    const prov = parseProvenanceTable(plan);
    expect(prov).toBeDefined();
    expect(prov!.totalPoints).toBe(6);
    expect(prov!.segments.reduce((s, x) => s + x.pct, 0)).toBe(100);
    expect(prov!.rows[0]!.note).toContain('resume | 重入覆盖');

    const tradeoffs = parseTradeoffHighlights(plan);
    expect(tradeoffs).toHaveLength(1);
    expect(tradeoffs[0]!.text).toContain('双份缓存');
  });

  it('does not misclassify English article "a" as Racer A and supports Original Plan', () => {
    expect(classifyProvenanceSource('Racer B (a simpler approach)')).toBe('racerB');
    expect(classifyProvenanceSource('Racer A (refined by Judge)')).toBe('racerA');
    expect(classifyProvenanceSource('Original Plan')).toBe('source');
    expect(classifyProvenanceSource('Racer A & Racer B')).toBe('consensus');
    expect(classifyProvenanceSource('Judge Addition')).toBe('judge');
    expect(parseProvenanceTable('No table here at all.')).toBeUndefined();
  });
});

describe('parseRebuttalHighlights', () => {
  it('preserves ### opponent subheadings, attributes exact target, and round-robins 3 racers fairly', () => {
    const items = parseRebuttalHighlights(
      {
        rebuttalA: `
## ⚔ 反驳
### 选手 B
- 忽略了取消态并发写入时的竞态回滚问题。
### 选手 C
- 过度拆分子模块增加了维护成本。
## 🤝 吸纳
- 认可选手 B 将计时器事件独立广播的设计。
`,
        rebuttalB: `
## ⚔ Rebuttal
### Racer C
- Introduces a race condition when reconnect happens mid-turn.
- Drops backpressure tracking under load.
## 🤝 Adopt
- None
`,
        rebuttalC: `
## ⚔ 反驳
### 选手 A
- 双份缓存机制在切会话时会产生脏写。
## 🤝 吸纳
- 吸纳选手 A 的单调序列设计。
`,
      },
      ['racerA', 'racerB', 'racerC'],
    );
    const rebuttals = items.filter((i) => i.kind === 'rebuttal');
    // 3 选手公平轮询：A、B、C 都必须有条目入围（旧实现会饿死 C）
    expect(rebuttals.some((r) => r.actor === 'racerA')).toBe(true);
    expect(rebuttals.some((r) => r.actor === 'racerB')).toBe(true);
    expect(rebuttals.some((r) => r.actor === 'racerC')).toBe(true);
    // B 的英文反驳含冠词 "a"，但在 ### Racer C 下必须归属 target='racerC'（绝不误判为 A）
    const bCrit = rebuttals.find((r) => r.actor === 'racerB');
    expect(bCrit?.target).toBe('racerC');
    // C 的反驳在 ### 选手 A 下归属 target='racerA'
    const cCrit = rebuttals.find((r) => r.actor === 'racerC');
    expect(cCrit?.target).toBe('racerA');
  });

  it('redacts backticked, pipe-, angle-, curly-quote-, fullwidth-colon paths, non-HTTP creds, query secrets, and Windows user roots', () => {
    const raw = [
      'Check `/home/alice/repo/src/a.ts`',
      'Check ~/private-repo/secret.env and ~/alice',
      '见（/home/alice/secret/f.ts）和，/home/bob/g.ts',
      '见（\\\\corp-fs\\share\\secret\\cfg2.yml）',
      '路径为 C:\\Users\\Alice。以及（C:\\Users\\Bob）',
      '(/home/foo) and [/home/bar]',
      '`DB_PASSWORD=supersecretpwd` |API_KEY=1234567890| 密钥：AUTH_TOKEN=xyz987654321',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA',
      '|/home/alice/repo/b.ts|',
      '</home/alice/repo/c.ts>',
      '“/home/alice/repo/d.ts”',
      '路径：/home/alice/repo/e.ts',
      'postgres://admin:p@ss@db.internal/app',
      'https://example.com:443?user=a@b.com',
      'https://svc.local/hook?api_key=abc123456&token=xyz987654',
      'C:\\Users\\Alice',
      'file:///Users/alice/',
      'file:///C:/Users/alice',
      '\\\\corp-fs\\share\\dir\\cfg.yml',
    ].join('\n');
    const cleanedBlock = sanitizePublicBlock(raw);
    expect(cleanedBlock).not.toContain('/home/alice');
    expect(cleanedBlock).not.toContain('/home/bob');
    expect(cleanedBlock).not.toContain('/home/foo');
    expect(cleanedBlock).not.toContain('/home/bar');
    expect(cleanedBlock).not.toContain('private-repo');
    expect(cleanedBlock).not.toContain('b3BlbnNzaC');
    expect(cleanedBlock).not.toContain('supersecretpwd');
    expect(cleanedBlock).not.toContain('1234567890');
    expect(cleanedBlock).not.toContain('xyz987654321');
    expect(cleanedBlock).not.toContain('p@ss');
    expect(cleanedBlock).not.toContain('abc123456');
    expect(cleanedBlock).not.toContain('xyz987654');
    expect(cleanedBlock).not.toContain('Alice');
    expect(cleanedBlock).not.toContain('Bob');
    expect(cleanedBlock).not.toContain('alice');
    expect(cleanedBlock).not.toContain('corp-fs');
    expect(cleanedBlock).toContain('`a.ts`');
    expect(cleanedBlock).toContain('cfg.yml');
    expect(cleanedBlock).toContain('postgres://[redacted]@db.internal/app');
    expect(cleanedBlock).toContain('https://example.com:443?user=a@b.com');
    expect(cleanedBlock).toContain('([path]) and [[path]]');

    // 单行 sanitizePublicText 同样不得因提前剥 `~` 绕过 `~/` 脱敏
    const cleanedHome = sanitizePublicText('Check ~/private-repo/secret.env and ~/alice');
    expect(cleanedHome).not.toContain('private-repo');
    expect(cleanedHome).not.toContain('/alice');
    expect(cleanedHome).toContain('secret.env');

    const keepBlock = sanitizePublicBlock('Path `/home/alice/app.ts` with token=supersecret123', {
      redactPaths: false,
    });
    expect(keepBlock).toContain('/home/alice/app.ts');
    expect(keepBlock).not.toContain('supersecret123');

    // Round 3 回归：emphasis/strikethrough/shell/fragment、未闭合 PEM（含 RFC 1421 与缩进）、空用户名 URI、Windows ? 边界与 file://\%3A
    const r3 = sanitizePublicBlock(
      [
        '**DB_PASSWORD=supersecretpwd** and ~~api_key=abc123456~~',
        'export FOO=1;DB_PASSWORD=semisecret123',
        'https://example.com/cb#access_token=opaque123456789',
        '**/home/alice/repo/secret.ts** and ~~/home/bob/b.ts~~',
        '~~/home/bob~~ ~~/Users/alice~~ ~~/**/home/foo/c.ts~~',
        'https://example.com/#/app/dashboard',
        '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nMIIEowIBAAKCAQEAsecretline\nAfter prose ok',
        '  -----BEGIN OPENSSH PRIVATE KEY-----\n  b3BlbnNzaC1rZXktdjEAAAA\nSafe next line',
        'redis://:redispass123@db.internal:6379/0',
        'C:\\Users\\Alice? 路径C:\\Users\\Bob **C:\\Users\\Foo**',
        'file:///C:\\Users\\alice file:///c%3A/Users/foo',
      ].join('\n'),
    );
    expect(r3).not.toContain('supersecretpwd');
    expect(r3).not.toContain('abc123456');
    expect(r3).not.toContain('semisecret123');
    expect(r3).not.toContain('opaque123456789');
    expect(r3).not.toContain('/home/alice');
    expect(r3).not.toContain('/home/bob');
    expect(r3).toContain('~~[path]~~');
    expect(r3).toContain('https://example.com/#/app/dashboard');
    expect(r3).not.toMatch(/~bob~~|~alice~~/);
    // 50k 连续字母 / 16k 未闭合 PEM / 20k 未闭合链接 / 10k secret_a 均须严格线性 O(N) 完成
    const t0 = performance.now();
    sanitizePublicBlock(` ${'a'.repeat(50_000)}X`);
    sanitizePublicBlock('-----BEGIN PRIVATE KEY-----\n'.repeat(16_000));
    sanitizePublicBlock(`${'secret_a'.repeat(10_000)}!`);
    sanitizePublicText('[a](b'.repeat(20_000));
    sanitizePublicText('[a]('.repeat(20_000));
    expect(performance.now() - t0).toBeLessThan(500);

    // 常见扩展密钥环境变量（含非首字符 pass=，不误伤 bypass=/compass=）
    const envBlock = sanitizePublicBlock(
      [
        'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        'SECRET_ACCESS_KEY=abc123456789xyz',
        'secret_key_base=hex1234567890abcdef',
        'PRIVATE_KEY=myprivatekey123456',
        'SSH_PRIVATE_KEY=mysshkey123456789',
        'SIGNING_KEY=mysigningkey123456',
        'ENCRYPTION_KEY=myenckey123456789',
        'DB_PASS=mysupersecretpass',
        'prefix pass=inlinemiddlepass',
        'line1\npass=linestartsecretpass',
        'bypass=keepthisvalue',
        'compass=keepthisvalue',
      ].join('\n'),
    );
    expect(envBlock).not.toContain('inlinemiddlepass');
    expect(envBlock).not.toContain('linestartsecretpass');
    expect(envBlock).not.toContain('wJalrXUtnFEMI');
    expect(envBlock).not.toContain('abc123456789xyz');
    expect(envBlock).not.toContain('hex1234567890abcdef');
    expect(envBlock).not.toContain('myprivatekey123456');
    expect(envBlock).not.toContain('mysshkey123456789');
    expect(envBlock).not.toContain('mysigningkey123456');
    expect(envBlock).not.toContain('myenckey123456789');
    expect(envBlock).not.toContain('mysupersecretpass');
    expect(envBlock).toContain('bypass=keepthisvalue');
    expect(envBlock).toContain('compass=keepthisvalue');

    // Round 7 回归：斜杠边界、引号 JSON/YAML 键、链式赋值、camelPass、Stripe 下划线、lone \r/内联 PEM、空格 Windows 路径、file://localhost、非 URL #/home
    const r7 = sanitizePublicBlock(
      [
        'vendor/pass=slashsecret123 https://example.com/api_key=urlsecret456',
        '{"token": "mysecrettoken999", "api_key": "mycustomapikey999", "password": "hello world12345"}',
        "{ 'access_token': 'myaccesstoken999' }",
        'options=pass=mychainedsecret99 dbPass=mycamelpass999 X-Secret-Key: myhyphensecret999',
        'key is sk_live_51HabcDEF1234567890',
        '-----BEGIN PRIVATE KEY-----\rMIIEowIBAAKCAQEAsecretcr',
        '-----BEGIN RSA PRIVATE KEY-----MIIEinlineAAAA-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----',
        'file://localhost/Users/alice/secret.env',
        'C:\\Users\\User Foo\\secret\\cfg.env and C:\\Program Files\\My Secret App\\config.ini',
        'C:\\Users\\Alice and C:\\Users\\Bob\\secret\\pay.ts',
        'dir#/home/alice/secret.env and https://example.com/#/home/user',
        'password="abc123!tailsecret99"',
      ].join('\n'),
    );
    expect(r7).not.toContain('slashsecret123');
    expect(r7).not.toContain('urlsecret456');
    expect(r7).not.toContain('mysecrettoken999');
    expect(r7).not.toContain('mycustomapikey999');
    expect(r7).not.toContain('hello world12345');
    expect(r7).not.toContain('myaccesstoken999');
    expect(r7).not.toContain('mychainedsecret99');
    expect(r7).not.toContain('mycamelpass999');
    expect(r7).not.toContain('myhyphensecret999');
    expect(r7).not.toContain('sk_live_51HabcDEF1234567890');
    expect(r7).not.toContain('MIIEowIBAAKCAQEAsecretcr');
    expect(r7).not.toContain('MIIEinlineAAAA');
    expect(r7).not.toContain('b3BlbnNzaA');
    expect(r7).not.toContain('alice');
    expect(r7).not.toContain('User Foo');
    expect(r7).not.toContain('My Secret App');
    expect(r7).not.toContain('tailsecret99');
    expect(r7).toContain('cfg.env');
    expect(r7).toContain('config.ini');
    expect(r7).toContain('pay.ts');
    expect(r7).toContain('https://example.com/#/home/user');
    expect(r7).toContain('dir#secret.env');
    expect(r7).toContain('{"token": "[redacted]"');

    const tBacktick = performance.now();
    const uniqueTicks = Array.from({ length: 600 }, (_, k) => '`'.repeat(k + 1)).join(' ');
    sanitizePublicBlock(uniqueTicks);
    expect(performance.now() - tBacktick).toBeLessThan(200);

    // Round 8 回归：非引号特殊字符、多行 JSON/YAML 密钥、额外空行 PEM / PGP 私钥块、括号 Windows 路径、spaced UNC/file://、防吞句、lone \r 表格
    const r8 = sanitizePublicBlock(
      [
        'password=!supersecret123 password=abcdef!tailsecret99 token=$supersecrettoken token=[secretvalue123]',
        'password=abc@defgh123 token=abc:defgh123456 password=abc#defgh123 password=abc%20defgh123 password=abc,defgh123',
        '{\n  "password": "line1secret\nline2secret"\n}',
        'api_key: |\n  myyamlsecretkey12345\nnext: ok',
        'secret: >\n  myfoldedsecret12345\nnext: ok',
        '-----BEGIN RSA PRIVATE KEY-----\n\nMIIEafterBlank\nUnrelated prose line.',
        '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGsecretPGP\n-----END PGP PRIVATE KEY BLOCK-----',
        'C:\\Program Files (x86)\\Secret App\\app.exe',
        'C:\\Users\\User Foo (old)\\secret.env',
        '\\\\corp-fs\\My Share\\User Foo\\cfg.env',
        'file://localhost/C:/Users/User Foo/secret.env',
        'User is C:\\Users\\User Foo.',
        'C:\\Users\\User Foo:old\\secret.env',
        'C:\\Users\\Alice fixed the bug in src/foo.ts',
        'C:\\Users\\Alice moved foo\\bar',
        'C:\\Users\\Alice and/or C:\\Users\\Bob',
      ].join('\n'),
    );
    for (const secret of [
      'supersecret123',
      'tailsecret99',
      'supersecrettoken',
      'secretvalue123',
      'abc@defgh123',
      'abc:defgh123456',
      'abc#defgh123',
      'abc%20defgh123',
      'abc,defgh123',
      'line1secret',
      'line2secret',
      'myyamlsecretkey12345',
      'myfoldedsecret12345',
      'MIIEafterBlank',
      'lQOYBGsecretPGP',
      'Secret App',
      'User Foo',
      'My Share',
    ]) {
      expect(r8).not.toContain(secret);
    }
    expect(r8).toContain('next: ok');
    expect(r8).toContain('Unrelated prose line.');
    expect(r8).toContain('app.exe');
    expect(r8).toContain('cfg.env');
    expect(r8).toContain('secret.env');
    expect(r8).toContain('User is [path].');
    expect(r8).toContain('[path] fixed the bug in src/foo.ts');
    expect(r8).toContain('[path] moved foo\\bar');
    expect(r8).toContain('[path] and/or [path]');

    // 单行 20k 重复引号密钥必须保持严格线性 O(N)（缓存行尾）
    const tKv = performance.now();
    sanitizePublicBlock('token="secret123" '.repeat(20_000));
    sanitizePublicBlock('token="xx" '.repeat(20_000));
    expect(performance.now() - tKv).toBeLessThan(400);

    // lone \r 分隔的设计溯源表 / 反驳 / 取舍解析
    expect(
      parseProvenanceTable('# 二、设计溯源\r| 设计点 | 来源 | 说明 |\r| --- | --- | --- |\r| A点 | 选手 A | 说明 |')
        ?.totalPoints,
    ).toBe(1);
    expect(parseTradeoffHighlights('三、取舍说明\r- 舍弃多余冗余设计以保持精简。')).toHaveLength(1);
    expect(
      parseRebuttalHighlights({ rebuttalA: '## 反驳\r- 缺少断开重连恢复边界处理。' }, ['racerA', 'racerB']),
    ).toHaveLength(1);

    // Round 9 回归：sanitizePublicText 尾随装饰符 O(N) 防 ReDoS、YAML 前导空行/缩进数字/行尾注释、多行引号空行与防吞引号句、带定界符空格用户根/Program Files (x86)/混写分隔符
    const tDecor = performance.now();
    sanitizePublicText(`a${'*'.repeat(40_000)}!`);
    sanitizePublicText(`a${'_'.repeat(40_000)}!`);
    sanitizePublicText(`a${'~'.repeat(40_000)}!`);
    expect(performance.now() - tDecor).toBeLessThan(200);

    const r9 = sanitizePublicBlock(
      [
        'api_key: |\n\n  leadblanksecret123\nnext: ok1',
        'api_key: |2-\n  indentsecret123\nnext: ok2',
        'api_key: | # inline comment\n  commentsecret123\nnext: ok3',
        '{\n  "password": "line1secret\n\nline2secret"\n}',
        'token: "\nmline1\n\nmline2"',
        'password="myunclosedsecret123\nSafe line with "quote" here',
        'Check `C:\\Users\\User Foo` and "C:\\Users\\Bar Test" and **C:\\Users\\Dev Node**',
        'C:\\Program Files (x86)\\My App',
        'C:\\Users\\User Foo/secret/file.ts',
        'C:\\Users\\Alice and/or C:\\Users\\Bob',
      ].join('\n'),
    );
    for (const secret of [
      'leadblanksecret123',
      'indentsecret123',
      'commentsecret123',
      'line1secret',
      'line2secret',
      'mline1',
      'mline2',
      'myunclosedsecret123',
      'User Foo',
      'Bar Test',
      'Dev Node',
      'My App',
    ]) {
      expect(r9).not.toContain(secret);
    }
    expect(r9).toContain('next: ok1');
    expect(r9).toContain('next: ok2');
    expect(r9).toContain('next: ok3');
    expect(r9).toContain('Safe line with "quote" here');
    expect(r9).toContain('Check `[path]` and "[path]" and **[path]**');
    expect(r9).toContain('file.ts');
    expect(r9).toContain('[path] and/or [path]');

    // Round 10 回归：多行引号后接 `# comment` / `;`、超 512 字符多行密钥、全角 `）`/`：`/`|` 与单段 `/secret`
    const r10 = sanitizePublicBlock(
      [
        'token: "\nline1r10\nline2r10" # comment',
        'password: "line1semi\nline2semi"; next: ok',
        `password="short\n${'x'.repeat(520)}"`,
        '路径（C:\\Users\\User Foo）结束 C:\\Users\\Bar Test：配置 C:\\Users\\Dev Node|other',
        'C:\\Users\\User Foo/secret',
      ].join('\n'),
    );
    for (const secret of ['line1r10', 'line2r10', 'line1semi', 'line2semi', 'User Foo', 'Bar Test', 'Dev Node', 'x'.repeat(20)]) {
      expect(r10).not.toContain(secret);
    }
    expect(r10).toContain('# comment');
    expect(r10).toContain('; next: ok');
    expect(r10).toContain('路径（[path]）结束 [path]：配置 [path]|other');

    // Round 11 回归：缺失分隔符/多词/小写/CJK/裸 UNC/work 根、单段不吞分隔符、超 1023 字符/空首行未闭合/`()`/`>` 包裹多行密钥
    const r11 = sanitizePublicBlock(
      [
        'C:\\Users\\User Foo！结束',
        'C:\\Users\\User Foo？结束',
        'C:\\Users\\User Foo｜other',
        '“C:\\Users\\User Foo” ‘C:\\Users\\Bar Test’ ＜C:\\Users\\Dev Node＞',
        'dir=C:\\Users\\User Foo=end dir=C:\\Users\\Bar Test&next=1',
        'C:\\Users\\Alice！ a=C:\\Users\\Bob=b c=C:\\Users\\Test&d=1',
        'C:\\Users\\user foo',
        'C:\\Users\\user foo/secret',
        'C:\\Users\\User Foo Bar',
        'C:\\Program Files (x86)\\My Secret App',
        'C:\\Users\\张三 李四）',
        '\\\\corp-fs\\My Share',
        'C:\\work\\My Repo',
        `password="ab\n${'S'.repeat(1020)}"`,
        `password="\n${'T'.repeat(1024)}"`,
        `password="123456\n${'U'.repeat(1030)}"`,
        'password=("parenline1\nparenline2")',
        'fn(password="fnline1\nfnline2")',
        '<tag password="tagline1\ntagline2">',
      ].join('\n'),
    );
    const r11Unclosed = sanitizePublicBlock(
      'password="\nverysecretline2\nverysecretline3\nSafe prose line',
    );
    for (const secret of [
      'User Foo',
      'Bar Test',
      'Dev Node',
      'user foo',
      'User Foo Bar',
      'My Secret App',
      '张三 李四',
      'My Share',
      'My Repo',
      'S'.repeat(20),
      'T'.repeat(20),
      'U'.repeat(20),
      'parenline1',
      'parenline2',
      'fnline1',
      'fnline2',
      'tagline1',
      'tagline2',
    ]) {
      expect(r11).not.toContain(secret);
    }
    expect(r11Unclosed).not.toContain('verysecretline2');
    expect(r11Unclosed).not.toContain('verysecretline3');
    expect(r11Unclosed).toContain('Safe prose line');
    expect(r11).toContain('[path]！结束');
    expect(r11).toContain('[path]？结束');
    expect(r11).toContain('[path]｜other');
    expect(r11).toContain('“[path]” ‘[path]’ ＜[path]＞');
    expect(r11).toContain('dir=[path]=end dir=[path]&next=1');
    expect(r11).toContain('[path]！ a=[path]=b c=[path]&d=1');
    expect(r11).toContain('[path]）');
    expect(r11).toContain('password=("[redacted]")');
    expect(r11).toContain('fn(password="[redacted]")');
    expect(r11).toContain('<tag password="[redacted]">');

    // Round 12 回归：Alice://foo、file:///home/User Foo、尾斜杠/尾空格/冒号/双空格、POSIX 带空格用户目录、16384 精确边界、15 空格引号尾界、未闭合冒号/等号/空行/缩进续行
    const r12 = sanitizePublicBlock(
      [
        'C:\\Users\\Alice://foo C:\\Users\\Alice:// C:\\Users\\Alice Bob://foo',
        'C:\\Users\\Alice：ok C:\\Users\\Alice｜ok',
        'file:///home/User Foo',
        'file:///home/user foo',
        'C:\\Users\\User Foo/',
        'C:\\Users\\user foo ',
        'C:\\Users\\user foo: hi',
        'C:\\Users\\User  Foo',
        '/Users/User Foo',
        '/Users/User Foo/secret.ts',
        '/home/User Foo/secret.ts',
        `password="${'a\n' + 'x '.repeat(8191)}"`,
        `password="ab\n${'S'.repeat(16381)}"`,
        'password="line1\nfoo"               bar\nrealSecret123"',
      ].join('\n'),
    );
    for (const secret of ['Alice', 'Alice Bob', 'User Foo', 'user foo', 'realSecret123', 'x x', 'S'.repeat(20)]) {
      expect(r12).not.toContain(secret);
    }
    expect(r12).toContain('[path]://foo [path]:// [path]://foo');
    expect(r12).toContain('[path]：ok [path]｜ok');
    expect(r12).toContain('[path]: hi');
    expect(r12).toContain('secret.ts');
    expect(sanitizePublicBlock('password="\nuser:SuperSecret12345')).not.toContain('SuperSecret12345');
    expect(sanitizePublicBlock('password="\nabc=defghijkl')).not.toContain('defghijkl');
    expect(sanitizePublicBlock('password="line1\n\nSuperSecretValue')).not.toContain('SuperSecretValue');
    expect(sanitizePublicBlock('password="line1\n  line2 with space')).not.toContain('line2 with space');
    expect(sanitizePublicBlock('password="\n  secret 123')).not.toContain('secret 123');

    // Round 13 回归：标题正则连续空行 O(N) 防 ReDoS、双空格混写斜杠、user foo://foo 与多 POSIX 路径不吞首个文件名
    const tBlank = performance.now();
    parseProvenanceTable(`${'\n'.repeat(16_000)}x`);
    parseProvenanceTable(`## 二、设计溯源\n${'\n'.repeat(16_000)}`);
    parseRebuttalHighlights({ rebuttalA: `## 反驳\n${'\n'.repeat(16_000)}x` }, ['racerA', 'racerB'], {
      fullText: true,
    });
    parseTradeoffHighlights(`## 三、取舍说明\n${'\n'.repeat(16_000)}x`, { fullText: true });
    expect(performance.now() - tBlank).toBeLessThan(200);

    expect(sanitizePublicText('C:\\Users\\User  Foo/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('C:\\Users\\User  Foo/')).toBe('[path]');
    expect(sanitizePublicText('C:\\Users\\user  foo/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('C:\\Users\\user foo://foo')).toBe('[path]://foo');
    expect(sanitizePublicText('See /home/alice/a.ts, /Users/bob/b.ts')).toBe('See a.ts, b.ts');
    expect(sanitizePublicText('See /home/alice/a.ts; /Users/bob/b.ts')).toBe('See a.ts; b.ts');
    expect(sanitizePublicText('See /home/alice/a.ts /Users/bob/b.ts')).toBe('See a.ts b.ts');

    // Round 14 回归：7 处尾部裁剪 O(N) 防平方 ReDoS、3 词双空格/CJK 用户名、三引号密钥
    const tTail = performance.now();
    sanitizePublicBlock(`file:///${'/'.repeat(40_000)}x`);
    sanitizePublicBlock(`/var/a/${'~'.repeat(40_000)}x`);
    sanitizePublicBlock(`/var/a${'/'.repeat(40_000)}x`);
    sanitizePublicBlock(`#/home/user/${'~'.repeat(40_000)}x`);
    sanitizePublicBlock(`#/home/user${'/'.repeat(40_000)}x`);
    parseRebuttalHighlights({ rebuttalA: `## 反驳\n- ${'.'.repeat(40_000)}x` }, ['racerA', 'racerB'], {
      fullText: true,
    });
    parseTradeoffHighlights(`三、取舍说明：${'。'.repeat(40_000)}x`, { fullText: true });
    expect(performance.now() - tTail).toBeLessThan(400);

    expect(sanitizePublicText('C:\\Users\\User  Foo  Bar/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('C:\\Users\\User  Foo  Bar\\secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('file:///C:/Users/User  Foo  Bar/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('/Users/User  Foo  Bar/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('C:\\Users\\user  foo  bar/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('\\\\server\\share name\\User  Foo  Bar\\secret.ts')).toBe('secret.ts');
    expect(sanitizePublicText('C:\\Users\\张三 李四 王五/secret.ts')).toBe('secret.ts');
    expect(sanitizePublicBlock('password="""triplequoted123"""')).not.toContain('triplequoted123');
    expect(sanitizePublicBlock('password="""\ntriplemulti123\n"""')).not.toContain('triplemulti123');
    // Round 15 回归：超 16384 闭合三引号/多行引号（首行含空白）与反斜杠转义三引号
    expect(
      sanitizePublicBlock(`password="""\n${'secretword1 secretword2\n'.repeat(750)}"""`),
    ).toBe('password="""[redacted]"""');
    expect(
      sanitizePublicBlock(`password="\n${'a b\n'.repeat(4100)}secret_at_end_12345\n"`),
    ).toBe('password="[redacted]"');
    expect(sanitizePublicBlock('password="""foo\\"""barsecret123"""')).toBe('password="""[redacted]"""');
    expect(sanitizePublicBlock("password='''foo\\'''barsecret123'''")).toBe("password='''[redacted]'''");
    expect(r3).not.toContain('Proc-Type');
    expect(r3).not.toContain('MIIEowIBAAKCAQEAsecretline');
    expect(r3).not.toContain('b3BlbnNzaC');
    expect(r3).toContain('After prose ok');
    expect(r3).toContain('Safe next line');
    expect(r3).not.toContain('redispass123');
    expect(r3).toContain('redis://[redacted]@db.internal:6379/0');
    expect(r3).not.toContain('Alice');
    expect(r3).not.toContain('Bob');
    expect(r3).not.toContain('Foo');
    expect(r3).not.toContain('alice');
    expect(r3).not.toContain('foo');

    // 严禁误判技术短语与英文冠词
    expect(classifyProvenanceSource('方案 API')).toBeNull();
    expect(classifyProvenanceSource('Plan a fix')).toBeNull();
    expect(classifyProvenanceSource('Racer Auth')).toBeNull();
    expect(classifyProvenanceSource('方案 BFF')).toBeNull();
    expect(classifyProvenanceSource('方案 CLI')).toBeNull();
  });

  it('preserves untruncated lines when fullText is enabled and redacts secrets in multiline sanitizePublicBlock', () => {
    const longLine = `说明文本 ${'甲'.repeat(140)} 结尾锚点`;
    const items = parseRebuttalHighlights(
      { rebuttalA: `## ⚔ 反驳\n- ${longLine}` },
      ['racerA', 'racerB'],
      { fullText: true },
    );
    expect(items[0]!.text).toContain('结尾锚点');

    const block = sanitizePublicBlock(
      '# Title\n\n- Check /home/alice/repo/src/a.ts\n- Never leak OPENAI_API_KEY=sk-secret9999999',
    );
    expect(block).toContain('# Title');
    expect(block).toContain('\n- Check a.ts');
    expect(block).not.toContain('/home/alice');
    expect(block).not.toContain('sk-secret9999999');
  });
});
