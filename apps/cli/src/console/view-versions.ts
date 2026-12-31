/**
 * Pure renderer, detail inspector, and action-picker modal for the `Versions` console tab (Stage B / M4).
 *
 * Consumes the shared read-only `VersionsView` contract from `../versions.js` and converts any chosen `VersionAction`
 * into a standard `Offer` via `versionActionToOffer` so `app.ts` executes every version action through the unified
 * Decision 2 `runOfferInline` preview/confirm/streaming drawer while keeping `user`/`machine` actions non-batchable
 * and preserving `requires: 'repo-copy'` on workspace-copy steps.
 *
 * Zero third-party dependencies; honors color, `NO_COLOR`, `--ascii` (strictly printable ASCII only), minimum `80×20`
 * stacked and `100+` / `140+` side-by-side layouts, focus chrome (`drawFocusDivider`), proportional scrollbars, and
 * cell-level control-character sanitization via `Grid` / `sanitize()`.
 */
import type { WritesTo } from '../fix.js';
import { displayFix } from '../fix.js';
import type { VersionAction, VersionLayerId, VersionLayerStatus, VersionsView } from '../versions.js';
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
import type { PaneLine } from './view-hosts.js';
import { graphemes, pad, stringWidth, truncate } from './width.js';

export type { PaneLine };

export interface VersionLayerMeta {
  readonly id: VersionLayerId;
  readonly title: string;
  readonly shortTitle: string;
}

/** Ordered metadata for all 5 version layers displayed in the `Versions` tab. */
export const VERSION_LAYERS: readonly VersionLayerMeta[] = [
  { id: 'global-cli', title: 'Global CLI', shortTitle: 'Global' },
  { id: 'workspace-cli', title: 'Workspace CLI', shortTitle: 'Workspace' },
  { id: 'language-base', title: 'Language Base', shortTitle: 'Language' },
  { id: 'mcp-door', title: 'MCP Door Pins', shortTitle: 'MCP Door' },
  { id: 'plugins-node', title: 'Plugins & Node', shortTitle: 'Plugins' },
];

export interface VersionLayerRow {
  readonly id: VersionLayerId;
  readonly title: string;
  readonly shortTitle: string;
  readonly status: VersionLayerStatus;
  readonly summary: string;
  readonly actionCount: number;
}

