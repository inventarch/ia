/**
 * Pure renderer, detail inspector, and action-picker modal for the `Hosts` console tab (Stage B / M3).
 *
 * Consumes the shared read-only `HostMatrix` contract from `../host-status.js` and converts any chosen `HostAction`
 * into a standard `Offer` via `hostActionToOffer` so `app.ts` executes every host action through the unified
 * Decision 2 `runOfferInline` preview/confirm/streaming drawer with zero duplicated execution logic.
 *
 * Zero third-party dependencies; honors color, `NO_COLOR`, `--ascii` (strictly printable ASCII only), minimum `80×20`
 * stacked and `100+` / `140+` side-by-side layouts, focus chrome (`drawFocusDivider` / `focusChromeFor`), proportional
 * scrollbars, and cell-level control-character sanitization via `Grid` / `sanitize()`.
 */
import { displayFix } from '../fix.js';
import type { HostAction, HostMatrix, HostMatrixRow, HostModeState } from '../host-status.js';
import { clampScroll, maxScrollOffset } from './focus.js';
import type { Grid } from './grid.js';
import { sanitize } from './grid.js';
import type { FocusPane, PaneMetrics } from './layout-repo.js';
import { drawFocusDivider, pasteSuppressedText } from './layout-repo.js';
import type { ShellGeometry } from './layout-shell.js';
import type { ModalMetrics } from './modal.js';
import { centeredRect } from './modal.js';
import type { Offer } from './offers.js';
import type { CellStyle, Theme } from './theme.js';
import { spinnerFrame, THEME } from './theme.js';
import { graphemes, pad, stringWidth, truncate } from './width.js';

/** Styled single line in a scrollable detail inspector pane. */
export interface PaneLine {
  readonly text: string;
  readonly style: CellStyle | null;
}

