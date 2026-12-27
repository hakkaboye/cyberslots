/**
 * customAcpBadgeHelpers — `EngineBadge` 消费的自定义 ACP 展示名、图标与切换目标派生辅助。
 */

import type { ReactElement, ReactNode } from 'react';
import {
  customAcpDisplayIcon,
  customAcpDisplayLabel,
  type AdminCustomAcpProfile,
  type AdminCustomAcpStoreSnapshot,
  type CustomAcpProfileIcon,
} from '@shared/customAcp';
import { ACP_MANIFEST, isCustomAcpEngine } from '@shared/engines';
import { ENGINE_LABELS, type EngineId, type SessionMeta } from '@shared/types';
import { selectEnabledCustomAcpProfiles } from '../../store/customAcpStore';
import { EngineIcon, PseudoWorkspaceBadge } from '../EngineIcon';

export interface EngineBadgeCustomAcpView {
  readonly label: string;
  readonly customIcon: CustomAcpProfileIcon | undefined;
  readonly targets: readonly AdminCustomAcpProfile[];
  readonly anchorEngine: EngineId | undefined;
}

export function resolveEngineBadgeCustomAcpView(
  meta: SessionMeta,
  others: readonly EngineId[],
  snapshot: AdminCustomAcpStoreSnapshot,
): EngineBadgeCustomAcpView {
  const customAcp = isCustomAcpEngine(meta.engine);
  const label = customAcp
    ? customAcpDisplayLabel(meta.engine, meta.customAcpEngineId, snapshot.profiles, meta.customAcpEngineLabel)
    : ENGINE_LABELS[meta.engine];
  const customIcon = customAcp
    ? customAcpDisplayIcon(
        meta.engine,
        meta.customAcpEngineId,
        snapshot.profiles,
        meta.customAcpEngineIcon,
        meta.customAcpEngineLabel,
      )
    : undefined;
  const enabled = selectEnabledCustomAcpProfiles(snapshot);
  const targets = meta.worktree
    ? []
    : enabled.filter((p) => !(customAcp && meta.customAcpEngineId === p.id));
  const rawAnchor = snapshot.groupAnchor.afterBuiltin;
  const anchorEngine = rawAnchor && others.includes(rawAnchor) ? rawAnchor : undefined;
  return { label, customIcon, targets, anchorEngine };
}

export function renderCustomAcpSwitchItems(params: {
  targets: readonly AdminCustomAcpProfile[];
  multiRoot: boolean;
  onSelect: (engine: EngineId, profileId: string) => void;
  renderItem: (key: string, onClick: () => void, content: ReactNode) => ReactNode;
}): ReactNode {
  const { targets, multiRoot, onSelect, renderItem } = params;
  if (targets.length === 0) return null;
  return (
    <>
      {targets.map((profile) =>
        renderItem(
          `acp:${profile.id}`,
          () => onSelect(ACP_MANIFEST.id, profile.id),
          <span className="flex items-center gap-2">
            <EngineIcon engine={ACP_MANIFEST.id} customIcon={profile.icon} size={13} />
            <span className="max-w-[160px] truncate">{profile.label}</span>
            {multiRoot && <PseudoWorkspaceBadge engine={ACP_MANIFEST.id} />}
          </span>,
        ),
      )}
    </>
  );
}

export function renderEngineSwitchDropdownList(params: {
  others: readonly EngineId[];
  acpView: EngineBadgeCustomAcpView;
  availability: Readonly<Record<string, boolean>> | null;
  dshPresets: ReadonlyArray<{ id: string; label?: string }>;
  formatDshPreset: (preset: { id: string; label?: string }) => string;
  multiRoot: boolean;
  notDetectedTip: string;
  presetLockedTip: string;
  onPickBuiltin: (engine: EngineId, agentPreset?: string) => void;
  onPickCustomAcp: (engine: EngineId, profileId: string) => void;
  renderItem: (key: string, onClick: () => void, content: ReactNode) => ReactNode;
  renderTip: (content: string | undefined, disabled: boolean, child: ReactElement) => ReactNode;
}): ReactNode {
  const {
    others,
    acpView,
    availability,
    dshPresets,
    formatDshPreset,
    multiRoot,
    notDetectedTip,
    presetLockedTip,
    onPickBuiltin,
    onPickCustomAcp,
    renderItem,
    renderTip,
  } = params;
  const customAcpNodes = renderCustomAcpSwitchItems({
    targets: acpView.targets,
    multiRoot,
    onSelect: onPickCustomAcp,
    renderItem,
  });
  return (
    <>
      {others.map((other) => {
        const unavailable = availability ? !availability[other] : false;
        const presets = other === 'dsh' ? dshPresets : [];
        if (other === 'dsh' && presets.length) {
          return (
            <div key={other}>
              <div className="px-3 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
                {ENGINE_LABELS.dsh}
              </div>
              {presets.map((p) =>
                renderItem(
                  `dsh:${p.id}`,
                  () => {
                    if (!unavailable) onPickBuiltin('dsh', p.id);
                  },
                  renderTip(
                    unavailable ? notDetectedTip : presetLockedTip,
                    !unavailable,
                    <span
                      className={`flex items-center gap-2 pl-4 ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : ''}`}
                    >
                      <EngineIcon engine="dsh" size={13} />
                      {formatDshPreset(p)}
                    </span>,
                  ),
                ),
              )}
              {other === acpView.anchorEngine && customAcpNodes}
            </div>
          );
        }
        return (
          <div key={other}>
            {renderItem(
              other,
              () => {
                if (!unavailable) onPickBuiltin(other);
              },
              renderTip(
                unavailable ? notDetectedTip : undefined,
                !unavailable,
                <span
                  className={`flex items-center gap-2 ${unavailable ? 'cursor-not-allowed text-ink-faint opacity-40' : ''}`}
                >
                  <EngineIcon engine={other} size={13} />
                  {ENGINE_LABELS[other]}
                  {multiRoot && <PseudoWorkspaceBadge engine={other} />}
                </span>,
              ),
            )}
            {other === acpView.anchorEngine && customAcpNodes}
          </div>
        );
      })}
      {!acpView.anchorEngine && customAcpNodes}
    </>
  );
}
