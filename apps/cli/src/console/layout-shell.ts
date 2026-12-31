/**
 * Unified 6-tab console shell renderer on `Grid` (Stage B / M2).
 *
 * Frame layout (>= 80×20; below 80×20 renders the minimum-size notice):
 * - Row 0: Compact header bar (`ia` brand, workspace name/path or `All Workspaces`, version metadata, status/refreshing badge).
 * - Row 1: Pill `TabBar` showing all 6 tabs (`1 Overview` .. `6 Workspaces`) with unmistakable color & non-color active
 *   markers, alert count badges on `Overview` and `Diagnostics`, and automatic `shortLabel` switching at 80–99 columns.
 * - Rows 2..N: Active tab summary strip + split-pane body (side-by-side >= 100 columns, stacked 80–99 columns) with
 *   color + non-color focus chrome, proportional scrollbars, and a scrollable detail/preview pane in every tab
 *   (including `Workspaces` batch preview).
 * - Bottom 2 rows: Status/message divider + key hint bar (or cursor-aware inline prompt / Decision 1 paste notice).
 * - Top overlay layer: Optional `help`, `palette`, `execution`, `host-action`, `kit-action`, or `version-action` modal drawn cleanly on top.
 */
import { displayFix } from '../fix.js';
import type { HostMatrix, HostMatrixRow } from '../host-status.js';
import type { KitAction, KitsView } from '../kit-catalog.js';
import { kitsAttentionCount } from '../kit-catalog.js';
import type { Capabilities, SymbolName } from '../render.js';
import { statusSymbol } from '../render.js';
import type { VersionAction, VersionLayerId, VersionsView } from '../versions.js';
import type { BatchChoice } from './batch-plan.js';
import { BATCH_BASE, installLine } from './batch-plan.js';
import type { TextBuffer } from './focus.js';
import { clampScroll } from './focus.js';
import type { Grid } from './grid.js';
import type { BatchPreview, FoundList } from './layout-all.js';
import { cells, FIND_TITLE, itemAt, PLUGIN_COLUMNS, summaryLines } from './layout-all.js';
import type { FocusPane, PaneMetrics, Prompt } from './layout-repo.js';
import {
  AREA_SYMBOL,
  canvas,
  drawFocusDivider,
  listLines,
  listScroll,
  MIN_COLUMNS,
  MIN_ROWS,
  pasteSuppressedText,
  SIDE_BY_SIDE,
  styleForSymbol,
  wrap,
} from './layout-repo.js';
import type { ExecutionModalOptions } from './modal.js';
import { drawExecutionModal, drawHelpModal, drawPaletteModal } from './modal.js';
import type { Offer } from './offers.js';
import type { ConsoleState } from './state.js';
import type {
  DiagnosticsFilter,
  PaletteItem,
  TabId,
  TabItem,
  TabRowStatus,
  TabSummaryFact,
  TabViewModel,
} from './tabs.js';
import {
  availableTabs,
  diagnosticsTabModel,
  hostsTabModel,
  kitsTabModel,
  TAB_META,
  tabIssueCount,
  versionsTabModel,
} from './tabs.js';
import type { CellStyle } from './theme.js';
import { spinnerFrame, THEME } from './theme.js';
import { drawHostActionModal, drawHostsView, hostsAttentionCount, hostsPaneMetrics } from './view-hosts.js';
import type { KitsSection } from './view-kits.js';
import { drawKitActionModal, drawKitsView, kitsPaneMetrics } from './view-kits.js';
import {
  drawVersionActionModal,
  drawVersionsView,
  versionsAttentionCount,
  versionsPaneMetrics,
} from './view-versions.js';
import type { BadgeStatus, KeyHint } from './widgets.js';
import { drawHeaderBar, drawKeyBar, drawTextPrompt } from './widgets.js';
import type { RepoClass, RepoRow, Summary } from './workspaces-state.js';
import { classify } from './workspaces-state.js';
import { graphemes, pad, stringWidth, truncate, truncateMiddle } from './width.js';

export interface TabScrollState {
  readonly selected: number;
  readonly scroll: { readonly list: number; readonly pane: number };
}

export interface DiagnosticsTabState extends TabScrollState {
  readonly filter: DiagnosticsFilter;
}

export interface WorkspacesTabState {
  readonly repos: readonly RepoRow[];
  readonly summary: Summary;
  readonly selected: ReadonlySet<number>;
  readonly cursor: number;
  readonly choices: readonly BatchChoice[];
  readonly preview: BatchPreview | null;
  readonly found: FoundList | null;
  readonly paneScroll: number;
}

export type ShellOverlay =
  | { readonly kind: 'help'; readonly scroll?: number | undefined }
  | {
      readonly kind: 'palette';
      readonly query: TextBuffer;
      readonly items: readonly PaletteItem[];
      readonly selected: number;
      readonly scroll?: number | undefined;
    }
  | {
      readonly kind: 'execution';
      readonly execution: ExecutionModalOptions;
    }
  | {
      readonly kind: 'host-action';
      readonly row: HostMatrixRow;
      readonly selected: number;
      readonly scroll: number;
    }
  | {
      readonly kind: 'version-action';
      readonly layerId: VersionLayerId;
      readonly layerTitle: string;
      readonly actions: readonly VersionAction[];
      readonly selected: number;
      readonly scroll: number;
    }
  | {
      readonly kind: 'kit-action';
      readonly targetTitle: string;
      readonly targetSummary?: string | undefined;
      readonly conflicts?: readonly string[] | undefined;
      readonly actions: readonly KitAction[];
      readonly selected: number;
      readonly scroll: number;
    };

export interface ShellLayoutInput {
  readonly activeTab: TabId;
  readonly state: ConsoleState;
  readonly offers: readonly Offer[];
  readonly hasRepo: boolean;
  readonly focusedPane: FocusPane;
  readonly overview: TabScrollState;
  readonly hosts?: TabScrollState | undefined;
  readonly kits?: TabScrollState | undefined;
  readonly kitsSection?: KitsSection | undefined;
  readonly kitsFilter?: string | undefined;
  readonly versions?: TabScrollState | undefined;
  readonly diagnostics?: DiagnosticsTabState | undefined;
  readonly workspaces: WorkspacesTabState;
  readonly message: string | null;
  readonly prompt: Prompt | null;
  readonly caps: Capabilities;
  readonly columns: number;
  readonly rows: number;
  readonly drilled?: boolean | undefined;
  readonly loading?: boolean | undefined;
  readonly spinnerTick?: number | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly overlay?: ShellOverlay | null | undefined;
}

export interface ShellGeometry {
  readonly headerRow: 0;
  readonly tabRow: 1;
  readonly summaryTop: 2;
  readonly summaryRows: number;
  readonly dividerRow: number;
  readonly split: number | null;
  readonly list: { readonly top: number; readonly height: number; readonly width: number };
  readonly pane: { readonly top: number; readonly left: number; readonly height: number; readonly width: number };
}

const DEFAULT_TAB_STATE: TabScrollState = { selected: 0, scroll: { list: 0, pane: 0 } };
const DEFAULT_DIAG_STATE: DiagnosticsTabState = {
  selected: 0,
  scroll: { list: 0, pane: 0 },
  filter: { scope: 'all' },
};

const ROW_STATUS_SYMBOL: Readonly<Record<TabRowStatus, SymbolName>> = {
  fail: 'error',
  warn: 'warning',
  unknown: 'unknown',
  info: 'info',
  ok: 'success',
  setup: 'setup',
  unreported: 'unreported',
};

const CLASS_SYMBOL: Readonly<Record<RepoClass, SymbolName>> = {
  healthy: 'success',
  failing: 'warning',
  warning: 'warning',
  unchecked: 'unknown',
  loading: 'unknown',
  failed: 'unknown',
  missing: 'unreported',
  unreadable: 'unknown',
};

const COMPACT_ASCII: Readonly<Record<SymbolName, string>> = {
  success: '+',
  error: 'x',
  warning: '!',
  unknown: '?',
  info: '*',
  step: '>',
  added: '+',
  removed: '-',
  updated: '~',
  setup: 'o',
  unreported: '-',
};