export interface HostsViewOptions {
  readonly matrix: HostMatrix | null;
  readonly selected: number;
  readonly scroll: { readonly list: number; readonly pane: number };
  readonly focusedPane: FocusPane;
  readonly loading?: boolean | undefined;
  readonly spinnerTick?: number | undefined;
  readonly ascii?: boolean | undefined;
  /** True when a modal overlay is drawn above the view, suppressing active focus chrome on the underlying panes. */
  readonly overlayActive?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

export interface HostActionModalOptions {
  readonly row: HostMatrixRow;
  readonly selected: number;
  readonly scroll?: number | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

type PluginState = HostMatrixRow['plugin']['state'];

interface BadgePresentation {
  readonly glyph: string;
  readonly style: CellStyle;
}

interface TableColumns {
  readonly hostWidth: number;
  readonly bootstrapWidth: number;
  readonly localWidth: number;
  readonly pluginWidth: number;
  readonly mode: 'compact' | 'medium' | 'wide';
}

const ATTENTION_STATES: ReadonlySet<string> = new Set(['stale', 'drift', 'outdated', 'conflict']);
const CONFIGURED_MODES: ReadonlySet<HostModeState> = new Set([
  'current',
  'registered',
  'outdated',
  'stale',
  'drift',
  'conflict',
]);

const ASCII_REPLACEMENTS: readonly (readonly [string, string])[] = [
  ['…', '...'],
  ['·', '-'],
  ['→', '->'],
  ['←', '<-'],
  ['↑', '^'],
  ['↓', 'v'],
  ['—', '-'],
  ['–', '-'],
  ['×', 'x'],
  ['›', '>'],
  ['✔', '+'],
  ['✖', 'x'],
  ['▲', '!'],
  ['○', 'o'],
  ['•', '*'],
  ['◆', '*'],
];

const DEFAULT_BUNDLE_GUIDANCE: Readonly<Record<string, string>> = {
  gemini: 'Install or update via the Gemini CLI marketplace bundle (hosts/gemini/ia). Detected read-only here.',
  antigravity:
    'Install or update via the Google Antigravity marketplace bundle (hosts/antigravity/ia). Detected read-only here.',
};

function formatText(text: string, ascii: boolean): string {
  const clean = sanitize(text, ascii);
  if (!ascii) return clean;
  return ASCII_REPLACEMENTS.reduce((out, [from, to]) => out.replaceAll(from, to), clean);
}

function wrapLine(text: string, width: number, ascii: boolean): string[] {
  const clean = formatText(text, ascii);
  if (width <= 0) return [''];
  if (clean === '') return [''];
  if (stringWidth(clean) <= width) return [clean];

  const indentMatch = /^( +)/.exec(clean);
  const indent = indentMatch !== null ? indentMatch[1]!.slice(0, Math.min(8, Math.floor(width / 4))) : '';
  const body = indent !== '' ? clean.slice(indentMatch![1]!.length) : clean;
  const words = body.split(' ');
  const lines: string[] = [];
  let current = indent;

  const pushHardWrapped = (token: string): void => {
    let part = '';
    let used = 0;
    const budget = Math.max(1, width - stringWidth(indent));
    for (const cluster of graphemes(token)) {
      const w = stringWidth(cluster);
      if (used + w > budget && part !== '') {
        lines.push(indent + part);
        part = cluster;
        used = w;
      } else {
        part += cluster;
        used += w;
      }
    }
    if (part !== '') current = indent + part;
  };

  for (const word of words) {
    if (word === '') continue;
    const candidate = current === indent ? indent + word : `${current} ${word}`;
    if (stringWidth(candidate) <= width) {
      current = candidate;
    } else {
      if (current !== indent) {
        lines.push(current);
        current = indent;
      }
      if (stringWidth(indent + word) <= width) {
        current = indent + word;
      } else {
        pushHardWrapped(word);
      }
    }
  }
  if (current !== indent || lines.length === 0) lines.push(current);
  return lines;
}

function modeBadge(state: HostModeState, ascii: boolean, theme: Theme): BadgePresentation {
  switch (state) {
    case 'current':
    case 'registered':
      return { glyph: ascii ? '+' : '✔', style: theme.status.ok };
    case 'outdated':
    case 'stale':
    case 'drift':
      return { glyph: ascii ? '!' : '▲', style: theme.status.warn };
    case 'conflict':
      return { glyph: ascii ? '!' : '▲', style: theme.status.fail };
    case 'absent':
      return { glyph: ascii ? 'o' : '○', style: theme.status.setup };
    case 'unsupported':
    case 'unavailable':
    case 'planned':
      return { glyph: ascii ? '-' : '—', style: theme.status.unreported };
  }
}

function pluginBadge(state: PluginState, ascii: boolean, theme: Theme): BadgePresentation {
  switch (state) {
    case 'installed':
      return { glyph: ascii ? '+' : '✔', style: theme.status.ok };
    case 'detected':
      return { glyph: ascii ? '+' : '✔', style: theme.status.info };
    case 'outdated':
      return { glyph: ascii ? '!' : '▲', style: theme.status.warn };
    case 'absent':
      return { glyph: ascii ? 'o' : '○', style: theme.status.setup };
    case 'none':
      return { glyph: ascii ? '-' : '—', style: theme.status.unreported };
  }
}

function modeDisplayLabel(state: HostModeState, mode: TableColumns['mode'], forLocal: boolean): string {
  if (mode === 'compact') {
    switch (state) {
      case 'current':
        return 'curr';
      case 'registered':
        return 'reg';
      case 'outdated':
        return 'outd';
      case 'stale':
        return 'stale';
      case 'drift':
        return 'drift';
      case 'conflict':
        return 'cnfl';
      case 'absent':
        return 'abs';
      case 'unsupported':
        return 'n/a';
      case 'unavailable':
        return 'n/a';
      case 'planned':
        return 'plan';
    }
  }
  switch (state) {
    case 'current':
      return 'current';
    case 'registered':
      return 'registered';
    case 'outdated':
      return 'outdated';
    case 'stale':
      return 'stale';
    case 'drift':
      return 'drift';
    case 'conflict':
      return 'conflict';
    case 'absent':
      return 'absent';
    case 'unsupported':
      return forLocal ? (mode === 'wide' ? 'bootstrap only' : 'boot only') : 'unsupported';
    case 'unavailable':
      return 'no repo';
    case 'planned':
      return 'planned';
  }
}

function pluginDisplayLabel(state: PluginState, mode: TableColumns['mode']): string {
  if (mode === 'compact') {
    switch (state) {
      case 'installed':
        return 'inst';
      case 'detected':
        return 'det';
      case 'outdated':
        return 'outd';
      case 'absent':
        return 'abs';
      case 'none':
        return 'none';
    }
  }
  return state;
}

function inspectorModeLabel(state: HostModeState): string {
  switch (state) {
    case 'current':
      return 'Current';
    case 'registered':
      return 'Registered';
    case 'outdated':
      return 'Outdated';
    case 'stale':
      return 'Stale';
    case 'drift':
      return 'Drift detected';
    case 'conflict':
      return 'Conflict';
    case 'absent':
      return 'Not configured';
    case 'unsupported':
      return 'Not supported';
    case 'unavailable':
      return 'Unavailable (no workspace open)';
    case 'planned':
      return 'Planned';
  }
}

function inspectorPluginLabel(state: PluginState): string {
  switch (state) {
    case 'installed':
      return 'Installed';
    case 'detected':
      return 'Detected';
    case 'outdated':
      return 'Outdated';
    case 'absent':
      return 'Not installed';
    case 'none':
      return 'None';
  }
}

function formatStateSummary(stateText: string, summary: string, ascii: boolean): string {
  const cleanSummary = formatText(summary.trim(), ascii);
  if (cleanSummary === '' || cleanSummary.toLowerCase() === stateText.toLowerCase()) {
    return stateText;
  }
  if (cleanSummary.toLowerCase().startsWith(stateText.toLowerCase())) {
    return cleanSummary[0]!.toUpperCase() + cleanSummary.slice(1);
  }
  const sep = ascii ? ' - ' : ' — ';
  return `${stateText}${sep}${cleanSummary}`;
}

function fileActionStyle(action: string, theme: Theme): CellStyle | null {
  switch (action.toLowerCase()) {
    case 'conflict':
    case 'missing':
    case 'no-receipt':
      return theme.status.fail;
    case 'update':
    case 'outdated':
    case 'drift':
    case 'stale':
    case 'modified':
      return theme.status.warn;
    case 'create':
      return theme.status.setup;
    case 'unchanged':
    case 'current':
    case 'present':
      return theme.muted;
    default:
      return null;
  }
}

function hostNeedsAttention(row: HostMatrixRow): boolean {
  return (
    ATTENTION_STATES.has(row.bootstrap.state) ||
    ATTENTION_STATES.has(row.local.state) ||
    ATTENTION_STATES.has(row.plugin.state)
  );
}

function hostStatusPillStyle(status: HostMatrixRow['status'], theme: Theme): CellStyle {
  switch (status) {
    case 'supported':
      return theme.badge.ok;
    case 'partial':
      return theme.badge.info;
    case 'planned':
      return theme.badge.unknown;
  }
}

function clampSelectedIndex(hosts: readonly HostMatrixRow[], selected: number): number {
  if (hosts.length === 0) return 0;
  return Math.max(0, Math.min(hosts.length - 1, Math.trunc(selected)));
}

function computeTableColumns(usableWidth: number): TableColumns {
  const contentWidth = Math.max(20, usableWidth - 3); // 3 single-column gaps between 4 columns
  if (contentWidth >= 68) {
    const hostWidth = 20;
    const bootstrapWidth = 18;
    const localWidth = 17;
    const pluginWidth = Math.max(11, contentWidth - hostWidth - bootstrapWidth - localWidth);
    return { hostWidth, bootstrapWidth, localWidth, pluginWidth, mode: 'wide' };
  }
  if (contentWidth >= 50) {
    const bootstrapWidth = 12;
    const localWidth = 12;
    const pluginWidth = 11;
    const hostWidth = Math.max(14, contentWidth - bootstrapWidth - localWidth - pluginWidth);
    return { hostWidth, bootstrapWidth, localWidth, pluginWidth, mode: 'medium' };
  }
  const pluginWidth = Math.max(6, Math.min(7, Math.floor(contentWidth * 0.19)));
  const localWidth = Math.max(7, Math.min(8, Math.floor(contentWidth * 0.21)));
  const bootstrapWidth = Math.max(8, Math.min(9, Math.floor(contentWidth * 0.24)));
  const hostWidth = Math.max(8, contentWidth - bootstrapWidth - localWidth - pluginWidth);
  return { hostWidth, bootstrapWidth, localWidth, pluginWidth, mode: 'compact' };
}

/**
 * Converts a capability-scoped `HostAction` into a standard console `Offer` so `app.ts` executes every Host tab action
 * through the exact Decision 2 `runOfferInline` preview/confirm/streaming drawer with zero duplicated runner code.
 */
export function hostActionToOffer(row: HostMatrixRow, action: HostAction): Offer {
  return {
    id: `host-action:${action.id}`,
    answers: ['host'],
    title: `${row.label} — ${action.title}`,
    explain: action.explain,
    steps: [action.fix],
    changes: [...action.changes],
    group: action.recommended ? 'setup' : 'more',
    area: 'host',
    writesTo: [action.fix.writesTo],
    batchable: action.fix.writesTo === 'repo',
  };
}

/** Counts hosts carrying any `stale`, `drift`, `outdated`, or `conflict` mode/plugin state for the Hosts tab badge. */
export function hostsAttentionCount(matrix: HostMatrix | null): number {
  if (matrix === null) return 0;
  return matrix.hosts.filter(hostNeedsAttention).length;
}

/** Compact summary strip line(s) for the `Hosts` tab header area. */
export function hostMatrixSummaryLines(matrix: HostMatrix | null, loading: boolean, ascii: boolean): readonly string[] {
  const ellipsis = ascii ? '...' : '…';
  if (loading && matrix === null) {
    return [`Inspecting hosts${ellipsis}`];
  }
  if (matrix === null) {
    return ['Host status unavailable.'];
  }

  const sep = ascii ? ' | ' : ' · ';
  const attention = hostsAttentionCount(matrix);
  const pluginsPresent = matrix.hosts.filter(
    (row) => row.plugin.state === 'installed' || row.plugin.state === 'outdated' || row.plugin.state === 'detected',
  ).length;

  if (matrix.root === null) {
    const parts = [
      'No workspace',
      `Plugins ${pluginsPresent}`,
      attention > 0 ? `${attention} ${attention === 1 ? 'host needs' : 'hosts need'} attention` : 'User-only mode',
    ];
    if (loading) parts.push(`refreshing${ellipsis}`);
    return [parts.join(sep)];
  }

  const bootSupported = matrix.hosts.filter((row) => row.bootstrap.supported).length;
  const bootConfigured = matrix.hosts.filter(
    (row) => row.bootstrap.supported && CONFIGURED_MODES.has(row.bootstrap.state),
  ).length;
  const localSupported = matrix.hosts.filter((row) => row.local.supported).length;
  const localConfigured = matrix.hosts.filter(
    (row) => row.local.supported && CONFIGURED_MODES.has(row.local.state),
  ).length;

  const tail = loading
    ? `refreshing${ellipsis}`
    : attention > 0
      ? `${attention} ${attention === 1 ? 'host needs' : 'hosts need'} attention`
      : bootConfigured === 0 && localConfigured === 0
        ? 'No workspace hosts configured'
        : 'No drift';

  return [
    [
      `Bootstrap ${bootConfigured}/${bootSupported}`,
      `Local ${localConfigured}/${localSupported}`,
      `Plugins ${pluginsPresent}`,
      tail,
    ].join(sep),
  ];
}

/**
 * Builds the scrollable right-hand detail inspector lines for the selected host:
 * header + status pill, Committed Bootstrap (recommended first), Local Workspace, User Plugin / Bundle, and
 * Available Actions. Strictly honors capability boundaries (Copilot bootstrap-only, Claude-only `--user`, Cursor
 * planned with 0 actions, workspace-absent notice) and sanitizes all untrusted text.
 */
export function hostDetailLines(
  row: HostMatrixRow | undefined,
  width: number,
  ascii: boolean,
  options?: { readonly root?: string | null | undefined; readonly theme?: Theme | undefined },
): readonly PaneLine[] {
  const theme = options?.theme ?? THEME;
  const safeWidth = Math.max(12, Math.floor(width));

  if (row === undefined) {
    return wrapLine('Select a host to inspect its configuration.', safeWidth, ascii).map((text) => ({
      text,
      style: theme.muted,
    }));
  }

  const out: PaneLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, safeWidth, ascii)) {
      out.push({ text: line, style });
    }
  };

  // 1. Header with status pill (`supported` / `partial` / `planned`)
  const pill = `[${row.status}]`;
  const cleanLabel = formatText(row.label, ascii);
  const labelBudget = Math.max(4, safeWidth - stringWidth(pill) - 2);
  const headerText = `${truncate(cleanLabel, labelBudget, ascii)}  ${pill}`;
  out.push({ text: headerText, style: theme.heading });

  // 2. COMMITTED BOOTSTRAP (recommended first)
  out.push({ text: '', style: null });
  out.push({
    text: row.bootstrap.supported ? 'COMMITTED BOOTSTRAP (recommended)' : 'COMMITTED BOOTSTRAP',
    style: theme.heading,
  });

  const bootBadge = modeBadge(row.bootstrap.state, ascii, theme);
  if (!row.bootstrap.supported) {
    const label =
      row.status === 'planned' || row.bootstrap.state === 'planned'
        ? 'Planned'
        : formatText(row.bootstrap.summary || 'Not supported', ascii);
    pushWrapped(`${bootBadge.glyph} ${label}`, theme.muted);
  } else {
    const bootSummary = formatStateSummary(inspectorModeLabel(row.bootstrap.state), row.bootstrap.summary, ascii);
    pushWrapped(`${bootBadge.glyph} ${bootSummary}`, bootBadge.style);
    if (row.bootstrap.pinnedDoorVersion !== null && row.bootstrap.pinnedDoorVersion !== '') {
      pushWrapped(
        `  Pinned door: @inventarch/mcp-door@${formatText(row.bootstrap.pinnedDoorVersion, ascii)}`,
        theme.accent,
      );
    }
    for (const file of row.bootstrap.files) {
      const actionTag = `[${formatText(file.action, ascii)}]`;
      const kindSuffix = file.kind !== '' ? ` (${formatText(file.kind, ascii)})` : '';
      pushWrapped(`  ${actionTag} ${formatText(file.path, ascii)}${kindSuffix}`, fileActionStyle(file.action, theme));
    }
    if (row.bootstrap.detail !== null && row.bootstrap.detail !== '') {
      const detailStyle =
        row.bootstrap.state === 'conflict'
          ? theme.status.fail
          : ATTENTION_STATES.has(row.bootstrap.state)
            ? theme.status.warn
            : theme.muted;
      pushWrapped(`  ${row.bootstrap.detail}`, detailStyle);
    }
  }

  // 3. LOCAL WORKSPACE
  out.push({ text: '', style: null });
  out.push({ text: 'LOCAL WORKSPACE', style: theme.heading });

  const localBadge = modeBadge(row.local.state, ascii, theme);
  if (!row.local.supported) {
    if (row.status === 'planned' || row.local.state === 'planned') {
      pushWrapped(`${localBadge.glyph} Planned`, theme.muted);
    } else if (row.id === 'copilot') {
      pushWrapped(`${localBadge.glyph} Not supported — GitHub Copilot uses Committed Bootstrap only`, theme.muted);
    } else {
      const suffix = row.local.summary !== '' ? ` — ${row.local.summary}` : '';
      pushWrapped(`${localBadge.glyph} Not supported${suffix}`, theme.muted);
    }
  } else {
    const localSummary = formatStateSummary(inspectorModeLabel(row.local.state), row.local.summary, ascii);
    pushWrapped(`${localBadge.glyph} ${localSummary}`, localBadge.style);
    if (row.local.mcpPath !== null && row.local.mcpPath !== '') {
      pushWrapped(`  MCP config: ${formatText(row.local.mcpPath, ascii)}`, null);
    }
    for (const file of row.local.files) {
      pushWrapped(
        `  [${formatText(file.action, ascii)}] ${formatText(file.path, ascii)}`,
        fileActionStyle(file.action, theme),
      );
    }
    if (row.local.hooksSummary !== null && row.local.hooksSummary !== '') {
      pushWrapped(`  Hooks: ${formatText(row.local.hooksSummary, ascii)}`, null);
    }
    if (row.local.detail !== null && row.local.detail !== '') {
      const detailStyle =
        row.local.state === 'conflict'
          ? theme.status.fail
          : ATTENTION_STATES.has(row.local.state)
            ? theme.status.warn
            : theme.muted;
      pushWrapped(`  ${row.local.detail}`, detailStyle);
    }
  }

  // 4. USER PLUGIN / BUNDLE
  out.push({ text: '', style: null });
  out.push({ text: 'USER PLUGIN / BUNDLE', style: theme.heading });

  const plugBadge = pluginBadge(row.plugin.state, ascii, theme);
  if (!row.plugin.supported && !row.plugin.bundleAvailable) {
    pushWrapped(`${plugBadge.glyph} None`, theme.muted);
  } else if (row.plugin.supported) {
    // CLI `--user` plugin management is Claude-only.
    const plugSummary = formatStateSummary(inspectorPluginLabel(row.plugin.state), row.plugin.summary, ascii);
    pushWrapped(`${plugBadge.glyph} ${plugSummary}`, plugBadge.style);
    pushWrapped(`  CLI support: ia host ${formatText(row.id, ascii)} --user [--local]`, theme.accent);
    if (row.plugin.guidance !== null && row.plugin.guidance !== '') {
      pushWrapped(`  ${row.plugin.guidance}`, theme.muted);
    }
  } else {
    // Read-only marketplace bundle status (Gemini CLI / Google Antigravity) — NEVER claims `ia host --user`.
    const plugSummary = formatStateSummary(inspectorPluginLabel(row.plugin.state), row.plugin.summary, ascii);
    pushWrapped(`${plugBadge.glyph} ${plugSummary} (read-only)`, plugBadge.style);
    const guidance =
      row.plugin.guidance !== null && row.plugin.guidance !== ''
        ? row.plugin.guidance
        : (DEFAULT_BUNDLE_GUIDANCE[row.id] ?? 'Managed via the host marketplace bundle (read-only here).');
    pushWrapped(`  ${guidance}`, theme.muted);
  }

  // 5. AVAILABLE ACTIONS
  out.push({ text: '', style: null });
  out.push({ text: 'AVAILABLE ACTIONS', style: theme.heading });

  const noWorkspace =
    options?.root === null ||
    (options?.root === undefined &&
      row.status !== 'planned' &&
      row.bootstrap.state === 'unavailable' &&
      (!row.local.supported || row.local.state === 'unavailable'));

  if (row.status === 'planned') {
    pushWrapped('No actions available (planned).', theme.muted);
  } else if (row.actions.length === 0) {
    pushWrapped(noWorkspace ? 'Open a workspace for repo actions.' : 'No actions available.', theme.muted);
  } else {
    const bullet = ascii ? '*' : '›';
    for (const action of row.actions) {
      const recTag = action.recommended ? ' (Recommended)' : '';
      pushWrapped(`${bullet} ${formatText(action.title, ascii)}${recTag}`, action.recommended ? theme.accent : null);
      pushWrapped(`  ${formatText(displayFix(action.fix), ascii)} [${action.fix.writesTo}]`, theme.muted);
    }
    if (noWorkspace) {
      pushWrapped('Open a workspace for repo actions.', theme.muted);
    }
    pushWrapped('Press Enter to choose an action to preview.', theme.muted);
  }

  return out;
}

