/**
 * Pure renderer, detail inspector, and action-picker modal for the `Kits` console tab (Stage B / M5).
 *
 * Consumes the shared read-only `KitsView` contract from `../kit-catalog.js` and converts any chosen `KitAction`
 * into a standard `Offer` via `kitActionToOffer` so `app.ts` executes every kit action (including two-phase
 * `Install & Bind`) through the unified Decision 2 `runOfferInline` preview/confirm/streaming drawer while keeping
 * non-repo actions non-batchable.
 *
 * Zero third-party dependencies; honors color, `NO_COLOR`, `--ascii` (strictly printable ASCII only), minimum `80×20`
 * stacked and `100+` / `140+` side-by-side layouts, focus chrome (`drawFocusDivider`), proportional scrollbars, and
 * cell-level control-character sanitization via `Grid` / `sanitize()`.
 */
import type { WritesTo } from '../fix.js';
import { displayFix } from '../fix.js';
import type { BindingEntry } from '../kit-bind.js';
import type {
  KitAction,
  KitBindingSummaryRow,
  KitCatalogOrigin,
  KitCatalogRow,
  KitMemberSummary,
  KitRowStatus,
  KitsView,
  KitUnitKind,
  KitUnitRow,
} from '../kit-catalog.js';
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

export type KitsSection = 'installed' | 'catalog';

export interface KitsViewOptions {
  readonly view: KitsView | null;
  readonly section: KitsSection;
  readonly filter?: string | undefined;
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

export interface KitActionModalOptions {
  readonly targetTitle: string;
  readonly targetSummary?: string | undefined;
  readonly conflicts?: readonly string[] | undefined;
  readonly actions: readonly KitAction[];
  readonly selected: number;
  readonly scroll?: number | undefined;
  readonly ascii?: boolean | undefined;
  readonly color?: boolean | undefined;
  readonly pasteSuppressed?: boolean | undefined;
  readonly theme?: Theme | undefined;
}

interface BadgePresentation {
  readonly glyph: string;
  readonly style: CellStyle;
}

interface InstalledColumns {
  readonly unitWidth: number;
  readonly kindWidth: number;
  readonly infoWidth: number;
  readonly mode: 'compact' | 'medium' | 'wide';
}

interface CatalogColumns {
  readonly nameWidth: number;
  readonly originWidth: number;
  readonly summaryWidth: number;
  readonly mode: 'compact' | 'medium' | 'wide';
}

interface KitModalLayout {
  readonly rect: ModalMetrics['rect'];
  readonly bannerRows: number;
  readonly previewRows: number;
  readonly viewportHeight: number;
  readonly clampedOffset: number;
  readonly maxOffset: number;
  readonly total: number;
  readonly selected: number;
}

const HOSTED_NO_ARCHIVE_WARNING = 'hosted kit has no local archive for recommendations';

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
  ['─', '-'],
  ['━', '='],
  ['═', '='],
  ['│', '|'],
  ['┃', '|'],
  ['█', '#'],
];

function formatText(text: string, ascii: boolean): string {
  const clean = sanitize(text, ascii);
  if (!ascii) return clean;
  const replaced = ASCII_REPLACEMENTS.reduce((out, [from, to]) => out.replaceAll(from, to), clean);
  return replaced.replace(/[^\x20-\x7e]/gu, '?');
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

function isUnitRow(row: KitUnitRow | KitCatalogRow): row is KitUnitRow {
  return 'members' in row;
}

function clampSelectedIndex(count: number, selected: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.trunc(selected)));
}