const compactSymbol = (name: SymbolName, ascii: boolean): { readonly text: string; readonly style: CellStyle } => ({
  text: ascii ? COMPACT_ASCII[name] : statusSymbol(name, false).text,
  style: styleForSymbol(name),
});

function isCachedState(state: ConsoleState): boolean {
  const flagged = state as { readonly cached?: unknown };
  return flagged.cached === true;
}

function isLoadingOrCached(state: ConsoleState, loading?: boolean): boolean {
  if (loading === true) return true;
  const flagged = state as { readonly cached?: unknown; readonly loading?: unknown };
  return flagged.cached === true || flagged.loading === true;
}

function usesHostMatrixView(input: ShellLayoutInput): boolean {
  return input.activeTab === 'hosts' && input.state.hostMatrix !== undefined;
}

function resolvedHostMatrix(state: ConsoleState): HostMatrix | null {
  return isCachedState(state) ? null : (state.hostMatrix ?? null);
}

function usesVersionsView(input: ShellLayoutInput): boolean {
  return input.activeTab === 'versions' && input.state.versionsView !== undefined;
}

function resolvedVersionsView(state: ConsoleState): VersionsView | null {
  return isCachedState(state) ? null : (state.versionsView ?? null);
}

function usesKitsView(input: ShellLayoutInput): boolean {
  return input.activeTab === 'kits' && input.state.kitsView !== undefined;
}

function resolvedKitsView(state: ConsoleState): KitsView | null {
  return isCachedState(state) ? null : (state.kitsView ?? null);
}

/** Computes split-pane shell geometry beneath the 2-row header/tab chrome; returns `null` below `80×20`. */
export function shellGeometry(
  summaryRows: number,
  columns: number,
  rows: number,
  splitRatio = 0.44,
): ShellGeometry | null {
  if (columns < MIN_COLUMNS || rows < MIN_ROWS) return null;
  const clampedSummary = Math.max(1, Math.min(summaryRows, Math.max(1, rows - 12)));
  const dividerRow = 2 + clampedSummary;
  const bodyTop = dividerRow + 1;
  const bodyHeight = rows - bodyTop - 2;
  if (columns >= SIDE_BY_SIDE) {
    const split = Math.floor(columns * splitRatio);
    return {
      headerRow: 0,
      tabRow: 1,
      summaryTop: 2,
      summaryRows: clampedSummary,
      dividerRow,
      split,
      list: { top: bodyTop, height: bodyHeight, width: split },
      pane: { top: bodyTop, left: split + 2, height: bodyHeight, width: columns - split - 3 },
    };
  }
  const listHeight = Math.floor((bodyHeight - 1) / 2);
  return {
    headerRow: 0,
    tabRow: 1,
    summaryTop: 2,
    summaryRows: clampedSummary,
    dividerRow,
    split: null,
    list: { top: bodyTop, height: listHeight, width: columns },
    pane: { top: bodyTop + listHeight + 1, left: 1, height: bodyHeight - listHeight - 1, width: columns - 2 },
  };
}

export interface TabBarOptions {
  readonly activeTab: TabId;
  readonly state: ConsoleState;
  readonly repos: readonly RepoRow[];
  readonly hasRepo: boolean;
  readonly ascii?: boolean | undefined;
}

function tabBadgeCount(tab: TabId, state: ConsoleState, repos: readonly RepoRow[]): number {
  if (tab === 'hosts') {
    const matrix = resolvedHostMatrix(state);
    return matrix !== null ? hostsAttentionCount(matrix) : 0;
  }
  if (tab === 'kits') {
    const kits = resolvedKitsView(state);
    return kits !== null ? kitsAttentionCount(kits) : 0;
  }
  if (tab === 'versions') {
    const versions = resolvedVersionsView(state);
    return versions !== null ? versionsAttentionCount(versions) : 0;
  }
  if (tab === 'overview' || tab === 'diagnostics') {
    return tabIssueCount(tab, state, repos);
  }
  return 0;
}

function tabText(tab: TabId, short: boolean, badgeCount: number): string {
  const meta = TAB_META[tab];
  const label = short ? meta.shortLabel : meta.label;
  const badge = badgeCount > 0 ? ` !${badgeCount}` : '';
  return `${meta.digit} ${label}${badge}`;
}

/**
 * Draws the single-row 6-tab pill bar onto `grid` at row `y`.
 * Active tab is styled in deep jade with crisp brackets (`[1 Overview]`) so it stays unmistakable in color, `NO_COLOR`,
 * and `--ascii`. Automatically switches to `shortLabel` at 80–99 columns (or if full labels would overflow) so all 6
 * tabs fit cleanly without truncation.
 */
export function drawTabBar(grid: Grid, y: number, options: TabBarOptions): void {
  if (y < 0 || y >= grid.rows || grid.columns <= 0) return;
  const ascii = options.ascii === true;
  const tabs = availableTabs(options.hasRepo);
  grid.fillRect(0, y, grid.columns, 1, null, ' ', ascii);

  const counts = new Map<TabId, number>(tabs.map((tab) => [tab, tabBadgeCount(tab, options.state, options.repos)]));
  const totalWidthFor = (short: boolean): number => {
    let total = 1;
    for (const tab of tabs) {
      const inner = tabText(tab, short, counts.get(tab) ?? 0);
      total += stringWidth(inner) + 2 + 1; // `[inner]` or ` inner ` plus 1 gap
    }
    return total;
  };

  const useShort = grid.columns < SIDE_BY_SIDE || totalWidthFor(false) > grid.columns;
  let x = 1;
  for (const tab of tabs) {
    if (x >= grid.columns) break;
    const active = tab === options.activeTab;
    const issues = counts.get(tab) ?? 0;
    const meta = TAB_META[tab];
    const baseLabel = `${meta.digit} ${useShort ? meta.shortLabel : meta.label}`;
    const alertText = issues > 0 ? ` !${issues}` : '';

    if (active) {
      const full = `[${baseLabel}${alertText}]`;
      const written = grid.putStyled(x, y, full, THEME.deepAccent, grid.columns - x, ascii);
      x += written + 1;
    } else {
      const prefix = ` ${baseLabel}`;
      x += grid.putStyled(x, y, prefix, THEME.muted, grid.columns - x, ascii);
      if (alertText !== '' && x < grid.columns) {
        x += grid.putStyled(x, y, alertText, THEME.status.warn, grid.columns - x, ascii);
      }
      if (x < grid.columns) {
        x += grid.putStyled(x, y, ' ', null, grid.columns - x, ascii);
      }
      x += 1;
    }
  }
}

interface PaneLine {
  readonly text: string;
  readonly style: CellStyle | null;
}

function offerSymbol(
  offer: Offer,
  state: ConsoleState,
  ascii: boolean,
): { readonly text: string; readonly style: CellStyle } {
  if (offer.group === 'more') return { text: ascii ? '.' : '·', style: THEME.muted };
  if (offer.group === 'setup') return { text: statusSymbol('setup', ascii).text, style: THEME.status.setup };
  const failing = offer.answers.some((id) => state.checks.some((row) => row.id === id && row.status === 'fail'));
  const name: SymbolName = failing ? 'error' : 'warning';
  return { text: statusSymbol(name, ascii).text, style: styleForSymbol(name) };
}

