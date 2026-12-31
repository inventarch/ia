/**
 * Comprehensive unit tests for Stage B / M5 `Kits` console tab (`console/view-kits.ts`):
 * - Installed vs Catalog sections, switcher strip (`[Installed (N)]  Catalog (M)` vs `Installed (N)  [Catalog (M)]`),
 *   binding count, conflict badge, and `/` case-insensitive substring filtering across `id`, `title`/`summary`,
 *   `kind`/`origin`, and `members[].id`.
 * - Empty, loading (`view === null` spinner without stale actions), and no-workspace (`view.root === null` explaining
 *   `Workspaces (6)` / running `ia` inside a workspace while still letting the user inspect local catalog entries).
 * - All 4 installed unit kinds (`package`, `collection`, `release`, `hosted`), including hosted no-archive notice
 *   (`hosted kit has no local archive for recommendations`), binding conflicts preserving existing bindings with
 *   explicit `--replace <key>` requirement, `unknownCollections` and `problems` warnings, and numbered action preview.
 * - `kitActionToOffer` safety (pure-repo `batchable: true`, non-repo/mixed/empty `batchable: false`, two-phase
 *   `Install & Bind` multi-step preservation, and Decision 2 `runOfferInline` execution compatibility).
 * - `drawKitsView` / `kitsPaneMetrics` exact parity across `80×20` `--ascii`, `100×24` `NO_COLOR`, and `140×32` color,
 *   plus scroll clamping via `scrollBy` and `overlayActive` focus suppression.
 * - `drawKitActionModal` / `kitActionModalMetrics` parity including `conflicts` banner, `pasteSuppressed`, two-phase
 *   command previews, `[repo]` scope badge, opaque background clearing, overflow scrolling, and preview-first footer.
 * - Strict printable ASCII (`/^[\x20-\x7e]*$/`) across every cell under `ascii: true` even with hostile ANSI/C0/C1
 *   control characters and non-ASCII Unicode strings.
 */
import { describe, expect, it } from 'vitest';
import { confirmedArgv, displayFix, previewArgv } from '../src/fix.js';
import type { KitAction, KitCatalogRow, KitsView, KitUnitRow } from '../src/kit-catalog.js';
import { collectKitsView } from '../src/kit-catalog.js';
import { scrollBy } from '../src/console/focus.js';
import { Grid } from '../src/console/grid.js';
import type { StreamingSpawner } from '../src/console/inline-run.js';
import { runOfferInline } from '../src/console/inline-run.js';
import { pasteSuppressedText } from '../src/console/layout-repo.js';
import { shellGeometry } from '../src/console/layout-shell.js';
import type { Step } from '../src/console/offers.js';
import type { ConsoleState } from '../src/console/state.js';
import { SPINNER_FRAMES } from '../src/console/theme.js';
import type { KitActionModalOptions, KitsViewOptions } from '../src/console/view-kits.js';
import {
  drawKitActionModal,
  drawKitsView,
  filteredKitRows,
  kitActionModalMetrics,
  kitActionToOffer,
  kitsPaneMetrics,
} from '../src/console/view-kits.js';
import { stringWidth } from '../src/console/width.js';

function previewStep(argv: readonly string[], writesTo: Step['writesTo'] = 'repo'): Step {
  return { program: 'ia', argv, flow: 'preview-apply', writesTo };
}

function assertEveryCellPrintableAscii(grid: Grid): void {
  for (let y = 0; y < grid.rows; y += 1) {
    const line = grid.row(y, false);
    expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(stringWidth(line)).toBeLessThanOrEqual(grid.columns);
    for (let x = 0; x < grid.columns; x += 1) {
      const cell = grid.cellAt(x, y);
      if (cell !== undefined && cell.width > 0) {
        expect(cell.text).toMatch(/^[\x20-\x7e]$/);
      }
    }
  }
}

function makeSampleActions(targetId: string): {
  readonly installAndBind: KitAction;
  readonly installOnly: KitAction;
  readonly bindRecommended: KitAction;
  readonly update: KitAction;
  readonly remove: KitAction;
} {
  return {
    installAndBind: {
      id: `install-and-bind:${targetId}`,
      kind: 'install-and-bind',
      targetId,
      title: 'Install & Bind (two-phase)',
      explain:
        'Installs the kit package first, then binds its verified recommended keys without overwriting conflicts.',
      recommended: true,
      steps: [previewStep(['kit', 'install', targetId]), previewStep(['kit', 'bind', targetId])],
      writesTo: ['repo'],
      changes: ['.ia/distributions.lock.json', '.ia/distributions', '.ia/bindings.json'],
    },
    installOnly: {
      id: `install:${targetId}`,
      kind: 'install',
      targetId,
      title: 'Install only',
      explain: 'Installs the kit into the workspace lock without modifying .ia/bindings.json.',
      recommended: false,
      steps: [previewStep(['kit', 'install', targetId])],
      writesTo: ['repo'],
      changes: ['.ia/distributions.lock.json', '.ia/distributions'],
    },
    bindRecommended: {
      id: `bind:${targetId}`,
      kind: 'bind',
      targetId,
      title: 'Bind recommendations',
      explain: 'Adds unconflicted recommended bindings declared by this kit into .ia/bindings.json.',
      recommended: true,
      steps: [previewStep(['kit', 'bind', targetId])],
      writesTo: ['repo'],
      changes: ['.ia/bindings.json'],
    },
    update: {
      id: `update:${targetId}`,
      kind: 'update',
      targetId,
      title: `Update ${targetId}`,
      explain: 'Updates the locked kit version in this workspace.',
      recommended: true,
      steps: [previewStep(['kit', 'update', targetId])],
      writesTo: ['repo'],
      changes: ['.ia/distributions.lock.json', '.ia/distributions'],
    },
    remove: {
      id: `remove:${targetId}`,
      kind: 'remove',
      targetId,
      title: `Remove ${targetId}`,
      explain: 'Removes this kit unit from the workspace lock while preserving shared dependencies.',
      recommended: false,
      steps: [previewStep(['kit', 'remove', targetId])],
      writesTo: ['repo'],
      changes: ['.ia/distributions.lock.json', '.ia/distributions'],
    },
  };
}