export interface VersionsViewOptions {
  readonly view: VersionsView | null;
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

export interface VersionActionModalOptions {
  readonly layerId: VersionLayerId;
  readonly view?: VersionsView | null | undefined;
  readonly actions?: readonly VersionAction[] | undefined;
  readonly selected: number;
  readonly scroll?: number | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

type GlobalCliLayer = VersionsView['layers']['globalCli'];
type WorkspaceCliLayer = VersionsView['layers']['workspaceCli'];
type LanguageBaseLayer = VersionsView['layers']['languageBase'];
type McpDoorLayer = VersionsView['layers']['mcpDoor'];
type McpDoorPinRow = McpDoorLayer['pins'][number];
type PluginsNodeLayer = VersionsView['layers']['pluginsNode'];
type TrustState = WorkspaceCliLayer['trustState'];
type FloorStatusValue = LanguageBaseLayer['floorStatus'];
type ClaudePluginState = PluginsNodeLayer['claudePluginState'];

interface BadgePresentation {
  readonly glyph: string;
  readonly style: CellStyle;
}

interface TableColumns {
  readonly layerWidth: number;
  readonly statusWidth: number;
  readonly summaryWidth: number;
  readonly mode: 'compact' | 'medium' | 'wide';
}

const LAYER_ANSWERS: Readonly<Record<VersionLayerId, readonly string[]>> = {
  'global-cli': ['updates'],
  'workspace-cli': ['cli-version'],
  'language-base': ['vocabulary'],
  'mcp-door': ['host'],
  'plugins-node': ['plugin-claude', 'node'],
};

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
  ['✓', '+'],
  ['✖', 'x'],
  ['✗', 'x'],
  ['▲', '!'],
  ['⚠', '!'],
  ['○', 'o'],
  ['•', '*'],
  ['◆', '*'],
  ['‘', "'"],
  ['’', "'"],
  ['“', '"'],
  ['”', '"'],
];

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

function layerMetaFor(layerId: VersionLayerId): VersionLayerMeta {
  return VERSION_LAYERS.find((entry) => entry.id === layerId) ?? VERSION_LAYERS[0]!;
}

function layerStatusOf(view: VersionsView, layerId: VersionLayerId): VersionLayerStatus {
  switch (layerId) {
    case 'global-cli':
      return view.layers.globalCli.status;
    case 'workspace-cli':
      return view.layers.workspaceCli.status;
    case 'language-base':
      return view.layers.languageBase.status;
    case 'mcp-door':
      return view.layers.mcpDoor.status;
    case 'plugins-node':
      return view.layers.pluginsNode.status;
  }
}

function layerSummaryOf(view: VersionsView, layerId: VersionLayerId): string {
  switch (layerId) {
    case 'global-cli': {
      const layer = view.layers.globalCli;
      if (layer.summary !== '') return layer.summary;
      return layer.behind && layer.latest !== null
        ? `${layer.version} (latest ${layer.latest})`
        : `${layer.version} (${layer.channel})`;
    }
    case 'workspace-cli': {
      const layer = view.layers.workspaceCli;
      if (layer.summary !== '') return layer.summary;
      if (view.root === null || layer.trustState === 'no-workspace') return 'no workspace';
      return layer.installedVersion ?? (layer.declaredRange !== null ? 'not installed' : 'unpinned');
    }
    case 'language-base': {
      const layer = view.layers.languageBase;
      if (layer.summary !== '') return layer.summary;
      return layer.lockedVersion ?? 'not locked';
    }
    case 'mcp-door': {
      const layer = view.layers.mcpDoor;
      if (layer.summary !== '') return layer.summary;
      return layer.driftedCount > 0 ? `${layer.driftedCount} drifted` : `expected ${layer.expectedVersion}`;
    }
    case 'plugins-node': {
      const layer = view.layers.pluginsNode;
      if (layer.summary !== '') return layer.summary;
      return `Node ${layer.nodeVersion}`;
    }
  }
}

function statusBadge(status: VersionLayerStatus, ascii: boolean, theme: Theme): BadgePresentation {
  switch (status) {
    case 'ok':
      return { glyph: ascii ? '+' : '✔', style: theme.status.ok };
    case 'warn':
      return { glyph: ascii ? '!' : '▲', style: theme.status.warn };
    case 'fail':
      return { glyph: ascii ? 'x' : '✖', style: theme.status.fail };
    case 'info':
      return { glyph: ascii ? '*' : '•', style: theme.status.info };
    case 'unknown':
      return { glyph: '?', style: theme.status.unknown };
  }
}

function statusDisplayLabel(status: VersionLayerStatus, mode: TableColumns['mode']): string {
  if (mode === 'wide') return status;
  if (status === 'unknown') return mode === 'compact' ? 'unk' : 'unkn';
  return status;
}

function statusPillStyle(status: VersionLayerStatus, theme: Theme): CellStyle {
  switch (status) {
    case 'ok':
      return theme.badge.ok;
    case 'warn':
      return theme.badge.warn;
    case 'fail':
      return theme.badge.fail;
    case 'info':
      return theme.badge.info;
    case 'unknown':
      return theme.badge.unknown;
  }
}

function trustPresentation(
  state: TrustState,
  ascii: boolean,
  theme: Theme,
): { readonly badge: BadgePresentation; readonly label: string; readonly note: string | null } {
  switch (state) {
    case 'trusted-in-home':
      return {
        badge: { glyph: ascii ? '+' : '✔', style: theme.status.ok },
        label: 'Trusted in IA home',
        note: 'Workspace CLI handoff is authorized in <IA home>/config.json for the installed version.',
      };
    case 'env-allowed':
      return {
        badge: { glyph: ascii ? '+' : '✔', style: theme.status.info },
        label: 'Allowed by environment',
        note: 'IA_ALLOW_HANDOFF=1 permits workspace handoff for this session.',
      };
    case 'same-as-running':
      return {
        badge: { glyph: ascii ? '+' : '✔', style: theme.status.ok },
        label: 'Same as running CLI',
        note: 'The running CLI already matches this workspace package; no handoff is needed.',
      };
    case 'trust-expired':
      return {
        badge: { glyph: ascii ? '!' : '▲', style: theme.status.warn },
        label: 'Trust expired',
        note: 'Trust is pinned to the installed version and expired after the version or package path changed. Run "ia versions trust --apply" to renew authorization before workspace-copy steps.',
      };
    case 'blocked-committed':
      return {
        badge: { glyph: ascii ? 'x' : '✖', style: theme.status.fail },
        label: 'Blocked (git-tracked / unverified)',
        note: 'Security policy refuses handoff for git-tracked node_modules/@inventarch/cli copies and whenever git verification inside a work tree is inconclusive, even if previously trusted.',
      };
    case 'disabled-by-env':
      return {
        badge: { glyph: ascii ? '!' : '▲', style: theme.status.warn },
        label: 'Disabled by environment',
        note: 'IA_NO_HANDOFF=1 overrides persisted trust and keeps execution on the launching CLI.',
      };
    case 'untrusted':
      return {
        badge: { glyph: ascii ? 'o' : '○', style: theme.status.setup },
        label: 'Untrusted',
        note: 'Workspace handoff is opt-in. Run "ia versions trust --apply" to authorize this installed copy, or set IA_ALLOW_HANDOFF=1.',
      };
    case 'not-installed':
      return {
        badge: { glyph: ascii ? '!' : '▲', style: theme.status.warn },
        label: 'Not installed',
        note: 'A dependency range is declared in package.json, but node_modules/@inventarch/cli is not installed yet.',
      };
    case 'unpinned':
      return {
        badge: { glyph: ascii ? 'o' : '○', style: theme.status.setup },
        label: 'Unpinned',
        note: 'This workspace does not pin @inventarch/cli; commands run on the launching CLI.',
      };
    case 'no-workspace':
      return {
        badge: { glyph: ascii ? '-' : '—', style: theme.status.unreported },
        label: 'No workspace',
        note: null,
      };
  }
}

function floorStatusPresentation(
  status: FloorStatusValue,
  ascii: boolean,
  theme: Theme,
): { readonly badge: BadgePresentation; readonly label: string } {
  switch (status) {
    case 'ok':
      return {
        badge: { glyph: ascii ? '+' : '✔', style: theme.status.ok },
        label: 'OK (declared range matches floor minimum)',
      };
    case 'range-too-high':
      return {
        badge: { glyph: ascii ? '!' : '▲', style: theme.status.warn },
        label: 'Range too high (higher than records need)',
      };
    case 'range-too-low':
      return {
        badge: { glyph: ascii ? 'x' : '✖', style: theme.status.fail },
        label: 'Range too low (admits bases below floor minimum)',
      };
    case 'no-floor':
      return {
        badge: { glyph: ascii ? 'x' : '✖', style: theme.status.fail },
        label: 'No floor (no carried base reads these records)',
      };
    case 'unavailable':
      return {
        badge: { glyph: ascii ? '-' : '—', style: theme.status.unreported },
        label: 'Unavailable',
      };
  }
}

function mcpPinBadge(state: McpDoorPinRow['state'], ascii: boolean, theme: Theme): BadgePresentation {
  switch (state) {
    case 'current':
      return { glyph: ascii ? '+' : '✔', style: theme.status.ok };
    case 'drifted':
      return { glyph: ascii ? '!' : '▲', style: theme.status.warn };
    case 'absent':
      return { glyph: ascii ? 'o' : '○', style: theme.muted };
  }
}

function claudePluginPresentation(
  state: ClaudePluginState,
  ascii: boolean,
  theme: Theme,
): { readonly badge: BadgePresentation; readonly label: string } {
  switch (state) {
    case 'current':
      return { badge: { glyph: ascii ? '+' : '✔', style: theme.status.ok }, label: 'Current' };
    case 'outdated':
      return { badge: { glyph: ascii ? '!' : '▲', style: theme.status.warn }, label: 'Outdated' };
    case 'absent':
      return { badge: { glyph: ascii ? 'o' : '○', style: theme.status.setup }, label: 'Not installed' };
    case 'invalid':
      return { badge: { glyph: ascii ? 'x' : '✖', style: theme.status.fail }, label: 'Invalid' };
    case 'unknown':
      return { badge: { glyph: '?', style: theme.status.unknown }, label: 'Unknown' };
  }
}

function formatWriteScopes(writesTo: readonly WritesTo[]): string {
  const unique = [...new Set(writesTo)];
  if (unique.length === 0) return '[none]';
  return unique.map((scope) => `[${scope}]`).join(' ');
}

function writeScopeStyle(writesTo: readonly WritesTo[], theme: Theme): CellStyle {
  if (writesTo.includes('machine')) return theme.status.warn;
  if (writesTo.includes('user')) return theme.status.info;
  if (writesTo.includes('repo')) return theme.accent;
  return theme.muted;
}

function clampSelectedIndex(count: number, selected: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.trunc(selected)));
}