function overviewPaneLines(
  state: ConsoleState,
  offers: readonly Offer[],
  selected: number,
  loading: boolean,
  spinnerTick: number,
  width: number,
  ascii: boolean,
): readonly PaneLine[] {
  if (loading && offers.length === 0) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const explanation =
      state.areas.length > 0
        ? 'Showing cached display-only summary while live diagnostics refresh.'
        : 'Running workspace discovery and diagnostics off-thread.';
    return [
      { text: 'REFRESHING', style: THEME.heading },
      { text: `${spin} refreshing${ascii ? '...' : '…'}`, style: THEME.accent },
      ...wrap(explanation, width, ascii).map((text) => ({ text, style: null })),
      { text: '', style: null },
      ...wrap('No actions are enabled until fresh checks complete.', width, ascii).map((text) => ({
        text,
        style: THEME.muted,
      })),
    ];
  }
  const offer = offers[selected];
  if (offer === undefined) {
    return [
      {
        text:
          state.root === null
            ? 'No workspace open. Press 6 for Workspaces or / for the command palette.'
            : 'Nothing to do here.',
        style: THEME.muted,
      },
    ];
  }
  const out: PaneLine[] = [{ text: 'WHAT THIS DOES', style: THEME.heading }];
  for (const line of wrap(offer.explain, width, ascii)) out.push({ text: line, style: null });
  out.push({ text: '', style: null }, { text: 'RUNS', style: THEME.heading });
  if (offer.disabled !== undefined) out.push({ text: 'nothing: not available', style: THEME.muted });
  else if (offer.view === 'diagnostics') out.push({ text: 'opens the Diagnostics tab (5)', style: THEME.muted });
  else
    offer.steps.forEach((step, index) => {
      const shown = displayFix(step);
      out.push({ text: offer.steps.length > 1 ? `${index + 1}. ${shown}` : shown, style: THEME.accent });
    });
  if (offer.input !== undefined) out.push({ text: `asks for: ${offer.input.label}`, style: THEME.muted });
  out.push({ text: '', style: null }, { text: 'CHANGES', style: THEME.heading });
  for (const change of offer.changes) out.push({ text: change, style: null });
  return out;
}

function tabItemPaneLines(
  model: TabViewModel,
  selected: number,
  loading: boolean,
  spinnerTick: number,
  width: number,
  ascii: boolean,
): readonly PaneLine[] {
  if (loading && model.items.length === 0) {
    const spin = spinnerFrame(spinnerTick, ascii);
    return [
      { text: 'REFRESHING', style: THEME.heading },
      { text: `${spin} refreshing${ascii ? '...' : '…'}`, style: THEME.accent },
      ...wrap('Live diagnostics are refreshing; actions unlock when checks finish.', width, ascii).map((text) => ({
        text,
        style: THEME.muted,
      })),
    ];
  }
  const item: TabItem | undefined = model.items[selected];
  if (item === undefined) {
    return wrap(model.emptyMessage, width, ascii).map((text) => ({ text, style: THEME.muted }));
  }

  const out: PaneLine[] = [{ text: item.title, style: THEME.heading }];
  for (const raw of item.detailLines) {
    if (raw === '') {
      out.push({ text: '', style: null });
      continue;
    }
    const isCommand = raw.startsWith('  ') && (raw.trim().startsWith('ia ') || /^\d+\.\s/.test(raw.trim()));
    const isHeading = raw.startsWith('Action:') || raw.startsWith('Commands:') || raw.startsWith('Remedy:');
    const style = isCommand ? THEME.accent : isHeading ? THEME.heading : null;
    for (const wrapped of wrap(raw, width, ascii)) {
      out.push({ text: wrapped, style });
    }
  }
  if (item.offer !== undefined && item.offer.disabled === undefined && item.offer.view === undefined) {
    out.push(
      { text: '', style: null },
      ...wrap(`Press Enter to preview and run "${item.offer.title}".`, width, ascii).map((text) => ({
        text,
        style: THEME.accent,
      })),
    );
  }
  return out;
}

const repoLabel = (row: RepoRow): string => row.tracked.label ?? row.tracked.id;

function workspacePaneLines(
  ws: WorkspacesTabState,
  width: number,
  ascii: boolean,
  spinnerTick: number,
): readonly PaneLine[] {
  if (ws.found !== null) {
    return [
      { text: 'TRACK', style: THEME.heading },
      { text: `${ws.found.selected.size} selected`, style: null },
      { text: '', style: null },
      ...wrap('Press Space to toggle workspaces, Enter to track selected, or Esc to cancel.', width, ascii).map(
        (text) => ({ text, style: THEME.muted }),
      ),
    ];
  }
  if (ws.preview !== null) {
    const out: PaneLine[] = [{ text: `BATCH ${ws.preview.choice.title} WOULD`, style: THEME.heading }];
    for (const plan of ws.preview.repos) {
      const row = ws.repos.find((entry) => entry.tracked.root === plan.root);
      out.push({ text: row === undefined ? plan.root : repoLabel(row), style: THEME.heading });
      if (plan.refused !== null) {
        for (const line of wrap(`refused: ${plan.refused}`, Math.max(1, width - 2), ascii)) {
          out.push({ text: `  ${line}`, style: THEME.status.warn });
        }
        continue;
      }
      out.push(
        { text: `  worktree ${truncateMiddle(plan.worktree, Math.max(1, width - 11), ascii)}`, style: null },
        { text: `  branch   ${plan.branch}`, style: null },
      );
      for (const [name, value] of [
        ['base', BATCH_BASE],
        ['install', installLine(plan.steps)],
      ] as const) {
        wrap(value, Math.max(1, width - 11), ascii).forEach((text, line) => {
          out.push({ text: `  ${(line === 0 ? name : '').padEnd(8)} ${text}`, style: null });
        });
      }
      plan.steps.forEach((step, index) => {
        wrap(`${index + 1}. ${displayFix(step)}`, Math.max(1, width - 11), ascii).forEach((text, line) => {
          out.push({
            text: `  ${index === 0 && line === 0 ? 'run' : '   '}      ${line === 0 ? '' : '   '}${text}`,
            style: THEME.accent,
          });
        });
      });
    }
    if (ws.preview.deferred.length > 0) {
      out.push({ text: 'LEFT FOR AFTER, ONCE', style: THEME.heading });
      for (const step of ws.preview.deferred) out.push({ text: `  ${displayFix(step)}`, style: THEME.accent });
    }
    out.push({ text: 'nothing is pushed; enter opens confirm', style: THEME.muted });
    return out;
  }

  const item = itemAt(ws.cursor, ws.repos.length, ws.choices.length);
  if (item.kind === 'find') {
    return [
      { text: 'FIND WORKSPACES', style: THEME.heading },
      ...wrap('Walks a folder for workspaces and tracks the ones you choose.', width, ascii).map((text) => ({
        text,
        style: null,
      })),
    ];
  }
  if (item.kind === 'choice') {
    const choice = ws.choices[item.index]!;
    return [
      { text: `BATCH ${choice.title}`, style: THEME.heading },
      ...wrap(
        `On ${choice.repos} of the ${ws.selected.size} selected workspaces, each in a new worktree on a new branch. Enter shows the scrollable preview first.`,
        width,
        ascii,
      ).map((text) => ({ text, style: null })),
    ];
  }

  const row = ws.repos[item.index];
  if (row === undefined) {
    return [{ text: 'No workspaces tracked yet. Select Find to scan a folder.', style: THEME.muted }];
  }
  const out: PaneLine[] = [
    { text: repoLabel(row), style: THEME.heading },
    { text: truncateMiddle(row.tracked.root, width, ascii), style: THEME.muted },
  ];
  if (row.state === 'loading') {
    if (row.cached === true && row.cachedSummary !== null && row.cachedSummary !== undefined) {
      const spin = spinnerFrame(spinnerTick, ascii);
      out.push({ text: `${spin} refreshing${ascii ? '...' : '…'} (cached display summary)`, style: THEME.accent });
      if (row.cachedSummary.repoVersion !== null) {
        out.push({ text: `cached @inventarch/cli ${row.cachedSummary.repoVersion}`, style: THEME.muted });
      }
      for (const area of row.cachedSummary.areas) {
        const icon = compactSymbol(AREA_SYMBOL[area.status], ascii).text;
        out.push({ text: `${icon} ${area.title}: ${area.summary}`, style: THEME.muted });
      }
      out.push({ text: 'Live checks running; actions unlock when fresh.', style: THEME.muted });
      return out;
    }
    return [...out, { text: `Reading this workspace${ascii ? '...' : '…'}`, style: THEME.muted }];
  }
  if (row.state === 'missing') {
    return [...out, { text: 'Missing: the folder is gone or no longer holds .ia/src.', style: THEME.status.warn }];
  }
  if (row.state === 'unreadable') {
    return [
      ...out,
      { text: 'Unreadable: the folder cannot be examined; check its permissions.', style: THEME.status.warn },
    ];
  }
  if (row.failure !== null) {
    out.push({ text: `Its ia could not report: ${row.failure}`, style: THEME.status.warn });
  }
  const st = row.console;
  if (st === null) return out;
  out.push({
    text: st.repo === null ? 'no local copy: read by this ia' : `pins @inventarch/cli ${st.repo.version}`,
    style: null,
  });
  const troubled = st.checks.filter(
    (check) => check.reported && check.from !== 'running' && check.status !== 'ok' && check.status !== 'info',
  );
  for (const check of troubled) {
    const name: SymbolName = check.status === 'fail' ? 'error' : check.status === 'warn' ? 'warning' : 'unknown';
    out.push({ text: `${compactSymbol(name, ascii).text} ${check.title}: ${check.detail}`, style: null });
  }
  const batchable = row.offers.filter((offer) => offer.batchable && offer.group !== 'more');
  if (batchable.length > 0) {
    out.push({ text: '', style: null }, { text: 'CAN BATCH', style: THEME.heading });
    for (const offer of batchable) out.push({ text: offer.title, style: null });
  }
  return out;
}