function statusBadge(status: KitRowStatus, ascii: boolean, theme: Theme): BadgePresentation {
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

function statusPillStyle(status: KitRowStatus, theme: Theme): CellStyle {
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

function kindBadgeLabel(kind: KitUnitKind, mode: InstalledColumns['mode']): string {
  if (mode === 'compact') {
    switch (kind) {
      case 'package':
        return '[pkg]';
      case 'collection':
        return '[col]';
      case 'release':
        return '[rel]';
      case 'hosted':
        return '[hst]';
    }
  }
  return `[${kind}]`;
}

function kindStyle(kind: KitUnitKind, theme: Theme): CellStyle {
  switch (kind) {
    case 'package':
      return theme.accent;
    case 'collection':
      return theme.brand;
    case 'release':
      return theme.muted;
    case 'hosted':
      return theme.status.warn;
  }
}

function kindDescription(kind: KitUnitKind): string {
  switch (kind) {
    case 'package':
      return 'package (npm kit package)';
    case 'collection':
      return 'collection (registry kit collection)';
    case 'release':
      return 'release (direct distribution release)';
    case 'hosted':
      return 'hosted (hosted lock entry without local archive)';
  }
}

function originLabel(origin: KitCatalogOrigin, mode: CatalogColumns['mode']): string {
  if (mode === 'compact') {
    switch (origin) {
      case 'public-kits':
        return 'public';
      case 'home':
        return 'home';
      case 'cache':
        return 'cache';
      case 'registry':
        return 'reg';
    }
  }
  return origin;
}

function originDescription(origin: KitCatalogOrigin): string {
  switch (origin) {
    case 'public-kits':
      return 'public-kits (@inventarch/public-kits)';
    case 'home':
      return 'home (<IA home>/kits)';
    case 'cache':
      return 'cache (.ia/distributions/cache)';
    case 'registry':
      return 'registry (local directory registry)';
  }
}

function originStyle(origin: KitCatalogOrigin, theme: Theme): CellStyle {
  switch (origin) {
    case 'public-kits':
      return theme.brand;
    case 'home':
      return theme.accent;
    case 'cache':
      return theme.status.info;
    case 'registry':
      return theme.muted;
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

function unitConflictKeys(unit: KitUnitRow): readonly string[] {
  const keys = new Set<string>();
  for (const member of unit.members) {
    for (const key of member.conflictKeys) keys.add(key);
  }
  return [...keys];
}

function formatBindingEntry(entry: BindingEntry, ascii: boolean): string {
  const base = `${formatText(entry.kit, ascii)}:${formatText(entry.capability, ascii)}`;
  return entry.profile !== undefined && entry.profile !== '' ? `${base} (${formatText(entry.profile, ascii)})` : base;
}

function computeInstalledColumns(usableWidth: number): InstalledColumns {
  const contentWidth = Math.max(18, usableWidth - 2);
  if (contentWidth >= 56) {
    const kindWidth = 12;
    const infoWidth = 22;
    const unitWidth = Math.max(16, contentWidth - kindWidth - infoWidth);
    return { unitWidth, kindWidth, infoWidth, mode: 'wide' };
  }
  if (contentWidth >= 38) {
    const kindWidth = 12;
    const infoWidth = 10;
    const unitWidth = Math.max(14, contentWidth - kindWidth - infoWidth);
    return { unitWidth, kindWidth, infoWidth, mode: 'medium' };
  }
  const kindWidth = 6;
  const infoWidth = 8;
  const unitWidth = Math.max(8, contentWidth - kindWidth - infoWidth);
  return { unitWidth, kindWidth, infoWidth, mode: 'compact' };
}

function computeCatalogColumns(usableWidth: number): CatalogColumns {
  const contentWidth = Math.max(18, usableWidth - 2);
  if (contentWidth >= 56) {
    const originWidth = 11;
    const nameWidth = Math.min(28, Math.max(18, Math.floor(contentWidth * 0.38)));
    const summaryWidth = Math.max(14, contentWidth - originWidth - nameWidth);
    return { nameWidth, originWidth, summaryWidth, mode: 'wide' };
  }
  if (contentWidth >= 38) {
    const originWidth = 11;
    const nameWidth = Math.max(14, Math.floor((contentWidth - originWidth) * 0.56));
    const summaryWidth = Math.max(8, contentWidth - originWidth - nameWidth);
    return { nameWidth, originWidth, summaryWidth, mode: 'medium' };
  }
  const originWidth = 6;
  const nameWidth = Math.max(8, Math.floor((contentWidth - originWidth) * 0.55));
  const summaryWidth = Math.max(4, contentWidth - originWidth - nameWidth);
  return { nameWidth, originWidth, summaryWidth, mode: 'compact' };
}

/**
 * Returns the installed or catalog rows matching `filter` (case-insensitive substring match across `id`,
 * `title`/`summary`, `kind`/`origin`, and `members[].id`).
 */
export function filteredKitRows(
  view: KitsView | null,
  section: KitsSection,
  filter?: string,
): readonly (KitUnitRow | KitCatalogRow)[] {
  if (view === null) return [];
  const needle = (filter ?? '').trim().toLowerCase();
  if (section === 'installed') {
    if (needle === '') return view.units;
    return view.units.filter((unit) => {
      if (unit.id.toLowerCase().includes(needle)) return true;
      if (unit.summary.toLowerCase().includes(needle)) return true;
      if (unit.kind.toLowerCase().includes(needle)) return true;
      return unit.members.some((member) => member.id.toLowerCase().includes(needle));
    });
  }
  if (needle === '') return view.catalog;
  return view.catalog.filter((item) => {
    if (item.id.toLowerCase().includes(needle)) return true;
    if (item.title.toLowerCase().includes(needle)) return true;
    if (item.summary.toLowerCase().includes(needle)) return true;
    if (item.kind.toLowerCase().includes(needle)) return true;
    if (item.origin.toLowerCase().includes(needle)) return true;
    return false;
  });
}

/**
 * Converts a `KitAction` into a standard console `Offer` so `app.ts` executes every Kits tab action (including
 * two-phase `Install & Bind`) through the unified Decision 2 `runOfferInline` preview/confirm/streaming drawer.
 */
export function kitActionToOffer(action: KitAction): Offer {
  const isPureRepoWrite =
    action.writesTo.length > 0 &&
    action.writesTo.every((w) => w === 'repo') &&
    action.steps.length > 0 &&
    action.steps.every((step) => step.writesTo !== 'user' && step.writesTo !== 'machine');
  const group: Offer['group'] = action.recommended ? (action.kind === 'update' ? 'attention' : 'setup') : 'more';
  return {
    id: `kit-action:${action.id}`,
    answers: ['kits'],
    title: action.title,
    explain: action.explain,
    steps: action.steps.map((step) => ({ ...step, argv: [...step.argv] })),
    changes: [...action.changes],
    group,
    area: 'kits',
    writesTo: [...action.writesTo],
    batchable: isPureRepoWrite,
  };
}

function appendBindingRowLine(
  out: PaneLine[],
  key: string,
  row: KitBindingSummaryRow | undefined,
  width: number,
  ascii: boolean,
  theme: Theme,
): void {
  const warnGlyph = ascii ? '!' : '▲';
  const parts: string[] = [];
  if (row !== undefined && row.entries.length > 0) {
    parts.push(`existing: ${row.entries.map((entry) => formatBindingEntry(entry, ascii)).join(', ')}`);
  }
  if (row !== undefined && row.uninstalledKits.length > 0) {
    parts.push(`uninstalled: ${row.uninstalledKits.map((k) => formatText(k, ascii)).join(', ')}`);
  }
  const suffix = parts.length > 0 ? ` (${parts.join('; ')})` : '';
  for (const line of wrapLine(`${warnGlyph} ${formatText(key, ascii)}${suffix}`, width, ascii)) {
    out.push({ text: line, style: theme.status.warn });
  }
}

function appendWorkspaceWarnings(out: PaneLine[], view: KitsView, width: number, ascii: boolean, theme: Theme): void {
  const warnGlyph = ascii ? '!' : '▲';
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, width, ascii)) {
      out.push({ text: line, style });
    }
  };

  if (view.bindings.error !== null && view.bindings.error !== '') {
    out.push({ text: '', style: null });
    out.push({ text: 'BINDINGS ERROR', style: theme.status.fail });
    const failGlyph = ascii ? 'x' : '✖';
    pushWrapped(`${failGlyph} ${view.bindings.error}`, theme.status.fail);
  }

  if (view.unknownCollections.length > 0) {
    out.push({ text: '', style: null });
    out.push({ text: `UNKNOWN COLLECTIONS (${view.unknownCollections.length})`, style: theme.heading });
    for (const unknown of view.unknownCollections) {
      const membersText = unknown.members.length > 0 ? unknown.members.join(', ') : 'none';
      pushWrapped(`${warnGlyph} ${unknown.id} (members: ${membersText})`, theme.status.warn);
    }
    pushWrapped(
      'Collection identity could not be established; removal fails closed until the lockfile and collection record agree.',
      theme.muted,
    );
  }

  if (view.problems.length > 0) {
    out.push({ text: '', style: null });
    out.push({ text: `PROBLEMS (${view.problems.length})`, style: theme.heading });
    for (const problem of view.problems) {
      pushWrapped(`${warnGlyph} ${problem}`, theme.status.warn);
    }
  }
}

function appendActionsPreview(
  out: PaneLine[],
  actions: readonly KitAction[],
  width: number,
  ascii: boolean,
  loading: boolean,
  noWorkspace: boolean,
  theme: Theme,
): void {
  out.push({ text: '', style: null });
  out.push({ text: 'AVAILABLE ACTIONS', style: theme.heading });

  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, width, ascii)) {
      out.push({ text: line, style });
    }
  };

  if (loading) {
    pushWrapped('Actions unlock when live inspection finishes.', theme.muted);
    return;
  }

  if (actions.length === 0) {
    pushWrapped(
      noWorkspace
        ? 'Open a workspace from Workspaces (6) or run ia inside a workspace for repo actions.'
        : 'No actions available for this entry.',
      theme.muted,
    );
    return;
  }

  actions.forEach((action, index) => {
    const recTag = action.recommended ? ' (Recommended)' : '';
    const scopeTag = formatWriteScopes(action.writesTo);
    pushWrapped(
      `${index + 1}. ${formatText(action.title, ascii)}${recTag} ${scopeTag}`,
      action.recommended ? theme.accent : null,
    );
    if (action.steps.length === 1) {
      pushWrapped(`   ${displayFix(action.steps[0]!)}`, theme.muted);
    } else if (action.steps.length > 1) {
      action.steps.forEach((step, stepIndex) => {
        pushWrapped(`   (${stepIndex + 1}/${action.steps.length}) ${displayFix(step)}`, theme.muted);
      });
    }
  });
  pushWrapped('Press Enter to choose an action to preview.', theme.muted);
}

