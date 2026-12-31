/**
 * Comprehensive unit tests for Stage B / M2 shell views:
 * - `tabs.ts`: 6-tab order/navigation, area-filtered tab models (Hosts, Kits, Versions), Diagnostics scope & query
 *   filtering + offer linking, and `/` command palette building, cached/loading safety, and deterministic fuzzy ranking.
 * - `modal.ts`: `drawHelpModal`, `drawPaletteModal`, and `drawExecutionModal` across every phase (including Decision 2
 *   explicit `y`/`yes` confirmation copy and zero bare-Enter confirmation), opaque interior clearing, color / `NO_COLOR`
 *   / `--ascii` (printable ASCII only), control-character sanitization, and `80×20` bounds + viewport metrics.
 * - `layout-shell.ts`: 6-tab shell rendering at `80×20`, `100×24`, `140×32`, `NO_COLOR`, `--ascii`, wide CJK/emoji
 *   alignment, scrollable `Workspaces` batch preview, overlay layering, and `shellPaneMetrics` clamping math.
 */
import { describe, expect, it } from 'vitest';
import { COPILOT_FOLDER } from '@inventarch/distribution/hosts';
import type { CheckStatus } from '../src/doctor.js';
import type { Fix } from '../src/fix.js';
import { iaFix } from '../src/fix.js';
import type { HostMatrix } from '../src/host-status.js';
import type { KitAction, KitsView } from '../src/kit-catalog.js';
import { kitsAttentionCount } from '../src/kit-catalog.js';
import type { Capabilities } from '../src/render.js';
import type { VersionsView } from '../src/versions.js';
import { createTextBuffer, scrollBy } from '../src/console/focus.js';
import { Grid } from '../src/console/grid.js';
import type { InlineRunSnapshot } from '../src/console/inline-run.js';
import type { BatchPreview } from '../src/console/layout-all.js';
import type { ShellLayoutInput } from '../src/console/layout-shell.js';
import { drawTabBar, layoutShell, shellGeometry, shellPaneMetrics } from '../src/console/layout-shell.js';
import type { ExecutionModalOptions } from '../src/console/modal.js';
import {
  drawExecutionModal,
  drawHelpModal,
  drawPaletteModal,
  executionModalMetrics,
  formatElapsed,
  helpModalMetrics,
  paletteModalMetrics,
} from '../src/console/modal.js';
import { offersFor, setupIds } from '../src/console/offers.js';
import type { ConsoleCheck, ConsoleState } from '../src/console/state.js';
import { areasOf } from '../src/console/state.js';
import { cachedStateShell } from '../src/console/state-cache.js';
import type { PaletteItem, TabId } from '../src/console/tabs.js';
import {
  availableTabs,
  buildPaletteItems,
  defaultTab,
  DIAGNOSTICS_SCOPES,
  diagnosticsTabModel,
  filterPaletteItems,
  hostsTabModel,
  kitsTabModel,
  nextDiagnosticsScope,
  nextTab,
  offerForCheck,
  prevTab,
  scorePaletteMatch,
  TAB_META,
  TAB_ORDER,
  tabForDigit,
  tabIssueCount,
  versionsTabModel,
} from '../src/console/tabs.js';
import { hostsAttentionCount, hostsPaneMetrics } from '../src/console/view-hosts.js';
import { kitsPaneMetrics } from '../src/console/view-kits.js';
import { actionsForLayer, versionsAttentionCount, versionsPaneMetrics } from '../src/console/view-versions.js';
import { stringWidth } from '../src/console/width.js';
import type { RepoRow } from '../src/console/workspaces-state.js';
import { summarize } from '../src/console/workspaces-state.js';

const checkRow = (
  id: string,
  status: CheckStatus,
  detail: string,
  from: ConsoleCheck['from'] = 'repo',
  fix: Fix | null = null,
  title = id,
  remedy: string | null = null,
): ConsoleCheck => ({
  id,
  section: 'Environment',
  title,
  status,
  detail,
  remedy,
  fix,
  from,
  reported: true,
});

const USER_APPLY = iaFix(['host', 'claude', '--user', '--apply'], 'user').fix;
const KIT_UPDATE_FIX = iaFix(['update', 'acme/kit', '--to', '2.0.0'], 'repo').fix;
const GENERATION_FIX = iaFix(['restore', '--apply'], 'repo').fix;

function makeFixture(options: { readonly root?: string | null; readonly wide?: boolean } = {}) {
  const root = options.root === undefined ? '/srv/ws/notes' : options.root;
  const wide = options.wide === true;
  const checks: ConsoleCheck[] = [
    checkRow('install-channel', 'ok', 'npm @inventarch/cli 3.5.1', 'running', null, 'Install channel'),
    checkRow('cli-version', 'warn', "running 3.5.1; this workspace's copy is 3.5.0", 'repo', null, 'CLI version'),
    checkRow('node', 'ok', 'v22.23.4 on win32 x64', 'repo', null, 'Node.js'),
    checkRow('support-target', 'ok', 'Node >=22.22.0 supported', 'repo', null, 'Support target'),
    checkRow('compatibility', 'ok', 'language 3.2.0 compatible with CLI 3.5.1', 'repo', null, 'Compatibility'),
    checkRow(
      'records',
      'ok',
      wide
        ? '257 records, 0 errors, 2 warnings at revision 用户项目🚀'
        : '257 records, 0 errors, 2 warnings at revision a1b2c3d4e5f6',
      'repo',
      null,
      'Records',
    ),
    checkRow('kits', 'ok', '1 kit installed: acme/kit@1.0.0', 'repo', null, 'Kits'),
    checkRow(
      'kit-update:acme/kit',
      'warn',
      'acme/kit 2.0.0 is available (locked 1.0.0)',
      'repo',
      KIT_UPDATE_FIX,
      'Kit update: acme/kit',
      'ia update acme/kit --to 2.0.0',
    ),
    checkRow('registry-default', 'ok', 'registry reachable', 'repo', null, 'Default registry'),
    checkRow(
      'updates',
      'warn',
      'ia 3.5.2 is available; this is 3.5.1 (checked 2026-11-03)',
      'running',
      null,
      'Updates',
    ),
    checkRow(
      'generation',
      'fail',
      'active generation is out of sync with lockfile',
      'repo',
      GENERATION_FIX,
      'Generation',
      'ia restore --apply',
    ),
    checkRow(
      'host',
      'info',
      wide ? 'No host registered in 用户的项目 👨‍👩‍👧' : 'No host registered',
      'repo',
      null,
      'Host',
    ),
    checkRow(
      'plugin-claude',
      'warn',
      'ia 3.5.0 rendered the plugin; this is ia 3.5.1',
      'running',
      USER_APPLY,
      'Claude plugin',
      'ia host claude --user --apply',
    ),
    checkRow('marketplace', 'ok', 'inventarch · ia · installed by ia 3.5.0', 'repo', null, 'Marketplace'),
  ];
  const base: Omit<ConsoleState, 'areas'> = {
    root,
    running: { packageRoot: '/srv/global/cli', version: '3.5.1' },
    repo:
      root === null
        ? null
        : { packageRoot: `${root}/node_modules/@inventarch/cli`, version: '3.5.0', entry: `${root}/e.js` },
    checks,
    repoFailure: null,
    tracked: false,
    refreshNow: ['/node', '/cli.js', 'refresh-updates', '--force'],
    refreshNowWhy: null,
    facts: {
      home: '/srv/ia-home',
      latest: '3.5.2',
      manifestDir: root,
      manager: 'npm',
      managerConflict: [],
      generation: true,
      marketplace: true,
    },
  };
  const state: ConsoleState = { ...base, areas: areasOf(checks, setupIds(base)) };
  const offers = offersFor(state);
  const repos: RepoRow[] = [
    {
      tracked: { id: 'notes', root: '/srv/ws/notes', label: wide ? '笔记🚀' : 'Notes', added: '2026-10-01T00:00:00Z' },
      state: 'ready',
      console: state,
      offers,
      failure: null,
    },
    {
      tracked: { id: 'docs', root: '/srv/ws/docs', added: '2026-10-02T00:00:00Z' },
      state: 'missing',
      console: null,
      offers: [],
      failure: null,
    },
  ];
  const summary = summarize(repos, { latest: '3.5.2' }, '3.5.1');
  return { state, offers, repos, summary };
}

const UNICODE_COLOR: Capabilities = { color: true, ascii: false, width: 100 };
const UNICODE_NO_COLOR: Capabilities = { color: false, ascii: false, width: 100 };
const ASCII_CAPS: Capabilities = { color: false, ascii: true, width: 100 };

function makeShellInput(overrides: Partial<ShellLayoutInput> = {}, fixture = makeFixture()): ShellLayoutInput {
  return {
    activeTab: 'overview',
    state: fixture.state,
    offers: fixture.offers,
    hasRepo: fixture.state.root !== null,
    focusedPane: 'list',
    overview: { selected: 0, scroll: { list: 0, pane: 0 } },
    hosts: { selected: 0, scroll: { list: 0, pane: 0 } },
    kits: { selected: 0, scroll: { list: 0, pane: 0 } },
    versions: { selected: 0, scroll: { list: 0, pane: 0 } },
    diagnostics: { selected: 0, scroll: { list: 0, pane: 0 }, filter: { scope: 'all' } },
    workspaces: {
      repos: fixture.repos,
      summary: fixture.summary,
      selected: new Set<number>(),
      cursor: 0,
      choices: [],
      preview: null,
      found: null,
      paneScroll: 0,
    },
    message: null,
    prompt: null,
    caps: UNICODE_NO_COLOR,
    columns: 100,
    rows: 24,
    ...overrides,
  };
}