function summaryRowCount(input: ShellLayoutInput): number {
  const ascii = input.caps.ascii;
  if (input.activeTab === 'overview') {
    return Math.max(1, Math.min(3, Math.ceil(input.state.areas.length / 3)));
  }
  if (input.activeTab === 'workspaces') {
    return Math.max(
      1,
      Math.min(2, summaryLines(input.workspaces.summary, ascii, Math.max(1, input.columns - 2)).length),
    );
  }
  return 1;
}

function activeTabGeometry(input: ShellLayoutInput): ShellGeometry | null {
  const splitRatio = input.activeTab === 'workspaces' ? 0.56 : 0.44;
  return shellGeometry(summaryRowCount(input), input.columns, input.rows, splitRatio);
}

function activeModel(input: ShellLayoutInput): TabViewModel | null {
  const safeOffers = isLoadingOrCached(input.state, input.loading) ? [] : input.offers;
  switch (input.activeTab) {
    case 'hosts':
      return hostsTabModel(input.state, safeOffers);
    case 'kits':
      return kitsTabModel(input.state, safeOffers);
    case 'versions':
      return versionsTabModel(input.state, safeOffers);
    case 'diagnostics': {
      const diag = input.diagnostics ?? DEFAULT_DIAG_STATE;
      return diagnosticsTabModel(input.state, safeOffers, diag.filter);
    }
    default:
      return null;
  }
}

function buildActivePaneLines(input: ShellLayoutInput, paneWidth: number): readonly PaneLine[] {
  const ascii = input.caps.ascii;
  const loading = isLoadingOrCached(input.state, input.loading);
  const spinnerTick = input.spinnerTick ?? 0;
  const safeOffers = loading ? [] : input.offers;

  switch (input.activeTab) {
    case 'overview':
      return overviewPaneLines(
        input.state,
        safeOffers,
        input.overview.selected,
        loading,
        spinnerTick,
        paneWidth,
        ascii,
      );
    case 'hosts':
      return tabItemPaneLines(
        hostsTabModel(input.state, safeOffers),
        (input.hosts ?? DEFAULT_TAB_STATE).selected,
        loading,
        spinnerTick,
        paneWidth,
        ascii,
      );
    case 'kits':
      return tabItemPaneLines(
        kitsTabModel(input.state, safeOffers),
        (input.kits ?? DEFAULT_TAB_STATE).selected,
        loading,
        spinnerTick,
        paneWidth,
        ascii,
      );
    case 'versions':
      return tabItemPaneLines(
        versionsTabModel(input.state, safeOffers),
        (input.versions ?? DEFAULT_TAB_STATE).selected,
        loading,
        spinnerTick,
        paneWidth,
        ascii,
      );
    case 'diagnostics': {
      const diag = input.diagnostics ?? DEFAULT_DIAG_STATE;
      return tabItemPaneLines(
        diagnosticsTabModel(input.state, safeOffers, diag.filter),
        diag.selected,
        loading,
        spinnerTick,
        paneWidth,
        ascii,
      );
    }
    case 'workspaces':
      return workspacePaneLines(input.workspaces, paneWidth, ascii, spinnerTick);
  }
}

/**
 * Pure detail/preview pane content & viewport height calculator matching `layoutShell` line-for-line across all 6 tabs
 * (including `Workspaces` batch preview), so `app.ts` can clamp every tab's pane scroll via `scrollBy`.
 */
export function shellPaneMetrics(input: ShellLayoutInput): PaneMetrics {
  const at = activeTabGeometry(input);
  if (at === null) return { contentHeight: 0, viewportHeight: 0 };
  if (usesHostMatrixView(input)) {
    const hostTab = input.hosts ?? DEFAULT_TAB_STATE;
    return hostsPaneMetrics(
      resolvedHostMatrix(input.state),
      hostTab.selected,
      at,
      input.caps.ascii,
      isLoadingOrCached(input.state, input.loading),
      input.spinnerTick ?? 0,
    );
  }
  if (usesVersionsView(input)) {
    const versionsTab = input.versions ?? DEFAULT_TAB_STATE;
    return versionsPaneMetrics(
      resolvedVersionsView(input.state),
      versionsTab.selected,
      at,
      input.caps.ascii,
      isLoadingOrCached(input.state, input.loading),
      input.spinnerTick ?? 0,
    );
  }
  if (usesKitsView(input)) {
    const kitsTab = input.kits ?? DEFAULT_TAB_STATE;
    return kitsPaneMetrics(at, {
      view: resolvedKitsView(input.state),
      section: input.kitsSection ?? 'installed',
      filter: input.kitsFilter,
      selected: kitsTab.selected,
      scroll: kitsTab.scroll,
      focusedPane: input.focusedPane,
      loading: isLoadingOrCached(input.state, input.loading),
      spinnerTick: input.spinnerTick ?? 0,
      ascii: input.caps.ascii,
      overlayActive: input.overlay !== null && input.overlay !== undefined,
    });
  }
  const lines = buildActivePaneLines(input, at.pane.width);
  return { contentHeight: lines.length, viewportHeight: at.pane.height };
}

function drawSummaryFactsRow(grid: Grid, y: number, facts: readonly TabSummaryFact[], ascii: boolean): void {
  const sep = ascii ? ' | ' : ' · ';
  let x = 1;
  const limit = grid.columns - 1;
  facts.forEach((fact, index) => {
    if (x >= limit) return;
    if (index > 0) {
      x += grid.putStyled(x, y, sep, THEME.muted, limit - x, ascii);
    }
    if (x >= limit) return;
    x += grid.putStyled(x, y, `${fact.label} `, THEME.muted, limit - x, ascii);
    if (x >= limit) return;
    const style =
      fact.status === 'fail'
        ? THEME.status.fail
        : fact.status === 'warn'
          ? THEME.status.warn
          : fact.status === 'ok'
            ? THEME.status.ok
            : fact.status === 'setup'
              ? THEME.status.setup
              : THEME.heading;
    x += grid.putStyled(x, y, fact.value, style, limit - x, ascii);
  });
}

function drawDiagnosticsSummaryRow(
  grid: Grid,
  y: number,
  filter: DiagnosticsFilter,
  counts: { readonly total: number; readonly issues: number; readonly running: number; readonly repo: number },
  ascii: boolean,
): void {
  const pills: readonly (readonly [DiagnosticsFilter['scope'], string, number])[] = [
    ['all', 'All', counts.total],
    ['issues', 'Issues', counts.issues],
    ['running', 'Running', counts.running],
    ['repo', 'Repo', counts.repo],
  ];
  let x = 1;
  const limit = grid.columns - 1;
  for (const [scope, label, count] of pills) {
    if (x >= limit) break;
    const active = filter.scope === scope;
    const text = active ? `[${label} ${count}]` : ` ${label} ${count} `;
    x += grid.putStyled(x, y, text, active ? THEME.deepAccent : THEME.muted, limit - x, ascii) + 1;
  }
  const query = (filter.query ?? '').trim();
  if (query !== '' && x + 6 < limit) {
    grid.putStyled(x, y, `filter: "${query}"`, THEME.accent, limit - x, ascii);
  }
}