function makeKitsView(
  overrides?: Partial<{
    readonly root: string | null;
    readonly home: string;
    readonly units: readonly KitUnitRow[];
    readonly catalog: readonly KitCatalogRow[];
    readonly unknownCollections: KitsView['unknownCollections'];
    readonly bindings: Partial<KitsView['bindings']>;
    readonly problems: readonly string[];
    readonly attentionCount: number;
  }>,
): KitsView {
  const root = overrides?.root === undefined ? '/srv/ws/alpha' : overrides.root;
  const hasRoot = root !== null;

  const pkgActions = makeSampleActions('@inventarch/public-kits');
  const colActions = makeSampleActions('acme/engineering-suite');
  const relActions = makeSampleActions('acme/release-ops');
  const hostedActions = makeSampleActions('cloud/hosted-review');
  const homeCatActions = makeSampleActions('local/design-helper');
  const cacheCatActions = makeSampleActions('cached/audit-kit');
  const regCatActions = makeSampleActions('partner/sec-collection');

  const defaultUnits: readonly KitUnitRow[] = hasRoot
    ? [
        {
          id: '@inventarch/public-kits',
          version: '1.2.0',
          kind: 'package',
          status: 'warn',
          summary: 'Public kits bundle (1 binding conflict)',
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
            {
              id: 'inventarch/ia-repo',
              version: '1.2.0',
              hosted: false,
              boundKeys: ['delivery.pr'],
              recommendedKeys: ['delivery.pr'],
              conflictKeys: [],
              warning: null,
            },
          ],
          sourceDetail: 'npm package @inventarch/public-kits@1.2.0',
          updateAvailable: '1.3.0',
          actions: [pkgActions.bindRecommended, pkgActions.update, pkgActions.remove],
        },
        {
          id: 'acme/engineering-suite',
          version: '2.0.1',
          kind: 'collection',
          status: 'ok',
          summary: 'Registry engineering collection',
          members: [
            {
              id: 'acme/code-style',
              version: '2.0.1',
              hosted: false,
              boundKeys: ['delivery.lint'],
              recommendedKeys: ['delivery.lint'],
              conflictKeys: [],
              warning: null,
            },
            {
              id: 'acme/docs-check',
              version: '2.0.1',
              hosted: false,
              boundKeys: ['knowledge.docs'],
              recommendedKeys: ['knowledge.docs'],
              conflictKeys: [],
              warning: null,
            },
          ],
          sourceDetail: 'directory registry /srv/registries/acme',
          updateAvailable: null,
          actions: [colActions.update, colActions.remove],
        },
        {
          id: 'acme/release-ops',
          version: '0.9.0',
          kind: 'release',
          status: 'info',
          summary: 'Direct release archive with update available',
          members: [
            {
              id: 'acme/release-ops',
              version: '0.9.0',
              hosted: false,
              boundKeys: [],
              recommendedKeys: ['delivery.release'],
              conflictKeys: [],
              warning: null,
            },
          ],
          sourceDetail: 'archive .ia/distributions/cache/acme-release-ops-0.9.0.ia.tgz',
          updateAvailable: '1.0.0',
          actions: [relActions.bindRecommended, relActions.update, relActions.remove],
        },
        {
          id: 'cloud/hosted-review',
          version: '3.1.0',
          kind: 'hosted',
          status: 'warn',
          summary: 'Hosted cloud kit entry',
          members: [
            {
              id: 'cloud/hosted-review',
              version: '3.1.0',
              hosted: true,
              boundKeys: [],
              recommendedKeys: [],
              conflictKeys: [],
              warning: 'hosted kit has no local archive for recommendations',
            },
          ],
          sourceDetail: 'hosted lock entry (remote service)',
          updateAvailable: null,
          actions: [hostedActions.remove],
        },
      ]
    : [];

  const defaultCatalog: readonly KitCatalogRow[] = [
    {
      id: '@inventarch/public-kits',
      title: 'InventArch Public Kits',
      version: '1.3.0',
      origin: 'public-kits',
      installed: hasRoot,
      installSpec: '--package @inventarch/public-kits',
      kind: 'package',
      summary: 'Bundled public method, KB, authoring, approval, and repo kits',
      recommendedKeys: ['work.plan', 'work.review'],
      actions: hasRoot ? [pkgActions.installAndBind, pkgActions.installOnly] : [],
    },
    {
      id: 'local/design-helper',
      title: 'Design Helper Kit',
      version: '0.4.2',
      origin: 'home',
      installed: false,
      installSpec: 'local/design-helper@0.4.2',
      kind: 'release',
      summary: 'Local design system conventions stored in IA home',
      recommendedKeys: ['work.design'],
      actions: hasRoot ? [homeCatActions.installAndBind, homeCatActions.installOnly] : [],
    },
    {
      id: 'cached/audit-kit',
      title: 'Cached Audit Kit',
      version: '1.1.0',
      origin: 'cache',
      installed: false,
      installSpec: 'cached/audit-kit@1.1.0',
      kind: 'release',
      summary: 'Verified local archive in workspace cache',
      recommendedKeys: ['knowledge.audit'],
      actions: hasRoot ? [cacheCatActions.installAndBind, cacheCatActions.installOnly] : [],
    },
    {
      id: 'partner/sec-collection',
      title: 'Security Baseline Collection',
      version: '2.3.0',
      origin: 'registry',
      installed: false,
      installSpec: 'partner/sec-collection@2.3.0',
      kind: 'collection',
      summary: 'Local directory registry security kit collection',
      recommendedKeys: ['delivery.security'],
      actions: hasRoot ? [regCatActions.installAndBind, regCatActions.installOnly] : [],
    },
  ];

  const defaultBindings: KitsView['bindings'] = {
    exists: hasRoot,
    path: hasRoot ? `${root}/.ia/bindings.json` : null,
    rows: hasRoot
      ? [
          {
            key: 'work.plan',
            entries: [{ kit: 'inventarch/ia-method', capability: 'plan-work', profile: 'planner' }],
            conflict: false,
            uninstalledKits: [],
          },
          {
            key: 'work.review',
            entries: [
              { kit: 'custom/reviewer', capability: 'review-pr' },
              { kit: 'inventarch/ia-method', capability: 'review-work' },
            ],
            conflict: true,
            uninstalledKits: ['custom/reviewer'],
          },
          {
            key: 'delivery.pr',
            entries: [{ kit: 'inventarch/ia-repo', capability: 'prepare-pr' }],
            conflict: false,
            uninstalledKits: [],
          },
        ]
      : [],
    conflictCount: hasRoot ? 1 : 0,
    error: null,
  };

  return {
    root,
    home: overrides?.home ?? '/srv/ia-home',
    units: overrides?.units ?? defaultUnits,
    catalog: overrides?.catalog ?? defaultCatalog,
    unknownCollections: overrides?.unknownCollections ?? [],
    bindings: { ...defaultBindings, ...overrides?.bindings },
    problems: overrides?.problems ?? [],
    attentionCount: overrides?.attentionCount ?? (hasRoot ? 2 : 0),
  };
}