function buildUnitDetailLines(
  view: KitsView,
  unit: KitUnitRow,
  width: number,
  ascii: boolean,
  loading: boolean,
  theme: Theme,
): readonly PaneLine[] {
  const safeWidth = Math.max(12, Math.floor(width));
  const out: PaneLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, safeWidth, ascii)) {
      out.push({ text: line, style });
    }
  };

  // 1. Header with status pill
  const pill = `[${unit.status}]`;
  const cleanTitle = formatText(unit.version !== '' ? `${unit.id}@${unit.version}` : unit.id, ascii);
  const titleBudget = Math.max(4, safeWidth - stringWidth(pill) - 2);
  out.push({ text: `${truncate(cleanTitle, titleBudget, ascii)}  ${pill}`, style: theme.heading });

  const badge = statusBadge(unit.status, ascii, theme);
  if (unit.summary !== '') {
    pushWrapped(`${badge.glyph} ${unit.summary}`, badge.style);
  }

  // 2. Unit metadata
  out.push({ text: '', style: null });
  out.push({ text: 'UNIT', style: theme.heading });
  pushWrapped(`Kind: ${kindDescription(unit.kind)}`, null);
  if (unit.version !== '') {
    pushWrapped(`Version: ${unit.version}`, null);
  }
  pushWrapped(`Source: ${unit.sourceDetail !== '' ? unit.sourceDetail : 'unknown'}`, theme.muted);
  if (unit.updateAvailable !== null && unit.updateAvailable !== '') {
    const arrow = ascii ? '->' : '→';
    const warnGlyph = ascii ? '!' : '▲';
    pushWrapped(
      `${warnGlyph} Update available: ${unit.version || 'installed'} ${arrow} ${unit.updateAvailable}`,
      theme.status.warn,
    );
  }

  // 3. Hosted kit no-archive warning
  const hasHosted = unit.kind === 'hosted' || unit.members.some((member) => member.hosted);
  if (hasHosted) {
    const warnGlyph = ascii ? '!' : '▲';
    const hostedWarnings = [
      ...new Set(
        unit.members
          .filter((member) => member.hosted && member.warning !== null && member.warning !== '')
          .map((member) => member.warning!),
      ),
    ];
    out.push({ text: '', style: null });
    out.push({ text: 'HOSTED KIT NOTICE', style: theme.status.warn });
    if (hostedWarnings.length > 0) {
      for (const warning of hostedWarnings) {
        pushWrapped(`${warnGlyph} ${warning}`, theme.status.warn);
      }
    } else {
      pushWrapped(`${warnGlyph} ${HOSTED_NO_ARCHIVE_WARNING}`, theme.status.warn);
    }
    pushWrapped('Recommendations are never fabricated without a verified local archive.', theme.muted);
  }

  // 4. Member kits
  out.push({ text: '', style: null });
  out.push({ text: `MEMBERS (${unit.members.length})`, style: theme.heading });
  if (unit.members.length === 0) {
    pushWrapped('No member kits recorded.', theme.muted);
  } else {
    const bullet = ascii ? '*' : '›';
    const warnGlyph = ascii ? '!' : '▲';
    for (const member of unit.members) {
      appendMemberDetail(member, bullet, warnGlyph, theme, pushWrapped);
    }
  }

  // 5. Binding conflicts section
  const bindingByKey = new Map<string, KitBindingSummaryRow>(view.bindings.rows.map((row) => [row.key, row]));
  const memberConflicts = unitConflictKeys(unit);
  const workspaceConflicts = view.bindings.rows.filter((row) => row.conflict);
  const allConflictKeys = [...new Set([...memberConflicts, ...workspaceConflicts.map((row) => row.key)])];

  if (allConflictKeys.length > 0) {
    out.push({ text: '', style: null });
    out.push({ text: `BINDING CONFLICTS (${allConflictKeys.length})`, style: theme.status.warn });
    for (const key of allConflictKeys) {
      appendBindingRowLine(out, key, bindingByKey.get(key), safeWidth, ascii, theme);
    }
    pushWrapped(
      'Existing bindings are preserved untouched. Pass explicit --replace <key> to overwrite an occupied binding.',
      theme.status.warn,
    );
  }

  // 6. Unknown collections & problems warnings
  appendWorkspaceWarnings(out, view, safeWidth, ascii, theme);

  // 7. Numbered action preview
  appendActionsPreview(out, unit.actions, safeWidth, ascii, loading, view.root === null, theme);

  return out;
}

function appendMemberDetail(
  member: KitMemberSummary,
  bullet: string,
  warnGlyph: string,
  theme: Theme,
  pushWrapped: (text: string, style: CellStyle | null) => void,
): void {
  const hostedTag = member.hosted ? ' [hosted]' : '';
  const memberHeader =
    member.version !== ''
      ? `${bullet} ${member.id}@${member.version}${hostedTag}`
      : `${bullet} ${member.id}${hostedTag}`;
  pushWrapped(memberHeader, theme.heading);
  pushWrapped(
    `  Bound keys: ${member.boundKeys.length > 0 ? member.boundKeys.join(', ') : 'none'}`,
    member.boundKeys.length > 0 ? theme.status.ok : theme.muted,
  );
  pushWrapped(
    `  Recommended: ${
      member.recommendedKeys.length > 0
        ? member.recommendedKeys.join(', ')
        : member.hosted
          ? 'none (hosted kit has no local archive)'
          : 'none'
    }`,
    member.recommendedKeys.length > 0 ? theme.accent : theme.muted,
  );
  if (member.conflictKeys.length > 0) {
    pushWrapped(`  ${warnGlyph} Conflicts: ${member.conflictKeys.join(', ')}`, theme.status.warn);
  }
  if (member.warning !== null && member.warning !== '') {
    pushWrapped(`  ${warnGlyph} Warning: ${member.warning}`, theme.status.warn);
  }
}

