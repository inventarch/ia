/**
 * Pure data models for the 6-tab console shell (`Overview`, `Hosts`, `Kits`, `Versions`, `Diagnostics`, `Workspaces`)
 * and the `/` command palette (Stage B / M2). Every selector derives strictly from `ConsoleState`, `Offer[]`, and
 * `RepoRow[]` without I/O so later milestones (M3 Hosts, M4 Versions, M5 Kits) can enrich individual tabs cleanly
 * without changing the shell architecture.
 */
import type { CheckStatus } from '../doctor.js';
import { displayFix } from '../fix.js';
import type { Offer } from './offers.js';
import type { ConsoleCheck, ConsoleState } from './state.js';
import { areaOf } from './state.js';
import type { RepoRow } from './workspaces-state.js';
import { classify } from './workspaces-state.js';

export type TabId = 'overview' | 'hosts' | 'kits' | 'versions' | 'diagnostics' | 'workspaces';
export type TabDigit = 1 | 2 | 3 | 4 | 5 | 6;

export interface TabMeta {
  readonly id: TabId;
  readonly digit: TabDigit;
  readonly label: string;
  /** Compact label used at 80–99 columns so all 6 tabs and badges fit cleanly without truncation. */
  readonly shortLabel: string;
}

export const TAB_ORDER: readonly TabId[] = ['overview', 'hosts', 'kits', 'versions', 'diagnostics', 'workspaces'];

export const TAB_META: Readonly<Record<TabId, TabMeta>> = {
  overview: { id: 'overview', digit: 1, label: 'Overview', shortLabel: 'Over' },
  hosts: { id: 'hosts', digit: 2, label: 'Hosts', shortLabel: 'Hosts' },
  kits: { id: 'kits', digit: 3, label: 'Kits', shortLabel: 'Kits' },
  versions: { id: 'versions', digit: 4, label: 'Versions', shortLabel: 'Vers' },
  diagnostics: { id: 'diagnostics', digit: 5, label: 'Diagnostics', shortLabel: 'Diag' },
  workspaces: { id: 'workspaces', digit: 6, label: 'Workspaces', shortLabel: 'Work' },
};

/** Cycles to the next tab in `tabs` (wrapping from the last tab back to the first). */
export function nextTab(id: TabId, tabs: readonly TabId[] = TAB_ORDER): TabId {
  const list = tabs.length === 0 ? TAB_ORDER : tabs;
  const index = list.indexOf(id);
  return list[(index === -1 ? 0 : index + 1) % list.length]!;
}

/** Cycles to the previous tab in `tabs` (wrapping from the first tab to the last). */
export function prevTab(id: TabId, tabs: readonly TabId[] = TAB_ORDER): TabId {
  const list = tabs.length === 0 ? TAB_ORDER : tabs;
  const index = list.indexOf(id);
  return list[(index === -1 ? 0 : index - 1 + list.length) % list.length]!;
}

/** Maps a 1–6 digit key directly to its tab id. */
export function tabForDigit(digit: TabDigit): TabId {
  return TAB_ORDER[digit - 1]!;
}

/** Default initial tab: `'overview'` inside a workspace, `'workspaces'` outside any workspace. */
export function defaultTab(hasRepo: boolean): TabId {
  return hasRepo ? 'overview' : 'workspaces';
}

/**
 * Visible tabs in bar order. All 6 tabs remain visible and reachable regardless of workspace context; outside a
 * workspace, `defaultTab(false)` opens `'workspaces'` while `'overview'`, `'versions'`, and `'diagnostics'` remain
 * accessible for global/running checks.
 */
export function availableTabs(hasRepo: boolean): readonly TabId[] {
  return hasRepo ? TAB_ORDER : [...TAB_ORDER];
}

export type TabRowStatus = CheckStatus | 'setup' | 'unreported';