function makeMinimalConsoleState(root: string | null = '/srv/ws/alpha'): ConsoleState {
  return {
    root,
    running: { packageRoot: '/srv/global/cli', version: '3.13.1' },
    repo:
      root === null
        ? null
        : { packageRoot: `${root}/node_modules/@inventarch/cli`, version: '3.13.1', entry: `${root}/e.js` },
    checks: [],
    areas: [],
    repoFailure: null,
    tracked: true,
    refreshNow: null,
    refreshNowWhy: null,
    facts: {
      home: '/srv/ia-home',
      latest: null,
      manifestDir: root,
      manager: 'pnpm',
      managerConflict: [],
      generation: true,
      marketplace: false,
    },
  };
}

describe('view-kits.ts: filteredKitRows across Installed and Catalog sections', () => {
  it('returns empty array for null view and unfiltered arrays when filter is omitted or blank', () => {
    expect(filteredKitRows(null, 'installed')).toEqual([]);
    expect(filteredKitRows(null, 'catalog', 'anything')).toEqual([]);

    const view = makeKitsView();
    expect(filteredKitRows(view, 'installed')).toHaveLength(4);
    expect(filteredKitRows(view, 'installed', '   ')).toHaveLength(4);
    expect(filteredKitRows(view, 'catalog')).toHaveLength(4);
    expect(filteredKitRows(view, 'catalog', '')).toHaveLength(4);
  });

  it('filters Installed rows case-insensitively across id, summary, kind, and members[].id', () => {
    const view = makeKitsView();

    // By unit id
    expect(filteredKitRows(view, 'installed', 'PUBLIC-KITS').map((r) => r.id)).toEqual(['@inventarch/public-kits']);
    // By summary
    expect(filteredKitRows(view, 'installed', 'archive with UPDATE').map((r) => r.id)).toEqual(['acme/release-ops']);
    // By kind
    expect(filteredKitRows(view, 'installed', 'HOSTED').map((r) => r.id)).toEqual(['cloud/hosted-review']);
    expect(filteredKitRows(view, 'installed', 'collection').map((r) => r.id)).toEqual(['acme/engineering-suite']);
    // By members[].id
    expect(filteredKitRows(view, 'installed', 'ia-repo').map((r) => r.id)).toEqual(['@inventarch/public-kits']);
    expect(filteredKitRows(view, 'installed', 'DOCS-CHECK').map((r) => r.id)).toEqual(['acme/engineering-suite']);
    // Non-matching filter
    expect(filteredKitRows(view, 'installed', 'nonexistent-kit-xyz')).toEqual([]);
  });

  it('filters Catalog rows case-insensitively across id, title, summary, kind, and origin', () => {
    const view = makeKitsView();

    // By id
    expect(filteredKitRows(view, 'catalog', 'audit-kit').map((r) => r.id)).toEqual(['cached/audit-kit']);
    // By title
    expect(filteredKitRows(view, 'catalog', 'Design Helper').map((r) => r.id)).toEqual(['local/design-helper']);
    // By summary
    expect(filteredKitRows(view, 'catalog', 'approval, and repo').map((r) => r.id)).toEqual([
      '@inventarch/public-kits',
    ]);
    // By kind
    expect(filteredKitRows(view, 'catalog', 'COLLECTION').map((r) => r.id)).toEqual(['partner/sec-collection']);
    // By origin
    expect(filteredKitRows(view, 'catalog', 'public-kits').map((r) => r.id)).toEqual(['@inventarch/public-kits']);
    expect(filteredKitRows(view, 'catalog', 'HOME').map((r) => r.id)).toEqual(['local/design-helper']);
    expect(filteredKitRows(view, 'catalog', 'CACHE').map((r) => r.id)).toEqual(['cached/audit-kit']);
    expect(filteredKitRows(view, 'catalog', 'REGISTRY').map((r) => r.id)).toEqual(['partner/sec-collection']);
    // Non-matching filter
    expect(filteredKitRows(view, 'catalog', 'does-not-exist')).toEqual([]);
  });
});