function computeTableColumns(usableWidth: number): TableColumns {
  const contentWidth = Math.max(18, usableWidth - 2); // 2 single-column gaps between 3 columns
  if (contentWidth >= 52) {
    const layerWidth = 16;
    const statusWidth = 10;
    const summaryWidth = Math.max(14, contentWidth - layerWidth - statusWidth);
    return { layerWidth, statusWidth, summaryWidth, mode: 'wide' };
  }
  if (contentWidth >= 34) {
    const layerWidth = 14;
    const statusWidth = 7;
    const summaryWidth = Math.max(10, contentWidth - layerWidth - statusWidth);
    return { layerWidth, statusWidth, summaryWidth, mode: 'medium' };
  }
  const layerWidth = Math.max(8, Math.min(10, Math.floor(contentWidth * 0.34)));
  const statusWidth = Math.max(5, Math.min(6, Math.floor(contentWidth * 0.24)));
  const summaryWidth = Math.max(5, contentWidth - layerWidth - statusWidth);
  return { layerWidth, statusWidth, summaryWidth, mode: 'compact' };
}

/**
 * Converts a `VersionAction` into a standard console `Offer` so `app.ts` executes every Versions tab action through
 * the Decision 2 `runOfferInline` preview/confirm/streaming drawer. Strictly keeps `user`/`machine` actions non-batchable
 * and preserves `requires: 'repo-copy'` on workspace-copy steps.
 */
export function versionActionToOffer(action: VersionAction): Offer {
  const isPureRepoWrite =
    action.writesTo.every((w) => w === 'repo') &&
    action.writesTo.includes('repo') &&
    action.steps.every((step) => step.writesTo !== 'user' && step.writesTo !== 'machine');
  return {
    id: `version-action:${action.id}`,
    answers: [...LAYER_ANSWERS[action.layer]],
    title: action.title,
    explain: action.explain,
    steps: action.steps.map((step) => ({ ...step, argv: [...step.argv] })),
    changes: [...action.changes],
    group: action.recommended ? 'attention' : 'more',
    area: 'cli',
    writesTo: [...action.writesTo],
    batchable: isPureRepoWrite,
  };
}

/** Returns all `VersionAction` entries belonging to `layerId` (or `[]` when `view` is `null`). */
export function actionsForLayer(view: VersionsView | null, layerId: VersionLayerId): readonly VersionAction[] {
  if (view === null) return [];
  return view.actions.filter((action) => action.layer === layerId);
}

/** Counts version layers whose status is `'fail'` or `'warn'` for the `Versions` tab badge. */
export function versionsAttentionCount(view: VersionsView | null): number {
  if (view === null) return 0;
  return VERSION_LAYERS.filter((layer) => {
    const status = layerStatusOf(view, layer.id);
    return status === 'fail' || status === 'warn';
  }).length;
}

/** Builds the ordered 5-layer table rows for the left pane of the `Versions` tab. */
export function versionLayerRows(view: VersionsView | null): readonly VersionLayerRow[] {
  if (view === null) return [];
  return VERSION_LAYERS.map((meta) => ({
    id: meta.id,
    title: meta.title,
    shortTitle: meta.shortTitle,
    status: layerStatusOf(view, meta.id),
    summary: layerSummaryOf(view, meta.id),
    actionCount: actionsForLayer(view, meta.id).length,
  }));
}

/** Compact summary strip line(s) for the `Versions` tab header area. */
export function versionsSummaryLines(view: VersionsView | null, loading: boolean, ascii: boolean): readonly string[] {
  const ellipsis = ascii ? '...' : '…';
  if (loading && view === null) {
    return [`Inspecting versions${ellipsis}`];
  }
  if (view === null) {
    return ['Version status unavailable.'];
  }

  const sep = ascii ? ' | ' : ' · ';
  const attention = versionsAttentionCount(view);
  const ws = view.layers.workspaceCli;
  const wsLabel =
    view.root === null || ws.trustState === 'no-workspace'
      ? 'no workspace'
      : (ws.installedVersion ?? (ws.declaredRange !== null ? 'not installed' : 'unpinned'));
  const langLabel = view.layers.languageBase.lockedVersion ?? 'none';

  const tail = loading
    ? `refreshing${ellipsis}`
    : attention > 0
      ? `${attention} ${attention === 1 ? 'layer needs' : 'layers need'} attention`
      : 'All layers aligned';

  return [[`Global ${view.layers.globalCli.version}`, `Workspace ${wsLabel}`, `Language ${langLabel}`, tail].join(sep)];
}

function appendGlobalCliLines(
  out: PaneLine[],
  layer: GlobalCliLayer,
  width: number,
  ascii: boolean,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'GLOBAL CLI', style: theme.heading });
  pushWrapped(`Running version: ${layer.version}`, null);
  pushWrapped(`Install channel: ${layer.channel}`, null);
  if (layer.channelDetail !== '') {
    pushWrapped(`Source: ${layer.channelDetail}`, theme.muted);
  }
  const latestText =
    layer.latest === null
      ? 'not cached'
      : layer.behind
        ? `${layer.latest} (update available)`
        : `${layer.latest} (up to date)`;
  pushWrapped(`Cached latest: ${latestText}`, layer.behind ? theme.status.warn : null);

  if (layer.behind && layer.updateCommand !== null && layer.updateCommand !== '') {
    out.push({ text: '', style: null });
    out.push({ text: 'UPDATE COMMAND', style: theme.heading });
    for (const line of wrapLine(layer.updateCommand, width, ascii)) {
      out.push({ text: line, style: theme.accent });
    }
    pushWrapped('Scope: [machine] (updates the machine-wide CLI installation).', theme.muted);
  }
}