function makeExecutionOptions(overrides: Partial<ExecutionModalOptions> = {}): ExecutionModalOptions {
  return {
    phase: 'previewing',
    offerTitle: 'Update kit acme/kit',
    stepIndex: 0,
    stepCount: 2,
    command: 'ia update acme/kit --to 2.0.0 --apply --yes',
    copy: 'repo',
    writesTo: 'repo',
    changes: ['this repo (.ia/)'],
    previewLines: ['Plan: update acme/kit 1.0.0 -> 2.0.0', 'Files: .ia/distributions.lock.json'],
    outputLines: [],
    exitCode: null,
    outcome: null,
    elapsedMs: 420,
    scroll: 0,
    followTail: false,
    consent: createTextBuffer(''),
    consentError: null,
    spinnerTick: 0,
    pasteSuppressed: false,
    ascii: false,
    color: true,
    ...overrides,
  };
}

describe('tabs.ts: tab order, navigation, and tab view models', () => {
  it('defines TAB_ORDER, TAB_META, nextTab, prevTab, tabForDigit, defaultTab, and availableTabs', () => {
    expect(TAB_ORDER).toEqual(['overview', 'hosts', 'kits', 'versions', 'diagnostics', 'workspaces']);
    for (const [index, tab] of TAB_ORDER.entries()) {
      expect(TAB_META[tab].id).toBe(tab);
      expect(TAB_META[tab].digit).toBe(index + 1);
      expect(tabForDigit((index + 1) as 1 | 2 | 3 | 4 | 5 | 6)).toBe(tab);
      expect(TAB_META[tab].shortLabel.length).toBeLessThanOrEqual(TAB_META[tab].label.length);
    }

    expect(nextTab('overview')).toBe('hosts');
    expect(nextTab('workspaces')).toBe('overview');
    expect(prevTab('overview')).toBe('workspaces');
    expect(prevTab('diagnostics')).toBe('versions');

    expect(defaultTab(true)).toBe('overview');
    expect(defaultTab(false)).toBe('workspaces');
    expect(availableTabs(true)).toEqual(TAB_ORDER);
    expect(availableTabs(false)).toEqual(TAB_ORDER);
  });

  it('hostsTabModel selects host, plugin, and marketplace checks and offers', () => {
    const { state, offers } = makeFixture();
    const model = hostsTabModel(state, offers);
    expect(model.tab).toBe('hosts');
    expect(model.checks.map((c) => c.id)).toEqual(['host', 'plugin-claude', 'marketplace']);
    expect(model.offers.map((o) => o.id)).toEqual(['fix:plugin-claude', 'register-host:claude', 'register-host:codex']);
    // Check row for plugin-claude carries its direct fix offer; register-host offers appear as selectable offer rows.
    const pluginItem = model.items.find((item) => item.check?.id === 'plugin-claude');
    expect(pluginItem?.offer?.id).toBe('fix:plugin-claude');
    expect(pluginItem?.detailLines.join('\n')).toContain('ia host claude --user --apply');
    expect(model.items.some((item) => item.offer?.id === 'register-host:claude')).toBe(true);
    expect(model.items.some((item) => item.offer?.id === 'register-host:codex')).toBe(true);
  });

  it('kitsTabModel selects kits, kit-update:*, registry-*, and lock checks plus kit offers', () => {
    const { state, offers } = makeFixture();
    const model = kitsTabModel(state, offers);
    expect(model.tab).toBe('kits');
    expect(model.checks.map((c) => c.id)).toEqual(['kits', 'kit-update:acme/kit', 'registry-default', 'generation']);
    expect(model.offers.map((o) => o.id)).toEqual(['fix:kit-update:acme/kit', 'fix:generation', 'add-kit']);
    const updateItem = model.items.find((item) => item.check?.id === 'kit-update:acme/kit');
    expect(updateItem?.offer?.id).toBe('fix:kit-update:acme/kit');
    expect(model.items.some((item) => item.offer?.id === 'add-kit')).toBe(true);
  });

  it('versionsTabModel selects CLI/update/compatibility/node/support-target/install-channel checks, offers, and facts', () => {
    const { state, offers } = makeFixture();
    const model = versionsTabModel(state, offers);
    expect(model.tab).toBe('versions');
    expect(model.checks.map((c) => c.id)).toEqual([
      'install-channel',
      'cli-version',
      'node',
      'support-target',
      'compatibility',
      'updates',
    ]);
    expect(model.offers.map((o) => o.id)).toContain('upgrade');
    expect(model.offers.map((o) => o.id)).toContain('check-updates');
    expect(model.versions).toEqual({
      global: '3.5.1',
      repo: '3.5.0',
      latest: '3.5.2',
      manager: 'npm',
      managerConflict: [],
    });
    expect(model.summaryFacts.map((f) => `${f.label}:${f.value}`)).toEqual([
      'Global:3.5.1',
      'Repo:3.5.0',
      'Latest:3.5.2',
      'Manager:npm',
    ]);
  });

  it('diagnosticsTabModel supports scope filtering, case-insensitive query search, and linked runnable offers', () => {
    const { state, offers } = makeFixture();
    expect(DIAGNOSTICS_SCOPES).toEqual(['all', 'issues', 'running', 'repo']);
    expect(nextDiagnosticsScope('all')).toBe('issues');
    expect(nextDiagnosticsScope('repo')).toBe('all');

    const all = diagnosticsTabModel(state, offers, { scope: 'all' });
    expect(all.checks.length).toBe(state.checks.length);
    expect(all.counts.total).toBe(state.checks.length);
    expect(all.counts.fixable).toBeGreaterThan(0);

    const issues = diagnosticsTabModel(state, offers, { scope: 'issues' });
    expect(issues.checks.every((c) => c.status === 'fail' || c.status === 'warn' || c.status === 'unknown')).toBe(true);
    expect(issues.checks.map((c) => c.id)).toEqual([
      'cli-version',
      'kit-update:acme/kit',
      'updates',
      'generation',
      'plugin-claude',
    ]);

    const running = diagnosticsTabModel(state, offers, { scope: 'running' });
    expect(running.checks.every((c) => c.from === 'running')).toBe(true);
    expect(running.checks.map((c) => c.id)).toEqual(['install-channel', 'updates', 'plugin-claude']);

    const repo = diagnosticsTabModel(state, offers, { scope: 'repo' });
    expect(repo.checks.every((c) => c.from === 'repo' || c.from === 'in-process')).toBe(true);
    expect(repo.checks.some((c) => c.id === 'generation')).toBe(true);

    // Substring match on id, title, or detail (case-insensitive)
    const byId = diagnosticsTabModel(state, offers, { scope: 'all', query: 'ACME/KIT' });
    expect(byId.checks.map((c) => c.id)).toEqual(['kits', 'kit-update:acme/kit']);

    const byDetail = diagnosticsTabModel(state, offers, { scope: 'issues', query: 'LOCKFILE' });
    expect(byDetail.checks.map((c) => c.id)).toEqual(['generation']);
    expect(byDetail.items[0]?.offer?.id).toBe('fix:generation');
    expect(offerForCheck(byDetail.checks[0]!, offers)?.id).toBe('fix:generation');
  });

  it('computes tabIssueCount accurately across tabs', () => {
    const { state, repos } = makeFixture();
    expect(tabIssueCount('overview', state, repos)).toBe(5);
    expect(tabIssueCount('hosts', state, repos)).toBe(1);
    expect(tabIssueCount('kits', state, repos)).toBe(2);
    expect(tabIssueCount('versions', state, repos)).toBe(2);
    expect(tabIssueCount('diagnostics', state, repos)).toBe(5);
    expect(tabIssueCount('workspaces', state, repos)).toBe(1);
  });
});