function headerBadgeFor(
  state: ConsoleState,
  loading: boolean,
  spinnerTick: number,
  ascii: boolean,
): { readonly status: BadgeStatus; readonly label: string } {
  if (loading) {
    return { status: 'refreshing', label: `${spinnerFrame(spinnerTick, ascii)} refreshing${ascii ? '...' : '…'}` };
  }
  const reported = state.checks.filter((row) => row.reported);
  const fails = reported.filter((row) => row.status === 'fail').length;
  if (fails > 0) return { status: 'fail', label: `${fails} fail` };
  const warns = reported.filter((row) => row.status === 'warn').length;
  if (warns > 0) return { status: 'warn', label: `${warns} warn` };
  return { status: 'ok', label: 'healthy' };
}

function tabKeyHints(input: ShellLayoutInput): readonly KeyHint[] {
  const ascii = input.caps.ascii;
  const moveKey = ascii ? 'j/k' : '↑↓';
  const focusKey = ascii ? '<-/->' : '←→';
  if (input.activeTab === 'workspaces') {
    if (input.workspaces.found !== null) {
      return [
        { key: 'space', label: 'select' },
        { key: 'enter', label: 'track' },
        { key: 'esc', label: 'cancel' },
      ];
    }
    if (input.workspaces.preview !== null) {
      return [
        { key: 'pgup/dn', label: 'scroll preview' },
        { key: 'enter', label: 'run' },
        { key: 'esc', label: 'cancel' },
      ];
    }
    return [
      { key: '1-6', label: 'tabs' },
      { key: 'space', label: 'select' },
      { key: 'enter', label: 'open' },
      { key: 'b', label: 'batch' },
      { key: 'f', label: 'find' },
      { key: '/', label: 'palette' },
      { key: '?', label: 'help' },
      { key: 'q', label: 'quit' },
    ];
  }
  if (input.focusedPane === 'pane') {
    return [
      { key: moveKey, label: 'scroll' },
      { key: focusKey, label: 'focus' },
      { key: '1-6', label: 'tabs' },
      { key: '/', label: 'palette' },
      { key: 'r', label: 'refresh' },
      { key: '?', label: 'help' },
      { key: input.drilled === true ? 'esc' : 'q', label: input.drilled === true ? 'back' : 'quit' },
    ];
  }
  if (usesKitsView(input)) {
    return [
      { key: '1-6', label: 'tabs' },
      { key: moveKey, label: 'move' },
      { key: 's', label: 'view' },
      { key: 'f', label: 'filter' },
      { key: 'enter', label: 'actions' },
      { key: focusKey, label: 'focus' },
      { key: '/', label: 'palette' },
      { key: 'r', label: 'refresh' },
      { key: '?', label: 'help' },
      { key: input.drilled === true ? 'esc' : 'q', label: input.drilled === true ? 'back' : 'quit' },
    ];
  }
  return [
    { key: '1-6', label: 'tabs' },
    { key: moveKey, label: 'move' },
    { key: 'enter', label: usesHostMatrixView(input) || usesVersionsView(input) ? 'actions' : 'run' },
    { key: focusKey, label: 'focus' },
    { key: '/', label: 'palette' },
    { key: 'r', label: 'refresh' },
    { key: '?', label: 'help' },
    { key: input.drilled === true ? 'esc' : 'q', label: input.drilled === true ? 'back' : 'quit' },
  ];
}

function drawTabItemsList(
  grid: Grid,
  model: TabViewModel,
  tabState: TabScrollState,
  listRect: ShellGeometry['list'],
  focused: boolean,
  loading: boolean,
  spinnerTick: number,
  ascii: boolean,
): void {
  const limit = listRect.width - 1;
  if (loading && model.items.length === 0) {
    const spin = spinnerFrame(spinnerTick, ascii);
    grid.putStyled(1, listRect.top, `${spin} refreshing${ascii ? '...' : '…'}`, THEME.accent, limit - 1, ascii);
    if (listRect.height >= 2) {
      grid.putStyled(
        1,
        listRect.top + 1,
        `Loading workspace checks${ascii ? '...' : '…'}`,
        THEME.muted,
        limit - 1,
        ascii,
      );
    }
    return;
  }
  if (model.items.length === 0) {
    wrap(model.emptyMessage, Math.max(1, limit - 2), ascii)
      .slice(0, listRect.height)
      .forEach((line, index) => {
        grid.putStyled(1, listRect.top + index, line, THEME.muted, limit - 1, ascii);
      });
    return;
  }

  const total = model.items.length;
  const selected = Math.max(0, Math.min(total - 1, tabState.selected));
  const overflowing = total > listRect.height;
  let first = clampScroll(tabState.scroll.list, total, listRect.height);
  if (selected < first) first = selected;
  if (selected >= first + listRect.height) first = selected - listRect.height + 1;
  first = clampScroll(first, total, listRect.height);

  const rowLimit = overflowing ? Math.max(4, limit - 1) : limit;
  const slice = model.items.slice(first, first + listRect.height);

  slice.forEach((item, index) => {
    const itemIndex = first + index;
    const y = listRect.top + index;
    const chosen = itemIndex === selected;
    const rowBg = chosen && focused ? THEME.selection.bg : undefined;
    const withBg = (style: CellStyle | null): CellStyle | null =>
      rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };

    if (chosen && focused) {
      grid.fillRect(0, y, overflowing ? listRect.width - 1 : listRect.width, 1, THEME.selection, ' ', ascii);
    }
    grid.putStyled(
      1,
      y,
      chosen ? (ascii ? '>' : '›') : ' ',
      chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null,
      1,
      ascii,
    );

    const sym = compactSymbol(ROW_STATUS_SYMBOL[item.status], ascii);
    const symW = grid.putStyled(3, y, sym.text, withBg(sym.style), Math.max(0, rowLimit - 3), ascii);

    let x = 4 + symW;
    let rightEdge = rowLimit;

    // Show compact [fix] cue on diagnostic/check rows that have a runnable linked offer.
    if (item.kind === 'check' && item.offer !== undefined && rightEdge - x > 14) {
      const fixTag = '[fix]';
      const tagW = fixTag.length;
      grid.putStyled(rightEdge - tagW, y, fixTag, withBg(THEME.accent), tagW, ascii);
      rightEdge -= tagW + 1;
    }

    const avail = Math.max(0, rightEdge - x);
    const titleBudget =
      item.summary !== '' && avail > 18 ? Math.min(stringWidth(item.title), Math.floor(avail * 0.45)) : avail;
    const textStyle = chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null;
    const titleUsed = grid.putStyled(x, y, truncate(item.title, titleBudget, ascii), textStyle, titleBudget, ascii);
    x += titleUsed;

    if (item.summary !== '' && rightEdge - x >= 4) {
      const sep = ascii ? ' - ' : ' · ';
      x += grid.putStyled(x, y, sep, withBg(THEME.muted), rightEdge - x, ascii);
      if (rightEdge > x) {
        grid.putStyled(x, y, item.summary, withBg(THEME.muted), rightEdge - x, ascii);
      }
    }
  });

  if (overflowing) {
    grid.drawScrollbar(listRect.width - 1, listRect.top, listRect.height, first, total, listRect.height, {
      focused,
      ascii,
    });
  }
}

interface WorkspaceListLine {
  readonly item: number | null;
  readonly draw: (grid: Grid, x: number, y: number, width: number) => void;
}