function buildInspectorLines(
  matrix: HostMatrix | null,
  selected: number,
  paneWidth: number,
  ascii: boolean,
  loading: boolean,
  spinnerTick: number,
  theme: Theme,
): readonly PaneLine[] {
  if (loading && matrix === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    return [
      { text: 'REFRESHING', style: theme.heading },
      { text: `${spin} Inspecting hosts${ellipsis}`, style: theme.accent },
      ...wrapLine(
        'Reading committed bootstrap files, local workspace registrations, and user plugin bundles.',
        paneWidth,
        ascii,
      ).map((text) => ({ text, style: null })),
      { text: '', style: null },
      ...wrapLine('Host actions are unavailable until live inspection completes.', paneWidth, ascii).map((text) => ({
        text,
        style: theme.muted,
      })),
    ];
  }
  const row =
    matrix === null || matrix.hosts.length === 0 ? undefined : matrix.hosts[clampSelectedIndex(matrix.hosts, selected)];
  return hostDetailLines(row, paneWidth, ascii, {
    ...(matrix !== null ? { root: matrix.root } : {}),
    theme,
  });
}

/**
 * Pure detail-pane content & viewport metrics matching `drawHostsView` line-for-line so `app.ts` clamps Hosts tab
 * detail scroll via `scrollBy` identically to every other tab.
 */