export interface TabItem {
  readonly id: string;
  readonly kind: 'check' | 'offer' | 'summary';
  readonly title: string;
  readonly status: TabRowStatus;
  /** Compact inline status/detail summary rendered in the list row. */
  readonly summary: string;
  readonly source?: ConsoleCheck['from'] | 'offer' | undefined;
  /** Structured detail lines rendered in the detail pane when this row is selected. */
  readonly detailLines: readonly string[];
  readonly check?: ConsoleCheck | undefined;
  /** Runnable offer triggered when pressing Enter on this row (when enabled and not loading/cached). */
  readonly offer?: Offer | undefined;
}

export interface TabSummaryFact {
  readonly label: string;
  readonly value: string;
  readonly status?: TabRowStatus | undefined;
}

export interface TabViewModel {
  readonly tab: TabId;
  readonly title: string;
  readonly summaryFacts: readonly TabSummaryFact[];
  readonly items: readonly TabItem[];
  readonly checks: readonly ConsoleCheck[];
  readonly offers: readonly Offer[];
  readonly emptyMessage: string;
}

export interface VersionsSummary {
  readonly global: string;
  readonly repo: string | null;
  readonly latest: string | null;
  readonly manager: string | null;
  readonly managerConflict: readonly string[];
}

export interface VersionsTabModel extends TabViewModel {
  readonly versions: VersionsSummary;
}

export type DiagnosticsScope = 'all' | 'issues' | 'running' | 'repo';

export const DIAGNOSTICS_SCOPES: readonly DiagnosticsScope[] = ['all', 'issues', 'running', 'repo'];

/** Cycles to the next diagnostics scope filter. */
export function nextDiagnosticsScope(scope: DiagnosticsScope): DiagnosticsScope {
  const index = DIAGNOSTICS_SCOPES.indexOf(scope);
  return DIAGNOSTICS_SCOPES[(index === -1 ? 0 : index + 1) % DIAGNOSTICS_SCOPES.length]!;
}

export interface DiagnosticsFilter {
  readonly scope: DiagnosticsScope;
  readonly query?: string | undefined;
}

export interface DiagnosticsCounts {
  readonly total: number;
  readonly issues: number;
  readonly running: number;
  readonly repo: number;
  readonly matched: number;
  readonly fixable: number;
}

export interface DiagnosticsTabModel extends TabViewModel {
  readonly filter: DiagnosticsFilter;
  readonly counts: DiagnosticsCounts;
}

const HOST_AREAS: ReadonlySet<string> = new Set(['host', 'plugin', 'marketplace']);
const KIT_AREAS: ReadonlySet<string> = new Set(['kits', 'lock']);
const VERSION_AREAS: ReadonlySet<string> = new Set(['cli', 'updates']);
const VERSION_CHECK_IDS: ReadonlySet<string> = new Set([
  'cli-version',
  'updates',
  'updates-account',
  'compatibility',
  'node',
  'support-target',
  'install-channel',
  'package-manager',
  'vocabulary',
]);

const FROM_LABELS: Readonly<Record<ConsoleCheck['from'], string>> = {
  running: 'running',
  repo: 'repo',
  'in-process': 'local',
};

const CHECK_SEVERITY_RANK: Readonly<Record<CheckStatus, number>> = {
  fail: 0,
  warn: 1,
  unknown: 2,
  info: 3,
  ok: 4,
};

function isStateLoadingOrCached(state: ConsoleState, loading?: boolean): boolean {
  if (loading === true) return true;
  const flagged = state as { readonly cached?: unknown; readonly loading?: unknown };
  return flagged.cached === true || flagged.loading === true;
}

function isRunnableOffer(offer: Offer): boolean {
  return offer.disabled === undefined && offer.view === undefined && offer.steps.length > 0;
}

/** Finds the best matching runnable `Offer` for a doctor check, preferring an exact `fix:<id>` match. */
export function offerForCheck(check: ConsoleCheck, offers: readonly Offer[]): Offer | undefined {
  if (!check.reported) return undefined;
  const exact = offers.find((offer) => offer.id === `fix:${check.id}` && isRunnableOffer(offer));
  if (exact !== undefined) return exact;
  return offers.find((offer) => offer.answers.includes(check.id) && isRunnableOffer(offer));
}

function checkStatusOf(check: ConsoleCheck, offer: Offer | undefined): TabRowStatus {
  if (!check.reported) return 'unreported';
  if (check.status === 'info' && offer !== undefined && offer.group === 'setup') return 'setup';
  return check.status;
}