describe('tabs.ts: command palette building, cached safety, and deterministic fuzzy scoring', () => {
  it('buildPaletteItems gathers tabs, runnable offers, diagnostic issues, and tracked workspaces', () => {
    const { state, offers, repos } = makeFixture();
    const items = buildPaletteItems({ state, offers, repos, activeTab: 'overview', hasRepo: true });
    expect(items.filter((i) => i.category === 'tab')).toHaveLength(6);
    expect(items.filter((i) => i.category === 'action').length).toBeGreaterThan(0);
    // Non-runnable 'diagnostics' view offer must not be listed as an action
    expect(items.some((i) => i.id === 'action:diagnostics')).toBe(false);
    expect(items.filter((i) => i.category === 'diagnostic').map((i) => i.id)).toContain('diagnostic:generation');
    expect(items.filter((i) => i.category === 'workspace').map((i) => i.title)).toEqual(['Notes', 'docs']);
  });

  it('emits ZERO runnable offers when loading or when state is a display-only cached shell', () => {
    const { state, offers, repos } = makeFixture();

    const whileLoading = buildPaletteItems({
      state,
      offers,
      repos,
      activeTab: 'overview',
      hasRepo: true,
      loading: true,
    });
    expect(whileLoading.filter((i) => i.category === 'action')).toHaveLength(0);
    expect(whileLoading.every((i) => i.action.kind !== 'diagnostic' || i.action.offerId === undefined)).toBe(true);
    expect(whileLoading.filter((i) => i.category === 'tab')).toHaveLength(6);

    const cached = cachedStateShell({ root: '/srv/ws/notes', packageRoot: '/srv/global/cli', version: '3.5.1' });
    const whileCached = buildPaletteItems({
      state: cached,
      offers, // even if stale offers are passed in, cached shell MUST suppress them
      repos,
      activeTab: 'overview',
      hasRepo: true,
    });
    expect(whileCached.filter((i) => i.category === 'action')).toHaveLength(0);
    expect(hostsTabModel(cached, offers).offers).toHaveLength(0);
    expect(kitsTabModel(cached, offers).offers).toHaveLength(0);
    expect(versionsTabModel(cached, offers).offers).toHaveLength(0);
    expect(diagnosticsTabModel(cached, offers, { scope: 'all' }).offers).toHaveLength(0);
  });

  it('ranks prefix > substring > word-boundary > fuzzy subsequence with deterministic tie-breaking', () => {
    const item = (id: string, title: string, subtitle = ''): PaletteItem => ({
      id,
      category: 'action',
      title,
      subtitle,
      action: { kind: 'offer', offerId: id },
    });

    const candidates: readonly PaletteItem[] = [
      item('fuzzy', 'Archive leaf'), // fuzzy subsequence for "ref" -> a-r-...e-...f (non-word-boundary)
      item('wb', 'Run Extra Formatter'), // word-boundary acronym for "ref" -> R-E-F
      item('sub', 'Auto refresh cache'), // substring for "ref" -> "ref" inside "refresh"
      item('prefix', 'Refresh Claude plugin'), // prefix for "ref"
    ];

    const ranked = filterPaletteItems(candidates, 'ref');
    expect(ranked.map((r) => r.id)).toEqual(['prefix', 'sub', 'wb', 'fuzzy']);

    const scores = ranked.map((r) => scorePaletteMatch(r, 'ref'));
    expect(scores[0]!).toBeGreaterThan(scores[1]!);
    expect(scores[1]!).toBeGreaterThan(scores[2]!);
    expect(scores[2]!).toBeGreaterThan(scores[3]!);

    // Deterministic tie-break keeps original order
    const tied = [item('first', 'Alpha tool'), item('second', 'Alpha tool')];
    expect(filterPaletteItems(tied, 'alpha').map((r) => r.id)).toEqual(['first', 'second']);

    // Empty query preserves input order
    expect(filterPaletteItems(candidates, '   ').map((r) => r.id)).toEqual(['fuzzy', 'wb', 'sub', 'prefix']);
  });
});

describe('modal.ts: Help, Palette, and Execution modals', () => {
  it('drawHelpModal covers all key groups, respects drilled, NO_COLOR, --ascii, and 80x20 bounds', () => {
    const grid = new Grid(80, 20);
    // Fill underlying grid with noisy text to verify opaque interior clearing
    for (let y = 0; y < 20; y += 1) grid.put(0, y, 'UNDERLYING_NOISE_'.repeat(6));

    const metrics = drawHelpModal(grid, { drilled: false, ascii: false, color: false });
    const text = grid.lines().join('\n');
    expect(metrics.rect.x).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.y).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.x + metrics.rect.width).toBeLessThanOrEqual(80);
    expect(metrics.rect.y + metrics.rect.height).toBeLessThanOrEqual(20);
    expect(text).toContain('KEYBOARD SHORTCUTS');
    expect(text).toContain('[ACTIVE]');
    expect(text).toContain('1-6');
    expect(text).toContain('[ ]');
    expect(text).toContain('PgUp/PgDn');

    // Interior cells must never contain underlying text
    for (let y = metrics.rect.y + 1; y < metrics.rect.y + metrics.rect.height - 1; y += 1) {
      const slice = grid.lines()[y]!.slice(metrics.rect.x + 1, metrics.rect.x + metrics.rect.width - 1);
      expect(slice).not.toContain('UNDERLYING');
    }

    // Scroll to bottom to verify normal Exit copy (Quit console, Ctrl-C)
    const bottomGrid = new Grid(80, 20);
    drawHelpModal(bottomGrid, { drilled: false, ascii: false, color: false, scroll: metrics.maxOffset });
    expect(bottomGrid.lines().join('\n')).toContain('Quit console');
    expect(bottomGrid.lines().join('\n')).toContain('Ctrl-C');

    // Scroll to bottom to verify drilled exit copy in --ascii
    const drilledMetrics = helpModalMetrics(80, 20, { drilled: true, ascii: true });
    const asciiGrid = new Grid(80, 20);
    drawHelpModal(asciiGrid, { drilled: true, ascii: true, color: false, scroll: drilledMetrics.maxOffset });
    const asciiLines = asciiGrid.lines();
    for (const line of asciiLines) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(asciiLines.join('\n')).toContain('+===');
    expect(asciiLines.join('\n')).toContain('return to Workspaces');
  });

  it('drawPaletteModal renders cursor-aware query, match count, highlighted results, scrollbar, and empty state', () => {
    const { state, offers, repos } = makeFixture();
    const allItems = buildPaletteItems({ state, offers, repos, activeTab: 'overview', hasRepo: true });

    // Top of list shows [TAB] entries
    const topGrid = new Grid(80, 20);
    drawPaletteModal(topGrid, {
      query: createTextBuffer('up', 2),
      items: allItems,
      selected: 0,
      scroll: 0,
      ascii: false,
      color: true,
    });
    const topPlain = topGrid.lines().join('\n');
    expect(topPlain).toContain('COMMAND PALETTE');
    expect(topPlain).toContain(`${allItems.length} matches`);
    expect(topPlain).toContain('/: up');
    expect(topPlain).toContain('[TAB]');
    expect(topPlain).toContain('›');

    // Selecting last item scrolls window down so [WS] entry is visible and highlighted
    const grid = new Grid(80, 20);
    const metrics = drawPaletteModal(grid, {
      query: createTextBuffer('up', 2),
      items: allItems,
      selected: allItems.length - 1,
      scroll: 0,
      ascii: false,
      color: true,
    });
    expect(metrics.contentHeight).toBe(allItems.length);
    expect(metrics.viewportHeight).toBeGreaterThan(0);
    expect(metrics.clampedOffset).toBe(metrics.maxOffset);
    const expected = paletteModalMetrics(80, 20, allItems.length, allItems.length - 1, 0);
    expect(metrics).toEqual(expected);
    const plain = grid.lines().join('\n');
    expect(plain).toContain('[WS]');
    expect(plain).toContain('›');
    // Color output carries SGR codes; NO_COLOR strips all SGR codes
    const coloredRows = Array.from({ length: 20 }, (_, y) => grid.row(y, true, 'truecolor')).join('\n');
    expect(coloredRows).toContain('\x1b[');
    const plainRows = Array.from({ length: 20 }, (_, y) => grid.row(y, false)).join('\n');
    expect(plainRows).not.toContain('\x1b[');

    // Empty-state hint & ASCII mode
    const emptyGrid = new Grid(80, 20);
    drawPaletteModal(emptyGrid, {
      query: createTextBuffer('zzzz-no-match', 13),
      items: [],
      selected: 0,
      ascii: true,
      color: false,
    });
    for (const line of emptyGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(emptyGrid.lines().join('\n')).toContain('No matches for "zzzz-no-match"');
  });

  it('drawExecutionModal renders every phase safely with Decision 2 explicit y/yes confirmation copy', () => {
    expect(formatElapsed(420)).toBe('420ms');
    expect(formatElapsed(2350)).toBe('2.4s');
    expect(formatElapsed(75_000)).toBe('1m 15s');

    // 1. previewing
    const previewGrid = new Grid(80, 20);
    drawExecutionModal(previewGrid, makeExecutionOptions({ phase: 'previewing', spinnerTick: 2 }));
    const previewText = previewGrid.lines().join('\n');
    expect(previewText).toContain('PREVIEWING');
    expect(previewText).toContain('ia update acme/kit --to 2.0.0 --apply --yes');
    expect(previewText).toContain('Ctrl-C cancel');

    // 2. confirming (Decision 2: explicit y/yes + Enter, NEVER bare Enter confirms!)
    const confirmGrid = new Grid(80, 20);
    drawExecutionModal(
      confirmGrid,
      makeExecutionOptions({
        phase: 'confirming',
        consent: createTextBuffer('y', 1),
        previewLines: ['Plan line 1', 'Plan line 2'],
      }),
    );
    const confirmText = confirmGrid.lines().join('\n');
    expect(confirmText).toContain('CONFIRM WRITE');
    expect(confirmText).toContain('Confirm: y');
    expect(confirmText).toContain('Type y or yes + Enter to apply');
    // Never suggests bare Enter confirms (only explicit y or yes + Enter)
    expect(confirmText).not.toMatch(/(?<!\+ )Enter (?:to )?(?:confirm|apply|run)\b/i);
    expect(confirmText).not.toMatch(/press Enter to/i);

    // Confirm-only (no preview lines) shows explicit review notice without fabricating preview output,
    // and verifies direct structural compatibility with `InlineRunSnapshot` (including nullable copy/writesTo & cwd).
    const inlineSnapshot: InlineRunSnapshot = {
      phase: 'confirming',
      offerTitle: 'Re-lock',
      stepIndex: 0,
      stepCount: 1,
      command: 'ia restore --apply --yes',
      copy: null,
      cwd: '/srv/ws/notes',
      writesTo: null,
      changes: ['this repo (.ia/)'],
      previewLines: [],
      outputLines: [],
      exitCode: null,
      outcome: '',
      startedAt: 1000,
      elapsedMs: 0,
    };
    const confirmOnlyGrid = new Grid(80, 20);
    drawExecutionModal(confirmOnlyGrid, { ...inlineSnapshot, consent: createTextBuffer('') });
    const confirmOnlyText = confirmOnlyGrid.lines().join('\n');
    expect(confirmOnlyText).toContain('No preview step for this operation');
    expect(confirmOnlyText).toContain('Directory: /srv/ws/notes');

    // 3. preview-failed (Decision 2: confirmation disabled, zero writes)
    const previewFailedGrid = new Grid(80, 20);
    drawExecutionModal(
      previewFailedGrid,
      makeExecutionOptions({
        phase: 'preview-failed',
        exitCode: 3,
        outcome: 'IA-DIST-STALE-PLAN',
        previewLines: ['error: lockfile mismatch'],
      }),
    );
    const previewFailedText = previewFailedGrid.lines().join('\n');
    expect(previewFailedText).toContain('PREVIEW FAILED');
    expect(previewFailedText).toContain('Confirmation is disabled and no writes were performed');
    expect(previewFailedText).not.toContain('Confirm:');
    expect(previewFailedText).toContain('Enter/Esc close');
    expect(previewFailedText).toContain('s print log to scrollback');

    // 4. running (with followTail & scrollbar on long output)
    const longOutput = Array.from({ length: 30 }, (_, i) => `streamed log line ${i + 1}`);
    const runningOpts = makeExecutionOptions({
      phase: 'running',
      stepIndex: 1,
      stepCount: 3,
      outputLines: longOutput,
      followTail: true,
      elapsedMs: 1850,
    });
    const runningGrid = new Grid(80, 20);
    const runningMetrics = drawExecutionModal(runningGrid, runningOpts);
    expect(runningMetrics).toEqual(executionModalMetrics(80, 20, runningOpts));
    expect(runningMetrics.clampedOffset).toBe(runningMetrics.maxOffset);
    const runningText = runningGrid.lines().join('\n');
    expect(runningText).toContain('RUNNING');
    expect(runningText).toContain('Step 2/3');
    expect(runningText).toContain('streamed log line 30');
    expect(runningText).toContain('Ctrl-C cancel');

    // 5. done, failed, declined, cancelled
    for (const [phase, expectedBadge] of [
      ['done', 'DONE'],
      ['failed', 'FAILED'],
      ['declined', 'DECLINED'],
      ['cancelled', 'CANCELLED'],
    ] as const) {
      const g = new Grid(80, 20);
      drawExecutionModal(
        g,
        makeExecutionOptions({
          phase,
          exitCode: phase === 'done' ? 0 : phase === 'failed' ? 1 : null,
          outcome: `outcome:${phase}`,
          outputLines: [`line for ${phase}`],
          ascii: true,
          color: false,
        }),
      );
      const lines = g.lines();
      for (const line of lines) expect(line).toMatch(/^[\x20-\x7e]*$/);
      const joined = lines.join('\n');
      expect(joined).toContain(expectedBadge);
      expect(joined).toContain('Enter/Esc close');
      expect(joined).toContain('s print log to scrollback');
    }
  });

  it('sanitizes control characters and ANSI escapes in untrusted modal content', () => {
    const grid = new Grid(80, 20);
    drawExecutionModal(
      grid,
      makeExecutionOptions({
        phase: 'running',
        offerTitle: 'Evil \x1b[31mTitle\x1b[0m',
        command: 'ia update \x1b]2;pwn\x07pkg',
        outputLines: ['ok \x1b[2J\x1b[Hcleared\x07line'],
        ascii: true,
        color: false,
      }),
    );
    for (let y = 0; y < 20; y += 1) {
      const raw = grid.row(y, false);
      expect(raw).not.toContain('\x1b');
      expect(raw).not.toContain('\x07');
      expect(raw).toMatch(/^[\x20-\x7e]*$/);
    }
  });
});