export function hostsPaneMetrics(
  matrix: HostMatrix | null,
  selected: number,
  geometry: ShellGeometry | null,
  ascii = false,
  loading = false,
  spinnerTick = 0,
): PaneMetrics {
  if (geometry === null) return { contentHeight: 0, viewportHeight: 0 };
  const lines = buildInspectorLines(matrix, selected, geometry.pane.width, ascii, loading, spinnerTick, THEME);
  return { contentHeight: lines.length, viewportHeight: geometry.pane.height };
}

function drawBadgeCell(
  grid: Grid,
  x: number,
  y: number,
  width: number,
  badge: BadgePresentation,
  label: string,
  rowBg: string | undefined,
  mutedText: boolean,
  ascii: boolean,
  theme: Theme,
): void {
  if (width <= 0) return;
  const withBg = (style: CellStyle | null): CellStyle | null =>
    rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };
  const glyphW = grid.putStyled(x, y, badge.glyph, withBg(badge.style), width, ascii);
  const textX = x + glyphW + 1;
  const textRoom = width - glyphW - 1;
  if (textRoom <= 0) return;
  const textStyle = mutedText ? theme.muted : null;
  grid.putStyled(textX, y, truncate(formatText(label, ascii), textRoom, ascii), withBg(textStyle), textRoom, ascii);
}