function checkDetailLines(check: ConsoleCheck, offer: Offer | undefined): readonly string[] {
  const lines: string[] = [
    `Check: ${check.id}`,
    `Status: ${check.reported ? check.status : 'not reported'} (${FROM_LABELS[check.from]})`,
    '',
    check.detail,
  ];
  if (check.remedy !== null && check.remedy !== '') {
    lines.push('', `Remedy: ${check.remedy}`);
  }
  if (offer !== undefined) {
    lines.push('', `Action: ${offer.title}`);
    for (const [index, step] of offer.steps.entries()) {
      const cmd = displayFix(step);
      lines.push(offer.steps.length > 1 ? `  ${index + 1}. ${cmd}` : `  ${cmd}`);
    }
    if (offer.changes.length > 0) {
      lines.push(`Changes: ${offer.changes.join(', ')}`);
    }
  }
  return lines;
}

function offerStatusOf(offer: Offer, state: ConsoleState): TabRowStatus {
  if (offer.disabled !== undefined) return 'unknown';
  if (offer.group === 'setup') return 'setup';
  if (offer.group === 'more') return 'info';
  const hasFail = offer.answers.some((id) => state.checks.some((row) => row.id === id && row.status === 'fail'));
  return hasFail ? 'fail' : 'warn';
}

function offerDetailLines(offer: Offer): readonly string[] {
  const lines: string[] = [offer.explain];
  if (offer.disabled !== undefined) {
    lines.push('', `Unavailable: ${offer.disabled}`);
    return lines;
  }
  if (offer.steps.length > 0) {
    lines.push('', 'Commands:');
    for (const [index, step] of offer.steps.entries()) {
      const cmd = displayFix(step);
      lines.push(offer.steps.length > 1 ? `  ${index + 1}. ${cmd}` : `  ${cmd}`);
    }
  }
  if (offer.input !== undefined) {
    lines.push(`Input: ${offer.input.label}`);
  }
  if (offer.changes.length > 0) {
    lines.push('', `Changes: ${offer.changes.join(', ')}`);
  }
  return lines;
}

function buildCheckAndOfferItems(
  state: ConsoleState,
  checks: readonly ConsoleCheck[],
  offers: readonly Offer[],
): readonly TabItem[] {
  const items: TabItem[] = [];
  const attachedExactIds = new Set<string>();

  for (const check of checks) {
    const linked = offerForCheck(check, offers);
    if (linked !== undefined && linked.id === `fix:${check.id}`) {
      attachedExactIds.add(linked.id);
    }
    items.push({
      id: `check:${check.id}`,
      kind: 'check',
      title: check.title || check.id,
      status: checkStatusOf(check, linked),
      summary: check.reported ? check.detail : 'not reported',
      source: check.from,
      detailLines: checkDetailLines(check, linked),
      check,
      ...(linked !== undefined ? { offer: linked } : {}),
    });
  }

  for (const offer of offers) {
    if (attachedExactIds.has(offer.id)) continue;
    items.push({
      id: `offer:${offer.id}`,
      kind: 'offer',
      title: offer.title,
      status: offerStatusOf(offer, state),
      summary: offer.disabled !== undefined ? offer.disabled : offer.changes.join(', '),
      source: 'offer',
      detailLines: offerDetailLines(offer),
      offer,
    });
  }

  return items;
}

function isHostCheck(row: ConsoleCheck): boolean {
  const area = areaOf(row.id);
  return (area !== null && HOST_AREAS.has(area)) || row.id === 'host-plugin';
}

function isHostOffer(offer: Offer): boolean {
  return (
    (offer.area !== null && HOST_AREAS.has(offer.area)) ||
    offer.id.startsWith('register-host:') ||
    offer.id === 'fix:host' ||
    offer.id.startsWith('fix:host-') ||
    offer.id === 'fix:plugin-claude' ||
    offer.id === 'fix:marketplace'
  );
}