describe('view-kits.ts: Installed vs Catalog rendering, summary strip, and PaneMetrics parity', () => {
  it.each([
    { cols: 80, rows: 20, ascii: true, color: false, label: '80x20 --ascii stacked' },
    { cols: 100, rows: 24, ascii: false, color: false, label: '100x24 NO_COLOR side-by-side' },
    { cols: 140, rows: 32, ascii: false, color: true, label: '140x32 color wide side-by-side' },
  ])(
    'renders Installed and Catalog views with exact kitsPaneMetrics parity at $label',
    ({ cols, rows, ascii, color }) => {
      const view = makeKitsView();
      const geometry = shellGeometry(1, cols, rows)!;
      expect(geometry).not.toBeNull();

      // Installed section across every unit row
      for (let selected = 0; selected < view.units.length; selected += 1) {
        const opts: KitsViewOptions = {
          view,
          section: 'installed',
          selected,
          scroll: { list: 0, pane: 0 },
          focusedPane: selected % 2 === 0 ? 'list' : 'pane',
          ascii,
        };
        const grid = new Grid(cols, rows);
        const drawn = drawKitsView(grid, geometry, opts);
        const predicted = kitsPaneMetrics(geometry, opts);
        expect(drawn).toEqual(predicted);
        expect(drawn.viewportHeight).toBe(geometry.pane.height);
        expect(drawn.contentHeight).toBeGreaterThan(0);

        const plain = grid.lines().join('\n');
        expect(plain).toContain('[Installed (4)]  Catalog (4)');
        expect(plain).toContain('3 bindings');
        expect(plain).toContain('[1 conflict]');
        expect(plain).toContain('[ACTIVE]');

        if (color) {
          const rendered = Array.from({ length: rows }, (_, y) => grid.row(y, true, 'truecolor')).join('\n');
          expect(rendered).toContain('\x1b[');
        } else {
          const rendered = Array.from({ length: rows }, (_, y) => grid.row(y, false)).join('\n');
          expect(rendered).not.toContain('\x1b[');
        }

        if (ascii) {
          assertEveryCellPrintableAscii(grid);
        }
      }

      // Catalog section with active `/` filter
      const catalogOpts: KitsViewOptions = {
        view,
        section: 'catalog',
        filter: 'home',
        selected: 0,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii,
      };
      const catGrid = new Grid(cols, rows);
      const catDrawn = drawKitsView(catGrid, geometry, catalogOpts);
      expect(catDrawn).toEqual(kitsPaneMetrics(geometry, catalogOpts));
      const catPlain = catGrid.lines().join('\n');
      expect(catPlain).toContain('Installed (4)  [Catalog (4)]');
      expect(catPlain).toContain('filter: "home"');
      expect(catPlain).toContain('Design Helper');
      expect(catPlain).toContain('home');
      expect(catPlain).not.toContain('Cached Audit Kit');
      if (ascii) {
        assertEveryCellPrintableAscii(catGrid);
      }
    },
  );

  it('suppresses active focus chrome when overlayActive is true and clamps overflowing pane scroll via scrollBy', () => {
    const view = makeKitsView();
    const geometry = shellGeometry(1, 80, 20)!;
    const baseOpts: KitsViewOptions = {
      view,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'pane',
      ascii: false,
    };

    const metrics = kitsPaneMetrics(geometry, baseOpts);
    expect(metrics.contentHeight).toBeGreaterThan(metrics.viewportHeight);
    const maxOffset = metrics.contentHeight - metrics.viewportHeight;

    let offset = 0;
    for (let i = 0; i < 100; i += 1) {
      offset = scrollBy(offset, 1, metrics.contentHeight, metrics.viewportHeight);
    }
    expect(offset).toBe(maxOffset);
    expect(scrollBy(offset, -1, metrics.contentHeight, metrics.viewportHeight)).toBe(maxOffset - 1);

    const scrolledGrid = new Grid(80, 20);
    const scrolledDrawn = drawKitsView(scrolledGrid, geometry, {
      ...baseOpts,
      scroll: { list: 0, pane: offset },
    });
    expect(scrolledDrawn).toEqual(metrics);
    const scrollbarChars = Array.from(
      { length: geometry.pane.height },
      (_, i) => scrolledGrid.cellAt(79, geometry.pane.top + i)?.text ?? '',
    );
    expect(scrollbarChars.some((ch) => ch === '█' || ch === '┃')).toBe(true);

    // Overlay active suppresses [ACTIVE] on underlying panes
    const overlayGrid = new Grid(80, 20);
    drawKitsView(overlayGrid, geometry, { ...baseOpts, overlayActive: true });
    expect(overlayGrid.lines().join('\n')).not.toContain('[ACTIVE]');
  });
});