function drawWorkspacesList(
  grid: Grid,
  ws: WorkspacesTabState,
  listRect: ShellGeometry['list'],
  columns: number,
  focused: boolean,
  ascii: boolean,
): void {
  const extra =
    columns >= PLUGIN_COLUMNS
      ? [
          { title: 'cli', width: 8, pick: (row: ReturnType<typeof cells>) => row.cli },
          { title: 'records', width: 8, pick: (row: ReturnType<typeof cells>) => row.records },
          { title: 'lock', width: 7, pick: (row: ReturnType<typeof cells>) => row.lock },
          { title: 'kits', width: 5, pick: (row: ReturnType<typeof cells>) => row.kits },
          { title: 'plugin', width: 18, pick: (row: ReturnType<typeof cells>) => row.plugin },
        ]
      : [
          { title: 'cli', width: 8, pick: (row: ReturnType<typeof cells>) => row.cli },
          { title: 'records', width: 8, pick: (row: ReturnType<typeof cells>) => row.records },
          { title: 'lock', width: 7, pick: (row: ReturnType<typeof cells>) => row.lock },
          { title: 'kits', width: 5, pick: (row: ReturnType<typeof cells>) => row.kits },
        ];
  const fixed = extra.reduce((sum, column) => sum + column.width + 1, 0);
  const nameWidth = Math.max(8, listRect.width - 9 - fixed);
  const lines: WorkspaceListLine[] = [];
  const mark = (g: Grid, x: number, y: number, chosen: boolean): void => {
    const pointerStyle = chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null;
    g.putStyled(x, y, chosen ? (ascii ? '>' : '›') : ' ', pointerStyle, 1, ascii);
  };

  if (ws.found !== null) {
    const found = ws.found;
    lines.push({
      item: null,
      draw: (g, x, y, w) =>
        g.putStyled(
          x,
          y,
          `FOUND IN ${truncateMiddle(found.folder, Math.max(1, w - 10), ascii)}`,
          THEME.heading,
          w,
          ascii,
        ),
    });
    if (found.roots.length === 0) {
      lines.push({
        item: null,
        draw: (g, x, y, w) => g.putStyled(x + 2, y, 'No workspaces here.', THEME.muted, Math.max(0, w - 2), ascii),
      });
    }
    found.roots.forEach((root, index) => {
      lines.push({
        item: index,
        draw: (g, x, y, w) => {
          const chosen = index === found.cursor;
          if (chosen && focused) g.fillRect(0, y, listRect.width, 1, THEME.selection, ' ', ascii);
          mark(g, x, y, chosen);
          const box = found.tracked.has(index) ? '[=]' : found.selected.has(index) ? '[x]' : '[ ]';
          const rowStyle = chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null;
          g.putStyled(x + 2, y, box, rowStyle, undefined, ascii);
          const note = found.tracked.has(index) ? '  (tracked)' : '';
          g.putStyled(
            x + 6,
            y,
            truncateMiddle(root, Math.max(1, w - 6 - note.length), ascii) + note,
            rowStyle,
            Math.max(0, w - 6),
            ascii,
          );
        },
      });
    });
  } else {
    if (ws.repos.length === 0) {
      lines.push({
        item: null,
        draw: (g, x, y, w) =>
          g.putStyled(x + 2, y, 'No workspaces are tracked yet.', THEME.muted, Math.max(0, w - 2), ascii),
      });
    }
    ws.repos.forEach((row, index) => {
      lines.push({
        item: index,
        draw: (g, x, y) => {
          const chosen = ws.cursor === index;
          const rowBg = chosen && focused ? THEME.selection.bg : undefined;
          const withBg = (style: CellStyle | null): CellStyle | null =>
            rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };
          if (chosen && focused) g.fillRect(0, y, listRect.width, 1, THEME.selection, ' ', ascii);
          mark(g, x, y, chosen);
          g.putStyled(x + 2, y, ws.selected.has(index) ? '[x]' : '[ ]', withBg(null), undefined, ascii);
          const kind = compactSymbol(CLASS_SYMBOL[classify(row)], ascii);
          g.putStyled(x + 6, y, kind.text, withBg(kind.style), undefined, ascii);
          const nameStyle = chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null;
          g.putStyled(x + 8, y, pad(repoLabel(row), nameWidth, ascii), nameStyle, nameWidth, ascii);
          let colAt = x + 8 + nameWidth + 1;
          const values = cells(row);
          for (const column of extra) {
            const cell = column.pick(values);
            if (row.state === 'missing' || row.state === 'unreadable') break;
            const shown = cell.symbol === null ? null : compactSymbol(cell.symbol, ascii);
            if (shown !== null) g.putStyled(colAt, y, shown.text, withBg(shown.style), undefined, ascii);
            if (cell.symbol !== 'unreported' || cell.text !== '—') {
              g.putStyled(colAt + 2, y, cell.text, withBg(null), column.width - 2, ascii);
            }
            colAt += column.width + 1;
          }
          if (row.state === 'missing' || row.state === 'unreadable') {
            g.putStyled(colAt, y, row.state, withBg(THEME.muted), undefined, ascii);
          }
        },
      });
    });
    lines.push({ item: null, draw: () => {} });
    const selectedCount = ws.selected.size;
    lines.push({
      item: null,
      draw: (g, x, y, w) =>
        g.putStyled(
          x,
          y,
          selectedCount === 0 ? 'BATCH: SELECT WORKSPACES' : `BATCH ON ${selectedCount} SELECTED`,
          focused ? THEME.heading : THEME.muted,
          w,
          ascii,
        ),
    });
    if (selectedCount > 0 && ws.choices.length === 0) {
      lines.push({
        item: null,
        draw: (g, x, y, w) =>
          g.putStyled(x + 2, y, 'Nothing to batch on the selection.', THEME.muted, Math.max(0, w - 2), ascii),
      });
    }
    ws.choices.forEach((choice, index) => {
      const item = ws.repos.length + index;
      lines.push({
        item,
        draw: (g, x, y, w) => {
          const chosen = ws.cursor === item;
          const rowBg = chosen && focused ? THEME.selection.bg : undefined;
          if (chosen && focused) g.fillRect(0, y, listRect.width, 1, THEME.selection, ' ', ascii);
          mark(g, x + 1, y, chosen);
          const count = `${choice.repos} ${choice.repos === 1 ? 'repo' : 'repos'}`;
          g.putStyled(
            x + 3,
            y,
            truncate(choice.title, Math.max(1, w - 6 - count.length), ascii),
            chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null,
            undefined,
            ascii,
          );
          g.putStyled(
            x + w - 1 - count.length,
            y,
            count,
            rowBg !== undefined ? { ...THEME.muted, bg: rowBg } : THEME.muted,
            undefined,
            ascii,
          );
        },
      });
    });
    lines.push({
      item: null,
      draw: (g, x, y, w) => g.putStyled(x, y, 'MORE', focused ? THEME.heading : THEME.muted, w, ascii),
    });
    const find = ws.repos.length + ws.choices.length;
    lines.push({
      item: find,
      draw: (g, x, y, w) => {
        const chosen = ws.cursor === find;
        if (chosen && focused) g.fillRect(0, y, listRect.width, 1, THEME.selection, ' ', ascii);
        mark(g, x + 1, y, chosen);
        g.putStyled(
          x + 3,
          y,
          FIND_TITLE,
          chosen ? (focused ? THEME.selection : THEME.selectionInactive) : null,
          Math.max(0, w - 4),
          ascii,
        );
      },
    });
  }

  if (ws.found === null) {
    let colAt = 9 + nameWidth + 1;
    grid.putStyled(9, listRect.top, 'workspace', THEME.muted, nameWidth, ascii);
    for (const column of extra) {
      grid.putStyled(colAt, listRect.top, column.title, THEME.muted, column.width, ascii);
      colAt += column.width + 1;
    }
  }
  const viewport = ws.found === null ? Math.max(0, listRect.height - 1) : listRect.height;
  const startY = ws.found === null ? listRect.top + 1 : listRect.top;
  const cursor = ws.found === null ? ws.cursor : ws.found.cursor;
  const cursorLine = lines.findIndex((line) => line.item === cursor);
  const first = cursorLine < viewport ? 0 : Math.min(cursorLine - viewport + 1, Math.max(0, lines.length - viewport));
  lines.slice(first, first + viewport).forEach((line, index) => line.draw(grid, 1, startY + index, listRect.width - 2));
}