/**
 * Draws the `Hosts` tab summary strip, focus-aware dividers, 6-host status matrix table (left/top pane), and
 * scrollable detail inspector with proportional scrollbar (right/bottom pane) into `grid`.
 */
export function drawHostsView(grid: Grid, geometry: ShellGeometry, options: HostsViewOptions): PaneMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const loading = options.loading === true;
  const spinnerTick = options.spinnerTick ?? 0;
  const matrix = options.matrix;

  // 1. Summary strip rows
  const summaryLines = hostMatrixSummaryLines(matrix, loading, ascii);
  for (let i = 0; i < geometry.summaryRows; i += 1) {
    const y = geometry.summaryTop + i;
    grid.fillRect(0, y, grid.columns, 1, null, ' ', ascii);
    const line = summaryLines[i];
    if (line !== undefined) {
      grid.putStyled(
        1,
        y,
        formatText(line, ascii),
        loading && matrix === null ? theme.accent : theme.heading,
        Math.max(0, grid.columns - 2),
        ascii,
      );
    }
  }

  // 2. Focus-aware dividers (matching layout-shell.ts / layout-repo.ts chrome)
  const listFocused = options.focusedPane === 'list' && options.overlayActive !== true;
  const paneFocused = options.focusedPane === 'pane' && options.overlayActive !== true;

  if (geometry.split !== null) {
    drawFocusDivider(grid, 0, geometry.dividerRow, geometry.split, 'HOSTS', listFocused, ascii);
    grid.putStyled(geometry.split, geometry.dividerRow, ascii ? '+' : '┬', theme.border, 1, ascii);
    drawFocusDivider(
      grid,
      geometry.split + 1,
      geometry.dividerRow,
      grid.columns - geometry.split - 1,
      'HOST DETAILS',
      paneFocused,
      ascii,
    );
    for (let y = geometry.list.top; y < geometry.list.top + geometry.list.height; y += 1) {
      grid.putStyled(geometry.split, y, ascii ? '|' : '│', theme.border, 1, ascii);
    }
  } else {
    drawFocusDivider(grid, 0, geometry.dividerRow, grid.columns, 'HOSTS', listFocused, ascii);
    drawFocusDivider(grid, 0, geometry.pane.top - 1, grid.columns, 'HOST DETAILS', paneFocused, ascii);
  }

  // 3. Left / top pane: 6-host status matrix table (or loading placeholder)
  const listLimit = Math.max(0, geometry.list.width - 1);
  if (loading && matrix === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    if (geometry.list.height >= 1) {
      grid.putStyled(1, geometry.list.top, `${spin} Inspecting hosts${ellipsis}`, theme.accent, listLimit - 1, ascii);
    }
    if (geometry.list.height >= 2) {
      grid.putStyled(
        1,
        geometry.list.top + 1,
        `Loading host bootstrap, local and plugin status${ellipsis}`,
        theme.muted,
        listLimit - 1,
        ascii,
      );
    }
    if (geometry.list.height >= 3) {
      grid.putStyled(
        1,
        geometry.list.top + 2,
        'Actions unlock when live inspection finishes.',
        theme.muted,
        listLimit - 1,
        ascii,
      );
    }
  } else if (matrix === null || matrix.hosts.length === 0) {
    if (geometry.list.height >= 1) {
      grid.putStyled(1, geometry.list.top, 'No hosts available.', theme.muted, listLimit - 1, ascii);
    }
  } else {
    const hosts = matrix.hosts;
    const selectedIndex = clampSelectedIndex(hosts, options.selected);
    const dataViewport = Math.max(0, geometry.list.height - 1);
    const listOverflowing = dataViewport > 0 && hosts.length > dataViewport;
    let firstRow = clampScroll(options.scroll.list, hosts.length, dataViewport);
    if (selectedIndex < firstRow) firstRow = selectedIndex;
    if (selectedIndex >= firstRow + dataViewport) firstRow = selectedIndex - dataViewport + 1;
    firstRow = clampScroll(firstRow, hosts.length, dataViewport);

    const usableWidth = Math.max(0, geometry.list.width - 3 - (listOverflowing ? 1 : 0));
    const cols = computeTableColumns(usableWidth);
    const hostX = 3;
    const bootX = hostX + cols.hostWidth + 1;
    const localX = bootX + cols.bootstrapWidth + 1;
    const plugX = localX + cols.localWidth + 1;

    // Column header row
    if (geometry.list.height >= 1) {
      const headerStyle = listFocused ? theme.heading : theme.muted;
      grid.putStyled(hostX, geometry.list.top, pad('Host', cols.hostWidth, ascii), headerStyle, cols.hostWidth, ascii);
      grid.putStyled(
        bootX,
        geometry.list.top,
        pad('Bootstrap', cols.bootstrapWidth, ascii),
        headerStyle,
        cols.bootstrapWidth,
        ascii,
      );
      grid.putStyled(
        localX,
        geometry.list.top,
        pad('Local', cols.localWidth, ascii),
        headerStyle,
        cols.localWidth,
        ascii,
      );
      grid.putStyled(
        plugX,
        geometry.list.top,
        pad('Plugin', cols.pluginWidth, ascii),
        headerStyle,
        cols.pluginWidth,
        ascii,
      );
    }

    // Host rows
    const visibleHosts = hosts.slice(firstRow, firstRow + dataViewport);
    visibleHosts.forEach((row, offset) => {
      const hostIndex = firstRow + offset;
      const y = geometry.list.top + 1 + offset;
      const chosen = hostIndex === selectedIndex;
      const rowBg = chosen && listFocused ? theme.selection.bg : undefined;

      if (chosen && listFocused) {
        grid.fillRect(
          0,
          y,
          listOverflowing ? geometry.list.width - 1 : geometry.list.width,
          1,
          theme.selection,
          ' ',
          ascii,
        );
      }

      // Active row selection indicator (color + NO_COLOR + ASCII)
      const cursorStyle = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
      grid.putStyled(1, y, chosen ? (ascii ? '>' : '›') : ' ', cursorStyle, 1, ascii);

      // Host label
      const labelStyle: CellStyle | null = chosen
        ? listFocused
          ? theme.selection
          : theme.selectionInactive
        : row.status === 'planned'
          ? theme.muted
          : null;
      grid.putStyled(
        hostX,
        y,
        pad(formatText(row.label, ascii), cols.hostWidth, ascii),
        labelStyle,
        cols.hostWidth,
        ascii,
      );

      // Bootstrap column
      const bootBadge = modeBadge(row.bootstrap.state, ascii, theme);
      const bootLabel =
        cols.mode === 'wide' && row.bootstrap.state === 'current' && row.bootstrap.pinnedDoorVersion !== null
          ? `current (${row.bootstrap.pinnedDoorVersion})`
          : modeDisplayLabel(row.bootstrap.state, cols.mode, false);
      drawBadgeCell(
        grid,
        bootX,
        y,
        cols.bootstrapWidth,
        bootBadge,
        bootLabel,
        rowBg,
        !row.bootstrap.supported || row.bootstrap.state === 'absent' || row.bootstrap.state === 'unavailable',
        ascii,
        theme,
      );

      // Local column
      const localBadge = modeBadge(row.local.state, ascii, theme);
      const localLabel = modeDisplayLabel(row.local.state, cols.mode, true);
      drawBadgeCell(
        grid,
        localX,
        y,
        cols.localWidth,
        localBadge,
        localLabel,
        rowBg,
        !row.local.supported || row.local.state === 'absent' || row.local.state === 'unavailable',
        ascii,
        theme,
      );

      // Plugin column
      const plugBadge = pluginBadge(row.plugin.state, ascii, theme);
      const plugLabel = pluginDisplayLabel(row.plugin.state, cols.mode);
      drawBadgeCell(
        grid,
        plugX,
        y,
        cols.pluginWidth,
        plugBadge,
        plugLabel,
        rowBg,
        row.plugin.state === 'none' || row.plugin.state === 'absent',
        ascii,
        theme,
      );
    });

    if (listOverflowing) {
      grid.drawScrollbar(
        geometry.list.width - 1,
        geometry.list.top + 1,
        dataViewport,
        firstRow,
        hosts.length,
        dataViewport,
        { focused: listFocused, ascii },
      );
    }
  }

  // 4. Right / bottom pane: scrollable detail inspector + proportional scrollbar
  const detailLines = buildInspectorLines(
    matrix,
    options.selected,
    geometry.pane.width,
    ascii,
    loading,
    spinnerTick,
    theme,
  );
  const clampedPaneOffset = clampScroll(options.scroll.pane, detailLines.length, geometry.pane.height);
  const selectedRow =
    matrix !== null && matrix.hosts.length > 0
      ? matrix.hosts[clampSelectedIndex(matrix.hosts, options.selected)]
      : undefined;

  const visibleDetail = detailLines.slice(clampedPaneOffset, clampedPaneOffset + geometry.pane.height);
  visibleDetail.forEach((line, index) => {
    const lineIndex = clampedPaneOffset + index;
    const y = geometry.pane.top + index;
    if (lineIndex === 0 && !loading && selectedRow !== undefined) {
      // Highlight the `[supported]` / `[partial]` / `[planned]` status pill in color while keeping `[status]` text exact.
      const pill = `[${selectedRow.status}]`;
      const pillPos = line.text.lastIndexOf(pill);
      if (pillPos > 0) {
        const prefix = line.text.slice(0, pillPos);
        const used = grid.putStyled(geometry.pane.left, y, prefix, theme.heading, geometry.pane.width, ascii);
        const remaining = geometry.pane.width - used;
        if (remaining > 0) {
          grid.putStyled(
            geometry.pane.left + used,
            y,
            pill,
            hostStatusPillStyle(selectedRow.status, theme),
            remaining,
            ascii,
          );
        }
        return;
      }
    }
    grid.putStyled(geometry.pane.left, y, line.text, line.style, geometry.pane.width, ascii);
  });

  const scrollbarX = Math.min(grid.columns - 1, geometry.pane.left + geometry.pane.width);
  grid.drawScrollbar(
    scrollbarX,
    geometry.pane.top,
    geometry.pane.height,
    clampedPaneOffset,
    detailLines.length,
    geometry.pane.height,
    { focused: paneFocused, ascii },
  );

  return { contentHeight: detailLines.length, viewportHeight: geometry.pane.height };
}