describe('view-kits.ts: all 4 unit kinds, hosted warning, conflicts, unknown collections, and empty/loading states', () => {
  it('renders package, collection, release, and hosted unit details including conflicts, hosted no-archive warning, unknownCollections, and problems', () => {
    const view = makeKitsView({
      unknownCollections: [{ id: 'legacy/interrupted-pack', members: ['legacy/kit-a', 'legacy/kit-b'] }],
      problems: ['Lockfile archive checksum mismatch for legacy/kit-a'],
      bindings: {
        error: null,
      },
    });
    const geometry = shellGeometry(1, 140, 60)!;

    // 1. Package unit (selected 0): members, bound keys, recommended keys, conflict notice with --replace, update hint, unknownCollections, problems, numbered actions
    const pkgGrid = new Grid(140, 60);
    const pkgOpts: KitsViewOptions = {
      view,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'pane',
      ascii: false,
    };
    expect(drawKitsView(pkgGrid, geometry, pkgOpts)).toEqual(kitsPaneMetrics(geometry, pkgOpts));
    const pkgText = pkgGrid.lines().join('\n');
    expect(pkgText).toContain('[package]');
    expect(pkgText).toContain('package (npm kit package)');
    expect(pkgText).toContain('npm package @inventarch/public-kits@1.2.0');
    expect(pkgText).toContain('1.2.0 → 1.3.0');
    expect(pkgText).toContain('MEMBERS (2)');
    expect(pkgText).toContain('inventarch/ia-method@1.2.0');
    expect(pkgText).toContain('Bound keys: work.plan');
    expect(pkgText).toContain('Recommended: work.plan, work.review');
    expect(pkgText).toContain('Conflicts: work.review');
    expect(pkgText).toContain('BINDING CONFLICTS (1)');
    expect(pkgText).toContain('custom/reviewer:review-pr');
    expect(pkgText).toContain('uninstalled: custom/reviewer');
    expect(pkgText).toContain('Existing bindings are preserved untouched.');
    expect(pkgText).toContain('--replace <key>');
    expect(pkgText).toContain('UNKNOWN COLLECTIONS (1)');
    expect(pkgText).toContain('legacy/interrupted-pack');
    expect(pkgText).toContain('legacy/kit-a, legacy/kit-b');
    expect(pkgText).toContain('PROBLEMS (1)');
    expect(pkgText).toContain('Lockfile archive checksum mismatch for legacy/kit-a');
    expect(pkgText).toContain('AVAILABLE ACTIONS');
    expect(pkgText).toContain('1. Bind recommendations (Recommended) [repo]');
    expect(pkgText).toContain('2. Update @inventarch/public-kits (Recommended) [repo]');
    expect(pkgText).toContain('3. Remove @inventarch/public-kits [repo]');

    // 2. Collection unit (selected 1)
    const colGrid = new Grid(140, 60);
    drawKitsView(colGrid, geometry, { ...pkgOpts, selected: 1 });
    const colText = colGrid.lines().join('\n');
    expect(colText).toContain('[collection]');
    expect(colText).toContain('collection (registry kit collection)');
    expect(colText).toContain('acme/code-style@2.0.1');
    expect(colText).toContain('acme/docs-check@2.0.1');

    // 3. Release unit (selected 2)
    const relGrid = new Grid(140, 60);
    drawKitsView(relGrid, geometry, { ...pkgOpts, selected: 2 });
    const relText = relGrid.lines().join('\n');
    expect(relText).toContain('[release]');
    expect(relText).toContain('release (direct distribution release)');
    expect(relText).toContain('0.9.0 → 1.0.0');

    // 4. Hosted unit (selected 3): explicit hosted kit no-archive warning & zero fabricated recommendations
    const hostedGrid = new Grid(140, 60);
    drawKitsView(hostedGrid, geometry, { ...pkgOpts, selected: 3 });
    const hostedText = hostedGrid.lines().join('\n');
    expect(hostedText).toContain('[hosted]');
    expect(hostedText).toContain('HOSTED KIT NOTICE');
    expect(hostedText).toContain('hosted kit has no local archive for recommendations');
    expect(hostedText).toContain('Recommendations are never fabricated');
    expect(hostedText).toContain('cloud/hosted-review@3.1.0 [hosted]');
  });

  it('renders loading spinner placeholder when loading && view === null without showing stale actions', () => {
    const geometry = shellGeometry(1, 100, 24)!;

    const uniOpts: KitsViewOptions = {
      view: null,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      loading: true,
      spinnerTick: 3,
      ascii: false,
    };
    const uniGrid = new Grid(100, 24);
    expect(drawKitsView(uniGrid, geometry, uniOpts)).toEqual(kitsPaneMetrics(geometry, uniOpts));
    const uniText = uniGrid.lines().join('\n');
    expect(uniText).toContain(SPINNER_FRAMES.unicode[3]!);
    expect(uniText).toContain('Inspecting kits…');
    expect(uniText).toContain('Actions unlock when inspection finishes.');
    expect(uniText).toContain('Kit actions are unavailable until live inspection');
    expect(uniText).not.toContain('Install & Bind');

    const ascOpts: KitsViewOptions = { ...uniOpts, ascii: true, spinnerTick: 2, focusedPane: 'pane' };
    const ascGrid = new Grid(100, 24);
    expect(drawKitsView(ascGrid, geometry, ascOpts)).toEqual(kitsPaneMetrics(geometry, ascOpts));
    assertEveryCellPrintableAscii(ascGrid);
    const ascText = ascGrid.lines().join('\n');
    expect(ascText).toContain(`${SPINNER_FRAMES.ascii[2]!} Inspecting kits...`);
    expect(ascText).toContain('KIT DETAILS [ACTIVE]');
  });

  it('renders unavailable state when view === null and not loading, plus empty workspace state letting user inspect catalog', () => {
    const geometry = shellGeometry(1, 100, 28)!;

    // 1. view === null, loading === false
    const nullOpts: KitsViewOptions = {
      view: null,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      loading: false,
      ascii: false,
    };
    const nullGrid = new Grid(100, 28);
    expect(drawKitsView(nullGrid, geometry, nullOpts)).toEqual(kitsPaneMetrics(geometry, nullOpts));
    expect(nullGrid.lines().join('\n')).toContain('Kit status unavailable.');

    // 2. Empty workspace (view.root === null) on Installed section explains Workspaces (6) / running ia inside a workspace
    const noWsView = makeKitsView({ root: null });
    const installedNoWsOpts: KitsViewOptions = {
      view: noWsView,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    };
    const installedNoWsGrid = new Grid(100, 28);
    expect(drawKitsView(installedNoWsGrid, geometry, installedNoWsOpts)).toEqual(
      kitsPaneMetrics(geometry, installedNoWsOpts),
    );
    const installedNoWsText = installedNoWsGrid.lines().join('\n');
    expect(installedNoWsText).toContain('[Installed (0)]  Catalog (4)');
    expect(installedNoWsText).toContain('NO WORKSPACE OPEN');
    expect(installedNoWsText).toContain('Workspaces (6)');
    expect(installedNoWsText).toContain('run ia inside a workspace');

    // 3. Same no-workspace view on Catalog section still lets user inspect local catalog entries
    const catalogNoWsOpts: KitsViewOptions = {
      view: noWsView,
      section: 'catalog',
      selected: 1,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'pane',
      ascii: false,
    };
    const catalogNoWsGrid = new Grid(100, 28);
    expect(drawKitsView(catalogNoWsGrid, geometry, catalogNoWsOpts)).toEqual(
      kitsPaneMetrics(geometry, catalogNoWsOpts),
    );
    const catalogNoWsText = catalogNoWsGrid.lines().join('\n');
    expect(catalogNoWsText).toContain('Installed (0)  [Catalog (4)]');
    expect(catalogNoWsText).toContain('Design Helper Kit');
    expect(catalogNoWsText).toContain('home (<IA home>/kits)');
    expect(catalogNoWsText).toContain('local/design-helper@0.4.2');
    expect(catalogNoWsText).toContain('NO WORKSPACE OPEN');
    expect(catalogNoWsText).toContain('Workspaces (6)');

    // 4. Empty installed list inside a workspace + bindings error badge
    const emptyWsView = makeKitsView({
      units: [],
      bindings: { exists: true, rows: [], conflictCount: 0, error: 'Malformed .ia/bindings.json' },
    });
    const emptyWsOpts: KitsViewOptions = {
      view: emptyWsView,
      section: 'installed',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    };
    const emptyWsGrid = new Grid(100, 28);
    expect(drawKitsView(emptyWsGrid, geometry, emptyWsOpts)).toEqual(kitsPaneMetrics(geometry, emptyWsOpts));
    const emptyWsText = emptyWsGrid.lines().join('\n');
    expect(emptyWsText).toContain('[bindings error]');
    expect(emptyWsText).toContain('NO KITS INSTALLED');
    expect(emptyWsText).toContain('Malformed .ia/bindings.json');

    // 5. Non-matching `/` filter empty state
    const noMatchOpts: KitsViewOptions = {
      view: makeKitsView(),
      section: 'installed',
      filter: 'zzz-no-match',
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: true,
    };
    const noMatchGrid = new Grid(100, 28);
    expect(drawKitsView(noMatchGrid, geometry, noMatchOpts)).toEqual(kitsPaneMetrics(geometry, noMatchOpts));
    assertEveryCellPrintableAscii(noMatchGrid);
    const noMatchText = noMatchGrid.lines().join('\n');
    expect(noMatchText).toContain('NO MATCHES');
    expect(noMatchText).toContain('zzz-no-match');
  });
});