function isKitCheck(row: ConsoleCheck): boolean {
  const area = areaOf(row.id);
  return (
    (area !== null && KIT_AREAS.has(area)) ||
    row.id === 'kits' ||
    row.id.startsWith('kit-update:') ||
    row.id.startsWith('registry-')
  );
}

function isKitOffer(offer: Offer): boolean {
  return (
    (offer.area !== null && KIT_AREAS.has(offer.area)) ||
    offer.id === 'add-kit' ||
    offer.id === 'fix:kits' ||
    offer.id.startsWith('fix:kit-update:') ||
    offer.id === 'fix:generation' ||
    offer.id === 'fix:pending' ||
    offer.id === 'fix:install-lock'
  );
}

function isVersionCheck(row: ConsoleCheck): boolean {
  const area = areaOf(row.id);
  return (area !== null && VERSION_AREAS.has(area)) || VERSION_CHECK_IDS.has(row.id);
}

function isVersionOffer(offer: Offer): boolean {
  return (
    (offer.area !== null && VERSION_AREAS.has(offer.area)) ||
    offer.id === 'upgrade' ||
    offer.id === 'fix:cli-version' ||
    offer.id === 'check-updates'
  );
}

function areaSummaryFact(state: ConsoleState, areaId: string, label: string, fallback: string): TabSummaryFact {
  const found = state.areas.find((area) => area.id === areaId);
  if (found === undefined) return { label, value: fallback, status: 'info' };
  const status: TabRowStatus =
    found.status === 'absent' ? 'unreported' : found.status === 'setup' ? 'setup' : found.status;
  return { label, value: found.summary, status };
}

/** Pure selector for the `Hosts` tab: host/plugin/marketplace checks and offers. */
export function hostsTabModel(state: ConsoleState, offers: readonly Offer[]): TabViewModel {
  const safeOffers = isStateLoadingOrCached(state) ? [] : offers;
  const checks = state.checks.filter(isHostCheck);
  const tabOffers = safeOffers.filter(isHostOffer);
  const items = buildCheckAndOfferItems(state, checks, tabOffers);
  const summaryFacts: TabSummaryFact[] = [
    areaSummaryFact(state, 'host', 'Host', state.root === null ? 'no workspace' : 'not reported'),
    areaSummaryFact(state, 'plugin', 'Plugin', 'not reported'),
    areaSummaryFact(state, 'marketplace', 'Marketplace', state.facts.marketplace ? 'installed' : 'none'),
  ];
  return {
    tab: 'hosts',
    title: 'Hosts & Plugins',
    summaryFacts,
    items,
    checks,
    offers: tabOffers,
    emptyMessage:
      state.root === null
        ? 'No workspace open. Open a workspace from Workspaces (6) to inspect workspace hosts.'
        : 'No host or plugin checks reported yet.',
  };
}

/** Pure selector for the `Kits` tab: kits, kit updates, registry, and lock checks + kit offers. */
export function kitsTabModel(state: ConsoleState, offers: readonly Offer[]): TabViewModel {
  const safeOffers = isStateLoadingOrCached(state) ? [] : offers;
  const checks = state.checks.filter(isKitCheck);
  const tabOffers = safeOffers.filter(isKitOffer);
  const items = buildCheckAndOfferItems(state, checks, tabOffers);
  const updatesAvailable = checks.filter(
    (row) => row.reported && row.id.startsWith('kit-update:') && (row.status === 'warn' || row.status === 'fail'),
  ).length;
  const summaryFacts: TabSummaryFact[] = [
    areaSummaryFact(state, 'kits', 'Kits', state.root === null ? 'no workspace' : 'none'),
    areaSummaryFact(state, 'lock', 'Lock', state.facts.generation ? 'installed' : 'none'),
    {
      label: 'Updates',
      value: updatesAvailable === 0 ? 'up to date' : `${updatesAvailable} available`,
      status: updatesAvailable > 0 ? 'warn' : 'ok',
    },
  ];
  return {
    tab: 'kits',
    title: 'Kits & Lock',
    summaryFacts,
    items,
    checks,
    offers: tabOffers,
    emptyMessage:
      state.root === null
        ? 'No workspace open. Switch to Workspaces (6) or run ia inside a workspace to manage kits.'
        : 'No kit or lock checks reported yet.',
  };
}

