import { describe, expect, it } from 'vitest';

import { defaultColorTokenForProfileId, defaultCustomAcpIconForProfile, normalizeCustomAcpIcon } from './customAcp';
import { CUSTOM_ACP_CATALOG_PRESETS } from './customAcpCatalog';
import { CUSTOM_ACP_PRESET_GLYPHS, getCustomAcpPresetGlyph, hasCustomAcpPresetGlyph } from './customAcpGlyphs';

describe('@shared/customAcpGlyphs 内置品牌图标表', () => {
  it('全部键均对应第一梯队 popular 预设，viewBox/scale/shapes 结构合法', () => {
    const popularIds = new Set(
      CUSTOM_ACP_CATALOG_PRESETS.filter((preset) => preset.tier === 'popular').map((preset) => preset.id),
    );
    const glyphKeys = Object.keys(CUSTOM_ACP_PRESET_GLYPHS);
    expect(glyphKeys.length).toBeGreaterThanOrEqual(19);
    for (const key of glyphKeys) {
      expect(popularIds.has(key), `未知或非 popular 预设键: ${key}`).toBe(true);
      const glyph = getCustomAcpPresetGlyph(key);
      expect(glyph).toBeDefined();
      const parts = glyph!.viewBox.trim().split(/\s+/).map(Number);
      expect(parts).toHaveLength(4);
      expect(parts.every((n) => Number.isFinite(n))).toBe(true);
      expect(parts[2]).toBeGreaterThan(0);
      expect(parts[3]).toBeGreaterThan(0);
      expect(Number.isFinite(glyph!.scale) && glyph!.scale > 0).toBe(true);
      expect(glyph!.shapes.length).toBeGreaterThan(0);
      for (const shape of glyph!.shapes) {
        if (shape.kind === 'path') {
          expect(shape.d.length).toBeGreaterThan(10);
        } else if (shape.kind === 'rect') {
          expect(shape.width).toBeGreaterThan(0);
          expect(shape.height).toBeGreaterThan(0);
        } else {
          expect(shape.r).toBeGreaterThan(0);
        }
      }
    }
  });

  it('防原型污染查表安全', () => {
    expect(hasCustomAcpPresetGlyph('__proto__')).toBe(false);
    expect(hasCustomAcpPresetGlyph('constructor')).toBe(false);
    expect(getCustomAcpPresetGlyph('toString')).toBeUndefined();
    expect(getCustomAcpPresetGlyph('')).toBeUndefined();
    expect(getCustomAcpPresetGlyph(undefined)).toBeUndefined();
  });

  it('defaultCustomAcpIconForProfile 与 normalizeCustomAcpIcon 保持降级兼容与显式覆盖', () => {
    expect(hasCustomAcpPresetGlyph('muse')).toBe(true);
    expect(hasCustomAcpPresetGlyph('mimo')).toBe(false);
    expect(defaultCustomAcpIconForProfile('muse', 'Muse Code', 'blue')).toEqual({
      kind: 'preset',
      presetId: 'muse',
      text: 'MC',
      colorToken: 'blue',
    });
    expect(defaultCustomAcpIconForProfile('codebuddy', 'CodeBuddy Code', 'blue')).toEqual({
      kind: 'preset',
      presetId: 'codebuddy',
      text: 'CC',
      colorToken: 'blue',
    });
    expect(defaultCustomAcpIconForProfile('my-custom-cli', 'My CLI', 'emerald')).toEqual({
      kind: 'monogram',
      text: 'MC',
      colorToken: 'emerald',
    });
    // 缺省 icon 命中预设自动取内置品牌图标
    expect(normalizeCustomAcpIcon(undefined, 'grok', 'Grok Build')).toEqual({
      kind: 'preset',
      presetId: 'grok',
      text: 'GB',
      colorToken: defaultColorTokenForProfileId('grok'),
    });
    // 显式 monogram / fallback 不被覆盖
    expect(normalizeCustomAcpIcon({ kind: 'monogram', text: 'XX', colorToken: 'rose' }, 'codebuddy', 'CodeBuddy')).toEqual({
      kind: 'monogram',
      text: 'XX',
      colorToken: 'rose',
    });
    expect(normalizeCustomAcpIcon({ kind: 'fallback', colorToken: 'blue' }, 'codebuddy', 'CodeBuddy')).toEqual({
      kind: 'fallback',
      colorToken: 'blue',
    });
    // 未知 presetId 回落 monogram
    expect(normalizeCustomAcpIcon({ kind: 'preset', presetId: 'nonexistent', text: 'NC', colorToken: 'amber' }, 'nonexistent', 'No')).toEqual({
      kind: 'monogram',
      text: 'NC',
      colorToken: 'amber',
    });
  });
});
