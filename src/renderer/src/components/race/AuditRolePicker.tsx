/**
 * AuditRolePicker — 桌面端审计角色预设的 11px 无边框幽灵选择器（用于 RaceRoleRows 第二行）。
 *
 * 复用 `Select` 原语：自动获得 portal、焦点环、Esc 不误关外层弹窗、禁用项跳过等契约。
 * 禁重场景（设置页）可将已选于其他槽位的预设设为 disabled。
 */

import type { ResolvedAuditRolePreset } from '@shared/raceAuditRoles';
import { useT } from '../../i18n';
import { Select } from '../Select';

export interface AuditRolePickerProps {
  value: string;
  presets: readonly ResolvedAuditRolePreset[];
  disabledPresetIds?: readonly string[];
  disabled?: boolean;
  onChange: (presetId: string) => void;
  ariaLabel?: string;
}

export default function AuditRolePicker({
  value,
  presets,
  disabledPresetIds,
  disabled = false,
  onChange,
  ariaLabel,
}: AuditRolePickerProps): JSX.Element {
  const t = useT();
  const disabledSet = disabledPresetIds?.length ? new Set(disabledPresetIds) : null;

  return (
    <Select
      value={value}
      disabled={disabled}
      aria-label={ariaLabel ?? t('raceAuditRolePickerTitle')}
      onChange={onChange}
      className="max-w-full rounded px-0.5 py-0.5 text-[11px] leading-tight text-ink-faint outline-none transition hover:bg-bg-hover/70 hover:text-ink focus:text-ink disabled:opacity-50"
    >
      {presets.map((preset) => {
        const isDupDisabled = Boolean(disabledSet?.has(preset.id) && preset.id !== value);
        return (
          <option key={preset.id} value={preset.id} disabled={isDupDisabled}>
            {preset.name}
          </option>
        );
      })}
    </Select>
  );
}