function clampActionWindow(total: number, selected: number, viewportHeight: number, scroll?: number): number {
  if (total <= viewportHeight || viewportHeight <= 0) return 0;
  const clampedSelected = Math.max(0, Math.min(total - 1, Math.trunc(selected)));
  let start = clampScroll(scroll ?? 0, total, viewportHeight);
  if (clampedSelected < start) start = clampedSelected;
  if (clampedSelected >= start + viewportHeight) start = clampedSelected - viewportHeight + 1;
  return clampScroll(start, total, viewportHeight);
}

function drawModalInnerDivider(
  grid: Grid,
  rect: ModalMetrics['rect'],
  y: number,
  label: string | undefined,
  ascii: boolean,
  theme: Theme,
): void {
  const innerWidth = Math.max(0, rect.width - 2);
  if (innerWidth <= 0 || y <= rect.y || y >= rect.y + rect.height - 1) return;
  const ch = ascii ? '-' : '─';
  grid.putStyled(rect.x + 1, y, ch.repeat(innerWidth), theme.border, innerWidth, ascii);
  if (label !== undefined && label !== '' && innerWidth >= 6) {
    grid.putStyled(rect.x + 2, y, ` ${formatText(label, ascii)} `, theme.muted, innerWidth - 2, ascii);
  }
}

