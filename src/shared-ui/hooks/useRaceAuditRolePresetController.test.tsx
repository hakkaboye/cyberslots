// @vitest-environment jsdom
/**
 * useRaceAuditRolePresetController 单元测试：
 *  - 内置预设编辑文案后「恢复默认」仅清除文案覆写，完整保留模型绑定；
 *  - 自定义预设上限 20 条，新建保存与原子删除（deleteAuditRolePresetIds）。
 */
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import {
  toPersistedAuditRolePreset,
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from './useRaceAuditRolePresetController';

describe('useRaceAuditRolePresetController', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  function mount(rawPresets: readonly RaceAuditRolePreset[] | undefined, onCommit: (patch: AuditRolePresetCommitPatch) => void) {
    let latest!: ReturnType<typeof useRaceAuditRolePresetController>;
    function Harness() {
      latest = useRaceAuditRolePresetController({
        rawPresets,
        lang: 'zh',
        onCommit,
        idFactory: () => 'custom:new-1',
      });
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    flushSync(() => root.render(<Harness />));
    return () => latest;
  }

  it('resetCopy clears built-in copy overrides while preserving model binding', () => {
    const onCommit = vi.fn();
    const raw: RaceAuditRolePreset[] = [
      {
        id: 'builtin:general',
        builtin: true,
        name: '我的综合审计',
        focusPrompt: '自定义检查项',
        defaultEngine: 'claude',
        defaultModelId: 'sonnet',
        defaultEffort: 'high',
      },
    ];
    const get = mount(raw, onCommit);
    expect(get().selectedPreset?.hasCopyOverride).toBe(true);

    act(() => {
      get().resetCopy('builtin:general');
    });

    expect(onCommit).toHaveBeenCalledWith({
      auditRolePresets: [
        {
          id: 'builtin:general',
          builtin: true,
          defaultEngine: 'claude',
          defaultModelId: 'sonnet',
          defaultEffort: 'high',
        },
      ],
    });
  });

  it('toPersistedAuditRolePreset omits copy fields identical to built-in defaults', () => {
    const persisted = toPersistedAuditRolePreset(
      {
        id: 'builtin:general',
        isNew: false,
        builtin: true,
        name: '综合审计',
        description: '对照最终方案检查功能完整度、正确性与交付质量。',
        focusPrompt: '请以全面均衡的视角逐项核对实现与最终方案：确认核心需求已落地、逻辑正确、无明显回归或遗漏的测试/验证问题。',
        defaultEngine: 'codex',
        defaultModelId: 'gpt-5',
        defaultEffort: '',
      },
      'zh',
    );
    expect(persisted).toEqual({
      id: 'builtin:general',
      builtin: true,
      defaultEngine: 'codex',
      defaultModelId: 'gpt-5',
    });
  });

  it('enforces custom preset limit and emits deleteAuditRolePresetIds on deleteCustom', () => {
    const onCommit = vi.fn();
    const fullCustoms: RaceAuditRolePreset[] = Array.from(
      { length: MAX_CUSTOM_AUDIT_ROLE_PRESETS },
      (_, i) => ({ id: `custom:c${i}`, name: `C${i}`, focusPrompt: `P${i}` }),
    );
    const get = mount(fullCustoms, onCommit);
    expect(get().canCreate).toBe(false);
    expect(get().startCreate()).toBe(false);

    act(() => {
      get().deleteCustom('custom:c0');
    });
    expect(onCommit).toHaveBeenCalledWith({ deleteAuditRolePresetIds: ['custom:c0'] });
  });
});