function appendWorkspaceCliLines(
  out: PaneLine[],
  view: VersionsView,
  layer: WorkspaceCliLayer,
  ascii: boolean,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'WORKSPACE CLI PIN', style: theme.heading });

  if (view.root === null || layer.trustState === 'no-workspace') {
    pushWrapped('No workspace open. Open a workspace from Workspaces (6) to inspect a repo-pinned CLI.', theme.muted);
    return;
  }

  pushWrapped(`Manifest: ${layer.manifestPath ?? 'none (no package.json found)'}`, null);
  pushWrapped(`Declared range (package.json): ${layer.declaredRange ?? 'unpinned'}`, null);
  pushWrapped(
    `Installed version (node_modules): ${layer.installedVersion ?? 'not installed'}`,
    layer.declaredRange !== null && layer.installedVersion === null ? theme.status.warn : null,
  );
  if (layer.installedPackageRoot !== null && layer.installedPackageRoot !== '') {
    pushWrapped(`Package root: ${layer.installedPackageRoot}`, theme.muted);
  }
  const managerText =
    layer.managerConflict.length > 0
      ? `conflict (${layer.managerConflict.join(', ')})`
      : (layer.manager ?? 'none detected');
  pushWrapped(`Package manager: ${managerText}`, layer.managerConflict.length > 0 ? theme.status.warn : null);
  if (layer.latest !== null && layer.latest !== '') {
    pushWrapped(`Cached latest: ${layer.latest}`, theme.muted);
  }
  pushWrapped(
    `Installed generation: ${layer.generation ? 'present (restore available after CLI change)' : 'none'}`,
    null,
  );

  // Handoff trust section with explicit state badge and tailored renewal / security guidance
  out.push({ text: '', style: null });
  out.push({ text: 'HANDOFF TRUST', style: theme.heading });
  const trust = trustPresentation(layer.trustState, ascii, theme);
  pushWrapped(`${trust.badge.glyph} ${trust.label} [${layer.trustState}]`, trust.badge.style);

  if (layer.trustState === 'trust-expired') {
    const arrow = ascii ? '->' : '→';
    pushWrapped(
      `  Authorized version: ${layer.trustedVersion ?? 'unknown'} ${arrow} Installed: ${layer.installedVersion ?? 'none'}`,
      theme.status.warn,
    );
  } else if (layer.trustedVersion !== null && layer.trustedVersion !== '') {
    pushWrapped(`  Authorized version: ${layer.trustedVersion}`, theme.muted);
  }

  if (trust.note !== null) {
    const noteStyle =
      layer.trustState === 'blocked-committed'
        ? theme.status.fail
        : layer.trustState === 'trust-expired' || layer.trustState === 'disabled-by-env'
          ? theme.status.warn
          : theme.muted;
    pushWrapped(`  ${trust.note}`, noteStyle);
  }
  if (layer.trustDetail !== '') {
    pushWrapped(`  ${layer.trustDetail}`, theme.muted);
  }
}

function appendLanguageBaseLines(
  out: PaneLine[],
  layer: LanguageBaseLayer,
  ascii: boolean,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'LANGUAGE BASE (inventarch/language)', style: theme.heading });
  pushWrapped(`Locked version: ${layer.lockedVersion ?? 'none'}`, null);
  pushWrapped(`Declared range: ${layer.declaredRange ?? 'none'}`, null);
  pushWrapped(`Floor minimum (ia floor): ${layer.floorMinimum ?? 'none'}`, null);

  const floor = floorStatusPresentation(layer.floorStatus, ascii, theme);
  pushWrapped(`${floor.badge.glyph} Floor status: ${floor.label} [${layer.floorStatus}]`, floor.badge.style);

  out.push({ text: '', style: null });
  out.push({ text: 'BUNDLED CARRIED BASES', style: theme.heading });
  pushWrapped(`Carried bases bundled: ${layer.carriedCount}`, null);
  pushWrapped(`Newest carried: ${layer.newestCarried ?? 'none'}`, null);
  const arrow = ascii ? '->' : '→';
  pushWrapped(
    layer.canUpgrade
      ? `Upgrade available: yes (${layer.lockedVersion ?? 'none'} ${arrow} ${layer.newestCarried ?? 'none'})`
      : 'Upgrade available: no',
    layer.canUpgrade ? theme.status.warn : theme.muted,
  );
}

function appendMcpDoorLines(
  out: PaneLine[],
  view: VersionsView,
  layer: McpDoorLayer,
  width: number,
  ascii: boolean,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'MCP DOOR PINS', style: theme.heading });
  pushWrapped(`Expected CLI version: @inventarch/mcp-door@${layer.expectedVersion}`, theme.accent);
  pushWrapped(`Drifted configs: ${layer.driftedCount}`, layer.driftedCount > 0 ? theme.status.warn : theme.status.ok);

  out.push({ text: '', style: null });
  out.push({ text: 'SCANNED HOST MCP CONFIGS', style: theme.heading });

  if (layer.pins.length === 0) {
    pushWrapped(
      view.root === null
        ? 'Open a workspace to scan committed host MCP configs.'
        : 'No committed host MCP configs scanned.',
      theme.muted,
    );
    return;
  }

  if (width >= 48) {
    // Aligned single-row table: Host | File | Pin | State
    const gaps = 3;
    const avail = width - gaps;
    const stateW = 9; // `+ current`, `! drifted`, `o absent`
    const pinW = width >= 66 ? 9 : 7;
    const hostW = width >= 66 ? 18 : 11;
    const fileW = Math.max(10, avail - hostW - pinW - stateW);

    const header = [
      pad('Host', hostW, ascii),
      pad('File', fileW, ascii),
      pad('Pin', pinW, ascii),
      pad('State', stateW, ascii),
    ].join(' ');
    out.push({ text: header, style: theme.muted });

    for (const pin of layer.pins) {
      const badge = mcpPinBadge(pin.state, ascii, theme);
      const pinText = pin.pinnedVersion ?? 'none';
      const line = [
        pad(formatText(pin.hostLabel, ascii), hostW, ascii),
        pad(formatText(pin.file, ascii), fileW, ascii),
        pad(formatText(pinText, ascii), pinW, ascii),
        pad(`${badge.glyph} ${pin.state}`, stateW, ascii),
      ].join(' ');
      out.push({
        text: line,
        style: pin.state === 'drifted' ? theme.status.warn : pin.state === 'current' ? theme.status.ok : theme.muted,
      });
    }
  } else {
    // Compact two-line-per-host fallback for narrow panes
    const sep = ascii ? ' | ' : ' · ';
    for (const pin of layer.pins) {
      const badge = mcpPinBadge(pin.state, ascii, theme);
      const pinText = pin.pinnedVersion ?? 'none';
      pushWrapped(`${badge.glyph} ${pin.hostLabel} [${pin.state}]${sep}pin ${pinText}`, badge.style);
      pushWrapped(`  ${pin.file}`, theme.muted);
    }
  }
}