/** Pure selector for the `Versions` tab: CLI/update/node/compatibility checks, offers, and layer facts. */
export function versionsTabModel(state: ConsoleState, offers: readonly Offer[]): VersionsTabModel {
  const safeOffers = isStateLoadingOrCached(state) ? [] : offers;
  const checks = state.checks.filter(isVersionCheck);
  const tabOffers = safeOffers.filter(isVersionOffer);
  const items = buildCheckAndOfferItems(state, checks, tabOffers);
  const cliCheck = checks.find((row) => row.id === 'cli-version' && row.reported);
  const updatesCheck = checks.find((row) => row.id === 'updates' && row.reported);
  const versions: VersionsSummary = {
    global: state.running.version,
    repo: state.repo?.version ?? null,
    latest: state.facts.latest,
    manager: state.facts.manager,
    managerConflict: state.facts.managerConflict,
  };
  const managerValue =
    versions.managerConflict.length > 0
      ? `conflict (${versions.managerConflict.join(', ')})`
      : (versions.manager ?? 'none');
  const summaryFacts: TabSummaryFact[] = [
    { label: 'Global', value: versions.global, status: 'ok' },
    {
      label: 'Repo',
      value: versions.repo ?? 'not pinned',
      status: versions.repo === null ? 'info' : (cliCheck?.status ?? 'ok'),
    },
    {
      label: 'Latest',
      value: versions.latest ?? 'not cached',
      status: updatesCheck?.status ?? 'info',
    },
    {
      label: 'Manager',
      value: managerValue,
      status: versions.managerConflict.length > 0 ? 'warn' : 'info',
    },
  ];
  return {
    tab: 'versions',
    title: 'Versions & Updates',
    summaryFacts,
    items,
    checks,
    offers: tabOffers,
    versions,
    emptyMessage: 'No version or update checks reported yet.',
  };
}

function isDiagnosticIssue(row: ConsoleCheck): boolean {
  return row.reported && (row.status === 'fail' || row.status === 'warn' || row.status === 'unknown');
}

function matchesDiagnosticScope(row: ConsoleCheck, scope: DiagnosticsScope): boolean {
  switch (scope) {
    case 'all':
      return true;
    case 'issues':
      return isDiagnosticIssue(row);
    case 'running':
      return row.from === 'running';
    case 'repo':
      return row.from === 'repo' || row.from === 'in-process';
  }
}

function matchesDiagnosticQuery(row: ConsoleCheck, query: string): boolean {
  if (query === '') return true;
  const q = query.toLowerCase();
  return (
    row.id.toLowerCase().includes(q) || row.title.toLowerCase().includes(q) || row.detail.toLowerCase().includes(q)
  );
}

/**
 * Pure selector for the `Diagnostics` tab: filters checks by scope (`all` | `issues` | `running` | `repo`) and
 * optional case-insensitive substring query across `id`, `title`, and `detail`, linking each check to its matching
 * runnable `Offer` when available.
 */