describe('layout-shell.ts: 6-tab shell renderer, responsiveness, wide glyphs, and scroll metrics', () => {
  it('renders all 6 tabs cleanly at 80x20, 100x24, and 140x32 without overflow or truncation', () => {
    const tabs: readonly TabId[] = TAB_ORDER;
    for (const [columns, rows] of [
      [80, 20],
      [100, 24],
      [140, 32],
    ] as const) {
      for (const activeTab of tabs) {
        const grid = layoutShell(makeShellInput({ activeTab, columns, rows, caps: UNICODE_COLOR }));
        const lines = grid.lines();
        expect(lines).toHaveLength(rows);
        for (const line of lines) {
          expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        }
        // Row 0 is header with `ia` brand and version
        expect(lines[0]).toContain('ia');
        expect(lines[0]).toContain('v3.5.1');
        // Row 1 is TabBar with active tab unmistakably bracketed and all 6 tab digits present
        const tabRow = lines[1]!;
        const meta = TAB_META[activeTab];
        const expectedLabel = columns < 100 ? meta.shortLabel : meta.label;
        expect(tabRow).toContain(`[${meta.digit} ${expectedLabel}`);
        for (const digit of ['1 ', '2 ', '3 ', '4 ', '5 ', '6 ']) {
          expect(tabRow).toContain(digit);
        }
        // Alert badges on Overview and Diagnostics
        expect(tabRow).toContain('!5');
      }
    }
  });

  it('returns minimum-size notice below 80x20 and null shellGeometry', () => {
    expect(shellGeometry(1, 79, 20)).toBeNull();
    expect(shellGeometry(1, 80, 19)).toBeNull();
    expect(layoutShell(makeShellInput({ columns: 79, rows: 20 })).lines()[0]).toBe('Terminal too small (need 80×20)');
    expect(layoutShell(makeShellInput({ columns: 80, rows: 19, caps: ASCII_CAPS })).lines()[0]).toBe(
      'Terminal too small (need 80x20)',
    );
  });

  it('honors NO_COLOR and --ascii with printable ASCII only and unmistakable focus + tab cues', () => {
    const grid = layoutShell(
      makeShellInput({
        activeTab: 'diagnostics',
        focusedPane: 'pane',
        caps: ASCII_CAPS,
        columns: 100,
        rows: 24,
      }),
    );
    for (let y = 0; y < 24; y += 1) {
      const rendered = grid.row(y, false);
      expect(rendered).not.toContain('\x1b[');
      expect(rendered).toMatch(/^[\x20-\x7e]*$/);
    }
    const text = grid.lines().join('\n');
    expect(text).toContain('[5 Diagnostics !5]');
    expect(text).toContain('* DETAILS [ACTIVE]');
    expect(text).toContain('===');
  });

  it('keeps split divider column perfectly aligned with wide CJK and emoji text', () => {
    const wideFixture = makeFixture({ root: '/srv/用户/项目/🚀/notes', wide: true });
    for (const activeTab of ['overview', 'hosts', 'diagnostics', 'workspaces'] as const) {
      const grid = layoutShell(
        makeShellInput(
          {
            activeTab,
            columns: 100,
            rows: 24,
            caps: UNICODE_NO_COLOR,
          },
          wideFixture,
        ),
      );
      const lines = grid.lines();
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(100);
      const dividerCols = lines
        .map((line) => {
          const idx = line.indexOf('│');
          return idx === -1 ? null : stringWidth(line.slice(0, idx));
        })
        .filter((col): col is number => col !== null);
      expect(dividerCols.length).toBeGreaterThan(8);
      expect(new Set(dividerCols).size).toBe(1);
    }
  });

  it('supports scrollable Workspaces batch preview and matches shellPaneMetrics clamping math', () => {
    const fixture = makeFixture();
    const preview: BatchPreview = {
      choice: { offerId: 'fix:generation', title: 'Re-lock', repos: 3 },
      repos: [1, 2, 3].map((n) => ({
        root: `/srv/ws/repo-${n}`,
        top: `/srv/ws/repo-${n}`,
        worktree: `/srv/ws/.ia-worktrees/repo-${n}-ia-fix-generation`,
        workspace: `/srv/ws/.ia-worktrees/repo-${n}-ia-fix-generation`,
        branch: 'chore/ia-fix-generation',
        steps: [GENERATION_FIX!],
        deferred: [],
        refused: null,
      })),
      deferred: [USER_APPLY!],
    };

    const baseInput = makeShellInput(
      {
        activeTab: 'workspaces',
        focusedPane: 'pane',
        columns: 100,
        rows: 20,
        workspaces: {
          repos: fixture.repos,
          summary: fixture.summary,
          selected: new Set([0]),
          cursor: 0,
          choices: [preview.choice],
          preview,
          found: null,
          paneScroll: 0,
        },
      },
      fixture,
    );

    const metrics = shellPaneMetrics(baseInput);
    expect(metrics.contentHeight).toBeGreaterThan(metrics.viewportHeight);

    // Clamp math: scrolling far past bottom clamps at maxOffset; single Up steps back by 1 immediately.
    const bottom = scrollBy(0, 999, metrics.contentHeight, metrics.viewportHeight);
    expect(bottom).toBe(metrics.contentHeight - metrics.viewportHeight);
    const upOne = scrollBy(bottom, -1, metrics.contentHeight, metrics.viewportHeight);
    expect(upOne).toBe(bottom - 1);

    const topFrame = layoutShell(baseInput).lines().join('\n');
    const bottomFrame = layoutShell({
      ...baseInput,
      workspaces: { ...baseInput.workspaces, paneScroll: bottom },
    })
      .lines()
      .join('\n');

    expect(topFrame).toContain('BATCH Re-lock WOULD');
    expect(bottomFrame).toContain('LEFT FOR AFTER, ONCE');
    expect(bottomFrame).toContain('nothing is pushed');
  });

  it('draws loading refreshing badge and suppresses actions while loading, plus layers overlays cleanly on top', () => {
    const fixture = makeFixture();
    const loadingGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'overview',
          loading: true,
          spinnerTick: 3,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    const loadingText = loadingGrid.lines().join('\n');
    expect(loadingText).toContain('refreshing…');
    expect(loadingText).toContain('Actions unlock when fresh checks finish.');

    // Overlay layer renders cleanly on top without underlying bleed-through
    const withOverlay = layoutShell(
      makeShellInput(
        {
          activeTab: 'overview',
          columns: 100,
          rows: 24,
          overlay: {
            kind: 'execution',
            execution: makeExecutionOptions({ phase: 'confirming', consent: createTextBuffer('yes', 3) }),
          },
        },
        fixture,
      ),
    );
    const overlayText = withOverlay.lines().join('\n');
    expect(overlayText).toContain('CONFIRM WRITE');
    expect(overlayText).toContain('Type y or yes + Enter to apply');

    // TabBar helper fits cleanly at 80 cols with high issue counts
    const narrowBar = new Grid(80, 1);
    drawTabBar(narrowBar, 0, {
      activeTab: 'overview',
      state: fixture.state,
      repos: fixture.repos,
      hasRepo: true,
      ascii: true,
    });
    const row = narrowBar.lines()[0]!;
    expect(row).toMatch(/^[\x20-\x7e]*$/);
    expect(stringWidth(row)).toBeLessThanOrEqual(80);
    expect(row).toContain('[1 Over !5]');
    expect(row).toContain('6 Work');
  });

  it('handles outside-workspace state, paste suppression, wide underlying modals, and metrics across all 6 tabs', () => {
    const noRepoFixture = makeFixture({ root: null });
    for (const activeTab of TAB_ORDER) {
      const input = makeShellInput(
        {
          activeTab,
          hasRepo: false,
          columns: 80,
          rows: 20,
          pasteSuppressed: true,
        },
        noRepoFixture,
      );
      const grid = layoutShell(input);
      const lines = grid.lines();
      expect(lines).toHaveLength(20);
      expect(lines[0]).toContain('All Workspaces');
      expect(lines[19]).toContain('Paste suppressed');
      const metrics = shellPaneMetrics(input);
      expect(metrics.viewportHeight).toBeGreaterThan(0);
      expect(metrics.contentHeight).toBeGreaterThanOrEqual(1);
    }

    // Help and palette overlays over wide CJK/emoji grid never corrupt cell widths or exceed columns
    const wideFixture = makeFixture({ root: '/srv/用户/项目/🚀/notes', wide: true });
    for (const overlay of [
      { kind: 'help' as const, scroll: 0 },
      {
        kind: 'palette' as const,
        query: createTextBuffer('用户', 2),
        items: buildPaletteItems({
          state: wideFixture.state,
          offers: wideFixture.offers,
          repos: wideFixture.repos,
          activeTab: 'overview',
          hasRepo: true,
        }),
        selected: 0,
        scroll: 0,
      },
    ]) {
      const grid = layoutShell(
        makeShellInput({ activeTab: 'overview', columns: 80, rows: 20, overlay, pasteSuppressed: true }, wideFixture),
      );
      for (const line of grid.lines()) {
        expect(stringWidth(line)).toBeLessThanOrEqual(80);
      }
      expect(grid.lines().join('\n')).toContain('Paste suppressed');
    }
  });

  it('delegates Hosts tab to drawHostsView + hostsPaneMetrics when state.hostMatrix is set, updates Hosts badge, and layers host-action overlay cleanly', () => {
    const fixture = makeFixture();
    const matrix: HostMatrix = {
      root: fixture.state.root,
      home: fixture.state.facts.home,
      cliVersion: '3.5.1',
      hosts: [
        {
          id: 'claude',
          label: 'Claude Code',
          status: 'supported',
          bootstrap: {
            supported: true,
            state: 'absent',
            summary: 'not installed',
            files: [
              { path: 'CLAUDE.md', kind: 'instructions', action: 'create' },
              { path: '.mcp.json', kind: 'mcp', action: 'create' },
            ],
            pinnedDoorVersion: null,
            detail: null,
          },
          local: {
            supported: true,
            state: 'registered',
            summary: 'registered',
            mcpPath: '.mcp.json',
            files: [{ path: 'CLAUDE.md', action: 'unchanged' }],
            hooksSummary: '1 authored @hook group',
            detail: null,
          },
          plugin: {
            supported: true,
            bundleAvailable: true,
            state: 'outdated',
            summary: 'outdated (rendered by ia 3.5.0; running 3.5.1)',
            guidance: null,
          },
          actions: [
            {
              id: 'claude:bootstrap-apply',
              hostId: 'claude',
              kind: 'bootstrap-apply',
              title: 'Set up committed bootstrap',
              explain: 'Writes committable CLAUDE.md and .mcp.json.',
              recommended: true,
              fix: iaFix(['host', 'claude', '--commit'], 'repo').fix!,
              changes: ['CLAUDE.md', '.mcp.json'],
            },
            {
              id: 'claude:user-plugin-apply',
              hostId: 'claude',
              kind: 'user-plugin-apply',
              title: 'Update Claude user plugin',
              explain: 'Updates the Claude user plugin in IA home.',
              recommended: false,
              fix: iaFix(['host', 'claude', '--user', '--apply'], 'user').fix!,
              changes: ['~/.claude plugin'],
            },
          ],
        },
        {
          id: 'codex',
          label: 'Codex',
          status: 'partial',
          bootstrap: {
            supported: true,
            state: 'current',
            summary: 'current',
            files: [{ path: 'AGENTS.md', kind: 'instructions', action: 'unchanged' }],
            pinnedDoorVersion: '3.5.1',
            detail: null,
          },
          local: {
            supported: true,
            state: 'drift',
            summary: 'projection drift',
            mcpPath: '.codex/config.toml',
            files: [{ path: 'AGENTS.md', action: 'drift' }],
            hooksSummary: null,
            detail: 'Projection receipt differs.',
          },
          plugin: { supported: false, bundleAvailable: false, state: 'none', summary: 'none', guidance: null },
          actions: [],
        },
        {
          id: 'gemini',
          label: 'Gemini CLI',
          status: 'supported',
          bootstrap: {
            supported: true,
            state: 'absent',
            summary: 'not installed',
            files: [],
            pinnedDoorVersion: null,
            detail: null,
          },
          local: {
            supported: true,
            state: 'absent',
            summary: 'not registered',
            mcpPath: '.gemini/settings.json',
            files: [],
            hooksSummary: null,
            detail: null,
          },
          plugin: {
            supported: false,
            bundleAvailable: true,
            state: 'absent',
            summary: 'extension bundle available',
            guidance: 'Install via hosts/gemini/ia.',
          },
          actions: [],
        },
        {
          id: 'antigravity',
          label: 'Google Antigravity',
          status: 'supported',
          bootstrap: {
            supported: true,
            state: 'absent',
            summary: 'not installed',
            files: [],
            pinnedDoorVersion: null,
            detail: null,
          },
          local: {
            supported: true,
            state: 'absent',
            summary: 'not registered',
            mcpPath: '.agents/mcp_config.json',
            files: [],
            hooksSummary: null,
            detail: null,
          },
          plugin: {
            supported: false,
            bundleAvailable: true,
            state: 'detected',
            summary: 'plugin bundle detected',
            guidance: 'Install via hosts/antigravity/ia.',
          },
          actions: [],
        },
        {
          id: 'copilot',
          label: 'GitHub Copilot',
          status: 'partial',
          bootstrap: {
            supported: true,
            state: 'absent',
            summary: 'not installed',
            files: [],
            pinnedDoorVersion: null,
            detail: null,
          },
          local: {
            supported: false,
            state: 'unsupported',
            summary: 'bootstrap only',
            mcpPath: null,
            files: [],
            hooksSummary: null,
            detail: 'GitHub Copilot supports committed bootstrap only.',
          },
          plugin: { supported: false, bundleAvailable: false, state: 'none', summary: 'none', guidance: null },
          actions: [
            {
              id: 'copilot:bootstrap-apply',
              hostId: 'copilot',
              kind: 'bootstrap-apply',
              title: 'Set up committed bootstrap',
              explain: 'Writes Copilot committed bootstrap files.',
              recommended: true,
              fix: iaFix(['host', 'copilot', '--commit'], 'repo').fix!,
              changes: [`${COPILOT_FOLDER}/copilot-instructions.md`],
            },
          ],
        },
        {
          id: 'cursor',
          label: 'Cursor',
          status: 'planned',
          bootstrap: {
            supported: false,
            state: 'planned',
            summary: 'planned',
            files: [],
            pinnedDoorVersion: null,
            detail: null,
          },
          local: {
            supported: false,
            state: 'planned',
            summary: 'planned',
            mcpPath: null,
            files: [],
            hooksSummary: null,
            detail: null,
          },
          plugin: { supported: false, bundleAvailable: false, state: 'none', summary: 'none', guidance: null },
          actions: [],
        },
      ],
    };
    expect(hostsAttentionCount(matrix)).toBe(2);

    const stateWithMatrix: ConsoleState = { ...fixture.state, hostMatrix: matrix };
    for (const [columns, rows, caps] of [
      [80, 20, ASCII_CAPS],
      [100, 24, UNICODE_NO_COLOR],
      [140, 32, UNICODE_COLOR],
    ] as const) {
      const input = makeShellInput(
        {
          activeTab: 'hosts',
          state: stateWithMatrix,
          columns,
          rows,
          caps,
        },
        fixture,
      );
      const grid = layoutShell(input);
      const lines = grid.lines();
      expect(lines).toHaveLength(rows);
      for (const line of lines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      // TabBar shows Hosts attention count badge (`!2`) from hostsAttentionCount(state.hostMatrix)
      expect(lines[1]).toContain('[2 Hosts !2]');
      const text = lines.join('\n');
      expect(text).toContain('HOSTS [ACTIVE]');
      expect(text).toContain('COMMITTED BOOTSTRAP (recommended)');
      expect(text).toContain('Claude Code');
      expect(text).toContain('GitHub Copilot');
      expect(text).toContain('actions');
      // Focusing the detail pane highlights `HOST DETAILS [ACTIVE]`
      const paneGrid = layoutShell({ ...input, focusedPane: 'pane' });
      expect(paneGrid.lines().join('\n')).toContain('HOST DETAILS [ACTIVE]');
      // shellPaneMetrics delegates to hostsPaneMetrics identically
      const geom = shellGeometry(1, columns, rows);
      expect(shellPaneMetrics(input)).toEqual(hostsPaneMetrics(matrix, 0, geom, caps.ascii, false, 0));
    }

    // Loading/cached hostMatrix (`null`) delegates to drawHostsView placeholder with zero Hosts `!` badge
    const cachedHostsState: ConsoleState = {
      ...cachedStateShell({ root: fixture.state.root, packageRoot: '/srv/global/cli', version: '3.5.1' }),
      hostMatrix: null,
    };
    const loadingGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'hosts',
          state: cachedHostsState,
          loading: true,
          spinnerTick: 1,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    expect(loadingGrid.lines()[1]).toContain('[2 Hosts]');
    expect(loadingGrid.lines()[1]).not.toContain('2 Hosts !');
    const loadingText = loadingGrid.lines().join('\n');
    expect(loadingText).toContain('Inspecting hosts…');
    expect(loadingText).toContain('Actions unlock when live inspection');
    expect(loadingText).toContain('Host actions are unavailable until live inspection');

    // `host-action` ShellOverlay renders HostActionModal cleanly on top (including --ascii & pasteSuppressed)
    const modalGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'hosts',
          state: stateWithMatrix,
          columns: 80,
          rows: 20,
          caps: ASCII_CAPS,
          pasteSuppressed: true,
          overlay: {
            kind: 'host-action',
            row: matrix.hosts[0]!,
            selected: 0,
            scroll: 0,
          },
        },
        fixture,
      ),
    );
    const modalLines = modalGrid.lines();
    for (const line of modalLines) {
      expect(stringWidth(line)).toBeLessThanOrEqual(80);
      expect(line).toMatch(/^[\x20-\x7e]*$/);
    }
    const modalText = modalLines.join('\n');
    expect(modalText).toContain('Claude Code - Choose Action');
    expect(modalText).toContain('(Recommended)');
    expect(modalText).toContain('ia host claude --commit');
    expect(modalText).toContain('Paste suppressed');
    // Underlying HOSTS pane loses `[ACTIVE]` chrome while overlay is on top
    expect(modalText).not.toContain('HOSTS [ACTIVE]');
  });

  it('delegates Versions tab to drawVersionsView + versionsPaneMetrics when state.versionsView is set, updates Versions badge, guards cached shells, and layers version-action overlay cleanly', () => {
    const fixture = makeFixture();
    const versionsView: VersionsView = {
      root: fixture.state.root,
      home: fixture.state.facts.home,
      cliVersion: '3.5.1',
      layers: {
        globalCli: {
          status: 'warn',
          version: '3.5.1',
          channel: 'npm',
          channelDetail: 'npm package @inventarch/cli 3.5.1',
          latest: '3.6.0',
          behind: true,
          updateCommand: 'npm install --global @inventarch/cli@3.6.0',
          summary: '3.5.1 -> 3.6.0 available (npm)',
        },
        workspaceCli: {
          status: 'warn',
          manifestPath: `${fixture.state.root}/package.json`,
          declaredRange: '^3.5.0',
          installedVersion: '3.5.0',
          installedPackageRoot: `${fixture.state.root}/node_modules/@inventarch/cli`,
          manager: 'npm',
          managerConflict: [],
          trustState: 'untrusted',
          trustDetail: '@inventarch/cli 3.5.0 is installed but handoff trust is not authorized.',
          trustedVersion: null,
          latest: '3.6.0',
          generation: true,
          summary: 'installed 3.5.0 (declared ^3.5.0; untrusted)',
        },
        languageBase: {
          status: 'ok',
          lockedVersion: '3.2.0',
          declaredRange: '^3.2.0',
          floorMinimum: '3.2.0',
          floorStatus: 'ok',
          newestCarried: '3.2.0',
          carriedCount: 1,
          canUpgrade: false,
          summary: 'locked 3.2.0 (floor 3.2.0)',
        },
        mcpDoor: {
          status: 'warn',
          expectedVersion: '3.5.1',
          pins: [
            {
              hostId: 'claude',
              hostLabel: 'Claude Code',
              file: '.mcp.json',
              pinnedVersion: '3.5.0',
              state: 'drifted',
            },
          ],
          driftedCount: 1,
          summary: '1 of 1 pinned host config drifted (expected 3.5.1)',
        },
        pluginsNode: {
          status: 'ok',
          claudePluginState: 'current',
          claudePluginDetail: 'Current plugin for ia 3.5.1',
          nodeVersion: 'v22.23.4',
          platform: 'linux',
          arch: 'x64',
          targetSupported: true,
          summary: 'Node v22.23.4 (linux x64, supported target); Claude plugin current',
        },
      },
      actions: [
        {
          id: 'global-cli-update',
          layer: 'global-cli',
          kind: 'global-cli-update',
          title: 'Update global CLI to 3.6.0',
          explain: 'Updates global @inventarch/cli via npm on this machine.',
          recommended: true,
          steps: [
            {
              program: 'external',
              argv: ['npm', 'install', '--global', '@inventarch/cli@3.6.0'],
              flow: 'confirm',
              writesTo: 'machine',
            },
          ],
          writesTo: ['machine'],
          changes: ['this machine (global npm package)'],
        },
        {
          id: 'workspace-cli-trust',
          layer: 'workspace-cli',
          kind: 'workspace-cli-trust',
          title: 'Trust workspace CLI (3.5.0)',
          explain: 'Authorizes @inventarch/cli 3.5.0 for handoff in your IA home config.json.',
          recommended: true,
          steps: [iaFix(['versions', 'trust', '--apply'], 'user').fix!],
          writesTo: ['user'],
          changes: ['your IA home (config.json)'],
        },
        {
          id: 'restore-generation',
          layer: 'workspace-cli',
          kind: 'restore-generation',
          title: 'Restore locked generation',
          explain: 'Restores the active generation using the workspace CLI copy.',
          recommended: false,
          steps: [{ ...GENERATION_FIX!, requires: 'repo-copy' }],
          writesTo: ['repo'],
          changes: ['this repo (.ia/)'],
        },
        {
          id: 'mcp-door-sync:claude',
          layer: 'mcp-door',
          kind: 'mcp-door-sync',
          title: 'Sync Claude Code MCP door to 3.5.1',
          explain: 'Updates committed Claude MCP config to pin @inventarch/mcp-door@3.5.1.',
          recommended: true,
          steps: [iaFix(['host', 'claude', '--commit'], 'repo').fix!],
          writesTo: ['repo'],
          changes: ['CLAUDE.md', '.mcp.json'],
        },
      ],
    };
    expect(versionsAttentionCount(versionsView)).toBe(3);

    const stateWithVersions: ConsoleState = { ...fixture.state, versionsView };
    for (const [columns, rows, caps] of [
      [80, 20, ASCII_CAPS],
      [100, 24, UNICODE_NO_COLOR],
      [140, 32, UNICODE_COLOR],
    ] as const) {
      const input = makeShellInput(
        {
          activeTab: 'versions',
          state: stateWithVersions,
          versions: { selected: 1, scroll: { list: 0, pane: 0 } },
          columns,
          rows,
          caps,
        },
        fixture,
      );
      const grid = layoutShell(input);
      const lines = grid.lines();
      expect(lines).toHaveLength(rows);
      for (const line of lines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      // TabBar shows Versions attention count badge (`!3`) from versionsAttentionCount(state.versionsView)
      const expectedTab = columns < 100 ? '[4 Vers !3]' : '[4 Versions !3]';
      expect(lines[1]).toContain(expectedTab);
      const text = lines.join('\n');
      expect(text).toContain('VERSIONS [ACTIVE]');
      expect(text).toContain('WORKSPACE CLI PIN');
      expect(text).toContain('Declared range (package.json): ^3.5.0');
      expect(text).toContain('enter actions');
      if (rows >= 24) {
        expect(text).toContain('HANDOFF TRUST');
      } else {
        const scrolledGrid = layoutShell({
          ...input,
          versions: { selected: 1, scroll: { list: 0, pane: 8 } },
        });
        expect(scrolledGrid.lines().join('\n')).toContain('HANDOFF TRUST');
      }
      if (caps.color) {
        expect(Array.from({ length: rows }, (_, y) => grid.row(y, true, 'truecolor')).join('\n')).toContain('\x1b[');
      } else {
        expect(Array.from({ length: rows }, (_, y) => grid.row(y, false)).join('\n')).not.toContain('\x1b[');
      }
      // Focusing the detail pane highlights `VERSION DETAILS [ACTIVE]`
      const paneGrid = layoutShell({ ...input, focusedPane: 'pane' });
      expect(paneGrid.lines().join('\n')).toContain('VERSION DETAILS [ACTIVE]');
      // shellPaneMetrics delegates to versionsPaneMetrics identically
      const geom = shellGeometry(1, columns, rows);
      expect(shellPaneMetrics(input)).toEqual(versionsPaneMetrics(versionsView, 1, geom, caps.ascii, false, 0));
    }

    // Loading/cached versionsView (`null`) delegates to drawVersionsView placeholder with zero Versions `!` badge
    const cachedVersionsState: ConsoleState = {
      ...cachedStateShell({ root: fixture.state.root, packageRoot: '/srv/global/cli', version: '3.5.1' }),
      versionsView: null,
    };
    const loadingGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'versions',
          state: cachedVersionsState,
          loading: true,
          spinnerTick: 2,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    expect(loadingGrid.lines()[1]).toContain('[4 Versions]');
    expect(loadingGrid.lines()[1]).not.toContain('4 Versions !');
    const loadingText = loadingGrid.lines().join('\n');
    expect(loadingText).toContain('Inspecting versions…');
    expect(loadingText).toContain('Actions unlock when live inspection');
    expect(loadingText).toContain('Version actions are unavailable until live inspection');

    // Even if a cached shell accidentally carries a stale versionsView, layoutShell forces null (no `!` badge, no live actions)
    const cachedWithStale: ConsoleState = {
      ...cachedStateShell({ root: fixture.state.root, packageRoot: '/srv/global/cli', version: '3.5.1' }),
      versionsView,
    };
    const staleCachedGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'versions',
          state: cachedWithStale,
          loading: true,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    expect(staleCachedGrid.lines()[1]).toContain('[4 Versions]');
    expect(staleCachedGrid.lines()[1]).not.toContain('4 Versions !');
    expect(staleCachedGrid.lines().join('\n')).toContain('Inspecting versions…');

    // `version-action` ShellOverlay renders VersionActionModal cleanly on top across 80x20 ASCII, 100x24 NO_COLOR, 140x32 color
    const wsActions = actionsForLayer(versionsView, 'workspace-cli');
    for (const [columns, rows, caps, pasteSuppressed] of [
      [80, 20, ASCII_CAPS, true],
      [100, 24, UNICODE_NO_COLOR, false],
      [140, 32, UNICODE_COLOR, false],
    ] as const) {
      const modalGrid = layoutShell(
        makeShellInput(
          {
            activeTab: 'versions',
            state: stateWithVersions,
            columns,
            rows,
            caps,
            pasteSuppressed,
            overlay: {
              kind: 'version-action',
              layerId: 'workspace-cli',
              layerTitle: 'Workspace CLI',
              actions: wsActions,
              selected: 0,
              scroll: 0,
            },
          },
          fixture,
        ),
      );
      const modalLines = modalGrid.lines();
      expect(modalLines).toHaveLength(rows);
      for (const line of modalLines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      const modalText = modalLines.join('\n');
      expect(modalText).toContain(caps.ascii ? 'Workspace CLI - Choose Action' : 'Workspace CLI — Choose Action');
      expect(modalText).toContain('(Recommended)');
      expect(modalText).toContain('[user]');
      expect(modalText).toContain('[repo]');
      expect(modalText).toContain('ia versions trust --apply');
      if (pasteSuppressed) {
        expect(modalText).toContain('Paste suppressed');
      } else {
        expect(modalText).toContain('enter preview');
      }
      // Underlying VERSIONS pane loses `[ACTIVE]` chrome while overlay is on top
      expect(modalText).not.toContain('VERSIONS [ACTIVE]');
    }
  });

  it('delegates Kits tab to drawKitsView + kitsPaneMetrics when state.kitsView is set, updates Kits badge, guards cached shells, and layers kit-action overlay cleanly', () => {
    const fixture = makeFixture();
    const bindAction: KitAction = {
      id: 'bind:inventarch/ia-method',
      kind: 'bind',
      targetId: 'inventarch/ia-method',
      title: 'Bind recommendations',
      explain: 'Binds available recommended keys while preserving occupied conflicts unless --replace is passed.',
      recommended: true,
      steps: [
        { program: 'ia', argv: ['kit', 'bind', 'inventarch/ia-method'], flow: 'preview-apply', writesTo: 'repo' },
      ],
      writesTo: ['repo'],
      changes: ['this repo (.ia/bindings.json)'],
    };
    const updateAction: KitAction = {
      id: 'update:@inventarch/public-kits',
      kind: 'update',
      targetId: '@inventarch/public-kits',
      title: 'Update to 1.3.0',
      explain: 'Updates @inventarch/public-kits from 1.2.0 to 1.3.0.',
      recommended: true,
      steps: [
        { program: 'ia', argv: ['kit', 'update', '@inventarch/public-kits'], flow: 'preview-apply', writesTo: 'repo' },
      ],
      writesTo: ['repo'],
      changes: ['this repo (.ia/distributions.lock.json)'],
    };
    const removeAction: KitAction = {
      id: 'remove:@inventarch/public-kits',
      kind: 'remove',
      targetId: '@inventarch/public-kits',
      title: 'Remove',
      explain: 'Removes @inventarch/public-kits from the workspace lock.',
      recommended: false,
      steps: [
        { program: 'ia', argv: ['kit', 'remove', '@inventarch/public-kits'], flow: 'preview-apply', writesTo: 'repo' },
      ],
      writesTo: ['repo'],
      changes: ['this repo (.ia/distributions.lock.json)'],
    };
    const installAndBindAction: KitAction = {
      id: 'install-and-bind:local/design-helper',
      kind: 'install-and-bind',
      targetId: 'local/design-helper',
      title: 'Install & Bind (two-phase)',
      explain: 'Installs local/design-helper and binds unconflicted recommendations.',
      recommended: true,
      steps: [
        {
          program: 'ia',
          argv: ['kit', 'install', 'local/design-helper@0.4.2', '--bind'],
          flow: 'preview-apply',
          writesTo: 'repo',
        },
      ],
      writesTo: ['repo'],
      changes: ['this repo (.ia/distributions.lock.json)', 'this repo (.ia/bindings.json)'],
    };

    const kitsView: KitsView = {
      root: fixture.state.root,
      home: fixture.state.facts.home ?? '/srv/ia-home',
      units: [
        {
          id: '@inventarch/public-kits',
          version: '1.2.0',
          kind: 'package',
          status: 'warn',
          summary: '2 kits, 1 bound, 1 conflict, update 1.3.0',
          members: [
            {
              id: 'inventarch/ia-method',
              version: '1.2.0',
              hosted: false,
              boundKeys: ['work.plan'],
              recommendedKeys: ['work.plan', 'work.review'],
              conflictKeys: ['work.review'],
              warning: null,
            },
          ],
          sourceDetail: 'npm package @inventarch/public-kits@1.2.0 (1 kit)',
          updateAvailable: '1.3.0',
          actions: [bindAction, updateAction, removeAction],
        },
        {
          id: 'cloud/hosted-review',
          version: '2.0.0',
          kind: 'hosted',
          status: 'info',
          summary: 'hosted, managed remotely',
          members: [
            {
              id: 'cloud/hosted-review',
              version: '2.0.0',
              hosted: true,
              boundKeys: [],
              recommendedKeys: [],
              conflictKeys: [],
              warning: 'hosted kit has no local archive for recommendations',
            },
          ],
          sourceDetail: 'hosted pin (archive abc123def456, managed remotely)',
          updateAvailable: null,
          actions: [
            {
              id: 'remove:cloud/hosted-review',
              kind: 'remove',
              targetId: 'cloud/hosted-review',
              title: 'Remove',
              explain: 'Removes hosted kit pin cloud/hosted-review.',
              recommended: false,
              steps: [
                {
                  program: 'ia',
                  argv: ['kit', 'remove', 'cloud/hosted-review'],
                  flow: 'preview-apply',
                  writesTo: 'repo',
                },
              ],
              writesTo: ['repo'],
              changes: ['this repo (.ia/distributions.lock.json)'],
            },
          ],
        },
      ],
      catalog: [
        {
          id: '@inventarch/public-kits',
          title: 'InventArch Public Kits',
          version: '1.3.0',
          origin: 'public-kits',
          installed: true,
          installSpec: '--package @inventarch/public-kits',
          kind: 'package',
          summary: 'Official public kits npm bundle',
          recommendedKeys: ['work.plan'],
          actions: [updateAction],
        },
        {
          id: 'local/design-helper',
          title: 'Design Helper Kit',
          version: '0.4.2',
          origin: 'home',
          installed: false,
          installSpec: 'local/design-helper@0.4.2',
          kind: 'release',
          summary: 'Local design system kit in IA home',
          recommendedKeys: ['work.review'],
          actions: [installAndBindAction],
        },
      ],
      unknownCollections: [{ id: 'legacy/pack', members: ['legacy/kit-a'] }],
      bindings: {
        exists: true,
        path: `${fixture.state.root}/.ia/bindings.json`,
        rows: [
          {
            key: 'work.plan',
            entries: [{ kit: 'inventarch/ia-method', capability: 'plan' }],
            conflict: false,
            uninstalledKits: [],
          },
          {
            key: 'work.review',
            entries: [{ kit: 'custom/reviewer', capability: 'review' }],
            conflict: true,
            uninstalledKits: ['custom/reviewer'],
          },
        ],
        conflictCount: 1,
        error: null,
      },
      problems: [],
      attentionCount: 3,
    };
    expect(kitsAttentionCount(kitsView)).toBe(3);

    const stateWithKits: ConsoleState = { ...fixture.state, kitsView };
    for (const [columns, rows, caps] of [
      [80, 20, ASCII_CAPS],
      [100, 24, UNICODE_NO_COLOR],
      [140, 32, UNICODE_COLOR],
    ] as const) {
      // 1. Installed section
      const installedInput = makeShellInput(
        {
          activeTab: 'kits',
          state: stateWithKits,
          kits: { selected: 0, scroll: { list: 0, pane: 0 } },
          kitsSection: 'installed',
          kitsFilter: '',
          columns,
          rows,
          caps,
        },
        fixture,
      );
      const grid = layoutShell(installedInput);
      const lines = grid.lines();
      expect(lines).toHaveLength(rows);
      for (const line of lines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      // TabBar shows Kits attention count badge (`!3`) from kitsAttentionCount(state.kitsView)
      expect(lines[1]).toContain('[3 Kits !3]');
      const text = lines.join('\n');
      expect(text).toContain('[Installed (2)]  Catalog (2)');
      expect(text).toContain('INSTALLED KITS [ACTIVE]');
      expect(text).toContain('s view');
      expect(text).toContain('f filter');
      expect(text).toContain('enter actions');
      if (caps.color) {
        expect(Array.from({ length: rows }, (_, y) => grid.row(y, true, 'truecolor')).join('\n')).toContain('\x1b[');
      } else {
        expect(Array.from({ length: rows }, (_, y) => grid.row(y, false)).join('\n')).not.toContain('\x1b[');
      }
      // Focusing detail pane highlights `KIT DETAILS [ACTIVE]`
      const paneGrid = layoutShell({ ...installedInput, focusedPane: 'pane' });
      expect(paneGrid.lines().join('\n')).toContain('KIT DETAILS [ACTIVE]');
      // shellPaneMetrics delegates to kitsPaneMetrics identically
      const geom = shellGeometry(1, columns, rows)!;
      expect(shellPaneMetrics(installedInput)).toEqual(
        kitsPaneMetrics(geom, {
          view: kitsView,
          section: 'installed',
          filter: '',
          selected: 0,
          scroll: { list: 0, pane: 0 },
          focusedPane: 'list',
          loading: false,
          spinnerTick: 0,
          ascii: caps.ascii,
          overlayActive: false,
        }),
      );

      // 2. Catalog section with active filter
      const catalogInput = makeShellInput(
        {
          activeTab: 'kits',
          state: stateWithKits,
          kits: { selected: 0, scroll: { list: 0, pane: 0 } },
          kitsSection: 'catalog',
          kitsFilter: 'design',
          columns,
          rows,
          caps,
        },
        fixture,
      );
      const catGrid = layoutShell(catalogInput);
      const catLines = catGrid.lines();
      for (const line of catLines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      const catText = catLines.join('\n');
      expect(catText).toContain('Installed (2)  [Catalog (2)]');
      expect(catText).toContain('KIT CATALOG [ACTIVE]');
      expect(catText).toContain('filter: "design"');
      expect(catText).toContain('Design Helper');
      expect(catText).not.toContain('InventArch Public Kits');
      expect(shellPaneMetrics(catalogInput)).toEqual(
        kitsPaneMetrics(geom, {
          view: kitsView,
          section: 'catalog',
          filter: 'design',
          selected: 0,
          scroll: { list: 0, pane: 0 },
          focusedPane: 'list',
          loading: false,
          spinnerTick: 0,
          ascii: caps.ascii,
          overlayActive: false,
        }),
      );
    }

    // Loading/cached kitsView (`null`) delegates to drawKitsView placeholder with zero Kits `!` badge
    const cachedKitsState: ConsoleState = {
      ...cachedStateShell({ root: fixture.state.root, packageRoot: '/srv/global/cli', version: '3.5.1' }),
      kitsView: null,
    };
    const loadingGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'kits',
          state: cachedKitsState,
          loading: true,
          spinnerTick: 1,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    expect(loadingGrid.lines()[1]).toContain('[3 Kits]');
    expect(loadingGrid.lines()[1]).not.toContain('3 Kits !');
    const loadingText = loadingGrid.lines().join('\n');
    expect(loadingText).toContain('Inspecting kits…');
    expect(loadingText).toContain('Actions unlock when inspection finishes.');
    expect(loadingText).toContain('Kit actions are unavailable until live inspection');

    // Even if a cached shell carries a stale kitsView, layoutShell forces null (zero `!` badge, zero stale actions)
    const cachedWithStale: ConsoleState = {
      ...cachedStateShell({ root: fixture.state.root, packageRoot: '/srv/global/cli', version: '3.5.1' }),
      kitsView,
    };
    const staleCachedGrid = layoutShell(
      makeShellInput(
        {
          activeTab: 'kits',
          state: cachedWithStale,
          loading: true,
          columns: 100,
          rows: 24,
        },
        fixture,
      ),
    );
    expect(staleCachedGrid.lines()[1]).toContain('[3 Kits]');
    expect(staleCachedGrid.lines()[1]).not.toContain('3 Kits !');
    expect(staleCachedGrid.lines().join('\n')).toContain('Inspecting kits…');

    // `kit-action` ShellOverlay renders KitActionModal cleanly across 80x20 ASCII, 100x24 NO_COLOR, and 140x32 color
    for (const [columns, rows, caps, pasteSuppressed] of [
      [80, 20, ASCII_CAPS, true],
      [100, 24, UNICODE_NO_COLOR, false],
      [140, 32, UNICODE_COLOR, false],
    ] as const) {
      const modalGrid = layoutShell(
        makeShellInput(
          {
            activeTab: 'kits',
            state: stateWithKits,
            columns,
            rows,
            caps,
            pasteSuppressed,
            overlay: {
              kind: 'kit-action',
              targetTitle: '@inventarch/public-kits@1.2.0',
              targetSummary: '2 kits, 1 conflict, update 1.3.0',
              conflicts: ['work.review'],
              actions: [bindAction, updateAction, removeAction],
              selected: 0,
              scroll: 0,
            },
          },
          fixture,
        ),
      );
      const modalLines = modalGrid.lines();
      expect(modalLines).toHaveLength(rows);
      for (const line of modalLines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        if (caps.ascii) expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      const modalText = modalLines.join('\n');
      expect(modalText).toContain(
        caps.ascii ? '@inventarch/public-kits@1.2.0 - Choose Action' : '@inventarch/public-kits@1.2.0 — Choose Action',
      );
      expect(modalText).toContain('[1 conflict]');
      expect(modalText).toContain('Occupied: work.review');
      expect(modalText).toContain('(Recommended)');
      expect(modalText).toContain('[repo]');
      expect(modalText).toContain('ia kit bind inventarch/ia-method');
      if (pasteSuppressed) {
        expect(modalText).toContain('Paste suppressed');
      } else {
        expect(modalText).toContain('enter preview');
      }
      // Underlying INSTALLED KITS pane loses `[ACTIVE]` chrome while overlay is on top
      expect(modalText).not.toContain('INSTALLED KITS [ACTIVE]');
    }
  });
});