function activePaneScroll(input: ShellLayoutInput): number {
  switch (input.activeTab) {
    case 'overview':
      return input.overview.scroll.pane;
    case 'hosts':
      return (input.hosts ?? DEFAULT_TAB_STATE).scroll.pane;
    case 'kits':
      return (input.kits ?? DEFAULT_TAB_STATE).scroll.pane;
    case 'versions':
      return (input.versions ?? DEFAULT_TAB_STATE).scroll.pane;
    case 'diagnostics':
      return (input.diagnostics ?? DEFAULT_DIAG_STATE).scroll.pane;
    case 'workspaces':
      return input.workspaces.paneScroll;
  }
}

/** Renders the complete 6-tab console shell frame (plus any active overlay modal) into a `Grid`. */
export function layoutShell(input: ShellLayoutInput): Grid {
  const { state, caps, columns, rows } = input;
  const ascii = caps.ascii;
  const loading = isLoadingOrCached(state, input.loading);
  const spinnerTick = input.spinnerTick ?? 0;
  const safeOffers = loading ? [] : input.offers;
  const grid = canvas(columns, rows, ascii);
  const at = activeTabGeometry(input);

  if (at === null) {
    grid.putStyled(
      0,
      0,
      `Terminal too small (need ${MIN_COLUMNS}${ascii ? 'x' : '×'}${MIN_ROWS})`,
      THEME.status.warn,
      undefined,
      ascii,
    );
    return grid;
  }

  // Row 0: Compact header bar
  const subtitle =
    input.activeTab === 'workspaces' || !input.hasRepo || state.root === null
      ? 'All Workspaces'
      : truncateMiddle(state.root, Math.max(16, Math.floor(columns * 0.4)), ascii);
  const meta =
    columns >= SIDE_BY_SIDE && state.repo !== null
      ? `v${state.running.version} (repo ${state.repo.version})`
      : `v${state.running.version}`;
  drawHeaderBar(grid, 0, {
    title: 'ia',
    subtitle,
    meta,
    badge: headerBadgeFor(state, loading, spinnerTick, ascii),
    ascii,
  });

  // Row 1: Pill TabBar
  drawTabBar(grid, 1, {
    activeTab: input.activeTab,
    state,
    repos: input.workspaces.repos,
    hasRepo: input.hasRepo,
    ascii,
  });

  const overlayActive = input.overlay !== null && input.overlay !== undefined;
  const horizontal = ascii ? '-' : '─';

  if (usesHostMatrixView(input)) {
    const hostTab = input.hosts ?? DEFAULT_TAB_STATE;
    drawHostsView(grid, at, {
      matrix: resolvedHostMatrix(state),
      selected: hostTab.selected,
      scroll: hostTab.scroll,
      focusedPane: input.focusedPane,
      loading,
      spinnerTick,
      ascii,
      overlayActive,
    });

    // Bottom divider
    grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
    if (at.split !== null) grid.putStyled(at.split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);
  } else if (usesVersionsView(input)) {
    const versionsTab = input.versions ?? DEFAULT_TAB_STATE;
    drawVersionsView(grid, at, {
      view: resolvedVersionsView(state),
      selected: versionsTab.selected,
      scroll: versionsTab.scroll,
      focusedPane: input.focusedPane,
      loading,
      spinnerTick,
      ascii,
      overlayActive,
    });

    // Bottom divider
    grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
    if (at.split !== null) grid.putStyled(at.split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);
  } else if (usesKitsView(input)) {
    const kitsTab = input.kits ?? DEFAULT_TAB_STATE;
    drawKitsView(grid, at, {
      view: resolvedKitsView(state),
      section: input.kitsSection ?? 'installed',
      filter: input.kitsFilter,
      selected: kitsTab.selected,
      scroll: kitsTab.scroll,
      focusedPane: input.focusedPane,
      loading,
      spinnerTick,
      ascii,
      overlayActive,
    });

    // Bottom divider
    grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
    if (at.split !== null) grid.putStyled(at.split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);
  } else {
    // Rows 2..dividerRow - 1: Tab summary strip
    const model = activeModel(input);
    if (input.activeTab === 'overview') {
      if (state.areas.length === 0 && loading) {
        const spin = spinnerFrame(spinnerTick, ascii);
        const pillW = grid.drawPill(
          1,
          2,
          `${spin} refreshing${ascii ? '...' : '…'}`,
          THEME.badge.refreshing,
          ascii,
          Math.min(24, columns - 2),
        );
        grid.putStyled(
          2 + pillW,
          2,
          `Loading workspace diagnostics${ascii ? '...' : '…'}`,
          THEME.muted,
          columns - 3 - pillW,
          ascii,
        );
      } else if (state.areas.length === 0) {
        grid.putStyled(1, 2, 'No workspace areas reported.', THEME.muted, columns - 2, ascii);
      } else {
        const cell = Math.floor((columns - 1) / 3);
        const titleWidth = [0, 1, 2].map((column) =>
          Math.max(0, ...state.areas.filter((_, index) => index % 3 === column).map((area) => stringWidth(area.title))),
        );
        state.areas.slice(0, at.summaryRows * 3).forEach((area, index) => {
          const x = 1 + (index % 3) * cell;
          const y = at.summaryTop + Math.floor(index / 3);
          const end = x + cell - 1;
          grid.putStyled(x, y, area.title, THEME.heading, end - x, ascii);
          let cursor = x + titleWidth[index % 3]! + 1;
          const symbolName = AREA_SYMBOL[area.status];
          const sym = statusSymbol(symbolName, ascii);
          cursor += grid.putStyled(cursor, y, sym.text, styleForSymbol(symbolName), end - cursor, ascii) + 1;
          const summary = area.status === 'absent' ? 'not reported' : area.summary;
          grid.putStyled(cursor, y, summary, area.status === 'absent' ? THEME.muted : null, end - cursor, ascii);
        });
      }
    } else if (input.activeTab === 'workspaces') {
      const lines = summaryLines(input.workspaces.summary, ascii, Math.max(1, columns - 2));
      lines.slice(0, at.summaryRows).forEach((line, index) => {
        grid.putStyled(1, at.summaryTop + index, line, THEME.heading, columns - 2, ascii);
      });
    } else if (input.activeTab === 'diagnostics') {
      const diagState = input.diagnostics ?? DEFAULT_DIAG_STATE;
      const diagModel = diagnosticsTabModel(state, safeOffers, diagState.filter);
      drawDiagnosticsSummaryRow(grid, at.summaryTop, diagModel.filter, diagModel.counts, ascii);
    } else if (model !== null) {
      drawSummaryFactsRow(grid, at.summaryTop, model.summaryFacts, ascii);
    }

    // Split-pane focus-aware dividers
    const effectiveFocus: FocusPane = overlayActive
      ? input.focusedPane
      : input.activeTab === 'workspaces' && input.workspaces.found !== null
        ? 'list'
        : input.focusedPane;
    const listFocused = effectiveFocus === 'list' && !overlayActive;
    const paneFocused = effectiveFocus === 'pane' && !overlayActive;

    const listTitle =
      input.activeTab === 'overview'
        ? 'OFFERS'
        : input.activeTab === 'hosts'
          ? 'HOSTS & PLUGINS'
          : input.activeTab === 'kits'
            ? 'KITS & LOCK'
            : input.activeTab === 'versions'
              ? 'VERSIONS'
              : input.activeTab === 'diagnostics'
                ? 'CHECKS'
                : input.workspaces.found !== null
                  ? 'FOUND'
                  : 'WORKSPACES';
    const paneTitle = input.activeTab === 'workspaces' && input.workspaces.preview !== null ? 'PREVIEW' : 'DETAILS';

    if (at.split !== null) {
      drawFocusDivider(grid, 0, at.dividerRow, at.split, listTitle, listFocused, ascii);
      grid.putStyled(at.split, at.dividerRow, ascii ? '+' : '┬', THEME.border, 1, ascii);
      drawFocusDivider(grid, at.split + 1, at.dividerRow, columns - at.split - 1, paneTitle, paneFocused, ascii);
      for (let y = at.list.top; y < at.list.top + at.list.height; y += 1) {
        grid.putStyled(at.split, y, ascii ? '|' : '│', THEME.border, 1, ascii);
      }
    } else {
      drawFocusDivider(grid, 0, at.dividerRow, columns, listTitle, listFocused, ascii);
      drawFocusDivider(grid, 0, at.pane.top - 1, columns, paneTitle, paneFocused, ascii);
    }

    // Bottom divider
    grid.putStyled(0, rows - 2, horizontal.repeat(columns), THEME.border, undefined, ascii);
    if (at.split !== null) grid.putStyled(at.split, rows - 2, ascii ? '+' : '┴', THEME.border, 1, ascii);

    // Left/top list pane
    if (input.activeTab === 'overview') {
      if (loading && safeOffers.length === 0) {
        const spin = spinnerFrame(spinnerTick, ascii);
        const limit = at.list.width - 1;
        grid.putStyled(1, at.list.top, `${spin} refreshing${ascii ? '...' : '…'}`, THEME.accent, limit - 1, ascii);
        if (at.list.height >= 2) {
          grid.putStyled(
            1,
            at.list.top + 1,
            `Loading workspace checks${ascii ? '...' : '…'}`,
            THEME.muted,
            limit - 1,
            ascii,
          );
        }
        if (at.list.height >= 3) {
          grid.putStyled(1, at.list.top + 2, 'Actions unlock when fresh checks finish.', THEME.muted, limit - 1, ascii);
        }
      } else {
        const lines = listLines(safeOffers);
        const first = listScroll(safeOffers, input.overview.selected, at.list.height, input.overview.scroll.list);
        lines.slice(first, first + at.list.height).forEach((line, index) => {
          const y = at.list.top + index;
          const limit = at.list.width - 1;
          if (line.offer === null) {
            grid.putStyled(1, y, line.text, listFocused ? THEME.heading : THEME.muted, limit - 1, ascii);
            return;
          }
          const offer = safeOffers[line.offer]!;
          const chosen = line.offer === input.overview.selected;
          const rowBg = chosen && listFocused ? THEME.selection.bg : undefined;
          if (chosen && listFocused) {
            grid.fillRect(0, y, at.list.width, 1, THEME.selection, ' ', ascii);
          }
          const pointerStyle: CellStyle | null = chosen
            ? listFocused
              ? THEME.selection
              : THEME.selectionInactive
            : null;
          grid.putStyled(1, y, chosen ? (ascii ? '>' : '›') : ' ', pointerStyle, 1, ascii);
          const sym = offerSymbol(offer, state, ascii);
          const symStyle: CellStyle = rowBg !== undefined ? { ...sym.style, bg: rowBg } : sym.style;
          const width = grid.putStyled(3, y, sym.text, symStyle, limit - 3, ascii);
          const textStyle: CellStyle | null = chosen
            ? listFocused
              ? THEME.selection
              : THEME.selectionInactive
            : offer.disabled !== undefined
              ? THEME.muted
              : null;
          grid.putStyled(4 + width, y, line.text, textStyle, limit - 4 - width, ascii);
        });
      }
    } else if (input.activeTab === 'workspaces') {
      drawWorkspacesList(grid, input.workspaces, at.list, columns, listFocused, ascii);
    } else if (model !== null) {
      const tabState =
        input.activeTab === 'hosts'
          ? (input.hosts ?? DEFAULT_TAB_STATE)
          : input.activeTab === 'kits'
            ? (input.kits ?? DEFAULT_TAB_STATE)
            : input.activeTab === 'versions'
              ? (input.versions ?? DEFAULT_TAB_STATE)
              : (input.diagnostics ?? DEFAULT_DIAG_STATE);
      drawTabItemsList(grid, model, tabState, at.list, listFocused, loading, spinnerTick, ascii);
    }

    // Right/bottom scrollable detail/preview pane (in EVERY tab)
    const paneLines = buildActivePaneLines(input, at.pane.width);
    const paneStart = clampScroll(activePaneScroll(input), paneLines.length, at.pane.height);
    paneLines.slice(paneStart, paneStart + at.pane.height).forEach((line, index) => {
      grid.putStyled(at.pane.left, at.pane.top + index, line.text, line.style, at.pane.width, ascii);
    });
    grid.drawScrollbar(columns - 1, at.pane.top, at.pane.height, paneStart, paneLines.length, at.pane.height, {
      focused: paneFocused,
      ascii,
    });
  }

  // Status / message / refreshing badge on lower divider
  if (input.message !== null) {
    grid.putStyled(2, rows - 2, ` ${input.message} `, THEME.status.warn, columns - 4, ascii);
  } else if (loading) {
    const spin = spinnerFrame(spinnerTick, ascii);
    grid.putStyled(
      2,
      rows - 2,
      ` ${spin} refreshing${ascii ? '...' : '…'} `,
      THEME.badge.refreshing,
      columns - 4,
      ascii,
    );
  }

  // Footer: cursor-aware inline prompt or key hint bar
  const pasteSuppressed = input.pasteSuppressed === true;
  if (input.prompt === null) {
    drawKeyBar(grid, rows - 1, {
      hints: tabKeyHints(input),
      ...(pasteSuppressed ? { notice: pasteSuppressedText(ascii) } : {}),
      ascii,
    });
  } else {
    const { label, value, error } = input.prompt;
    const cursor = input.prompt.cursor ?? graphemes(value).length;
    drawTextPrompt(grid, rows - 1, {
      label,
      value,
      cursor,
      error,
      pasteSuppressed,
      pasteSuppressedText: pasteSuppressedText(ascii),
      ascii,
      color: caps.color,
    });
  }

  // Top overlay layer (renders cleanly on top with opaque interior clearing)
  if (input.overlay !== null && input.overlay !== undefined) {
    switch (input.overlay.kind) {
      case 'help':
        drawHelpModal(grid, {
          scroll: input.overlay.scroll,
          drilled: input.drilled,
          ascii,
          color: caps.color,
          pasteSuppressed,
        });
        break;
      case 'palette':
        drawPaletteModal(grid, {
          query: input.overlay.query,
          items: input.overlay.items,
          selected: input.overlay.selected,
          scroll: input.overlay.scroll,
          ascii,
          color: caps.color,
          loading,
          pasteSuppressed,
        });
        break;
      case 'execution':
        drawExecutionModal(grid, {
          ...input.overlay.execution,
          ascii,
          color: caps.color,
          pasteSuppressed: input.overlay.execution.pasteSuppressed ?? pasteSuppressed,
        });
        break;
      case 'host-action':
        drawHostActionModal(grid, {
          row: input.overlay.row,
          selected: input.overlay.selected,
          scroll: input.overlay.scroll,
          ascii,
          color: caps.color,
          pasteSuppressed,
        });
        break;
      case 'version-action':
        drawVersionActionModal(grid, {
          layerId: input.overlay.layerId,
          view: resolvedVersionsView(state),
          actions: input.overlay.actions,
          selected: input.overlay.selected,
          scroll: input.overlay.scroll,
          ascii,
          color: caps.color,
          pasteSuppressed,
        });
        break;
      case 'kit-action':
        drawKitActionModal(grid, {
          targetTitle: input.overlay.targetTitle,
          targetSummary: input.overlay.targetSummary,
          conflicts: input.overlay.conflicts,
          actions: input.overlay.actions,
          selected: input.overlay.selected,
          scroll: input.overlay.scroll,
          ascii,
          color: caps.color,
          pasteSuppressed,
        });
        break;
    }
  }

  return grid;
}