export function diagnosticsTabModel(
  state: ConsoleState,
  offers: readonly Offer[],
  filter: DiagnosticsFilter = { scope: 'all' },
): DiagnosticsTabModel {
  const safeOffers = isStateLoadingOrCached(state) ? [] : offers;
  const query = (filter.query ?? '').trim();
  const normalizedFilter: DiagnosticsFilter = { scope: filter.scope, ...(query !== '' ? { query } : {}) };

  const allChecks = state.checks;
  const matched = allChecks.filter(
    (row) => matchesDiagnosticScope(row, filter.scope) && matchesDiagnosticQuery(row, query),
  );
  const linkedOffers: Offer[] = [];
  const seenOfferIds = new Set<string>();

  const items: TabItem[] = matched.map((check) => {
    const offer = offerForCheck(check, safeOffers);
    if (offer !== undefined && !seenOfferIds.has(offer.id)) {
      seenOfferIds.add(offer.id);
      linkedOffers.push(offer);
    }
    return {
      id: `diag:${check.id}`,
      kind: 'check',
      title: check.id,
      status: checkStatusOf(check, offer),
      summary: check.reported ? check.detail : 'not reported',
      source: check.from,
      detailLines: checkDetailLines(check, offer),
      check,
      ...(offer !== undefined ? { offer } : {}),
    };
  });

  const counts: DiagnosticsCounts = {
    total: allChecks.length,
    issues: allChecks.filter(isDiagnosticIssue).length,
    running: allChecks.filter((row) => row.from === 'running').length,
    repo: allChecks.filter((row) => row.from === 'repo' || row.from === 'in-process').length,
    matched: matched.length,
    fixable: items.filter((item) => item.offer !== undefined).length,
  };

  const summaryFacts: TabSummaryFact[] = [
    { label: 'All', value: String(counts.total), status: 'info' },
    { label: 'Issues', value: String(counts.issues), status: counts.issues > 0 ? 'warn' : 'ok' },
    { label: 'Running', value: String(counts.running), status: 'info' },
    { label: 'Repo', value: String(counts.repo), status: 'info' },
  ];

  return {
    tab: 'diagnostics',
    title: 'Diagnostics',
    summaryFacts,
    items,
    checks: matched,
    offers: linkedOffers,
    filter: normalizedFilter,
    counts,
    emptyMessage:
      query !== ''
        ? `No diagnostic checks match "${query}" in scope "${filter.scope}".`
        : filter.scope === 'issues'
          ? 'No issues detected.'
          : 'No diagnostic checks in this scope.',
  };
}

/** Issue badge count for a tab (used in the top `TabBar` for `Overview` and `Diagnostics`). */
export function tabIssueCount(tab: TabId, state: ConsoleState, repos: readonly RepoRow[] = []): number {
  const reported = state.checks.filter((row) => row.reported);
  switch (tab) {
    case 'overview':
      return reported.filter((row) => row.status === 'fail' || row.status === 'warn').length;
    case 'hosts':
      return reported.filter((row) => isHostCheck(row) && (row.status === 'fail' || row.status === 'warn')).length;
    case 'kits':
      return reported.filter((row) => isKitCheck(row) && (row.status === 'fail' || row.status === 'warn')).length;
    case 'versions':
      return reported.filter((row) => isVersionCheck(row) && (row.status === 'fail' || row.status === 'warn')).length;
    case 'diagnostics':
      return reported.filter((row) => row.status === 'fail' || row.status === 'warn' || row.status === 'unknown')
        .length;
    case 'workspaces':
      return repos.filter((row) => {
        const cls = classify(row);
        return cls === 'failing' || cls === 'warning';
      }).length;
  }
}

export type PaletteCategory = 'tab' | 'action' | 'diagnostic' | 'workspace';

export type PaletteAction =
  | { readonly kind: 'tab'; readonly tab: TabId }
  | { readonly kind: 'offer'; readonly offerId: string }
  | { readonly kind: 'diagnostic'; readonly checkId: string; readonly offerId?: string | undefined }
  | { readonly kind: 'workspace'; readonly root: string; readonly index: number };

export interface PaletteItem {
  readonly id: string;
  readonly category: PaletteCategory;
  readonly title: string;
  readonly subtitle: string;
  readonly badge?: string | undefined;
  readonly action: PaletteAction;
  readonly keywords?: readonly string[] | undefined;
}

export interface PaletteBuildInput {
  readonly state: ConsoleState;
  readonly offers: readonly Offer[];
  readonly repos: readonly RepoRow[];
  readonly activeTab: TabId;
  readonly hasRepo: boolean;
  /** True while diagnostics are still loading or displaying cached-only state: omits all runnable offers. */
  readonly loading?: boolean | undefined;
}

/**
 * Builds the `/` command palette entries: tab jumps, runnable offers (strictly omitted while loading or displaying
 * cached state), diagnostic issues, and tracked workspaces.
 */