function appendPluginsNodeLines(
  out: PaneLine[],
  layer: PluginsNodeLayer,
  ascii: boolean,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'CLAUDE USER PLUGIN', style: theme.heading });
  const plugin = claudePluginPresentation(layer.claudePluginState, ascii, theme);
  pushWrapped(`${plugin.badge.glyph} State: ${plugin.label} [${layer.claudePluginState}]`, plugin.badge.style);
  if (layer.claudePluginDetail !== '') {
    pushWrapped(`  ${layer.claudePluginDetail}`, theme.muted);
  }

  out.push({ text: '', style: null });
  out.push({ text: 'NODE & SUPPORT TARGET', style: theme.heading });
  pushWrapped(`Node version: ${layer.nodeVersion}`, null);
  pushWrapped(`Platform / arch: ${layer.platform}/${layer.arch}`, null);
  const targetBadge: BadgePresentation = layer.targetSupported
    ? { glyph: ascii ? '+' : '✔', style: theme.status.ok }
    : { glyph: ascii ? '!' : '▲', style: theme.status.warn };
  pushWrapped(
    layer.targetSupported
      ? `${targetBadge.glyph} Support target: matched (${layer.platform}/${layer.arch})`
      : `${targetBadge.glyph} Support target: unsupported (${layer.platform}/${layer.arch} outside declared support targets)`,
    targetBadge.style,
  );
}

/**
 * Builds the scrollable right-hand detail inspector lines for one version layer:
 * header + status pill, layer-specific details, and scoped Available Actions.
 * Strictly sanitizes all untrusted text and guarantees printable ASCII when `ascii` is true.
 */
export function versionDetailLines(
  view: VersionsView | null,
  layerId: VersionLayerId,
  width: number,
  ascii: boolean,
  options?: { readonly theme?: Theme | undefined },
): readonly PaneLine[] {
  const theme = options?.theme ?? THEME;
  const safeWidth = Math.max(12, Math.floor(width));

  if (view === null) {
    return wrapLine('Version status unavailable.', safeWidth, ascii).map((text) => ({
      text,
      style: theme.muted,
    }));
  }

  const meta = layerMetaFor(layerId);
  const status = layerStatusOf(view, layerId);
  const summary = layerSummaryOf(view, layerId);
  const out: PaneLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, safeWidth, ascii)) {
      out.push({ text: line, style });
    }
  };

  // 1. Header with status pill (`[ok]` / `[warn]` / `[fail]` / `[info]` / `[unknown]`)
  const pill = `[${status}]`;
  const cleanTitle = formatText(meta.title, ascii);
  const titleBudget = Math.max(4, safeWidth - stringWidth(pill) - 2);
  out.push({ text: `${truncate(cleanTitle, titleBudget, ascii)}  ${pill}`, style: theme.heading });

  const badge = statusBadge(status, ascii, theme);
  if (summary !== '') {
    pushWrapped(`${badge.glyph} ${summary}`, badge.style);
  }

  // 2. Layer-specific inspector sections
  switch (layerId) {
    case 'global-cli':
      appendGlobalCliLines(out, view.layers.globalCli, safeWidth, ascii, theme, pushWrapped);
      break;
    case 'workspace-cli':
      appendWorkspaceCliLines(out, view, view.layers.workspaceCli, ascii, theme, pushWrapped);
      break;
    case 'language-base':
      appendLanguageBaseLines(out, view.layers.languageBase, ascii, theme, pushWrapped);
      break;
    case 'mcp-door':
      appendMcpDoorLines(out, view, view.layers.mcpDoor, safeWidth, ascii, theme, pushWrapped);
      break;
    case 'plugins-node':
      appendPluginsNodeLines(out, view.layers.pluginsNode, ascii, theme, pushWrapped);
      break;
  }

  // 3. Available actions for this layer
  out.push({ text: '', style: null });
  out.push({ text: 'AVAILABLE ACTIONS', style: theme.heading });
  const layerActions = actionsForLayer(view, layerId);
  const repoLayerWithoutWorkspace =
    view.root === null && (layerId === 'workspace-cli' || layerId === 'language-base' || layerId === 'mcp-door');

  if (layerActions.length === 0) {
    pushWrapped(
      repoLayerWithoutWorkspace ? 'Open a workspace for repo actions.' : 'No actions available for this layer.',
      theme.muted,
    );
  } else {
    const bullet = ascii ? '*' : '›';
    for (const action of layerActions) {
      const recTag = action.recommended ? ' (Recommended)' : '';
      const scopeTag = formatWriteScopes(action.writesTo);
      pushWrapped(
        `${bullet} ${formatText(action.title, ascii)}${recTag} ${scopeTag}`,
        action.recommended ? theme.accent : null,
      );
      if (action.steps.length === 1) {
        const step = action.steps[0]!;
        const repoCopyNote = step.requires === 'repo-copy' ? ' (requires workspace copy)' : '';
        pushWrapped(`  ${displayFix(step)}${repoCopyNote}`, theme.muted);
      } else {
        action.steps.forEach((step, idx) => {
          const repoCopyNote = step.requires === 'repo-copy' ? ' (requires workspace copy)' : '';
          pushWrapped(`  ${idx + 1}. ${displayFix(step)}${repoCopyNote}`, theme.muted);
        });
      }
    }
    pushWrapped('Press Enter to choose an action to preview.', theme.muted);
  }

  return out;
}

function buildInspectorLines(
  view: VersionsView | null,
  selected: number,
  paneWidth: number,
  ascii: boolean,
  loading: boolean,
  spinnerTick: number,
  theme: Theme,
): readonly PaneLine[] {
  if (loading && view === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    return [
      { text: 'REFRESHING', style: theme.heading },
      { text: `${spin} Inspecting versions${ellipsis}`, style: theme.accent },
      ...wrapLine(
        'Reading global CLI channel, workspace pin, handoff trust, language base floor, MCP door pins, and Node target.',
        paneWidth,
        ascii,
      ).map((text) => ({ text, style: null })),
      { text: '', style: null },
      ...wrapLine('Version actions are unavailable until live inspection completes.', paneWidth, ascii).map((text) => ({
        text,
        style: theme.muted,
      })),
    ];
  }
  const layerMeta = VERSION_LAYERS[clampSelectedIndex(VERSION_LAYERS.length, selected)]!;
  return versionDetailLines(view, layerMeta.id, paneWidth, ascii, { theme });
}