function buildCatalogDetailLines(
  view: KitsView,
  item: KitCatalogRow,
  width: number,
  ascii: boolean,
  loading: boolean,
  theme: Theme,
): readonly PaneLine[] {
  const safeWidth = Math.max(12, Math.floor(width));
  const out: PaneLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, safeWidth, ascii)) {
      out.push({ text: line, style });
    }
  };

  // 1. Header with installed/origin pill
  const pill = `[${item.installed ? 'installed' : item.origin}]`;
  const cleanTitle = formatText(item.title !== '' ? item.title : item.id, ascii);
  const titleBudget = Math.max(4, safeWidth - stringWidth(pill) - 2);
  out.push({ text: `${truncate(cleanTitle, titleBudget, ascii)}  ${pill}`, style: theme.heading });

  const stateGlyph = item.installed ? (ascii ? '+' : '✔') : ascii ? 'o' : '○';
  const stateStyle = item.installed ? theme.status.ok : theme.status.setup;
  if (item.summary !== '') {
    pushWrapped(`${stateGlyph} ${item.summary}`, stateStyle);
  }

  // 2. Catalog details
  out.push({ text: '', style: null });
  out.push({ text: 'CATALOG ENTRY', style: theme.heading });
  pushWrapped(`ID: ${item.id}`, null);
  pushWrapped(`Kind: ${item.kind}`, null);
  pushWrapped(`Origin: ${originDescription(item.origin)}`, originStyle(item.origin, theme));
  pushWrapped(`Version: ${item.version ?? 'latest'}`, null);
  pushWrapped(
    `Workspace state: ${item.installed ? 'Installed' : view.root === null ? 'Available (no workspace open)' : 'Not installed'}`,
    item.installed ? theme.status.ok : theme.muted,
  );
  pushWrapped(`Install spec: ${item.installSpec}`, theme.accent);
  pushWrapped(
    `Recommended keys: ${item.recommendedKeys.length > 0 ? item.recommendedKeys.join(', ') : 'none advertised'}`,
    item.recommendedKeys.length > 0 ? theme.accent : theme.muted,
  );

  // 3. No-workspace guidance (still lets user inspect local catalog entries)
  if (view.root === null) {
    out.push({ text: '', style: null });
    out.push({ text: 'NO WORKSPACE OPEN', style: theme.heading });
    pushWrapped(
      'Switch to Workspaces (6) or run ia inside a workspace directory to install kits or update .ia/bindings.json.',
      theme.muted,
    );
  } else {
    // 4. Highlight occupied bindings overlapping with this catalog item's recommended keys
    const bindingByKey = new Map<string, KitBindingSummaryRow>(view.bindings.rows.map((row) => [row.key, row]));
    const overlappingKeys = item.recommendedKeys.filter((key) => {
      const existing = bindingByKey.get(key);
      return existing !== undefined && existing.entries.length > 0;
    });
    if (overlappingKeys.length > 0) {
      out.push({ text: '', style: null });
      out.push({ text: `BINDING CONFLICTS (${overlappingKeys.length})`, style: theme.status.warn });
      for (const key of overlappingKeys) {
        appendBindingRowLine(out, key, bindingByKey.get(key), safeWidth, ascii, theme);
      }
      pushWrapped(
        'Existing bindings are preserved untouched. Pass explicit --replace <key> to overwrite an occupied binding.',
        theme.status.warn,
      );
    }
  }

  // 5. Workspace warnings (unknown collections / problems / bindings error)
  appendWorkspaceWarnings(out, view, safeWidth, ascii, theme);

  // 6. Numbered action preview
  appendActionsPreview(out, item.actions, safeWidth, ascii, loading, view.root === null, theme);

  return out;
}

function buildEmptyDetailLines(
  view: KitsView,
  section: KitsSection,
  filter: string | undefined,
  width: number,
  ascii: boolean,
  theme: Theme,
): readonly PaneLine[] {
  const safeWidth = Math.max(12, Math.floor(width));
  const out: PaneLine[] = [];
  const pushWrapped = (text: string, style: CellStyle | null): void => {
    for (const line of wrapLine(text, safeWidth, ascii)) {
      out.push({ text: line, style });
    }
  };

  const trimmedFilter = (filter ?? '').trim();
  if (trimmedFilter !== '') {
    out.push({ text: 'NO MATCHES', style: theme.heading });
    pushWrapped(
      `No ${section === 'installed' ? 'installed kits' : 'catalog entries'} match "${trimmedFilter}".`,
      theme.muted,
    );
    pushWrapped('Press Esc to clear the f filter, or switch between Installed and Catalog.', theme.muted);
  } else if (section === 'installed' && view.root === null) {
    out.push({ text: 'NO WORKSPACE OPEN', style: theme.heading });
    pushWrapped(
      'Switch to Workspaces (6) to open a tracked workspace, or run ia inside a workspace directory to inspect installed kits and bindings.',
      null,
    );
    out.push({ text: '', style: null });
    pushWrapped(
      `Switch to Catalog (${view.catalog.length}) to inspect public kits, IA home kits (${view.home}), cache, and local registries.`,
      theme.muted,
    );
  } else if (section === 'installed') {
    out.push({ text: 'NO KITS INSTALLED', style: theme.heading });
    pushWrapped('This workspace has no installed kit units yet.', theme.muted);
    pushWrapped(
      `Switch to Catalog (${view.catalog.length}) to browse @inventarch/public-kits and local kits.`,
      theme.muted,
    );
  } else {
    out.push({ text: 'EMPTY CATALOG', style: theme.heading });
    pushWrapped(
      `No kits found in @inventarch/public-kits, IA home (${view.home}), cache, or local registries.`,
      theme.muted,
    );
  }

  appendWorkspaceWarnings(out, view, safeWidth, ascii, theme);
  return out;
}

function buildInspectorLines(
  options: KitsViewOptions,
  paneWidth: number,
  ascii: boolean,
  theme: Theme,
): readonly PaneLine[] {
  const safeWidth = Math.max(12, Math.floor(paneWidth));
  const loading = options.loading === true;
  const spinnerTick = options.spinnerTick ?? 0;

  if (loading && options.view === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    return [
      { text: 'REFRESHING', style: theme.heading },
      { text: `${spin} Inspecting kits${ellipsis}`, style: theme.accent },
      ...wrapLine(
        'Reading installed kit units, workspace bindings, local home kits, cache, and local registries.',
        safeWidth,
        ascii,
      ).map((text) => ({ text, style: null })),
      { text: '', style: null },
      ...wrapLine('Kit actions are unavailable until live inspection completes.', safeWidth, ascii).map((text) => ({
        text,
        style: theme.muted,
      })),
    ];
  }

  if (options.view === null) {
    return wrapLine('Kit status unavailable.', safeWidth, ascii).map((text) => ({
      text,
      style: theme.muted,
    }));
  }

  const rows = filteredKitRows(options.view, options.section, options.filter);
  if (rows.length === 0) {
    return buildEmptyDetailLines(options.view, options.section, options.filter, safeWidth, ascii, theme);
  }

  const selectedRow = rows[clampSelectedIndex(rows.length, options.selected)]!;
  if (isUnitRow(selectedRow)) {
    return buildUnitDetailLines(options.view, selectedRow, safeWidth, ascii, loading, theme);
  }
  return buildCatalogDetailLines(options.view, selectedRow, safeWidth, ascii, loading, theme);
}

/**
 * Pure detail-pane content & viewport metrics matching `drawKitsView` line-for-line so `app.ts` clamps Kits tab
 * detail scroll via `scrollBy` identically to every other tab.
 */
export function kitsPaneMetrics(geometry: ShellGeometry, options: KitsViewOptions): PaneMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const lines = buildInspectorLines(options, geometry.pane.width, ascii, theme);
  return { contentHeight: lines.length, viewportHeight: Math.max(0, geometry.pane.height) };
}