export function buildPaletteItems(input: PaletteBuildInput): readonly PaletteItem[] {
  const items: PaletteItem[] = [];
  const loadingOrCached = isStateLoadingOrCached(input.state, input.loading);

  // 1. Tab jumps
  for (const tab of availableTabs(input.hasRepo)) {
    const meta = TAB_META[tab];
    const current = tab === input.activeTab;
    items.push({
      id: `tab:${tab}`,
      category: 'tab',
      title: meta.label,
      subtitle: current ? `Current tab (${meta.digit})` : `Switch to ${meta.label} tab (${meta.digit})`,
      badge: current ? 'active' : String(meta.digit),
      action: { kind: 'tab', tab },
      keywords: [meta.shortLabel, String(meta.digit), 'tab'],
    });
  }

  // 2. Runnable offers (never enabled while loading or displaying cached state)
  if (!loadingOrCached) {
    for (const offer of input.offers) {
      if (!isRunnableOffer(offer)) continue;
      items.push({
        id: `action:${offer.id}`,
        category: 'action',
        title: offer.title,
        subtitle: offer.changes.join(', '),
        badge: offer.group,
        action: { kind: 'offer', offerId: offer.id },
        keywords: [offer.id, ...offer.answers, ...(offer.area !== null ? [offer.area] : [])],
      });
    }
  }

  // 3. Diagnostic issues (ordered by severity: fail -> warn -> unknown)
  const issues = input.state.checks
    .filter(isDiagnosticIssue)
    .sort((a, b) => CHECK_SEVERITY_RANK[a.status] - CHECK_SEVERITY_RANK[b.status]);
  for (const check of issues) {
    const linked = loadingOrCached ? undefined : offerForCheck(check, input.offers);
    items.push({
      id: `diagnostic:${check.id}`,
      category: 'diagnostic',
      title: check.title || check.id,
      subtitle: check.detail,
      badge: check.status,
      action: {
        kind: 'diagnostic',
        checkId: check.id,
        ...(linked !== undefined ? { offerId: linked.id } : {}),
      },
      keywords: [check.id, check.from, check.status, ...(linked !== undefined ? [linked.title] : [])],
    });
  }

  // 4. Tracked workspaces
  input.repos.forEach((row, index) => {
    const cls = classify(row);
    items.push({
      id: `workspace:${row.tracked.id}`,
      category: 'workspace',
      title: row.tracked.label ?? row.tracked.id,
      subtitle: row.tracked.root,
      badge: cls,
      action: { kind: 'workspace', root: row.tracked.root, index },
      keywords: [row.tracked.id, row.tracked.root, cls],
    });
  });

  return items;
}

const WORD_SEPARATORS = /[\s\-_/:.]+/;
const isSeparatorChar = (ch: string): boolean => /[\s\-_/:.]/.test(ch);