/**
 * Pure detail-pane content & viewport metrics matching `drawVersionsView` line-for-line so `app.ts` clamps Versions
 * tab detail scroll via `scrollBy` identically to every other tab.
 */
export function versionsPaneMetrics(
  view: VersionsView | null,
  selected: number,
  geometry: ShellGeometry | null,
  ascii = false,
  loading = false,
  spinnerTick = 0,
): PaneMetrics {
  if (geometry === null) return { contentHeight: 0, viewportHeight: 0 };
  const lines = buildInspectorLines(view, selected, geometry.pane.width, ascii, loading, spinnerTick, THEME);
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
 * Draws the `Versions` tab summary strip, focus-aware dividers, 5-layer status table (left/top pane), and scrollable
 * `VERSION DETAILS` inspector with proportional scrollbar (right/bottom pane) into `grid`.
 */
export function drawVersionsView(grid: Grid, geometry: ShellGeometry, options: VersionsViewOptions): PaneMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const loading = options.loading === true;
  const spinnerTick = options.spinnerTick ?? 0;
  const view = options.view;

  // 1. Summary strip rows
  const summaryLines = versionsSummaryLines(view, loading, ascii);
  for (let i = 0; i < geometry.summaryRows; i += 1) {
    const y = geometry.summaryTop + i;
    grid.fillRect(0, y, grid.columns, 1, null, ' ', ascii);
    const line = summaryLines[i];
    if (line !== undefined) {
      grid.putStyled(
        1,
        y,
        formatText(line, ascii),
        loading && view === null ? theme.accent : theme.heading,
        Math.max(0, grid.columns - 2),
        ascii,
      );
    }
  }

  // 2. Focus-aware dividers (matching view-hosts.ts / layout-shell.ts chrome)
  const listFocused = options.focusedPane === 'list' && options.overlayActive !== true;
  const paneFocused = options.focusedPane === 'pane' && options.overlayActive !== true;

  if (geometry.split !== null) {
    drawFocusDivider(grid, 0, geometry.dividerRow, geometry.split, 'VERSIONS', listFocused, ascii);
    grid.putStyled(geometry.split, geometry.dividerRow, ascii ? '+' : '┬', theme.border, 1, ascii);
    drawFocusDivider(
      grid,
      geometry.split + 1,
      geometry.dividerRow,
      grid.columns - geometry.split - 1,
      'VERSION DETAILS',
      paneFocused,
      ascii,
    );
    for (let y = geometry.list.top; y < geometry.list.top + geometry.list.height; y += 1) {
      grid.putStyled(geometry.split, y, ascii ? '|' : '│', theme.border, 1, ascii);
    }
  } else {
    drawFocusDivider(grid, 0, geometry.dividerRow, grid.columns, 'VERSIONS', listFocused, ascii);
    drawFocusDivider(grid, 0, geometry.pane.top - 1, grid.columns, 'VERSION DETAILS', paneFocused, ascii);
  }

  // 3. Left / top pane: 5-layer versions table (or loading placeholder)
  const listLimit = Math.max(0, geometry.list.width - 1);
  const rows = versionLayerRows(view);

  if (loading && view === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    if (geometry.list.height >= 1) {
      grid.putStyled(
        1,
        geometry.list.top,
        `${spin} Inspecting versions${ellipsis}`,
        theme.accent,
        listLimit - 1,
        ascii,
      );
    }
    if (geometry.list.height >= 2) {
      grid.putStyled(
        1,
        geometry.list.top + 1,
        `Reading CLI, trust, language base, MCP pins and Node${ellipsis}`,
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
  } else if (rows.length === 0) {
    if (geometry.list.height >= 1) {
      grid.putStyled(1, geometry.list.top, 'Version status unavailable.', theme.muted, listLimit - 1, ascii);
    }
  } else {
    const selectedIndex = clampSelectedIndex(rows.length, options.selected);
    const dataViewport = Math.max(0, geometry.list.height - 1);
    const listOverflowing = dataViewport > 0 && rows.length > dataViewport;
    let firstRow = clampScroll(options.scroll.list, rows.length, dataViewport);
    if (selectedIndex < firstRow) firstRow = selectedIndex;
    if (selectedIndex >= firstRow + dataViewport) firstRow = selectedIndex - dataViewport + 1;
    firstRow = clampScroll(firstRow, rows.length, dataViewport);

    const usableWidth = Math.max(0, geometry.list.width - 3 - (listOverflowing ? 1 : 0));
    const cols = computeTableColumns(usableWidth);
    const layerX = 3;
    const statusX = layerX + cols.layerWidth + 1;
    const summaryX = statusX + cols.statusWidth + 1;

    // Column header row
    if (geometry.list.height >= 1) {
      const headerStyle = listFocused ? theme.heading : theme.muted;
      const summaryHeader = cols.summaryWidth >= 17 ? 'Current / Summary' : 'Summary';
      grid.putStyled(
        layerX,
        geometry.list.top,
        pad('Layer', cols.layerWidth, ascii),
        headerStyle,
        cols.layerWidth,
        ascii,
      );
      grid.putStyled(
        statusX,
        geometry.list.top,
        pad('Status', cols.statusWidth, ascii),
        headerStyle,
        cols.statusWidth,
        ascii,
      );
      grid.putStyled(
        summaryX,
        geometry.list.top,
        pad(summaryHeader, cols.summaryWidth, ascii),
        headerStyle,
        cols.summaryWidth,
        ascii,
      );
    }

    // Layer rows
    const visibleRows = rows.slice(firstRow, firstRow + dataViewport);
    visibleRows.forEach((row, offset) => {
      const rowIndex = firstRow + offset;
      const y = geometry.list.top + 1 + offset;
      const chosen = rowIndex === selectedIndex;
      const rowBg = chosen && listFocused ? theme.selection.bg : undefined;
      const withBg = (style: CellStyle | null): CellStyle | null =>
        rowBg === undefined ? style : style === null ? { bg: rowBg } : { ...style, bg: rowBg };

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

      // Layer name
      const titleText = cols.mode === 'compact' ? row.shortTitle : row.title;
      const titleStyle: CellStyle | null = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
      grid.putStyled(
        layerX,
        y,
        pad(formatText(titleText, ascii), cols.layerWidth, ascii),
        titleStyle,
        cols.layerWidth,
        ascii,
      );

      // Status badge + label
      const badge = statusBadge(row.status, ascii, theme);
      drawBadgeCell(
        grid,
        statusX,
        y,
        cols.statusWidth,
        badge,
        statusDisplayLabel(row.status, cols.mode),
        rowBg,
        row.status === 'unknown',
        ascii,
        theme,
      );

      // Current / Summary column
      const summaryStyle =
        row.status === 'fail'
          ? theme.status.fail
          : row.status === 'warn'
            ? theme.status.warn
            : row.status === 'unknown'
              ? theme.muted
              : null;
      grid.putStyled(
        summaryX,
        y,
        truncate(formatText(row.summary, ascii), cols.summaryWidth, ascii),
        withBg(chosen && listFocused ? theme.selection : summaryStyle),
        cols.summaryWidth,
        ascii,
      );
    });

    if (listOverflowing) {
      grid.drawScrollbar(
        geometry.list.width - 1,
        geometry.list.top + 1,
        dataViewport,
        firstRow,
        rows.length,
        dataViewport,
        { focused: listFocused, ascii },
      );
    }
  }

  // 4. Right / bottom pane: scrollable VERSION DETAILS inspector + proportional scrollbar
  const detailLines = buildInspectorLines(
    view,
    options.selected,
    geometry.pane.width,
    ascii,
    loading,
    spinnerTick,
    theme,
  );
  const clampedPaneOffset = clampScroll(options.scroll.pane, detailLines.length, geometry.pane.height);
  const selectedLayerMeta = VERSION_LAYERS[clampSelectedIndex(VERSION_LAYERS.length, options.selected)]!;
  const selectedStatus = view !== null ? layerStatusOf(view, selectedLayerMeta.id) : null;

  const visibleDetail = detailLines.slice(clampedPaneOffset, clampedPaneOffset + geometry.pane.height);
  visibleDetail.forEach((line, index) => {
    const lineIndex = clampedPaneOffset + index;
    const y = geometry.pane.top + index;
    if (lineIndex === 0 && !loading && selectedStatus !== null) {
      const pill = `[${selectedStatus}]`;
      const pillPos = line.text.lastIndexOf(pill);
      if (pillPos > 0) {
        const prefix = line.text.slice(0, pillPos);
        const used = grid.putStyled(geometry.pane.left, y, prefix, theme.heading, geometry.pane.width, ascii);
        const remaining = geometry.pane.width - used;
        if (remaining > 0) {
          grid.putStyled(geometry.pane.left + used, y, pill, statusPillStyle(selectedStatus, theme), remaining, ascii);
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

function modalPreviewRowBudget(rectHeight: number): number {
  if (rectHeight >= 16) return 5;
  if (rectHeight >= 13) return 4;
  return 3;
}

/** Pure viewport & scroll metrics for `drawVersionActionModal`, enabling exact scroll clamping in `app.ts`. */
export function versionActionModalMetrics(
  columns: number,
  rows: number,
  actionCount: number,
  selected = 0,
  scroll = 0,
): ModalMetrics {
  const rect = centeredRect(columns, rows, 76, 20, 2, 1);
  const previewRows = modalPreviewRowBudget(rect.height);
  // Top border(1) + status strip(1) + divider(1) + preview divider(1) + previewRows + footer divider(1) + footer(1) + bottom border(1)
  const chromeRows = 7 + previewRows;
  const viewportHeight = Math.max(1, rect.height - chromeRows);
  const total = Math.max(0, Math.floor(actionCount));
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const clampedOffset = clampActionWindow(total, selected, viewportHeight, scroll);
  return { rect, contentHeight: total, viewportHeight, clampedOffset, maxOffset };
}

function buildModalStatusStrip(layerId: VersionLayerId, view: VersionsView | null | undefined, ascii: boolean): string {
  const sep = ascii ? ' | ' : ' · ';
  if (view === null || view === undefined) {
    return `Layer: ${layerMetaFor(layerId).title}`;
  }
  const status = layerStatusOf(view, layerId);
  const summary = layerSummaryOf(view, layerId);
  if (layerId === 'workspace-cli') {
    const ws = view.layers.workspaceCli;
    const parts = [
      `Status: ${status}`,
      `Range: ${ws.declaredRange ?? 'unpinned'}`,
      `Installed: ${ws.installedVersion ?? 'none'}`,
      `Trust: ${ws.trustState}`,
    ];
    return parts.join(sep);
  }
  return [`Status: ${status}`, summary].filter((part) => part !== '').join(sep);
}

/**
 * Renders the centered Version Action Picker modal cleanly over an existing `Grid`.
 * Shows `<Layer Title> — Choose Action`, a scrollable list of the layer's actions with explicit write-scope badges
 * (`[repo]` / `[user]` / `[machine]`) and `(Recommended)` tags, full command preview (`displayFix` for every step in
 * `action.steps`, numbered when multi-step), and preview-first footer hints (`↑↓ choose · enter preview · esc back` —
 * NEVER suggesting bare Enter writes directly).
 */
export function drawVersionActionModal(grid: Grid, options: VersionActionModalOptions): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const meta = layerMetaFor(options.layerId);
  const actions = options.actions ?? actionsForLayer(options.view ?? null, options.layerId);
  const rect = centeredRect(grid.columns, grid.rows, 76, 20, 2, 1);
  if (rect.width < 16 || rect.height < 10) {
    return { rect, contentHeight: actions.length, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  const total = actions.length;
  const countBadge = `${total} ${total === 1 ? 'action' : 'actions'}`;
  const sep = ascii ? ' | ' : ' · ';

  // Opaque interior clear so underlying frame cells never bleed through.
  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: formatText(`${meta.title} — Choose Action`, ascii),
    rightTitle: countBadge,
    focused: true,
    ascii,
  });

  const contentX = rect.x + 2;
  const contentWidth = Math.max(1, rect.width - 4);

  // Row 1 inside modal: concise layer status strip
  const statusStrip = buildModalStatusStrip(options.layerId, options.view, ascii);
  grid.putStyled(contentX, rect.y + 1, formatText(statusStrip, ascii), theme.muted, contentWidth, ascii);
  drawModalInnerDivider(grid, rect, rect.y + 2, undefined, ascii, theme);

  // Action list viewport (matching versionActionModalMetrics line-for-line)
  const previewRows = modalPreviewRowBudget(rect.height);
  const listTop = rect.y + 3;
  const viewportHeight = Math.max(1, rect.height - 7 - previewRows);
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const selected = total === 0 ? 0 : Math.max(0, Math.min(total - 1, Math.trunc(options.selected)));
  const clampedOffset = clampActionWindow(total, selected, viewportHeight, options.scroll);
  const showScrollbar = total > viewportHeight;
  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.width - 2 - (showScrollbar ? 1 : 0));
  const rowContentWidth = Math.max(1, innerWidth - 2);

  if (total === 0) {
    const emptyMessage =
      options.view?.root === null &&
      (options.layerId === 'workspace-cli' || options.layerId === 'language-base' || options.layerId === 'mcp-door')
        ? 'No actions available without a workspace. Open a workspace for repo actions.'
        : 'No actions available for this layer right now.';
    wrapLine(emptyMessage, rowContentWidth, ascii)
      .slice(0, viewportHeight)
      .forEach((line, index) => {
        grid.putStyled(contentX, listTop + index, line, theme.muted, rowContentWidth, ascii);
      });
  } else {
    const slice = actions.slice(clampedOffset, clampedOffset + viewportHeight);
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

      // Right-aligned explicit write-scope badge (`[repo]` / `[user]` / `[machine]` / `[none]`)
      const scopeTag = formatWriteScopes(action.writesTo);
      const scopeW = stringWidth(scopeTag);
      let titleLimit = rightEdge;
      if (rightEdge - x > scopeW + 8) {
        const scopeStyle = writeScopeStyle(action.writesTo, theme);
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

  // Highlighted action preview section (explicit write scope + full command preview for every step)
  const previewDividerY = listTop + viewportHeight;
  drawModalInnerDivider(grid, rect, previewDividerY, 'SELECTED ACTION', ascii, theme);

  const selectedAction = total > 0 ? actions[selected] : undefined;
  const previewTop = previewDividerY + 1;

  if (selectedAction !== undefined) {
    let rowOffset = 0;

    // Writes scope + changed targets
    const scopeTag = formatWriteScopes(selectedAction.writesTo);
    const changesText = selectedAction.changes.length > 0 ? selectedAction.changes.join(', ') : 'writes nothing';
    const writesLabel = 'Writes: ';
    const writesLabelW = grid.putStyled(
      contentX,
      previewTop + rowOffset,
      writesLabel,
      theme.heading,
      contentWidth,
      ascii,
    );
    let writeX = contentX + writesLabelW;
    if (contentX + contentWidth > writeX) {
      writeX += grid.putStyled(
        writeX,
        previewTop + rowOffset,
        scopeTag,
        writeScopeStyle(selectedAction.writesTo, theme),
        contentX + contentWidth - writeX,
        ascii,
      );
    }
    if (contentX + contentWidth > writeX) {
      grid.putStyled(
        writeX,
        previewTop + rowOffset,
        formatText(`${sep}${changesText}`, ascii),
        theme.muted,
        contentX + contentWidth - writeX,
        ascii,
      );
    }
    rowOffset += 1;

    // Full command preview (`displayFix` for every step, numbered if multi-step)
    const steps = selectedAction.steps;
    const cmdRowsBudget = Math.max(1, previewRows - rowOffset);
    if (steps.length === 0) {
      grid.putStyled(contentX, previewTop + rowOffset, 'Command: none', theme.muted, contentWidth, ascii);
      rowOffset += 1;
    } else if (steps.length === 1) {
      const step = steps[0]!;
      const cmdLabel = 'Command: ';
      const labelW = grid.putStyled(contentX, previewTop + rowOffset, cmdLabel, theme.heading, contentWidth, ascii);
      const baseCmd = formatText(displayFix(step), ascii);
      const repoSuffix = step.requires === 'repo-copy' ? ' (repo copy)' : '';
      const cmdText =
        repoSuffix !== '' && stringWidth(baseCmd + repoSuffix) <= contentWidth - labelW
          ? baseCmd + repoSuffix
          : baseCmd;
      if (contentWidth > labelW) {
        grid.putStyled(contentX + labelW, previewTop + rowOffset, cmdText, theme.accent, contentWidth - labelW, ascii);
      }
      rowOffset += 1;
    } else {
      const maxStepsToShow = steps.length <= cmdRowsBudget ? steps.length : Math.max(1, cmdRowsBudget - 1);
      for (let idx = 0; idx < maxStepsToShow && rowOffset < previewRows; idx += 1) {
        const step = steps[idx]!;
        const baseLine = `${idx + 1}. ${formatText(displayFix(step), ascii)}`;
        const repoSuffix = step.requires === 'repo-copy' ? ' (repo copy)' : '';
        const stepLine =
          repoSuffix !== '' && stringWidth(baseLine + repoSuffix) <= contentWidth ? baseLine + repoSuffix : baseLine;
        grid.putStyled(contentX, previewTop + rowOffset, stepLine, theme.accent, contentWidth, ascii);
        rowOffset += 1;
      }
      if (maxStepsToShow < steps.length && rowOffset < previewRows) {
        const omitted = steps.length - maxStepsToShow;
        const ellipsis = ascii ? '...' : '…';
        grid.putStyled(
          contentX,
          previewTop + rowOffset,
          `${ellipsis} (+${omitted} more ${omitted === 1 ? 'step' : 'steps'})`,
          theme.muted,
          contentWidth,
          ascii,
        );
        rowOffset += 1;
      }
    }

    // Fill any remaining preview rows with wrapped explanation text
    const explainRowsLeft = previewRows - rowOffset;
    if (explainRowsLeft > 0 && selectedAction.explain !== '') {
      const wrappedExplain = wrapLine(selectedAction.explain, contentWidth, ascii);
      wrappedExplain.slice(0, explainRowsLeft).forEach((line, idx) => {
        grid.putStyled(contentX, previewTop + rowOffset + idx, line, null, contentWidth, ascii);
      });
    }
  } else {
    grid.putStyled(contentX, previewTop, 'Writes: [none]', theme.muted, contentWidth, ascii);
    if (previewRows >= 2) {
      grid.putStyled(contentX, previewTop + 1, 'Command: none', theme.muted, contentWidth, ascii);
    }
    if (previewRows >= 3) {
      grid.putStyled(
        contentX,
        previewTop + 2,
        'No version actions are available for this layer.',
        theme.muted,
        contentWidth,
        ascii,
      );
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