/** Pure viewport & scroll metrics for `drawHostActionModal`, enabling exact scroll clamping in `app.ts`. */
export function hostActionModalMetrics(
  columns: number,
  rows: number,
  actionCount: number,
  selected = 0,
  scroll = 0,
): ModalMetrics {
  const rect = centeredRect(columns, rows, 76, 18, 2, 1);
  const hasExplainRow = rect.height >= 13;
  const bottomRows = hasExplainRow ? 7 : 6;
  const viewportHeight = Math.max(1, rect.height - 3 - bottomRows);
  const total = Math.max(0, Math.floor(actionCount));
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const clampedOffset = clampActionWindow(total, selected, viewportHeight, scroll);
  return { rect, contentHeight: total, viewportHeight, clampedOffset, maxOffset };
}

/**
 * Renders the centered Host Action Picker modal cleanly over an existing `Grid`.
 * Shows `<Host Label> — Choose Action`, a scrollable list of capability-scoped actions (highlighting `(Recommended)`
 * where set), exact `displayFix(action.fix)` command and `repo`/`user` write scope for the highlighted action, and
 * preview-first footer hints (`↑↓ choose · enter preview · esc back` — NEVER suggesting bare Enter writes directly).
 */
export function drawHostActionModal(grid: Grid, options: HostActionModalOptions): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const row = options.row;
  const rect = centeredRect(grid.columns, grid.rows, 76, 18, 2, 1);
  if (rect.width < 16 || rect.height < 10) {
    return { rect, contentHeight: row.actions.length, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  const total = row.actions.length;
  const countBadge = `${total} ${total === 1 ? 'action' : 'actions'}`;
  const sep = ascii ? ' | ' : ' · ';

  // Opaque interior clear so underlying frame content never bleeds through.
  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: formatText(`${row.label} — Choose Action`, ascii),
    rightTitle: countBadge,
    focused: true,
    ascii,
  });

  const contentX = rect.x + 2;
  const contentWidth = Math.max(1, rect.width - 4);

  // Row 1 inside modal: concise host status strip
  const statusStrip = [
    `Status: ${row.status}`,
    `Bootstrap: ${row.bootstrap.state}`,
    `Local: ${row.local.state}`,
    `Plugin: ${row.plugin.state}`,
  ].join(sep);
  grid.putStyled(contentX, rect.y + 1, formatText(statusStrip, ascii), theme.muted, contentWidth, ascii);
  drawModalInnerDivider(grid, rect, rect.y + 2, undefined, ascii, theme);

  // Action list viewport
  const hasExplainRow = rect.height >= 13;
  const bottomRows = hasExplainRow ? 7 : 6;
  const listTop = rect.y + 3;
  const viewportHeight = Math.max(1, rect.height - 3 - bottomRows);
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const selected = total === 0 ? 0 : Math.max(0, Math.min(total - 1, Math.trunc(options.selected)));
  const clampedOffset = clampActionWindow(total, selected, viewportHeight, options.scroll);
  const showScrollbar = total > viewportHeight;
  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.width - 2 - (showScrollbar ? 1 : 0));
  const rowContentWidth = Math.max(1, innerWidth - 2);

  if (total === 0) {
    const emptyMessage =
      row.status === 'planned'
        ? 'No actions available (planned).'
        : 'No actions available for this host right now. Open a workspace for repo actions.';
    wrapLine(emptyMessage, rowContentWidth, ascii)
      .slice(0, viewportHeight)
      .forEach((line, index) => {
        grid.putStyled(contentX, listTop + index, line, theme.muted, rowContentWidth, ascii);
      });
  } else {
    const slice = row.actions.slice(clampedOffset, clampedOffset + viewportHeight);
    slice.forEach((action, index) => {
      const actionIndex = clampedOffset + index;
      const y = listTop + index;
      const chosen = actionIndex === selected;
      const rowBg = chosen ? theme.selection.bg : undefined;
      const withBg = (style: CellStyle | null): CellStyle | null =>
        rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };

      if (chosen) {
        grid.fillRect(innerLeft, y, innerWidth, 1, theme.selection, ' ', ascii);
      }

      let x = contentX;
      const rightEdge = contentX + rowContentWidth;

      // Active cursor marker
      x += grid.putStyled(x, y, chosen ? (ascii ? '>' : '›') : ' ', chosen ? theme.selection : null, 1, ascii) + 1;

      // Right-aligned write scope tag (`[repo]` / `[user]` / `[none]`)
      const scopeTag = `[${action.fix.writesTo}]`;
      const scopeW = stringWidth(scopeTag);
      let titleLimit = rightEdge;
      if (rightEdge - x > scopeW + 8) {
        const scopeStyle = action.fix.writesTo === 'user' ? theme.status.info : theme.muted;
        grid.putStyled(rightEdge - scopeW, y, scopeTag, withBg(scopeStyle), scopeW, ascii);
        titleLimit = rightEdge - scopeW - 1;
      }

      // Action title + `(Recommended)` highlight when flagged
      const cleanTitle = formatText(action.title, ascii);
      const recText = action.recommended ? ' (Recommended)' : '';
      const recW = stringWidth(recText);
      const avail = Math.max(0, titleLimit - x);

      if (recText !== '' && avail > recW + 4) {
        const titleBudget = avail - recW;
        const used = grid.putStyled(
          x,
          y,
          truncate(cleanTitle, titleBudget, ascii),
          chosen ? theme.selection : null,
          titleBudget,
          ascii,
        );
        grid.putStyled(x + used, y, recText, withBg(chosen ? theme.selection : theme.status.ok), avail - used, ascii);
      } else {
        grid.putStyled(
          x,
          y,
          truncate(cleanTitle + recText, avail, ascii),
          chosen ? theme.selection : null,
          avail,
          ascii,
        );
      }
    });
  }

  if (showScrollbar) {
    grid.drawScrollbar(rect.x + rect.width - 2, listTop, viewportHeight, clampedOffset, total, viewportHeight, {
      focused: true,
      ascii,
    });
  }

  // Highlighted action command & write scope preview section
  const previewDividerY = listTop + viewportHeight;
  drawModalInnerDivider(grid, rect, previewDividerY, 'SELECTED ACTION', ascii, theme);

  const selectedAction = total > 0 ? row.actions[selected] : undefined;
  const cmdY = previewDividerY + 1;
  const scopeY = previewDividerY + 2;
  const explainY = previewDividerY + 3;

  if (selectedAction !== undefined) {
    const cmdLabel = 'Command: ';
    const labelW = grid.putStyled(contentX, cmdY, cmdLabel, theme.heading, contentWidth, ascii);
    if (contentWidth > labelW) {
      grid.putStyled(
        contentX + labelW,
        cmdY,
        formatText(displayFix(selectedAction.fix), ascii),
        theme.accent,
        contentWidth - labelW,
        ascii,
      );
    }

    const changesText = selectedAction.changes.length > 0 ? selectedAction.changes.join(', ') : 'writes nothing';
    const scopeLine = `Writes: ${selectedAction.fix.writesTo}${sep}${changesText}`;
    grid.putStyled(contentX, scopeY, formatText(scopeLine, ascii), theme.muted, contentWidth, ascii);

    if (hasExplainRow) {
      grid.putStyled(contentX, explainY, formatText(selectedAction.explain, ascii), null, contentWidth, ascii);
    }
  } else {
    grid.putStyled(contentX, cmdY, 'Command: none', theme.muted, contentWidth, ascii);
    grid.putStyled(contentX, scopeY, 'Writes: none', theme.muted, contentWidth, ascii);
    if (hasExplainRow) {
      const note =
        row.status === 'planned'
          ? 'Planned host; no actions are available yet.'
          : 'No actions available without a workspace.';
      grid.putStyled(contentX, explainY, note, theme.muted, contentWidth, ascii);
    }
  }

  // Footer divider + preview-first key hints (NEVER suggests bare Enter writes directly)
  const footerDividerY = rect.y + rect.height - 3;
  drawModalInnerDivider(grid, rect, footerDividerY, undefined, ascii, theme);
  const footerY = rect.y + rect.height - 2;
  const footerText =
    options.pasteSuppressed === true
      ? pasteSuppressedText(ascii)
      : total === 0
        ? 'esc back'
        : ascii
          ? 'j/k choose | enter preview | esc back'
          : '↑↓ choose · enter preview · esc back';
  const footerStyle = options.pasteSuppressed === true ? theme.prompt.pasteSuppressed : theme.muted;
  grid.putStyled(contentX, footerY, footerText, footerStyle, contentWidth, ascii);

  return { rect, contentHeight: total, viewportHeight, clampedOffset, maxOffset };
}