describe('view-kits.ts: kitActionToOffer safety and runOfferInline compatibility', () => {
  it('converts two-phase and single-step KitActions cleanly and restricts batchable to pure repo writes', () => {
    const actions = makeSampleActions('acme/design-kit');

    const twoPhaseOffer = kitActionToOffer(actions.installAndBind);
    expect(twoPhaseOffer.id).toBe('kit-action:install-and-bind:acme/design-kit');
    expect(twoPhaseOffer.answers).toEqual(['kits']);
    expect(twoPhaseOffer.area).toBe('kits');
    expect(twoPhaseOffer.group).toBe('setup');
    expect(twoPhaseOffer.writesTo).toEqual(['repo']);
    expect(twoPhaseOffer.batchable).toBe(true);
    expect(twoPhaseOffer.steps).toHaveLength(2);
    expect(twoPhaseOffer.steps[0]!.argv).toEqual(['kit', 'install', 'acme/design-kit']);
    expect(twoPhaseOffer.steps[1]!.argv).toEqual(['kit', 'bind', 'acme/design-kit']);

    const updateOffer = kitActionToOffer(actions.update);
    expect(updateOffer.group).toBe('attention');
    expect(updateOffer.batchable).toBe(true);

    const removeOffer = kitActionToOffer(actions.remove);
    expect(removeOffer.group).toBe('more');
    expect(removeOffer.batchable).toBe(true);

    // Non-repo, mixed, read-only, or empty-step actions are NEVER batchable
    const userAction: KitAction = {
      ...actions.installOnly,
      id: 'user-check',
      kind: 'check-folder',
      writesTo: ['user'],
      steps: [previewStep(['kit', 'check'], 'user')],
    };
    expect(kitActionToOffer(userAction).batchable).toBe(false);

    const mixedAction: KitAction = {
      ...actions.installAndBind,
      id: 'mixed-write',
      writesTo: ['repo', 'user'],
    };
    expect(kitActionToOffer(mixedAction).batchable).toBe(false);

    const noneAction: KitAction = {
      ...actions.installOnly,
      id: 'read-only',
      writesTo: ['none'],
      steps: [{ program: 'ia', argv: ['kit', 'list'], flow: 'immediate', writesTo: 'none' }],
    };
    expect(kitActionToOffer(noneAction).batchable).toBe(false);

    const emptyStepsAction: KitAction = {
      ...actions.installOnly,
      id: 'no-steps',
      steps: [],
    };
    expect(kitActionToOffer(emptyStepsAction).batchable).toBe(false);
  });

  it('executes a converted two-phase Install & Bind offer through Decision 2 runOfferInline cleanly', async () => {
    const actions = makeSampleActions('acme/design-kit');
    const offer = kitActionToOffer(actions.installAndBind);
    const state = makeMinimalConsoleState('/srv/ws/alpha');
    const calls: (readonly string[])[] = [];

    const spawner: StreamingSpawner = async (_file, args, options) => {
      calls.push(args.slice(1));
      options.onLine?.('Preview OK', 'stdout');
      return { exitCode: 0, aborted: false };
    };

    // Declining on bare Enter stops after preview without applying either phase
    const declined = await runOfferInline(offer, state, {
      spawn: spawner,
      requestConsent: async () => '',
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/alpha',
    });
    expect(declined.phase).toBe('declined');
    expect(calls).toEqual([previewArgv(offer.steps[0]!)]);

    calls.length = 0;
    const result = await runOfferInline(offer, state, {
      spawn: spawner,
      requestConsent: async (req) => {
        expect(req.hasPreview).toBe(true);
        expect(req.writesTo).toBe('repo');
        return 'y';
      },
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/alpha',
    });

    expect(result.phase).toBe('done');
    expect(calls).toEqual([
      previewArgv(offer.steps[0]!),
      confirmedArgv(offer.steps[0]!),
      previewArgv(offer.steps[1]!),
      confirmedArgv(offer.steps[1]!),
    ]);
  });
});

