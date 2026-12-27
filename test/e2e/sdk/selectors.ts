/**
 * 跨模块稳定 UI 选择器单一真源（仅限 data-testid / data-* 等稳定语义锚点）。
 * 严禁放入 Tailwind class、图标实现（svg.lucide-*）、动画类名（.tab-in/.tab-out）或双语正则。
 * 由 `scripts/harness/e2e-selectors-guard.mjs` 静态校验每个声明的 data-testid 在产品源码中真实存在。
 */
export const SELECTORS = {
  composerInput: '[data-composer-input]',
  promptPickerTrigger: '[data-testid="prompt-picker-trigger"]',
  promptPickerRow: '[data-testid="prompt-picker-row"]',
  promptPickerPopover: '[data-testid="prompt-picker-popover"]',
  raceSetupTrigger: '[data-testid="race-setup-trigger"]',
  sidebarNewSession: '[data-testid="sidebar-new-session"]',
  sidebarMissionBtn: '[data-testid="sidebar-mission-btn"]',
  sidebarSearchBtn: '[data-testid="sidebar-search-btn"]',
  sidebarCronBtn: '[data-testid="sidebar-cron-btn"]',
  sidebarArchivedBtn: '[data-testid="sidebar-archived-btn"]',
  missionControlView: '[data-testid="mission-control-view"]',
  archivedView: '[data-testid="archived-view"]',
  scheduledView: '[data-testid="scheduled-view"]',
  globalSearchInput: '[data-testid="global-search-input"]',
  terminalPanel: '[data-testid="terminal-panel"]',
  railTerminalBtn: '[data-testid="rail-terminal-btn"]',
  mobilePromptInsertTrigger: '[data-testid="mobile-prompt-insert-trigger"]',
  mobilePromptRow: '[data-testid="mobile-prompt-row"]',
  mobileHomePage: '[data-testid="mobile-home-page"]',
  mobileSessionPage: '[data-testid="mobile-session-page"]',
  mobileArchivePage: '[data-testid="mobile-archive-page"]',
  mobileSettingsPage: '[data-testid="mobile-settings-page"]',
  sessionRow: (sessionId: string) => `[data-session-id="${sessionId}"] > [data-testid="sidebar-session-card"]`,
} as const;
