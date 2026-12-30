/**
 * playwrightPageDriver —— 受管 / 日常 / 桌面接管宿主的 `PageDriver` 实现（Step 2.5b）。
 */

import type { BrowserUseMode } from '@shared/types';

import {
  BUILTIN_WCV_CAPTURE_TIMEOUT_MS,
  type BuiltinCaptureDiagnostics,
  type BuiltinWcvCapturePlan,
} from '../util/captureSurfacePolicy';
import type { WebEvidenceProjection } from '../util/evidenceProjection';
import {
  planBuiltinTarget,
  type BuiltinTargetPlan,
  type BuiltinTargetPlanInput,
} from './builtinTargetPlan';
import type {
  BrowserHostLike,
  BuiltinAgentNewTabOptions,
  BuiltinAgentTabQuota,
  BuiltinAgentTabTarget,
  BuiltinNewTab,
} from './hostTypes';
import type { BuiltinTracingDriverOps, PageDriver } from './pageDriver';

export class PlaywrightPageDriver implements PageDriver {
  readonly kind = 'playwright' as const;
  readonly isBuiltin = false;
  readonly supportsPopups = true;
  readonly marksClosingOnGone = true;
  readonly supportsSessionCertTrust = false;

  constructor(private readonly host: BrowserHostLike) {}

  get mode(): BrowserUseMode {
    return this.host.mode;
  }

  hasDownloadsCapability(): boolean {
    return false;
  }

  tracingOps(): BuiltinTracingDriverOps | undefined {
    return undefined;
  }

  listTabs(): BuiltinAgentTabTarget[] {
    return [];
  }

  viewReady(): boolean {
    return false;
  }

  tabQuota(): BuiltinAgentTabQuota | undefined {
    return undefined;
  }

  lastKnownViewport(): { width: number; height: number } | null {
    return null;
  }

  async ensureAgentTab(): Promise<{ targetId: string } | null> {
    return null;
  }

  async newTabWithCleanup(
    _sessionId: string,
    _root: string,
    _timeoutMs: number,
    _timeoutText: string,
    _opts?: BuiltinAgentNewTabOptions,
  ): Promise<BuiltinNewTab | null> {
    return null;
  }

  async closeTab(): Promise<boolean> {
    return false;
  }

  closeAgentTabs(): void {
    /* noop on non-builtin hosts */
  }

  activateTab(): undefined {
    return undefined;
  }

  thawTab(): boolean {
    return false;
  }

  setTabKeepAlive(): boolean {
    return false;
  }

  mountZeroBounds(): void {
    /* noop */
  }

  setBackgroundViewport(): void {
    /* noop */
  }

  clearBackgroundViewport(): void {
    /* noop */
  }

  evidenceProjection(): WebEvidenceProjection | undefined {
    return undefined;
  }

  captureDiagnostics(): BuiltinCaptureDiagnostics | undefined {
    return undefined;
  }

  planCaptureSurface(opts: {
    tabVisible: boolean;
    requestedFromSurface?: boolean;
  }): BuiltinWcvCapturePlan {
    return {
      ok: true,
      attempts: [
        {
          fromSurface: opts.requestedFromSurface !== false,
          timeoutMs: BUILTIN_WCV_CAPTURE_TIMEOUT_MS,
        },
      ],
    };
  }

  planTarget(input: BuiltinTargetPlanInput): BuiltinTargetPlan {
    return planBuiltinTarget(input);
  }
}