describe('view-kits.ts: KitActionModal layout, conflicts banner, pasteSuppressed, and metrics parity', () => {
  it('renders opaque modal with conflicts banner, two-phase command preview, [repo] badge, and matching kitActionModalMetrics', () => {
    const actions = makeSampleActions('@inventarch/public-kits');
    const modalActions: readonly KitAction[] = [
      actions.installAndBind,
      actions.installOnly,
      actions.bindRecommended,
      actions.update,
      actions.remove,
    ];

    const opts: KitActionModalOptions = {
      targetTitle: '@inventarch/public-kits',
      targetSummary: 'Package 1.2.0 · 2 member kits',
      conflicts: ['work.review', 'delivery.pr'],
      actions: modalActions,
      selected: 0,
      scroll: 0,
      ascii: false,
      color: true,
    };

    const grid = new Grid(80, 20);
    for (let y = 0; y < 20; y += 1) {
      grid.put(0, y, 'UNDERLYING_BG_TEXT_'.repeat(5));
    }

    const drawn = drawKitActionModal(grid, opts);
    const predicted = kitActionModalMetrics(80, 20, opts);
    expect(drawn).toEqual(predicted);
    expect(drawn.rect.x).toBeGreaterThanOrEqual(0);
    expect(drawn.rect.y).toBeGreaterThanOrEqual(0);
    expect(drawn.rect.x + drawn.rect.width).toBeLessThanOrEqual(80);
    expect(drawn.rect.y + drawn.rect.height).toBeLessThanOrEqual(20);

    // Verify opaque interior clearing
    for (let y = drawn.rect.y + 1; y < drawn.rect.y + drawn.rect.height - 1; y += 1) {
      const interior = grid.lines()[y]!.slice(drawn.rect.x + 1, drawn.rect.x + drawn.rect.width - 1);
      expect(interior).not.toContain('UNDERLYING');
    }

    const plain = grid.lines().join('\n');
    expect(plain).toContain('@inventarch/public-kits — Choose Action');
    expect(plain).toContain('5 actions');
    expect(plain).toContain('Package 1.2.0 · 2 member kits');
    expect(plain).toContain('[2 conflicts]');
    expect(plain).toContain('work.review, delivery.pr');
    expect(plain).toContain('--replace <key>');
    expect(plain).toContain('Install & Bind (two-phase)');
    expect(plain).toContain('(Recommended)');
    expect(plain).toContain('[repo]');
    expect(plain).toContain('Writes: [repo]');
    expect(plain).toContain(`1. ${displayFix(actions.installAndBind.steps[0]!)}`);
    expect(plain).toContain(`2. ${displayFix(actions.installAndBind.steps[1]!)}`);
    // Preview-first footer — never suggests bare Enter writes directly
    expect(plain).toContain('↑↓ choose · enter preview · esc back');
    expect(plain).not.toMatch(/enter (?:to )?(?:apply|write|confirm|run)\b/i);
  });

  it('renders pasteSuppressed footer, overflow scrollbar, empty actions state, and strict ASCII in KitActionModal', () => {
    const base = makeSampleActions('acme/kit');
    const manyActions: KitAction[] = Array.from({ length: 10 }, (_, idx) => ({
      ...base.bindRecommended,
      id: `action-${idx}`,
      title: `Action item ${idx + 1}`,
      recommended: idx === 0,
    }));

    // 1. Overflowing actions with scrollbar & pasteSuppressed in --ascii
    const scrollOpts: KitActionModalOptions = {
      targetTitle: 'acme/kit — suite',
      targetSummary: 'Summary · 10 options',
      conflicts: ['work.plan'],
      actions: manyActions,
      selected: 9,
      scroll: 0,
      ascii: true,
      color: false,
      pasteSuppressed: true,
    };
    const scrollGrid = new Grid(80, 20);
    const scrollDrawn = drawKitActionModal(scrollGrid, scrollOpts);
    expect(scrollDrawn).toEqual(kitActionModalMetrics(80, 20, scrollOpts));
    expect(scrollDrawn.maxOffset).toBeGreaterThan(0);
    expect(scrollDrawn.clampedOffset).toBe(scrollDrawn.maxOffset);
    assertEveryCellPrintableAscii(scrollGrid);
    const scrollPlain = scrollGrid.lines().join('\n');
    expect(scrollPlain).toContain('Action item 10');
    expect(scrollPlain).toContain(pasteSuppressedText(true));
    expect(scrollPlain).toContain('#'); // ASCII scrollbar thumb

    // 2. Normal ASCII footer (not paste suppressed)
    const normalAsciiOpts: KitActionModalOptions = {
      targetTitle: 'acme/kit',
      actions: [base.installOnly],
      selected: 0,
      ascii: true,
      color: false,
      pasteSuppressed: false,
    };
    const normalAsciiGrid = new Grid(80, 20);
    expect(drawKitActionModal(normalAsciiGrid, normalAsciiOpts)).toEqual(
      kitActionModalMetrics(80, 20, normalAsciiOpts),
    );
    assertEveryCellPrintableAscii(normalAsciiGrid);
    expect(normalAsciiGrid.lines().join('\n')).toContain('j/k choose | enter preview | esc back');
    expect(normalAsciiGrid.lines().join('\n')).toContain(`Command: ${displayFix(base.installOnly.steps[0]!)}`);

    // 3. Empty actions modal
    const emptyOpts: KitActionModalOptions = {
      targetTitle: 'cloud/hosted-review',
      actions: [],
      selected: 0,
      ascii: false,
      color: false,
    };
    const emptyGrid = new Grid(80, 20);
    const emptyDrawn = drawKitActionModal(emptyGrid, emptyOpts);
    expect(emptyDrawn).toEqual(kitActionModalMetrics(80, 20, emptyOpts));
    expect(emptyDrawn.contentHeight).toBe(0);
    expect(emptyGrid.lines().join('\n')).toContain('0 actions');
    expect(emptyGrid.lines().join('\n')).toContain('esc back');
  });
});

