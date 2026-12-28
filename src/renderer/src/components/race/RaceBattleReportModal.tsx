/**
 * RaceBattleReportModal — 赛马结果战报预览与导出模态窗（桌面端）。
 *
 * 架构分层：
 *  - 纯数据/解析/脱敏：`@shared/raceBattleReport*`
 *  - 纯状态机：`@shared-ui/hooks/useRaceBattleReportController`（弹窗关闭时门控零开销，未来手机端同源复用）
 *  - 纯矢量渲染：`@shared/raceBattleReportSvg`（预览与 2× PNG 导出 100% 同源，所见即所得）
 *  - 异步安全：同步 `busyRef` 防连点 + `exportTokenRef` 代际守卫，关窗/切赛马/切形态后过期任务静默丢弃；
 *  - 弹窗遵守 DialogFrame / DialogHeader / DialogFooter（契约 491）与 UI 公理 D1–D3 / A4–A7。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  QrCode,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';

import {
  CYBERSLOTS_REPO_URL,
  type BattleReportCurrency,
  type BattleReportLang,
  type BattleReportThemeId,
} from '@shared/raceBattleReport';
import { renderRaceBattleReportSvg } from '@shared/raceBattleReportSvg';
import {
  BATTLE_REPORT_THEMES,
  BATTLE_REPORT_THEME_IDS,
  type BattleQrMatrix,
} from '@shared/raceBattleReportTheme';
import type { SvgTextMeasureFn } from '@shared/svgTextLayout';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  useRaceBattleReportController,
  type BattleReportExportFormat,
} from '@shared-ui/hooks/useRaceBattleReportController';
import { useT, type MsgKey } from '../../i18n';
import { useI18nLang } from '../../i18nLang';
import { useCopyFeedback } from '../../hooks/useCopyFeedback';
import { copyImageBlob } from '../../lib/clipboard';
import {
  buildExportFilename,
  createCanvasTextMeasurer,
  downloadBlob,
  svgToPngBlob,
} from '../../lib/svgExport';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { BrandSpinner } from '../brand';
import DialogFrame, { DialogFooter, DialogHeader } from '../DialogFrame';
import { SlideTabs } from '../SlideTabs';
import { Tip } from '../Tip';

const THEME_LABEL_KEYS: Record<BattleReportThemeId, MsgKey> = {
  'editorial-light': 'raceBattleThemeEditorial',
  'pure-studio': 'raceBattleThemeStudio',
  'onyx-gold': 'raceBattleThemeOnyx',
};

function createRepoQrMatrix(): BattleQrMatrix | undefined {
  try {
    const qr = QRCode.create(CYBERSLOTS_REPO_URL, { errorCorrectionLevel: 'M' });
    return { size: qr.modules.size, data: qr.modules.data };
  } catch {
    return undefined;
  }
}

function TogglePill({
  checked,
  label,
  hint,
  onChange,
  testId,
}: {
  checked: boolean;
  label: string;
  hint?: string;
  onChange: (next: boolean) => void;
  testId?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-bg-hover/70"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[10.5px] leading-snug text-ink-faint">{hint}</div>}
      </div>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-bg-active'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-150 ${
            checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
          }`}
        />
      </span>
    </button>
  );
}

export default function RaceBattleReportModal({
  open,
  onClose,
  race,
}: {
  open: boolean;
  onClose: () => void;
  race: RaceViewModel<string>;
}): JSX.Element {
  const t = useT();
  const appLang = useI18nLang();
  const currencySetting = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);

  const ctrl = useRaceBattleReportController({
    race,
    defaultLang: appLang === 'en' ? 'en' : 'zh',
    defaultCurrency: currencySetting === 'cny' ? 'cny' : 'usd',
    cnyRate,
    enabled: open,
  });

  const { isCopied, copy: copyMarkdownText, markCopied } = useCopyFeedback(1800);
  const [busyAction, setBusyAction] = useState<'copy' | 'save' | null>(null);
  const busyRef = useRef(false);
  const exportTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportTokenRef.current += 1;
      busyRef.current = false;
    };
  }, []);

  // 关闭弹窗、切换赛马或切换导出格式时递增代际号，使在途异步导出静默失效
  useEffect(() => {
    exportTokenRef.current += 1;
    busyRef.current = false;
    setBusyAction(null);
  }, [open, race.id, ctrl.format]);

  // 惰性初始化离屏 Canvas 字体测宽器（未打开过弹窗零分配）
  const measurerRef = useRef<SvgTextMeasureFn | undefined | null>(null);
  const textMeasurer = useMemo(() => {
    if (!open) return undefined;
    if (measurerRef.current === null) {
      measurerRef.current = createCanvasTextMeasurer();
    }
    return measurerRef.current ?? undefined;
  }, [open]);

  const qrMatrix = useMemo(
    () => (open && ctrl.showQr ? createRepoQrMatrix() : undefined),
    [open, ctrl.showQr],
  );

  const isMarkdown = ctrl.format === 'markdown';
  const copyFeedbackKey = isMarkdown ? 'markdown' : 'image';

  const renderedSvg = useMemo(() => {
    if (!open || isMarkdown || !ctrl.model) return null;
    return renderRaceBattleReportSvg(ctrl.model, {
      theme: ctrl.theme,
      layout: ctrl.format === 'poster' ? 'poster' : 'card',
      measure: textMeasurer,
      qrMatrix,
    });
  }, [open, isMarkdown, ctrl.model, ctrl.theme, ctrl.format, textMeasurer, qrMatrix]);

  const svgPreviewSrc = useMemo(() => {
    if (!renderedSvg) return null;
    try {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderedSvg.svg)}`;
    } catch {
      return null;
    }
  }, [renderedSvg]);

  const markdownBytes = useMemo(() => {
    if (!isMarkdown || !ctrl.markdown) return 0;
    return new Blob([ctrl.markdown]).size;
  }, [isMarkdown, ctrl.markdown]);

  const handleCopyPrimary = useCallback(async () => {
    if (busyRef.current) return;
    const token = ++exportTokenRef.current;
    if (isMarkdown) {
      busyRef.current = true;
      setBusyAction('copy');
      try {
        const ok = await copyMarkdownText(ctrl.markdown, 'markdown');
        if (!mountedRef.current || exportTokenRef.current !== token) return;
        showToast({
          message: ok ? t('raceBattleCopiedMarkdown') : t('raceBattleCopyFailed'),
          kind: ok ? 'success' : 'warn',
        });
      } finally {
        if (exportTokenRef.current === token) {
          busyRef.current = false;
          if (mountedRef.current) setBusyAction(null);
        }
      }
      return;
    }
    if (!renderedSvg) return;
    busyRef.current = true;
    setBusyAction('copy');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      const ok = await copyImageBlob(pngBlob);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      if (ok) {
        markCopied('image');
        showToast({ message: t('raceBattleCopiedImage'), kind: 'success' });
      } else {
        showToast({ message: t('raceBattleCopyImageUnsupported'), kind: 'warn' });
      }
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        showToast({ message: t('raceBattleExportFailed'), kind: 'error' });
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, copyMarkdownText, ctrl.markdown, renderedSvg, markCopied, t]);

  const handleSaveFile = useCallback(async () => {
    if (busyRef.current || !ctrl.model) return;
    const token = ++exportTokenRef.current;
    if (isMarkdown) {
      const blob = new Blob([ctrl.markdown], { type: 'text/markdown;charset=utf-8' });
      downloadBlob(blob, buildExportFilename(ctrl.model.title, 'md'));
      showToast({ message: t('raceBattleSavedMarkdown'), kind: 'success' });
      return;
    }
    if (!renderedSvg) return;
    busyRef.current = true;
    setBusyAction('save');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      downloadBlob(pngBlob, buildExportFilename(ctrl.model.title, 'png'));
      showToast({ message: t('raceBattleSavedImage'), kind: 'success' });
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        showToast({ message: t('raceBattleExportFailed'), kind: 'error' });
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, ctrl.markdown, ctrl.model, renderedSvg, t]);

  const formatOptions = useMemo(
    () => [
      { id: 'card', label: t('raceBattleFormatCard'), icon: <ImageIcon size={12} /> },
      { id: 'poster', label: t('raceBattleFormatPoster'), icon: <Sparkles size={12} /> },
      { id: 'markdown', label: t('raceBattleFormatMarkdown'), icon: <FileText size={12} /> },
    ],
    [t],
  );

  const langOptions = useMemo(
    () => [
      { id: 'zh', label: t('raceBattleLangZh') },
      { id: 'en', label: t('raceBattleLangEn') },
    ],
    [t],
  );

  const currencyOptions = useMemo(
    () => [
      { id: 'cny', label: '¥ CNY' },
      { id: 'usd', label: '$ USD' },
    ],
    [],
  );

  const maxDisplayedHighlights = isMarkdown
    ? Number.POSITIVE_INFINITY
    : ctrl.format === 'poster'
      ? 6
      : 3;

  const visibleModel = ctrl.model;
  const posterDedupsAudit = Boolean(
    ctrl.format === 'poster' &&
      visibleModel?.audit.ran &&
      !visibleModel.audit.issuesHiddenByPrivacy &&
      visibleModel.audit.topIssues.length > 0,
  );
  // 与 SVG 渲染区同源计数：计算每条看点在当前形态下是否实际落画，超限项显式标注避免用户困惑
  const highlightRenderState = useMemo(() => {
    const map = new Map<string, 'shown' | 'overflow' | 'deduped' | 'hidden'>();
    let shownCount = 0;
    for (const hl of visibleModel?.highlights ?? []) {
      if (!hl.visible) {
        map.set(hl.id, 'hidden');
      } else if (posterDedupsAudit && hl.kind === 'audit') {
        map.set(hl.id, 'deduped');
      } else if (shownCount < maxDisplayedHighlights) {
        shownCount += 1;
        map.set(hl.id, 'shown');
      } else {
        map.set(hl.id, 'overflow');
      }
    }
    return { map, shownCount };
  }, [visibleModel?.highlights, posterDedupsAudit, maxDisplayedHighlights]);

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      mode="window"
      tier="dialog"
      closeOnBackdrop={false}
      source="race.battleReport"
      ariaLabel={t('raceBattleReportTitle')}
      className="flex h-[min(86vh,780px)] w-[min(1120px,94vw)] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl"
    >
      <DialogHeader scrollDivider className="justify-between gap-3 px-5 py-3.5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <span className="shrink-0 whitespace-nowrap text-[14px] font-semibold text-ink">
            {t('raceBattleReportTitle')}
          </span>
          <span className="min-w-0 truncate text-[11.5px] text-ink-faint">
            {t('raceBattleReportSubtitle')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <SlideTabs
            small
            value={ctrl.format}
            options={formatOptions}
            onChange={(id) => ctrl.setFormat(id as BattleReportExportFormat)}
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧：实时 1:1 预览舞台 */}
        <div
          data-testid="battle-report-preview"
          className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg-canvas/85 p-5 scroll-quiet"
        >
          {isMarkdown ? (
            <div className="mx-auto w-full max-w-[760px] rounded-card bg-bg p-5 shadow-sm">
              <pre
                data-testid="battle-report-markdown-pre"
                className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink-soft"
              >
                {ctrl.markdown}
              </pre>
            </div>
          ) : svgPreviewSrc && renderedSvg && visibleModel ? (
            <div className="mx-auto flex w-full max-w-[760px] flex-col items-center">
              <img
                src={svgPreviewSrc}
                alt={visibleModel.title}
                data-testid="battle-report-svg-preview"
                width={renderedSvg.width}
                height={renderedSvg.height}
                className="h-auto w-full select-none rounded-[20px] shadow-sm"
                draggable={false}
              />
            </div>
          ) : null}
        </div>

        {/* 右侧：克制精简参数栏（自适应宽度防 1024×728 窄屏压扁预览区） */}
        <aside className="flex w-[292px] shrink-0 flex-col gap-3.5 overflow-y-auto border-l border-line/60 bg-bg px-4 py-3.5 scroll-quiet xl:w-[328px]">
          {/* 1. 外观皮肤（仅图片模式） */}
          {!isMarkdown && (
            <section className="space-y-1.5">
              <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleThemeLabel')}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {BATTLE_REPORT_THEME_IDS.map((themeId) => {
                  const palette = BATTLE_REPORT_THEMES[themeId];
                  const active = ctrl.theme === themeId;
                  return (
                    <button
                      key={themeId}
                      type="button"
                      data-testid={`battle-theme-${themeId}`}
                      aria-pressed={active}
                      onClick={() => ctrl.setTheme(themeId)}
                      className={`group flex flex-col items-center gap-1.5 rounded-xl px-2 py-2 transition ${
                        active
                          ? 'bg-accent-soft text-accent ring-1 ring-accent/50'
                          : 'bg-bg-panel/70 text-ink-soft hover:bg-bg-hover hover:text-ink'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="relative flex h-7 w-full items-center justify-center overflow-hidden rounded-md"
                        style={{
                          background: palette.outerBg,
                          border: `1px solid ${palette.cardBorder}`,
                        }}
                      >
                        <span
                          className="h-4 w-8 rounded-[3px] shadow-sm"
                          style={{
                            background: palette.cardBg,
                            borderTop: `2px solid ${palette.topAccentStart}`,
                          }}
                        />
                      </span>
                      <span className="truncate text-[11px] font-medium">
                        {t(THEME_LABEL_KEYS[themeId])}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 2. 战报语言与币种 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleLangLabel')}
              </span>
              <SlideTabs
                small
                value={ctrl.reportLang}
                options={langOptions}
                onChange={(id) => ctrl.setReportLang(id as BattleReportLang)}
              />
            </div>
            {!ctrl.privacy.hideCost && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                  {t('raceBattleCurrencyLabel')}
                </span>
                <SlideTabs
                  small
                  value={ctrl.currency}
                  options={currencyOptions}
                  onChange={(id) => ctrl.setCurrency(id as BattleReportCurrency)}
                />
              </div>
            )}
          </section>

          {/* 3. 公开发布标题（支持一键改写脱敏） */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleTitleLabel')}
              </span>
              {ctrl.isTitleCustomized && (
                <Tip content={t('raceBattleResetTitle')}>
                  <button
                    type="button"
                    data-testid="battle-report-reset-title"
                    onClick={ctrl.resetTitle}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <RotateCcw size={10} />
                    <span>{t('raceBattleResetTitle')}</span>
                  </button>
                </Tip>
              )}
            </div>
            <input
              type="text"
              data-testid="battle-report-title-input"
              value={ctrl.titleInput}
              onChange={(e) => ctrl.setTitleInput(e.target.value)}
              maxLength={80}
              placeholder={t('raceBattleTitlePlaceholder')}
              className="w-full rounded-xl bg-bg-panel px-3 py-2 text-[12.5px] text-ink outline-none ring-1 ring-transparent transition placeholder:text-ink-faint focus:bg-bg-input focus:ring-accent/45"
            />
          </section>

          {/* 4. 精选对抗看点勾选 */}
          {visibleModel && visibleModel.highlights.length > 0 && (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                  {t('raceBattleHighlightsLabel')}
                </span>
                <div className="flex items-center gap-2">
                  {ctrl.hasHiddenHighlights && (
                    <button
                      type="button"
                      data-testid="battle-report-reset-highlights"
                      onClick={ctrl.resetHighlights}
                      className="text-[10.5px] text-accent transition hover:underline"
                    >
                      {t('raceBattleHighlightsReset')}
                    </button>
                  )}
                  <span
                    data-testid="battle-report-highlights-count"
                    className="font-mono text-[10.5px] text-ink-faint tabular-nums"
                  >
                    {highlightRenderState.shownCount}/{visibleModel.highlights.length}
                  </span>
                </div>
              </div>
              <div className="space-y-0.5 rounded-xl bg-bg-panel/60 p-1.5">
                {visibleModel.highlights.map((hl) => {
                  const state = highlightRenderState.map.get(hl.id) ?? 'hidden';
                  const isOverflow = state === 'overflow';
                  return (
                    <button
                      key={hl.id}
                      type="button"
                      role="checkbox"
                      aria-checked={hl.visible}
                      data-highlight-state={state}
                      onClick={() => ctrl.toggleHighlight(hl.id)}
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-bg-hover/80 ${
                        state === 'hidden'
                          ? 'opacity-45'
                          : isOverflow
                            ? 'opacity-70'
                            : 'opacity-100'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] transition ${
                          hl.visible ? 'bg-accent text-white' : 'bg-bg-active text-transparent'
                        }`}
                      >
                        <Check size={10} strokeWidth={2.5} />
                      </span>
                      <div className="line-clamp-2 min-w-0 flex-1 pb-0.5 text-[11.5px] leading-relaxed text-ink-soft">
                        <span className="mr-1.5 inline-block rounded bg-bg-hover px-1 py-px align-baseline text-[10px] font-semibold leading-tight text-ink-soft">
                          {hl.tag}
                        </span>
                        {isOverflow && (
                          <span className="mr-1.5 inline-block rounded bg-warn/15 px-1 py-px align-baseline text-[9.5px] font-medium leading-tight text-warn">
                            {t('raceBattleHighlightOverflow', { max: maxDisplayedHighlights })}
                          </span>
                        )}
                        <span>{hl.text}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 5. 隐私脱敏与品牌附加项 */}
          <section className="space-y-1">
            <div className="flex items-center gap-1.5 px-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
              <ShieldCheck size={12} />
              <span>{t('raceBattlePrivacyLabel')}</span>
            </div>
            <div className="rounded-xl bg-bg-panel/60 p-1">
              <TogglePill
                checked={ctrl.privacy.redactPaths}
                label={t('raceBattlePrivacyPaths')}
                hint={t('raceBattlePrivacyPathsHint')}
                onChange={(v) => ctrl.setPrivacyFlag('redactPaths', v)}
                testId="battle-toggle-redact-paths"
              />
              {visibleModel?.audit.ran && (
                <TogglePill
                  checked={ctrl.privacy.hideAuditDetails}
                  label={t('raceBattlePrivacyAudit')}
                  hint={t('raceBattlePrivacyAuditHint')}
                  onChange={(v) => ctrl.setPrivacyFlag('hideAuditDetails', v)}
                  testId="battle-toggle-hide-audit"
                />
              )}
              <TogglePill
                checked={ctrl.privacy.hideCost}
                label={t('raceBattlePrivacyCost')}
                onChange={(v) => ctrl.setPrivacyFlag('hideCost', v)}
                testId="battle-toggle-hide-cost"
              />
              {!isMarkdown && (
                <TogglePill
                  checked={ctrl.showQr}
                  label={t('raceBattleShowQr')}
                  hint={t('raceBattleShowQrHint')}
                  onChange={ctrl.setShowQr}
                  testId="battle-toggle-show-qr"
                />
              )}
            </div>
          </section>
        </aside>
      </div>

      <DialogFooter scrollDivider className="justify-between gap-3 px-5 py-3">
        <div className="flex items-center gap-2 font-mono text-[11px] text-ink-faint tabular-nums">
          {isMarkdown ? (
            <span>Markdown · {(markdownBytes / 1024).toFixed(1)} KB</span>
          ) : renderedSvg ? (
            <>
              <span>
                {renderedSvg.width * 2} × {renderedSvg.height * 2} px · 2× PNG
              </span>
              {ctrl.showQr && (
                <span className="inline-flex items-center gap-1 text-accent">
                  <QrCode size={11} />
                  <span>QR</span>
                </span>
              )}
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="battle-report-save-btn"
            disabled={busyAction !== null}
            onClick={() => void handleSaveFile()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-bg-panel px-3.5 py-2 text-[12.5px] font-medium text-ink transition hover:bg-bg-hover disabled:opacity-45"
          >
            {busyAction === 'save' ? <BrandSpinner size={12} /> : <Download size={13} />}
            <span>{isMarkdown ? t('raceBattleSaveMarkdown') : t('raceBattleSaveImage')}</span>
          </button>
          <button
            type="button"
            data-testid="battle-report-copy-btn"
            disabled={busyAction !== null}
            onClick={() => void handleCopyPrimary()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-45"
          >
            {busyAction === 'copy' ? (
              <BrandSpinner size={12} color="#fff" />
            ) : isCopied(copyFeedbackKey) ? (
              <Check size={13} />
            ) : (
              <Copy size={13} />
            )}
            <span>
              {isCopied(copyFeedbackKey)
                ? t('copied')
                : isMarkdown
                  ? t('raceBattleCopyMarkdown')
                  : t('raceBattleCopyImage')}
            </span>
          </button>
        </div>
      </DialogFooter>
    </DialogFrame>
  );
}