function drawSummaryStrip(grid: Grid, geometry: ShellGeometry, options: KitsViewOptions, theme: Theme): void {
  const ascii = options.ascii === true;
  const loading = options.loading === true;
  const spinnerTick = options.spinnerTick ?? 0;
  const view = options.view;

  for (let i = 0; i < geometry.summaryRows; i += 1) {
    grid.fillRect(0, geometry.summaryTop + i, grid.columns, 1, null, ' ', ascii);
  }

  const y = geometry.summaryTop;
  const limit = Math.max(0, grid.columns - 1);
  if (limit <= 1) return;

  if (loading && view === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    grid.putStyled(1, y, `${spin} Inspecting kits${ellipsis}`, theme.accent, limit - 1, ascii);
    return;
  }

  if (view === null) {
    grid.putStyled(1, y, 'Kit status unavailable.', theme.muted, limit - 1, ascii);
    return;
  }

  const sep = ascii ? ' | ' : ' · ';
  const installedCount = view.units.length;
  const catalogCount = view.catalog.length;
  const installedActive = options.section === 'installed';

  let x = 1;
  const installedText = installedActive ? `[Installed (${installedCount})]` : `Installed (${installedCount})`;
  const catalogText = installedActive ? `Catalog (${catalogCount})` : `[Catalog (${catalogCount})]`;

  x += grid.putStyled(x, y, installedText, installedActive ? theme.deepAccent : theme.muted, limit - x, ascii);
  if (x < limit) x += grid.putStyled(x, y, '  ', null, limit - x, ascii);
  if (x < limit) {
    x += grid.putStyled(x, y, catalogText, installedActive ? theme.muted : theme.deepAccent, limit - x, ascii);
  }

  // Reserve space for active filter when present so `f` filter text is always visible even at 80 columns
  const trimmedFilter = (options.filter ?? '').trim();
  const filterDisplay = trimmedFilter !== '' ? `filter: "${formatText(trimmedFilter, ascii)}"` : '';
  const filterReserve = filterDisplay !== '' ? Math.min(26, stringWidth(sep) + stringWidth(filterDisplay)) : 0;
  const metaLimit = Math.max(x, limit - filterReserve);

  // Binding count (compact form when conflict badge + filter compete at 80 columns)
  const bindingCount = view.bindings.rows.length;
  const fullBindingsLabel = `${bindingCount} ${bindingCount === 1 ? 'binding' : 'bindings'}`;
  const conflictFull =
    view.bindings.conflictCount > 0
      ? `[${view.bindings.conflictCount} ${view.bindings.conflictCount === 1 ? 'conflict' : 'conflicts'}]`
      : '';
  const needTightBindings =
    conflictFull !== '' &&
    metaLimit - x < stringWidth(sep) * 2 + stringWidth(fullBindingsLabel) + stringWidth(conflictFull);
  const bindingsLabel = needTightBindings
    ? `${bindingCount}b`
    : metaLimit - x >= stringWidth(sep) + stringWidth(fullBindingsLabel)
      ? fullBindingsLabel
      : `${bindingCount}b`;
  if (metaLimit - x >= stringWidth(sep) + stringWidth(bindingsLabel)) {
    x += grid.putStyled(x, y, sep, theme.muted, metaLimit - x, ascii);
    x += grid.putStyled(x, y, bindingsLabel, null, metaLimit - x, ascii);
  }

  // Conflict badge when bindings.conflictCount > 0
  if (view.bindings.conflictCount > 0) {
    const conflicts = view.bindings.conflictCount;
    const compactBadge = `[!${conflicts}]`;
    const badgeText = metaLimit - x >= stringWidth(sep) + stringWidth(conflictFull) ? conflictFull : compactBadge;
    if (metaLimit - x >= stringWidth(sep) + stringWidth(badgeText)) {
      x += grid.putStyled(x, y, sep, theme.muted, metaLimit - x, ascii);
      x += grid.putStyled(x, y, badgeText, theme.badge.warn, metaLimit - x, ascii);
    }
  } else if (view.bindings.error !== null && view.bindings.error !== '') {
    const errBadge = '[bindings error]';
    if (metaLimit - x >= stringWidth(sep) + stringWidth(errBadge)) {
      x += grid.putStyled(x, y, sep, theme.muted, metaLimit - x, ascii);
      x += grid.putStyled(x, y, errBadge, theme.badge.fail, metaLimit - x, ascii);
    }
  }

  // No-workspace marker when room allows
  if (view.root === null && metaLimit - x >= stringWidth(sep) + 12) {
    x += grid.putStyled(x, y, sep, theme.muted, metaLimit - x, ascii);
    x += grid.putStyled(x, y, 'no workspace', theme.muted, metaLimit - x, ascii);
  }

  // Active filter text
  if (filterDisplay !== '' && limit - x >= stringWidth(sep) + 6) {
    x += grid.putStyled(x, y, sep, theme.muted, limit - x, ascii);
    x += grid.putStyled(x, y, filterDisplay, theme.accent, limit - x, ascii);
  }

  // Background refresh spinner when updating an existing view
  if (loading && limit - x >= stringWidth(sep) + 12) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    x += grid.putStyled(x, y, sep, theme.muted, limit - x, ascii);
    grid.putStyled(x, y, `${spin} refreshing${ellipsis}`, theme.accent, limit - x, ascii);
  }
}

function unitInfoText(
  unit: KitUnitRow,
  mode: InstalledColumns['mode'],
  ascii: boolean,
  theme: Theme,
): {
  readonly text: string;
  readonly style: CellStyle;
} {
  const memberCount = unit.members.length;
  const conflicts = unitConflictKeys(unit).length;
  const sep = ascii ? ' | ' : ' · ';
  const arrow = ascii ? '->' : '→';

  if (mode === 'wide') {
    const countPart = `${memberCount} ${memberCount === 1 ? 'kit' : 'kits'}`;
    if (conflicts > 0) {
      return {
        text: `${countPart}${sep}!${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'}`,
        style: theme.status.warn,
      };
    }
    if (unit.updateAvailable !== null && unit.updateAvailable !== '') {
      return { text: `${countPart}${sep}${arrow} ${unit.updateAvailable}`, style: theme.accent };
    }
    if (unit.kind === 'hosted') {
      return { text: `${countPart}${sep}no archive`, style: theme.status.warn };
    }
    return { text: countPart, style: theme.muted };
  }

  const countPart = `${memberCount}m`;
  if (conflicts > 0) return { text: `${countPart} !${conflicts}c`, style: theme.status.warn };
  if (unit.updateAvailable !== null && unit.updateAvailable !== '') {
    return { text: `${countPart} ${ascii ? '^' : '↑'}upd`, style: theme.accent };
  }
  if (unit.kind === 'hosted') return { text: `${countPart} !arc`, style: theme.status.warn };
  return { text: countPart, style: theme.muted };
}

