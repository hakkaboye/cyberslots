import { describe, expect, it } from 'vitest';

import {
  escapeXmlSafe,
  estimateSvgTextWidth,
  fitSvgLine,
  stripXmlUnsafeChars,
  wrapSvgText,
} from './svgTextLayout';

describe('svgTextLayout', () => {
  it('estimates CJK wider than ASCII and scales with font size/weight', () => {
    const cjk = estimateSvgTextWidth('赛马战报', 14, 400);
    const ascii = estimateSvgTextWidth('race', 14, 400);
    expect(cjk).toBeGreaterThan(ascii);
    expect(estimateSvgTextWidth('赛马', 14, 700)).toBeGreaterThan(estimateSvgTextWidth('赛马', 14, 400));
    expect(estimateSvgTextWidth('', 14)).toBe(0);
    expect(estimateSvgTextWidth('abc', 0)).toBe(0);
  });

  it('strips ANSI escapes, XML 1.0 control chars, and lone surrogates while keeping valid emoji', () => {
    const dirty = '\u001b[31mError\u001b[0m \u0000\u0007 <tag> \ud83d ok 🏇 \udc00';
    const stripped = stripXmlUnsafeChars(dirty);
    expect(stripped).not.toContain('\u001b');
    expect(stripped).not.toContain('\u0000');
    expect(stripped).toContain('Error');
    expect(stripped).toContain('🏇');
    const xml = escapeXmlSafe(dirty);
    expect(xml).toContain('&lt;tag&gt;');
    expect(() => encodeURIComponent(xml)).not.toThrow();
  });

  it('fits single lines safely without splitting UTF-16 surrogate pairs', () => {
    const emojiStr = '🏇🔥🚀✨🎯🏆🎉💡';
    const fitted = fitSvgLine(emojiStr, 48, 14);
    expect(fitted.endsWith('…')).toBe(true);
    for (let i = 0; i < fitted.length; i++) {
      const code = fitted.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = fitted.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
    expect(fitSvgLine('hello', 0, 14)).toBe('');
  });

  it('wraps mixed CJK and English words within maxLines and supports custom measure', () => {
    const text = 'Refactor multi-agent race orchestration and cross-client view projection safely';
    const res = wrapSvgText(text, 220, 13, { maxLines: 2 });
    expect(res.lines.length).toBe(2);
    expect(res.truncated).toBe(true);
    expect(res.lines[1]!.endsWith('…')).toBe(true);

    const fixedMeasure = (s: string) => s.length * 10;
    const exact = wrapSvgText('alpha beta gamma', 100, 12, { maxLines: 3, measure: fixedMeasure });
    expect(exact.truncated).toBe(false);
    expect(exact.lines).toEqual(['alpha beta', 'gamma']);

    expect(wrapSvgText('one line', 0, 12, { maxLines: 1 })).toEqual({ lines: [], truncated: false });
  });

  it('splits oversized unspaced tokens cleanly without infinite loop', () => {
    const longToken = 'VeryLongIdentifierWithoutAnySpacesAtAllInTheMiddleOfASentence';
    const res = wrapSvgText(longToken, 120, 12, { maxLines: 3 });
    expect(res.lines.length).toBeLessThanOrEqual(3);
    expect(res.lines.every((l) => l.length > 0)).toBe(true);
  });

  it('breaks hyphenated model identifiers at hyphen boundaries instead of mid-word', () => {
    const model = 'gemini-2.5-pro-very-long-preview-model';
    const res = wrapSvgText(model, 232, 19.5, { maxLines: 2, fontWeight: 600 });
    expect(res.truncated).toBe(false);
    expect(res.lines.length).toBe(2);
    expect(res.lines[0]!.endsWith('-')).toBe(true);
    expect(res.lines.join('')).toBe(model);
  });
});
