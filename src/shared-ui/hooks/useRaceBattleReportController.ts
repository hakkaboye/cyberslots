/**
 * useRaceBattleReportController — 赛马结果战报跨端纯状态控制器（零 DOM / store / i18n 依赖，R7-P 纯净）。
 *
 * 供桌面 `RaceBattleReportModal` 与未来移动端战报抽屉复用同一套交互状态机：
 *  - 支持 `enabled` 门控（弹窗关闭时不跑正则解析与 Markdown 组装，避免流式热路径浪费 CPU）；
 *  - `reportLang` / `currency` 在用户未手动覆写前自动跟随设置异步水合/更新；
 *  - 切换 `race.id` 时自动重置单场自定义标题与隐藏看点集合，保留用户的外观与隐私偏好。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  buildRaceBattleReportModel,
  type BattleReportCurrency,
  type BattleReportLang,
  type BattleReportPrivacy,
  type BattleReportThemeId,
  type RaceBattleReportModel,
} from '@shared/raceBattleReport';
import { buildRaceBattleReportMarkdown } from '@shared/raceBattleReportMarkdown';
import type { RaceViewBodies, RaceViewModel } from '@shared/raceViewModel';

export type BattleReportExportFormat = 'card' | 'poster' | 'markdown';

export interface UseRaceBattleReportControllerOptions {
  race: RaceViewModel<string>;
  defaultLang: BattleReportLang;
  defaultCurrency: BattleReportCurrency;
  cnyRate: number;
  /** 仅在弹窗打开时计算模型与 Markdown（缺省 true）；关闭时跳过解析避免热路径开销。 */
  enabled?: boolean;
  /** 可选正文覆盖（移动端按需拉取产物后透传；桌面端默认直读 `race.bodies`）。 */
  bodies?: RaceViewBodies;
  /** 可选初始主题（默认 `'editorial-light'`，浅色传播最耐看）。 */
  initialTheme?: BattleReportThemeId;
}

export interface RaceBattleReportController {
  format: BattleReportExportFormat;
  setFormat: (format: BattleReportExportFormat) => void;
  theme: BattleReportThemeId;
  setTheme: (theme: BattleReportThemeId) => void;
  reportLang: BattleReportLang;
  setReportLang: (lang: BattleReportLang) => void;
  currency: BattleReportCurrency;
  setCurrency: (currency: BattleReportCurrency) => void;
  privacy: BattleReportPrivacy;
  setPrivacyFlag: <K extends keyof BattleReportPrivacy>(key: K, value: BattleReportPrivacy[K]) => void;
  showQr: boolean;
  setShowQr: (show: boolean) => void;
  titleInput: string;
  setTitleInput: (value: string) => void;
  resetTitle: () => void;
  isTitleCustomized: boolean;
  toggleHighlight: (id: string) => void;
  resetHighlights: () => void;
  hasHiddenHighlights: boolean;
  model: RaceBattleReportModel | null;
  markdown: string;
}

export function useRaceBattleReportController({
  race,
  defaultLang,
  defaultCurrency,
  cnyRate,
  enabled = true,
  bodies,
  initialTheme = 'editorial-light',
}: UseRaceBattleReportControllerOptions): RaceBattleReportController {
  const [format, setFormat] = useState<BattleReportExportFormat>('card');
  const [theme, setTheme] = useState<BattleReportThemeId>(initialTheme);
  const [langOverride, setLangOverride] = useState<BattleReportLang | null>(null);
  const [currencyOverride, setCurrencyOverride] = useState<BattleReportCurrency | null>(null);
  const [privacy, setPrivacy] = useState<BattleReportPrivacy>({
    redactPaths: true,
    hideAuditDetails: false,
    hideCost: false,
  });
  const [showQr, setShowQr] = useState(false);
  const [customTitle, setCustomTitle] = useState<string | null>(null);
  const [hiddenHighlightIds, setHiddenHighlightIds] = useState<string[]>([]);

  const reportLang = langOverride ?? defaultLang;
  const currency = currencyOverride ?? defaultCurrency;

  const setReportLang = useCallback((lang: BattleReportLang) => {
    setLangOverride(lang);
  }, []);

  const setCurrency = useCallback((next: BattleReportCurrency) => {
    setCurrencyOverride(next);
  }, []);

  const prevRaceIdRef = useRef(race.id);
  useEffect(() => {
    if (prevRaceIdRef.current !== race.id) {
      prevRaceIdRef.current = race.id;
      setCustomTitle(null);
      setHiddenHighlightIds([]);
    }
  }, [race.id]);

  const setPrivacyFlag = useCallback(
    <K extends keyof BattleReportPrivacy>(key: K, value: BattleReportPrivacy[K]) => {
      setPrivacy((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    },
    [],
  );

  const toggleHighlight = useCallback((id: string) => {
    setHiddenHighlightIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const resetHighlights = useCallback(() => {
    setHiddenHighlightIds([]);
  }, []);

  const model = useMemo(() => {
    if (!enabled) return null;
    return buildRaceBattleReportModel(race, {
      lang: reportLang,
      currency,
      cnyRate,
      privacy,
      bodies,
      overrides: {
        title: customTitle ?? undefined,
        hiddenHighlightIds,
      },
    });
  }, [enabled, race, reportLang, currency, cnyRate, privacy, bodies, customTitle, hiddenHighlightIds]);

  const markdown = useMemo(() => {
    if (!enabled || !model) return '';
    return buildRaceBattleReportMarkdown(model);
  }, [enabled, model]);

  const setTitleInput = useCallback((value: string) => {
    setCustomTitle(value);
  }, []);

  const resetTitle = useCallback(() => {
    setCustomTitle(null);
  }, []);

  const defaultTitle = model?.defaultTitle ?? '';
  const titleInput = customTitle !== null ? customTitle : defaultTitle;
  const isTitleCustomized = customTitle !== null && customTitle.trim() !== defaultTitle;

  return {
    format,
    setFormat,
    theme,
    setTheme,
    reportLang,
    setReportLang,
    currency,
    setCurrency,
    privacy,
    setPrivacyFlag,
    showQr,
    setShowQr,
    titleInput,
    setTitleInput,
    resetTitle,
    isTitleCustomized,
    toggleHighlight,
    resetHighlights,
    hasHiddenHighlights: hiddenHighlightIds.length > 0,
    model,
    markdown,
  };
}