function drawInstalledList(
  grid: Grid,
  geometry: ShellGeometry,
  rows: readonly KitUnitRow[],
  options: KitsViewOptions,
  listFocused: boolean,
  ascii: boolean,
  theme: Theme,
): void {
  const selectedIndex = clampSelectedIndex(rows.length, options.selected);
  const dataViewport = Math.max(0, geometry.list.height - 1);
  const listOverflowing = dataViewport > 0 && rows.length > dataViewport;
  let firstRow = clampScroll(options.scroll.list, rows.length, dataViewport);
  if (selectedIndex < firstRow) firstRow = selectedIndex;
  if (selectedIndex >= firstRow + dataViewport) firstRow = selectedIndex - dataViewport + 1;
  firstRow = clampScroll(firstRow, rows.length, dataViewport);

  const usableWidth = Math.max(0, geometry.list.width - 3 - (listOverflowing ? 1 : 0));
  const cols = computeInstalledColumns(usableWidth);
  const unitX = 3;
  const kindX = unitX + cols.unitWidth + 1;
  const infoX = kindX + cols.kindWidth + 1;

  if (geometry.list.height >= 1) {
    const headerStyle = listFocused ? theme.heading : theme.muted;
    grid.putStyled(unitX, geometry.list.top, pad('Unit', cols.unitWidth, ascii), headerStyle, cols.unitWidth, ascii);
    grid.putStyled(kindX, geometry.list.top, pad('Kind', cols.kindWidth, ascii), headerStyle, cols.kindWidth, ascii);
    const infoHeader = cols.mode === 'wide' ? 'Members / Status' : 'Info';
    grid.putStyled(
      infoX,
      geometry.list.top,
      pad(infoHeader, cols.infoWidth, ascii),
      headerStyle,
      cols.infoWidth,
      ascii,
    );
  }

  const visibleRows = rows.slice(firstRow, firstRow + dataViewport);
  visibleRows.forEach((unit, offset) => {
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

    const cursorStyle = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
    grid.putStyled(1, y, chosen ? (ascii ? '>' : '›') : ' ', cursorStyle, 1, ascii);

    // Status glyph + id@version
    const badge = statusBadge(unit.status, ascii, theme);
    const glyphW = grid.putStyled(unitX, y, badge.glyph, withBg(badge.style), cols.unitWidth, ascii);
    const idBudget = Math.max(0, cols.unitWidth - glyphW - 1);
    const unitLabel = unit.version !== '' ? `${unit.id}@${unit.version}` : unit.id;
    const textStyle: CellStyle | null = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
    if (idBudget > 0) {
      grid.putStyled(
        unitX + glyphW + 1,
        y,
        pad(formatText(unitLabel, ascii), idBudget, ascii),
        textStyle,
        idBudget,
        ascii,
      );
    }

    // Kind badge
    const kindText = kindBadgeLabel(unit.kind, cols.mode);
    grid.putStyled(
      kindX,
      y,
      pad(kindText, cols.kindWidth, ascii),
      withBg(chosen && listFocused ? theme.selection : kindStyle(unit.kind, theme)),
      cols.kindWidth,
      ascii,
    );

    // Member count & conflict/update hint
    const info = unitInfoText(unit, cols.mode, ascii, theme);
    grid.putStyled(
      infoX,
      y,
      truncate(formatText(info.text, ascii), cols.infoWidth, ascii),
      withBg(chosen && listFocused ? theme.selection : info.style),
      cols.infoWidth,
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

function drawCatalogList(
  grid: Grid,
  geometry: ShellGeometry,
  rows: readonly KitCatalogRow[],
  options: KitsViewOptions,
  listFocused: boolean,
  ascii: boolean,
  theme: Theme,
): void {
  const selectedIndex = clampSelectedIndex(rows.length, options.selected);
  const dataViewport = Math.max(0, geometry.list.height - 1);
  const listOverflowing = dataViewport > 0 && rows.length > dataViewport;
  let firstRow = clampScroll(options.scroll.list, rows.length, dataViewport);
  if (selectedIndex < firstRow) firstRow = selectedIndex;
  if (selectedIndex >= firstRow + dataViewport) firstRow = selectedIndex - dataViewport + 1;
  firstRow = clampScroll(firstRow, rows.length, dataViewport);

  const usableWidth = Math.max(0, geometry.list.width - 3 - (listOverflowing ? 1 : 0));
  const cols = computeCatalogColumns(usableWidth);
  const nameX = 3;
  const originX = nameX + cols.nameWidth + 1;
  const summaryX = originX + cols.originWidth + 1;

  if (geometry.list.height >= 1) {
    const headerStyle = listFocused ? theme.heading : theme.muted;
    grid.putStyled(
      nameX,
      geometry.list.top,
      pad('Catalog Kit', cols.nameWidth, ascii),
      headerStyle,
      cols.nameWidth,
      ascii,
    );
    grid.putStyled(
      originX,
      geometry.list.top,
      pad('Origin', cols.originWidth, ascii),
      headerStyle,
      cols.originWidth,
      ascii,
    );
    grid.putStyled(
      summaryX,
      geometry.list.top,
      pad('Summary', cols.summaryWidth, ascii),
      headerStyle,
      cols.summaryWidth,
      ascii,
    );
  }

  const visibleRows = rows.slice(firstRow, firstRow + dataViewport);
  visibleRows.forEach((item, offset) => {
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

    const cursorStyle = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
    grid.putStyled(1, y, chosen ? (ascii ? '>' : '›') : ' ', cursorStyle, 1, ascii);

    // Installed glyph + title/id
    const glyph = item.installed ? (ascii ? '+' : '✔') : ascii ? 'o' : '○';
    const glyphStyle = item.installed ? theme.status.ok : theme.status.setup;
    const glyphW = grid.putStyled(nameX, y, glyph, withBg(glyphStyle), cols.nameWidth, ascii);
    const labelBudget = Math.max(0, cols.nameWidth - glyphW - 1);
    const displayName = item.title !== '' ? item.title : item.id;
    const textStyle: CellStyle | null = chosen ? (listFocused ? theme.selection : theme.selectionInactive) : null;
    if (labelBudget > 0) {
      grid.putStyled(
        nameX + glyphW + 1,
        y,
        pad(formatText(displayName, ascii), labelBudget, ascii),
        textStyle,
        labelBudget,
        ascii,
      );
    }

    // Origin
    const originText = originLabel(item.origin, cols.mode);
    grid.putStyled(
      originX,
      y,
      pad(originText, cols.originWidth, ascii),
      withBg(chosen && listFocused ? theme.selection : originStyle(item.origin, theme)),
      cols.originWidth,
      ascii,
    );

    // Installed badge + summary
    if (item.installed) {
      const badgeText = cols.mode === 'wide' ? '[installed]' : '[inst]';
      const badgeUsed = grid.putStyled(
        summaryX,
        y,
        badgeText,
        withBg(chosen && listFocused ? theme.selection : theme.status.ok),
        cols.summaryWidth,
        ascii,
      );
      const restWidth = cols.summaryWidth - badgeUsed - 1;
      if (restWidth > 2 && item.summary !== '') {
        grid.putStyled(
          summaryX + badgeUsed + 1,
          y,
          truncate(formatText(item.summary, ascii), restWidth, ascii),
          withBg(chosen && listFocused ? theme.selection : theme.muted),
          restWidth,
          ascii,
        );
      }
    } else {
      grid.putStyled(
        summaryX,
        y,
        truncate(formatText(item.summary, ascii), cols.summaryWidth, ascii),
        withBg(chosen && listFocused ? theme.selection : theme.muted),
        cols.summaryWidth,
        ascii,
      );
    }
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

/**
 * Draws the `Kits` tab summary strip (Installed/Catalog switcher, binding count, conflict badge, active `f` filter),
 * focus-aware dividers, Installed or Catalog list (left/top pane), and scrollable `KIT DETAILS` inspector with
 * proportional scrollbar (right/bottom pane) into `grid`.
 */
export function drawKitsView(grid: Grid, geometry: ShellGeometry, options: KitsViewOptions): PaneMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const loading = options.loading === true;
  const spinnerTick = options.spinnerTick ?? 0;
  const view = options.view;

  // 1. Summary strip
  drawSummaryStrip(grid, geometry, options, theme);

  // 2. Focus-aware dividers
  const listFocused = options.focusedPane === 'list' && options.overlayActive !== true;
  const paneFocused = options.focusedPane === 'pane' && options.overlayActive !== true;
  const listTitle = options.section === 'installed' ? 'INSTALLED KITS' : 'KIT CATALOG';

  if (geometry.split !== null) {
    drawFocusDivider(grid, 0, geometry.dividerRow, geometry.split, listTitle, listFocused, ascii);
    grid.putStyled(geometry.split, geometry.dividerRow, ascii ? '+' : '┬', theme.border, 1, ascii);
    drawFocusDivider(
      grid,
      geometry.split + 1,
      geometry.dividerRow,
      grid.columns - geometry.split - 1,
      'KIT DETAILS',
      paneFocused,
      ascii,
    );
    for (let y = geometry.list.top; y < geometry.list.top + geometry.list.height; y += 1) {
      grid.putStyled(geometry.split, y, ascii ? '|' : '│', theme.border, 1, ascii);
    }
  } else {
    drawFocusDivider(grid, 0, geometry.dividerRow, grid.columns, listTitle, listFocused, ascii);
    drawFocusDivider(grid, 0, geometry.pane.top - 1, grid.columns, 'KIT DETAILS', paneFocused, ascii);
  }

  // 3. Left / top pane: loading, empty, or filtered Installed/Catalog table
  const listLimit = Math.max(0, geometry.list.width - 2);
  const rows = filteredKitRows(view, options.section, options.filter);

  if (loading && view === null) {
    const spin = spinnerFrame(spinnerTick, ascii);
    const ellipsis = ascii ? '...' : '…';
    if (geometry.list.height >= 1) {
      grid.putStyled(1, geometry.list.top, `${spin} Inspecting kits${ellipsis}`, theme.accent, listLimit, ascii);
    }
    if (geometry.list.height >= 2) {
      grid.putStyled(
        1,
        geometry.list.top + 1,
        `Reading lockfile, bindings & catalog${ellipsis}`,
        theme.muted,
        listLimit,
        ascii,
      );
    }
    if (geometry.list.height >= 3) {
      grid.putStyled(
        1,
        geometry.list.top + 2,
        'Actions unlock when inspection finishes.',
        theme.muted,
        listLimit,
        ascii,
      );
    }
  } else if (view === null) {
    if (geometry.list.height >= 1) {
      grid.putStyled(1, geometry.list.top, 'Kit status unavailable.', theme.muted, listLimit, ascii);
    }
  } else if (rows.length === 0) {
    const trimmedFilter = (options.filter ?? '').trim();
    const emptyLines =
      trimmedFilter !== ''
        ? [
            `No ${options.section === 'installed' ? 'installed kits' : 'catalog entries'} match "${formatText(trimmedFilter, ascii)}".`,
            'Clear the filter or switch sections.',
          ]
        : options.section === 'installed' && view.root === null
          ? [
              'No workspace open.',
              'Switch to Workspaces (6) or run ia inside a workspace.',
              `Switch to Catalog (${view.catalog.length}) to browse local kits.`,
            ]
          : options.section === 'installed'
            ? ['No kits installed in this workspace.', `Switch to Catalog (${view.catalog.length}) to install kits.`]
            : ['No catalog kits found.'];
    emptyLines.slice(0, geometry.list.height).forEach((line, idx) => {
      const style = idx === 0 && view.root === null && trimmedFilter === '' ? theme.heading : theme.muted;
      grid.putStyled(1, geometry.list.top + idx, formatText(line, ascii), style, listLimit, ascii);
    });
  } else if (options.section === 'installed') {
    drawInstalledList(grid, geometry, rows as readonly KitUnitRow[], options, listFocused, ascii, theme);
  } else {
    drawCatalogList(grid, geometry, rows as readonly KitCatalogRow[], options, listFocused, ascii, theme);
  }

  // 4. Right / bottom pane: scrollable KIT DETAILS inspector + proportional scrollbar
  const detailLines = buildInspectorLines(options, geometry.pane.width, ascii, theme);
  const clampedPaneOffset = clampScroll(options.scroll.pane, detailLines.length, geometry.pane.height);
  const selectedRow = rows.length > 0 ? rows[clampSelectedIndex(rows.length, options.selected)] : undefined;

  const visibleDetail = detailLines.slice(clampedPaneOffset, clampedPaneOffset + geometry.pane.height);
  visibleDetail.forEach((line, index) => {
    const lineIndex = clampedPaneOffset + index;
    const y = geometry.pane.top + index;
    if (lineIndex === 0 && selectedRow !== undefined) {
      const pill = isUnitRow(selectedRow)
        ? `[${selectedRow.status}]`
        : `[${selectedRow.installed ? 'installed' : selectedRow.origin}]`;
      const pillPos = line.text.lastIndexOf(pill);
      if (pillPos > 0) {
        const prefix = line.text.slice(0, pillPos);
        const used = grid.putStyled(geometry.pane.left, y, prefix, theme.heading, geometry.pane.width, ascii);
        const remaining = geometry.pane.width - used;
        if (remaining > 0) {
          const pillStyle = isUnitRow(selectedRow)
            ? statusPillStyle(selectedRow.status, theme)
            : selectedRow.installed
              ? theme.badge.ok
              : theme.badge.info;
          grid.putStyled(geometry.pane.left + used, y, pill, pillStyle, remaining, ascii);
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

  return { contentHeight: detailLines.length, viewportHeight: Math.max(0, geometry.pane.height) };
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

function computeKitModalLayout(columns: number, rows: number, options: KitActionModalOptions): KitModalLayout {
  const rect = centeredRect(columns, rows, 76, 20, 2, 1);
  const total = options.actions.length;
  if (rect.width < 16 || rect.height < 10) {
    return {
      rect,
      bannerRows: 0,
      previewRows: 0,
      viewportHeight: 0,
      clampedOffset: 0,
      maxOffset: 0,
      total,
      selected: 0,
    };
  }

  // Fixed chrome: top border(1) + summary(1) + list divider(1) + preview divider(1) + footer divider(1) + footer(1) + bottom border(1) = 7
  const available = rect.height - 7;
  const hasConflicts = (options.conflicts?.length ?? 0) > 0;
  const bannerRows = !hasConflicts ? 0 : available >= 9 ? 2 : available >= 5 ? 1 : 0;
  const remainingAfterBanner = available - bannerRows;
  const previewRows =
    remainingAfterBanner >= 10
      ? 5
      : remainingAfterBanner >= 7
        ? 4
        : remainingAfterBanner >= 4
          ? 3
          : Math.max(1, remainingAfterBanner - 1);
  const viewportHeight = Math.max(1, available - bannerRows - previewRows);
  const selected = total === 0 ? 0 : Math.max(0, Math.min(total - 1, Math.trunc(options.selected)));
  const maxOffset = maxScrollOffset(total, viewportHeight);
  const clampedOffset = clampActionWindow(total, selected, viewportHeight, options.scroll);

  return { rect, bannerRows, previewRows, viewportHeight, clampedOffset, maxOffset, total, selected };
}

/** Pure viewport & scroll metrics for `drawKitActionModal`, enabling exact scroll clamping in `app.ts`. */
export function kitActionModalMetrics(columns: number, rows: number, options: KitActionModalOptions): ModalMetrics {
  const layout = computeKitModalLayout(columns, rows, options);
  return {
    rect: layout.rect,
    contentHeight: layout.total,
    viewportHeight: layout.viewportHeight,
    clampedOffset: layout.clampedOffset,
    maxOffset: layout.maxOffset,
  };
}

/**
 * Renders the centered Kit Action Picker modal cleanly over an existing `Grid`.
 * Shows `<Target Title> — Choose Action`, optional target summary, conflict notice banner when `conflicts` is
 * non-empty, selectable action list with `[repo]` scope badge and `(Recommended)` tag, full command preview
 * (including numbered two-phase steps for `Install & Bind`), proportional scrollbar, and preview-first footer
 * (or `pasteSuppressedText` when `pasteSuppressed` is true).
 */
export function drawKitActionModal(grid: Grid, options: KitActionModalOptions): ModalMetrics {
  const theme = options.theme ?? THEME;
  const ascii = options.ascii === true;
  const layout = computeKitModalLayout(grid.columns, grid.rows, options);
  const { rect, bannerRows, previewRows, viewportHeight, clampedOffset, maxOffset, total, selected } = layout;

  if (rect.width < 16 || rect.height < 10) {
    return { rect, contentHeight: total, viewportHeight: 0, clampedOffset: 0, maxOffset: 0 };
  }

  const countBadge = `${total} ${total === 1 ? 'action' : 'actions'}`;
  const sep = ascii ? ' | ' : ' · ';

  // Opaque interior clear so underlying frame cells never bleed through.
  grid.fillRect(rect.x, rect.y, rect.width, rect.height, null, ' ', ascii);
  grid.drawBox(rect, {
    title: formatText(`${options.targetTitle} — Choose Action`, ascii),
    rightTitle: countBadge,
    focused: true,
    ascii,
  });

  const contentX = rect.x + 2;
  const contentWidth = Math.max(1, rect.width - 4);

  // Row 1 inside modal: target summary strip
  const summaryText =
    options.targetSummary !== undefined && options.targetSummary.trim() !== ''
      ? options.targetSummary
      : `Target: ${options.targetTitle}`;
  grid.putStyled(contentX, rect.y + 1, formatText(summaryText, ascii), theme.muted, contentWidth, ascii);

  // Optional conflict notice banner
  const conflicts = options.conflicts ?? [];
  if (bannerRows > 0 && conflicts.length > 0) {
    const warnGlyph = ascii ? '!' : '▲';
    const bannerY = rect.y + 2;
    const badgeLabel = `[${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'}]`;
    const used = grid.putStyled(
      contentX,
      bannerY,
      `${warnGlyph} ${badgeLabel} `,
      theme.badge.warn,
      contentWidth,
      ascii,
    );
    const keyList = conflicts.map((key) => formatText(key, ascii)).join(', ');
    if (contentWidth > used) {
      grid.putStyled(contentX + used, bannerY, `Occupied: ${keyList}`, theme.status.warn, contentWidth - used, ascii);
    }
    if (bannerRows >= 2) {
      grid.putStyled(
        contentX,
        bannerY + 1,
        'Existing bindings stay intact; pass --replace <key> explicitly to overwrite.',
        theme.status.warn,
        contentWidth,
        ascii,
      );
    }
  }

  const listDividerY = rect.y + 2 + bannerRows;
  drawModalInnerDivider(grid, rect, listDividerY, undefined, ascii, theme);

  // Action list viewport
  const listTop = listDividerY + 1;
  const showScrollbar = total > viewportHeight;
  const innerLeft = rect.x + 1;
  const innerWidth = Math.max(1, rect.width - 2 - (showScrollbar ? 1 : 0));
  const rowContentWidth = Math.max(1, innerWidth - 2);

  if (total === 0) {
    wrapLine('No actions available for this kit entry.', rowContentWidth, ascii)
      .slice(0, viewportHeight)
      .forEach((line, index) => {
        grid.putStyled(contentX, listTop + index, line, theme.muted, rowContentWidth, ascii);
      });
  } else {
    const slice = options.actions.slice(clampedOffset, clampedOffset + viewportHeight);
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

      // Right-aligned explicit write-scope badge (`[repo]` / `[user]` / `[none]`)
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

  // Highlighted action preview section (scope + full command preview)
  const previewDividerY = listTop + viewportHeight;
  drawModalInnerDivider(grid, rect, previewDividerY, 'SELECTED ACTION', ascii, theme);

  const selectedAction = total > 0 ? options.actions[selected] : undefined;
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

    // Full command preview (`displayFix` for every step, numbered when multi-step)
    const steps = selectedAction.steps;
    const cmdRowsBudget = Math.max(1, previewRows - rowOffset);
    if (steps.length === 0) {
      if (rowOffset < previewRows) {
        grid.putStyled(contentX, previewTop + rowOffset, 'Command: none', theme.muted, contentWidth, ascii);
        rowOffset += 1;
      }
    } else if (steps.length === 1) {
      if (rowOffset < previewRows) {
        const cmdLabel = 'Command: ';
        const labelW = grid.putStyled(contentX, previewTop + rowOffset, cmdLabel, theme.heading, contentWidth, ascii);
        if (contentWidth > labelW) {
          grid.putStyled(
            contentX + labelW,
            previewTop + rowOffset,
            formatText(displayFix(steps[0]!), ascii),
            theme.accent,
            contentWidth - labelW,
            ascii,
          );
        }
        rowOffset += 1;
      }
    } else {
      const maxStepsToShow = steps.length <= cmdRowsBudget ? steps.length : Math.max(1, cmdRowsBudget - 1);
      for (let idx = 0; idx < maxStepsToShow && rowOffset < previewRows; idx += 1) {
        const stepLine = `${idx + 1}. ${formatText(displayFix(steps[idx]!), ascii)}`;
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
        'No kit actions are available for this entry.',
        theme.muted,
        contentWidth,
        ascii,
      );
    }
  }

  // Footer divider + preview-first key hints (or Decision 1 paste-suppressed notice)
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