function wordBoundaryMatchScore(target: string, query: string): number {
  const words = target.split(WORD_SEPARATORS).filter((word) => word !== '');
  if (words.length < 2) return 0;

  // Multi-word query: every whitespace-delimited token must prefix a distinct word.
  const tokens = query.split(/\s+/).filter((token) => token !== '');
  if (tokens.length > 1) {
    let wordCursor = 0;
    let inOrder = true;
    for (const token of tokens) {
      const next = words.findIndex((word, idx) => idx >= wordCursor && word.startsWith(token));
      if (next !== -1) {
        wordCursor = next + 1;
      } else {
        inOrder = false;
        break;
      }
    }
    if (inOrder) return 480 + Math.max(0, 19 - Math.min(19, words.length - tokens.length));
    const used = new Set<number>();
    for (const token of tokens) {
      const idx = words.findIndex((word, i) => !used.has(i) && word.startsWith(token));
      if (idx === -1) return 0;
      used.add(idx);
    }
    return 450 + Math.max(0, 19 - Math.min(19, words.length - tokens.length));
  }

  // Single-token acronym / word-start match (e.g. "rcp" -> "Refresh Claude plugin", "clpl" -> "Claude plugin").
  const compact = tokens[0]!;
  if (compact.length < 2) return 0;

  // DP over (wordIndex, charIndex): each word contributes 0 or >=1 prefix chars of itself, touching >=2 words.
  const memo = new Map<string, number>();
  const solve = (wordIdx: number, qIdx: number, wordsUsed: number): number => {
    if (qIdx === compact.length) return wordsUsed >= 2 ? wordsUsed : -1;
    if (wordIdx >= words.length) return -1;
    const key = `${wordIdx}:${qIdx}:${wordsUsed}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let best = solve(wordIdx + 1, qIdx, wordsUsed);
    const word = words[wordIdx]!;
    let matched = 0;
    while (qIdx + matched < compact.length && matched < word.length && word[matched] === compact[qIdx + matched]) {
      matched += 1;
      const tail = solve(wordIdx + 1, qIdx + matched, wordsUsed + 1);
      if (tail > best) best = tail;
    }
    memo.set(key, best);
    return best;
  };

  const usedWords = solve(0, 0, 0);
  if (usedWords < 2) return 0;
  return 400 + Math.min(40, usedWords * 8);
}

function fuzzySubsequenceScore(target: string, query: string): number {
  const needle = query.replace(/\s+/g, '');
  if (needle === '') return 0;
  const positions: number[] = [];
  let cursor = 0;
  for (let i = 0; i < needle.length; i += 1) {
    const found = target.indexOf(needle[i]!, cursor);
    if (found === -1) return 0;
    positions.push(found);
    cursor = found + 1;
  }
  const first = positions[0]!;
  const last = positions[positions.length - 1]!;
  const span = last - first + 1;
  let consecutive = 0;
  let boundaryHits = 0;
  for (let i = 0; i < positions.length; i += 1) {
    const pos = positions[i]!;
    if (i > 0 && pos === positions[i - 1]! + 1) consecutive += 1;
    if (pos === 0 || isSeparatorChar(target[pos - 1]!)) boundaryHits += 1;
  }
  return (
    200 +
    Math.min(100, consecutive * 12 + boundaryHits * 8) +
    Math.max(0, 60 - Math.min(60, span)) +
    Math.max(0, 30 - Math.min(30, first))
  );
}

/**
 * Deterministic text matcher obeying strict tier precedence:
 * exact (1000) > prefix (800..900) > substring (600..700) > word-boundary (400..499) > fuzzy subsequence (200..390).
 */
function scoreTextMatch(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (q === '' || t === '') return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 800 + Math.max(0, 100 - Math.min(100, t.length - q.length));

  const subIndex = t.indexOf(q);
  if (subIndex !== -1) {
    const boundaryBonus = subIndex === 0 || isSeparatorChar(t[subIndex - 1]!) ? 30 : 0;
    return (
      600 +
      boundaryBonus +
      Math.max(0, 50 - Math.min(50, subIndex)) +
      Math.max(0, 20 - Math.min(20, t.length - q.length))
    );
  }

  const wordBoundary = wordBoundaryMatchScore(t, q);
  if (wordBoundary > 0) return wordBoundary;

  return fuzzySubsequenceScore(t, q);
}

/** Scores one `PaletteItem` against `query` (0 means no match). Title matches strictly outrank secondary-field matches. */
export function scorePaletteMatch(item: PaletteItem, query: string): number {
  const trimmed = query.trim();
  if (trimmed === '') return 1;
  const titleScore = scoreTextMatch(item.title, trimmed);
  if (titleScore > 0) return titleScore;

  const secondaryFields: string[] = [item.subtitle, item.category];
  if (item.badge !== undefined) secondaryFields.push(item.badge);
  if (item.keywords !== undefined) secondaryFields.push(...item.keywords);

  let bestSecondary = 0;
  for (const field of secondaryFields) {
    const score = scoreTextMatch(field, trimmed);
    if (score > bestSecondary) bestSecondary = score;
  }
  return bestSecondary > 0 ? Math.max(1, Math.floor(bestSecondary / 6)) : 0;
}

/**
 * Filters and ranks palette items deterministically:
 * prefix > substring > word-boundary > fuzzy subsequence, with original-order tie-breaking.
 */
export function filterPaletteItems(items: readonly PaletteItem[], query: string): readonly PaletteItem[] {
  const trimmed = query.trim();
  if (trimmed === '') return [...items];
  return items
    .map((item, index) => ({ item, index, score: scorePaletteMatch(item, trimmed) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.item);
}
