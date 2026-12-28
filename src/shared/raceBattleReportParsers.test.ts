import { describe, expect, it } from 'vitest';

import {
  classifyProvenanceSource,
  distributePercentages,
  parseProvenanceTable,
  parseRebuttalHighlights,
  parseTradeoffHighlights,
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
});