describe('view-kits.ts: hostile control-character sanitization and strict printable ASCII', () => {
  it('sanitizes C0/C1 control escapes and non-ASCII Unicode across every cell in drawKitsView and drawKitActionModal', () => {
    const evil = '\x1b[31mRED\x1b[0m\x07\x9b2J\tline\nbreak\rcr';
    const unicodeNoise = 'café 🚀 — → … • ✔ ✖ ▲';
    const hostileAction: KitAction = {
      id: 'hostile',
      kind: 'install-and-bind',
      targetId: `acme/${evil}`,
      title: `Install ${evil} ${unicodeNoise}`,
      explain: `Explain ${evil} ${unicodeNoise}`,
      recommended: true,
      steps: [previewStep(['kit', 'install', `acme/${evil}`]), previewStep(['kit', 'bind', `acme/${evil}`])],
      writesTo: ['repo'],
      changes: [`.ia/${evil}/bindings.json`],
    };

    const hostileView = makeKitsView({
      home: `/home/${evil}/ia`,
      units: [
        {
          id: `acme/unit-${evil}-${unicodeNoise}`,
          version: `1.0.0${evil}`,
          kind: 'hosted',
          status: 'warn',
          summary: `Summary ${evil} ${unicodeNoise}`,
          members: [
            {
              id: `acme/member-${evil}`,
              version: '1.0.0',
              hosted: true,
              boundKeys: [`work.${evil}`],
              recommendedKeys: [`delivery.${evil}`],
              conflictKeys: [`knowledge.${evil}`],
              warning: `hosted kit has no local archive for recommendations ${evil} ${unicodeNoise}`,
            },
          ],
          sourceDetail: `source ${evil} ${unicodeNoise}`,
          updateAvailable: `2.0.0${evil}`,
          actions: [hostileAction],
        },
      ],
      catalog: [
        {
          id: `cat/${evil}`,
          title: `Catalog ${evil} ${unicodeNoise}`,
          version: `1.0.0${evil}`,
          origin: 'home',
          installed: false,
          installSpec: `cat/${evil}`,
          kind: 'release',
          summary: `CatSummary ${evil} ${unicodeNoise}`,
          recommendedKeys: [`work.${evil}`],
          actions: [hostileAction],
        },
      ],
      unknownCollections: [{ id: `unk/${evil}`, members: [`m/${evil}`] }],
      problems: [`Problem ${evil} ${unicodeNoise}`],
      bindings: {
        exists: true,
        path: `/ws/${evil}/.ia/bindings.json`,
        rows: [
          {
            key: `knowledge.${evil}`,
            entries: [{ kit: `other/${evil}`, capability: `cap-${evil}`, profile: `prof-${evil}` }],
            conflict: true,
            uninstalledKits: [`other/${evil}`],
          },
        ],
        conflictCount: 1,
        error: `Bindings error ${evil} ${unicodeNoise}`,
      },
    });

    const geometry = shellGeometry(1, 100, 32)!;

    // 1. Unicode NO_COLOR mode: zero C0/C1 control characters, replacement U+FFFD present
    for (const section of ['installed', 'catalog'] as const) {
      const uniGrid = new Grid(100, 32);
      drawKitsView(uniGrid, geometry, {
        view: hostileView,
        section,
        filter: evil,
        selected: 0,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'pane',
        ascii: false,
      });
      for (let y = 0; y < uniGrid.rows; y += 1) {
        expect(uniGrid.row(y, false)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      }
      expect(uniGrid.lines().join('\n')).toContain('\uFFFD');
    }

    // 2. --ascii mode: EVERY SINGLE CELL across Installed view, Catalog view, and KitActionModal is strictly [\x20-\x7e]!
    for (const section of ['installed', 'catalog'] as const) {
      const ascGrid = new Grid(100, 32);
      drawKitsView(ascGrid, geometry, {
        view: hostileView,
        section,
        filter: `${unicodeNoise}`,
        selected: 0,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'pane',
        ascii: true,
      });
      assertEveryCellPrintableAscii(ascGrid);

      // Without filter so the hostile row itself renders in list + inspector
      const ascFullGrid = new Grid(100, 32);
      drawKitsView(ascFullGrid, geometry, {
        view: hostileView,
        section,
        selected: 0,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii: true,
      });
      assertEveryCellPrintableAscii(ascFullGrid);
      expect(ascFullGrid.lines().join('\n')).toContain('?');
    }

    const ascModal = new Grid(80, 20);
    drawKitActionModal(ascModal, {
      targetTitle: `Target ${evil} ${unicodeNoise}`,
      targetSummary: `Summary ${evil} ${unicodeNoise}`,
      conflicts: [`key.${evil}.${unicodeNoise}`],
      actions: [hostileAction],
      selected: 0,
      ascii: true,
      color: false,
      pasteSuppressed: true,
    });
    assertEveryCellPrintableAscii(ascModal);
    expect(ascModal.lines().join('\n')).toContain('?');
  });

  it('integrates cleanly with live collectKitsView output across Installed and Catalog sections in Unicode and --ascii', () => {
    const live = collectKitsView({
      root: null,
      env: {},
      home: '/nonexistent-ia-home',
    });
    const geometry = shellGeometry(1, 100, 24)!;

    for (const section of ['installed', 'catalog'] as const) {
      const uniOpts: KitsViewOptions = {
        view: live,
        section,
        selected: 0,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii: false,
      };
      const uniGrid = new Grid(100, 24);
      expect(drawKitsView(uniGrid, geometry, uniOpts)).toEqual(kitsPaneMetrics(geometry, uniOpts));

      const ascOpts: KitsViewOptions = { ...uniOpts, ascii: true };
      const ascGrid = new Grid(100, 24);
      expect(drawKitsView(ascGrid, geometry, ascOpts)).toEqual(kitsPaneMetrics(geometry, ascOpts));
      assertEveryCellPrintableAscii(ascGrid);
    }

    const firstCatalog = live.catalog[0];
    expect(firstCatalog).toBeDefined();
    if (firstCatalog !== undefined) {
      const modalOpts: KitActionModalOptions = {
        targetTitle: firstCatalog.title,
        targetSummary: firstCatalog.summary,
        actions: firstCatalog.actions,
        selected: 0,
        ascii: true,
        color: false,
      };
      const modalGrid = new Grid(80, 20);
      expect(drawKitActionModal(modalGrid, modalOpts)).toEqual(kitActionModalMetrics(80, 20, modalOpts));
      assertEveryCellPrintableAscii(modalGrid);
    }
  });
});
