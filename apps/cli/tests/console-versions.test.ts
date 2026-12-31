/**
 * Comprehensive unit tests for Stage B / M4 `Versions` console tab (`console/view-versions.ts`):
 * - Rendering all 5 layers (`global-cli`, `workspace-cli`, `language-base`, `mcp-door`, `plugins-node`) at `80×20`,
 *   `100×24`, and `140×32` in color, `NO_COLOR`, and `--ascii` (strictly printable ASCII only in `--ascii`).
 * - Detailed inspection of every layer, including all handoff trust states (`trusted-in-home`, `trust-expired` with
 *   renewal note, `blocked-committed` with security explanation, `env-allowed`, `disabled-by-env`, `untrusted`) and
 *   explicitly distinguishing declared range (`package.json`) vs installed version (`node_modules`).
 * - Centered `VersionActionModal` displaying explicit `[repo]` / `[user]` / `[machine]` write scopes, `(Recommended)`
 *   highlights, numbered multi-step command previews, fitting `80×20`, opaque background clearing, and NEVER
 *   suggesting bare-Enter writes directly.
 * - `versionActionToOffer` keeping user/machine/mixed actions non-batchable (`batchable: false`), preserving
 *   `requires: 'repo-copy'`, and integrating cleanly with Decision 2 `runOfferInline`.
 * - `versionsPaneMetrics` scroll clamping (non-overflowing stays `0`, overflowing clamps to `maxOffset`) and
 *   control-character sanitization across both Unicode and `--ascii` modes.
 */
import { describe, expect, it } from 'vitest';
import type { Fix } from '../src/fix.js';
import { displayFix, externalFix, iaFix } from '../src/fix.js';
import type { VersionAction, VersionsView } from '../src/versions.js';
import { collectVersionsView } from '../src/versions.js';
import { scrollBy } from '../src/console/focus.js';
import { Grid } from '../src/console/grid.js';
import type { StreamingSpawner } from '../src/console/inline-run.js';
import { runOfferInline } from '../src/console/inline-run.js';
import { shellGeometry } from '../src/console/layout-shell.js';
import type { Step } from '../src/console/offers.js';
import type { ConsoleState } from '../src/console/state.js';
import { SPINNER_FRAMES } from '../src/console/theme.js';
import {
  actionsForLayer,
  drawVersionActionModal,
  drawVersionsView,
  VERSION_LAYERS,
  versionActionModalMetrics,
  versionActionToOffer,
  versionDetailLines,
  versionLayerRows,
  versionsAttentionCount,
  versionsPaneMetrics,
  versionsSummaryLines,
} from '../src/console/view-versions.js';
import { stringWidth } from '../src/console/width.js';

function mustFix(argv: readonly string[], writesTo: Fix['writesTo']): Fix {
  const { fix } = iaFix(argv, writesTo);
  if (fix === null) throw new Error(`Expected derived fix for: ia ${argv.join(' ')}`);
  return fix;
}

function makeVersionsView(
  overrides?: Partial<{
    readonly root: string | null;
    readonly globalCli: Partial<VersionsView['layers']['globalCli']>;
    readonly workspaceCli: Partial<VersionsView['layers']['workspaceCli']>;
    readonly languageBase: Partial<VersionsView['layers']['languageBase']>;
    readonly mcpDoor: Partial<VersionsView['layers']['mcpDoor']>;
    readonly pluginsNode: Partial<VersionsView['layers']['pluginsNode']>;
    readonly actions: readonly VersionAction[];
  }>,
): VersionsView {
  const root = overrides?.root === undefined ? '/srv/ws/notes' : overrides.root;
  const hasRoot = root !== null;

  const pinStep: Step = externalFix(['pnpm', 'add', '-D', '@inventarch/cli@3.14.0'], 'repo').fix;
  const restoreStep: Step = { ...mustFix(['restore', '--apply'], 'repo'), requires: 'repo-copy' };
  const validateStep: Step = { ...mustFix(['validate'], 'none'), requires: 'repo-copy' };

  const defaultActions: VersionAction[] = [
    {
      id: 'global-cli-update',
      layer: 'global-cli',
      kind: 'global-cli-update',
      title: 'Update global CLI to 3.14.0',
      explain: 'Updates the global npm installation of @inventarch/cli on this machine.',
      recommended: true,
      steps: [externalFix(['npm', 'install', '--global', '@inventarch/cli@3.14.0'], 'machine').fix],
      writesTo: ['machine'],
      changes: ['global npm prefix'],
    },
    {
      id: 'check-updates',
      layer: 'global-cli',
      kind: 'check-updates',
      title: 'Check for updates now',
      explain: 'Refreshes cached release metadata in your IA home.',
      recommended: false,
      steps: [{ program: 'external', argv: ['node', 'refresh-updates.js'], flow: 'immediate', writesTo: 'user' }],
      writesTo: ['user'],
      changes: ['your IA home (update cache)'],
    },
    ...(hasRoot
      ? [
          {
            id: 'workspace-cli-upgrade',
            layer: 'workspace-cli' as const,
            kind: 'workspace-cli-upgrade' as const,
            title: 'Upgrade workspace CLI to 3.14.0',
            explain: 'Pins @inventarch/cli@3.14.0 in package.json, restores the active generation, and validates.',
            recommended: true,
            steps: [pinStep, restoreStep, validateStep],
            writesTo: ['repo' as const],
            changes: ['package.json', 'pnpm-lock.yaml', '.ia/distributions'],
          },
          {
            id: 'workspace-cli-trust',
            layer: 'workspace-cli' as const,
            kind: 'workspace-cli-trust' as const,
            title: 'Trust workspace CLI (3.13.1)',
            explain: 'Authorizes this workspace copy in <IA home>/config.json for automatic handoff.',
            recommended: false,
            steps: [
              {
                program: 'ia' as const,
                argv: ['versions', 'trust', '--apply'],
                flow: 'preview-apply' as const,
                writesTo: 'user' as const,
              },
            ],
            writesTo: ['user' as const],
            changes: ['<IA home>/config.json'],
          },
          {
            id: 'workspace-cli-revoke-trust',
            layer: 'workspace-cli' as const,
            kind: 'workspace-cli-revoke-trust' as const,
            title: 'Revoke workspace CLI trust',
            explain: 'Removes the persisted handoff authorization for this workspace from <IA home>/config.json.',
            recommended: false,
            steps: [
              {
                program: 'ia' as const,
                argv: ['versions', 'trust', '--remove', '--apply'],
                flow: 'preview-apply' as const,
                writesTo: 'user' as const,
              },
            ],
            writesTo: ['user' as const],
            changes: ['<IA home>/config.json'],
          },
          {
            id: 'language-base-upgrade',
            layer: 'language-base' as const,
            kind: 'language-base-upgrade' as const,
            title: 'Upgrade inventarch/language to 3.2.0',
            explain: 'Updates the locked inventarch/language base distribution in this workspace.',
            recommended: true,
            steps: [mustFix(['update', 'inventarch/language'], 'repo')],
            writesTo: ['repo' as const],
            changes: ['.ia/distributions.lock.json', '.ia/distributions'],
          },
          {
            id: 'mcp-door-sync:gemini',
            layer: 'mcp-door' as const,
            kind: 'mcp-door-sync' as const,
            title: 'Sync Gemini CLI MCP door pin',
            explain: 'Updates .gemini/settings.json to pin @inventarch/mcp-door@3.13.1.',
            recommended: true,
            steps: [mustFix(['host', 'gemini', '--commit'], 'repo')],
            writesTo: ['repo' as const],
            changes: ['.gemini/settings.json', 'GEMINI.md'],
          },
        ]
      : []),
    {
      id: 'user-plugin-refresh',
      layer: 'plugins-node',
      kind: 'user-plugin-refresh',
      title: 'Refresh Claude user plugin',
      explain: 'Updates the materialized Claude Code user plugin in ~/.claude and IA home.',
      recommended: true,
      steps: [mustFix(['host', 'claude', '--user', '--apply'], 'user')],
      writesTo: ['user'],
      changes: ['~/.claude plugin and IA home'],
    },
  ];

  return {
    root,
    home: '/srv/ia-home',
    cliVersion: '3.13.1',
    layers: {
      globalCli: {
        status: 'warn',
        version: '3.13.1',
        channel: 'npm',
        channelDetail: 'npm package @inventarch/cli 3.13.1',
        latest: '3.14.0',
        behind: true,
        updateCommand: 'npm install --global @inventarch/cli@3.14.0',
        summary: '3.13.1 (latest 3.14.0)',
        ...overrides?.globalCli,
      },
      workspaceCli: {
        status: hasRoot ? 'warn' : 'info',
        manifestPath: hasRoot ? '/srv/ws/notes/package.json' : null,
        declaredRange: hasRoot ? '^3.12.0' : null,
        installedVersion: hasRoot ? '3.13.1' : null,
        installedPackageRoot: hasRoot ? '/srv/ws/notes/node_modules/@inventarch/cli' : null,
        manager: hasRoot ? 'pnpm' : null,
        managerConflict: [],
        trustState: hasRoot ? 'trust-expired' : 'no-workspace',
        trustDetail: hasRoot ? 'Trusted 3.12.0 previously; installed version is now 3.13.1.' : 'No workspace open.',
        trustedVersion: hasRoot ? '3.12.0' : null,
        latest: '3.14.0',
        generation: hasRoot,
        summary: hasRoot ? '3.13.1 (trust expired)' : 'no workspace',
        ...overrides?.workspaceCli,
      },
      languageBase: {
        status: hasRoot ? 'warn' : 'info',
        lockedVersion: hasRoot ? '3.1.0' : null,
        declaredRange: hasRoot ? '^3.1.0' : null,
        floorMinimum: hasRoot ? '3.1.0' : null,
        floorStatus: hasRoot ? 'ok' : 'unavailable',
        newestCarried: '3.2.0',
        carriedCount: 3,
        canUpgrade: hasRoot,
        summary: hasRoot ? '3.1.0 (3.2.0 carried)' : 'no workspace',
        ...overrides?.languageBase,
      },
      mcpDoor: {
        status: hasRoot ? 'warn' : 'info',
        expectedVersion: '3.13.1',
        pins: hasRoot
          ? [
              {
                hostId: 'claude',
                hostLabel: 'Claude Code',
                file: '.mcp.json',
                pinnedVersion: '3.13.1',
                state: 'current',
              },
              {
                hostId: 'gemini',
                hostLabel: 'Gemini CLI',
                file: '.gemini/settings.json',
                pinnedVersion: '3.12.0',
                state: 'drifted',
              },
              {
                hostId: 'codex',
                hostLabel: 'Codex',
                file: '.codex/config.toml',
                pinnedVersion: null,
                state: 'absent',
              },
            ]
          : [],
        driftedCount: hasRoot ? 1 : 0,
        summary: hasRoot ? '1 drifted (expected 3.13.1)' : 'no workspace',
        ...overrides?.mcpDoor,
      },
      pluginsNode: {
        status: 'warn',
        claudePluginState: 'outdated',
        claudePluginDetail: 'Materialized by ia 3.12.0; running 3.13.1.',
        nodeVersion: '22.22.0',
        platform: 'linux',
        arch: 'x64',
        targetSupported: true,
        summary: 'plugin outdated · Node 22.22.0',
        ...overrides?.pluginsNode,
      },
    },
    actions: overrides?.actions ?? defaultActions,
  };
}

function makeMinimalConsoleState(root: string | null = '/srv/ws/notes'): ConsoleState {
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
      latest: '3.14.0',
      manifestDir: root,
      manager: 'pnpm',
      managerConflict: [],
      generation: true,
      marketplace: false,
    },
  };
}

describe('view-versions.ts: constants, selectors, and attention counting', () => {
  it('VERSION_LAYERS lists all 5 layers in exact canonical order', () => {
    expect(VERSION_LAYERS.map((layer) => layer.id)).toEqual([
      'global-cli',
      'workspace-cli',
      'language-base',
      'mcp-door',
      'plugins-node',
    ]);
    expect(VERSION_LAYERS.map((layer) => layer.title)).toEqual([
      'Global CLI',
      'Workspace CLI',
      'Language Base',
      'MCP Door Pins',
      'Plugins & Node',
    ]);
  });

  it('versionsAttentionCount counts only fail and warn layers', () => {
    expect(versionsAttentionCount(null)).toBe(0);

    const warnAll = makeVersionsView();
    expect(versionsAttentionCount(warnAll)).toBe(5);

    const mixed = makeVersionsView({
      globalCli: { status: 'ok', behind: false },
      workspaceCli: { status: 'fail' },
      languageBase: { status: 'info' },
      mcpDoor: { status: 'unknown' },
      pluginsNode: { status: 'warn' },
    });
    expect(versionsAttentionCount(mixed)).toBe(2);

    const aligned = makeVersionsView({
      globalCli: { status: 'ok', behind: false },
      workspaceCli: { status: 'ok' },
      languageBase: { status: 'ok' },
      mcpDoor: { status: 'ok', driftedCount: 0 },
      pluginsNode: { status: 'ok', claudePluginState: 'current' },
    });
    expect(versionsAttentionCount(aligned)).toBe(0);
    expect(versionsSummaryLines(aligned, false, false)[0]).toContain('All layers aligned');
  });

  it('actionsForLayer and versionLayerRows handle null and populated views cleanly', () => {
    expect(actionsForLayer(null, 'global-cli')).toEqual([]);
    expect(versionLayerRows(null)).toEqual([]);

    const view = makeVersionsView();
    const rows = versionLayerRows(view);
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.id)).toEqual(VERSION_LAYERS.map((layer) => layer.id));
    expect(rows[0]!.actionCount).toBe(2);
    expect(rows[1]!.actionCount).toBe(3);
    expect(rows[2]!.actionCount).toBe(1);
    expect(rows[3]!.actionCount).toBe(1);
    expect(rows[4]!.actionCount).toBe(1);
    expect(actionsForLayer(view, 'workspace-cli').map((a) => a.id)).toEqual([
      'workspace-cli-upgrade',
      'workspace-cli-trust',
      'workspace-cli-revoke-trust',
    ]);
  });

  it('versionsSummaryLines handles loading, null, workspace, no-workspace, and --ascii', () => {
    expect(versionsSummaryLines(null, true, false)).toEqual(['Inspecting versions…']);
    expect(versionsSummaryLines(null, true, true)).toEqual(['Inspecting versions...']);
    expect(versionsSummaryLines(null, false, false)).toEqual(['Version status unavailable.']);

    const view = makeVersionsView();
    const uni = versionsSummaryLines(view, false, false)[0]!;
    expect(uni).toContain('Global 3.13.1');
    expect(uni).toContain('Workspace 3.13.1');
    expect(uni).toContain('Language 3.1.0');
    expect(uni).toContain('5 layers need attention');

    const asc = versionsSummaryLines(view, false, true)[0]!;
    expect(asc).toMatch(/^[\x20-\x7e]*$/);
    expect(asc).toContain(' | ');

    const noRepo = makeVersionsView({ root: null });
    expect(versionsSummaryLines(noRepo, false, false)[0]).toContain('Workspace no workspace');
  });
});

describe('view-versions.ts: rendering all 5 layers across sizes and terminal modes', () => {
  it.each([
    { cols: 80, rows: 20, label: '80x20 stacked' },
    { cols: 100, rows: 24, label: '100x24 side-by-side' },
    { cols: 140, rows: 32, label: '140x32 wide side-by-side' },
  ])('renders all 5 layers cleanly at $label in color, NO_COLOR, and --ascii', ({ cols, rows }) => {
    const view = makeVersionsView({
      globalCli: { status: 'ok', behind: false, summary: '3.13.1 (npm)' },
      workspaceCli: { status: 'warn', summary: '3.13.1 (trust expired)' },
      languageBase: { status: 'fail', floorStatus: 'range-too-low', summary: '3.1.0 (range-too-low)' },
      mcpDoor: { status: 'info', driftedCount: 0, summary: 'expected 3.13.1' },
      pluginsNode: { status: 'unknown', claudePluginState: 'unknown', summary: 'plugin unknown' },
    });
    const geometry = shellGeometry(1, cols, rows)!;
    expect(geometry).not.toBeNull();

    // 1. Color mode
    const colorGrid = new Grid(cols, rows);
    const metrics = drawVersionsView(colorGrid, geometry, {
      view,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    });
    expect(metrics).toEqual(versionsPaneMetrics(view, 0, geometry, false));

    const coloredOutput = Array.from({ length: rows }, (_, y) => colorGrid.row(y, true, 'truecolor')).join('\n');
    expect(coloredOutput).toContain('\x1b[');

    // 2. NO_COLOR mode: zero SGR codes, unmistakable non-color focus & cursor cues, all 5 layers visible
    const noColorOutput = Array.from({ length: rows }, (_, y) => colorGrid.row(y, false)).join('\n');
    expect(noColorOutput).not.toContain('\x1b[');
    expect(noColorOutput).toContain('[ACTIVE]');
    expect(noColorOutput).toContain('›');
    expect(noColorOutput).toContain('Layer');
    expect(noColorOutput).toContain('Status');
    expect(noColorOutput).toContain('Current / Summary');
    expect(noColorOutput).toContain('Global CLI');
    expect(noColorOutput).toContain('Workspace CLI');
    expect(noColorOutput).toContain('Language Base');
    expect(noColorOutput).toContain('MCP Door Pins');
    expect(noColorOutput).toContain('Plugins & Node');
    // Semantic Unicode badges across all 5 statuses
    expect(noColorOutput).toContain('✔');
    expect(noColorOutput).toContain('▲');
    expect(noColorOutput).toContain('✖');
    expect(noColorOutput).toContain('•');
    expect(noColorOutput).toContain('?');

    // 3. --ascii mode: strictly printable ASCII across EVERY row for every selected layer!
    for (let layerIdx = 0; layerIdx < VERSION_LAYERS.length; layerIdx += 1) {
      const asciiGrid = new Grid(cols, rows);
      drawVersionsView(asciiGrid, geometry, {
        view,
        selected: layerIdx,
        scroll: { list: 0, pane: 0 },
        focusedPane: layerIdx % 2 === 0 ? 'list' : 'pane',
        ascii: true,
      });
      const asciiLines = asciiGrid.lines();
      for (const line of asciiLines) {
        expect(line).toMatch(/^[\x20-\x7e]*$/);
        expect(stringWidth(line)).toBeLessThanOrEqual(cols);
      }
      const asciiText = asciiLines.join('\n');
      expect(asciiText).toContain('>');
      expect(asciiText).toContain('[ACTIVE]');
    }
  });

  it('renders loading spinner placeholder when loading && view === null and swaps focus chrome cleanly', () => {
    const geometry = shellGeometry(1, 100, 24)!;

    const uniGrid = new Grid(100, 24);
    const uniMetrics = drawVersionsView(uniGrid, geometry, {
      view: null,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      loading: true,
      spinnerTick: 4,
      ascii: false,
    });
    expect(uniMetrics).toEqual(versionsPaneMetrics(null, 0, geometry, false, true, 4));
    const uniText = uniGrid.lines().join('\n');
    expect(uniText).toContain(SPINNER_FRAMES.unicode[4]!);
    expect(uniText).toContain('Inspecting versions…');
    expect(uniText).toContain('VERSIONS [ACTIVE]');
    expect(uniText).not.toContain('VERSION DETAILS [ACTIVE]');

    const ascGrid = new Grid(100, 24);
    drawVersionsView(ascGrid, geometry, {
      view: null,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'pane',
      loading: true,
      spinnerTick: 1,
      ascii: true,
    });
    for (const line of ascGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    const ascText = ascGrid.lines().join('\n');
    expect(ascText).toContain(`${SPINNER_FRAMES.ascii[1]!} Inspecting versions...`);
    expect(ascText).toContain('VERSION DETAILS [ACTIVE]');
    expect(ascText).not.toContain('VERSIONS [ACTIVE]');
  });
});

describe('view-versions.ts: detail inspector per layer and handoff trust states', () => {
  it('global-cli inspector shows version, channel, cached latest, update command when behind, and actions', () => {
    const behindView = makeVersionsView();
    const behindText = versionDetailLines(behindView, 'global-cli', 72, false)
      .map((line) => line.text)
      .join('\n');
    expect(behindText).toContain('Global CLI  [warn]');
    expect(behindText).toContain('Running version: 3.13.1');
    expect(behindText).toContain('Install channel: npm');
    expect(behindText).toContain('Cached latest: 3.14.0 (update available)');
    expect(behindText).toContain('UPDATE COMMAND');
    expect(behindText).toContain('npm install --global @inventarch/cli@3.14.0');
    expect(behindText).toContain('[machine]');
    expect(behindText).toContain('AVAILABLE ACTIONS');

    const currentView = makeVersionsView({
      globalCli: { status: 'ok', latest: '3.13.1', behind: false, updateCommand: 'npm i -g @inventarch/cli@latest' },
    });
    const currentText = versionDetailLines(currentView, 'global-cli', 72, false)
      .map((line) => line.text)
      .join('\n');
    expect(currentText).toContain('Cached latest: 3.13.1 (up to date)');
    expect(currentText).not.toContain('UPDATE COMMAND');
  });

  it.each([
    {
      trustState: 'trusted-in-home' as const,
      expectedBadge: '[trusted-in-home]',
      expectedPhrase: 'Trusted in IA home',
    },
    {
      trustState: 'env-allowed' as const,
      expectedBadge: '[env-allowed]',
      expectedPhrase: 'IA_ALLOW_HANDOFF=1',
    },
    {
      trustState: 'trust-expired' as const,
      expectedBadge: '[trust-expired]',
      expectedPhrase: 'ia versions trust --apply',
    },
    {
      trustState: 'blocked-committed' as const,
      expectedBadge: '[blocked-committed]',
      expectedPhrase: 'Security policy refuses handoff for git-tracked',
    },
    {
      trustState: 'disabled-by-env' as const,
      expectedBadge: '[disabled-by-env]',
      expectedPhrase: 'IA_NO_HANDOFF=1 overrides persisted trust',
    },
    {
      trustState: 'untrusted' as const,
      expectedBadge: '[untrusted]',
      expectedPhrase: 'Workspace handoff is opt-in',
    },
  ])(
    'workspace-cli inspector clearly renders $trustState and distinguishes declared range vs installed version',
    ({ trustState, expectedBadge, expectedPhrase }) => {
      const view = makeVersionsView({
        workspaceCli: {
          declaredRange: '^3.12.0',
          installedVersion: '3.13.1',
          trustedVersion:
            trustState === 'trust-expired' ? '3.12.0' : trustState === 'trusted-in-home' ? '3.13.1' : null,
          trustState,
          manager: 'pnpm',
          generation: true,
        },
      });

      const detail = versionDetailLines(view, 'workspace-cli', 76, false)
        .map((line) => line.text)
        .join('\n');
      expect(detail).toContain('Manifest: /srv/ws/notes/package.json');
      expect(detail).toContain('Declared range (package.json): ^3.12.0');
      expect(detail).toContain('Installed version (node_modules): 3.13.1');
      expect(detail).toContain('Package manager: pnpm');
      expect(detail).toContain('Installed generation: present');
      expect(detail).toContain(expectedBadge);
      expect(detail).toContain(expectedPhrase);

      if (trustState === 'trust-expired') {
        expect(detail).toContain('3.12.0 → Installed: 3.13.1');
      }

      // Verify --ascii rendering of the trust state has strictly printable ASCII only
      const asciiDetail = versionDetailLines(view, 'workspace-cli', 76, true).map((line) => line.text);
      for (const line of asciiDetail) expect(line).toMatch(/^[\x20-\x7e]*$/);
      if (trustState === 'trust-expired') {
        expect(asciiDetail.join('\n')).toContain('3.12.0 -> Installed: 3.13.1');
      }
    },
  );

  it('language-base inspector shows locked version, declared range, ia floor statuses, and carried bases', () => {
    for (const floorStatus of ['ok', 'range-too-high', 'range-too-low', 'no-floor'] as const) {
      const view = makeVersionsView({
        languageBase: {
          lockedVersion: '3.1.0',
          declaredRange: '^3.0.0',
          floorMinimum: floorStatus === 'no-floor' ? null : '3.1.0',
          floorStatus,
          carriedCount: 4,
          newestCarried: '3.2.0',
          canUpgrade: true,
        },
      });
      const detail = versionDetailLines(view, 'language-base', 74, false)
        .map((line) => line.text)
        .join('\n');
      expect(detail).toContain('Locked version: 3.1.0');
      expect(detail).toContain('Declared range: ^3.0.0');
      expect(detail).toContain(`[${floorStatus}]`);
      expect(detail).toContain('Carried bases bundled: 4');
      expect(detail).toContain('Newest carried: 3.2.0');
      expect(detail).toContain('3.1.0 → 3.2.0');
    }
  });

  it('mcp-door inspector shows expected CLI version, scanned host pin table (wide & narrow), and sync actions', () => {
    const view = makeVersionsView();

    const wide = versionDetailLines(view, 'mcp-door', 76, false)
      .map((line) => line.text)
      .join('\n');
    expect(wide).toContain('Expected CLI version: @inventarch/mcp-door@3.13.1');
    expect(wide).toContain('Drifted configs: 1');
    expect(wide).toContain('Claude Code');
    expect(wide).toContain('.mcp.json');
    expect(wide).toContain('current');
    expect(wide).toContain('Gemini CLI');
    expect(wide).toContain('.gemini/settings.json');
    expect(wide).toContain('3.12.0');
    expect(wide).toContain('drifted');
    expect(wide).toContain('Codex');
    expect(wide).toContain('absent');
    expect(wide).toContain('ia host gemini --commit');

    const narrowAscii = versionDetailLines(view, 'mcp-door', 36, true).map((line) => line.text);
    for (const line of narrowAscii) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(narrowAscii.join('\n')).toContain('[drifted]');
    expect(narrowAscii.join('\n')).toContain('.gemini/settings.json');
  });

  it('plugins-node inspector shows Claude plugin state/detail and Node + platform/arch support target match', () => {
    const supported = makeVersionsView();
    const supportedText = versionDetailLines(supported, 'plugins-node', 74, false)
      .map((line) => line.text)
      .join('\n');
    expect(supportedText).toContain('Outdated [outdated]');
    expect(supportedText).toContain('Materialized by ia 3.12.0; running 3.13.1.');
    expect(supportedText).toContain('Node version: 22.22.0');
    expect(supportedText).toContain('Platform / arch: linux/x64');
    expect(supportedText).toContain('Support target: matched (linux/x64)');
    expect(supportedText).toContain('ia host claude --user --apply');

    const unsupported = makeVersionsView({
      pluginsNode: {
        claudePluginState: 'current',
        claudePluginDetail: 'Plugin matches running CLI.',
        nodeVersion: '22.22.0',
        platform: 'freebsd',
        arch: 'arm64',
        targetSupported: false,
      },
    });
    const unsupportedText = versionDetailLines(unsupported, 'plugins-node', 80, false)
      .map((line) => line.text)
      .join('\n');
    expect(unsupportedText).toContain('Current [current]');
    expect(unsupportedText).toContain('Support target: unsupported (freebsd/arm64 outside declared support targets)');
  });
});

describe('view-versions.ts: VersionActionModal layout, write scopes, multi-step preview, and copy', () => {
  it('displays explicit [repo]/[user]/[machine] write scopes, multi-step commands, fits 80x20, and never suggests bare-Enter writes', () => {
    const view = makeVersionsView();

    // 1. Workspace CLI modal: multi-step repo upgrade + user trust actions
    const wsGrid = new Grid(80, 20);
    for (let y = 0; y < 20; y += 1) wsGrid.put(0, y, 'BACKGROUND_NOISE_'.repeat(6));
    const wsActions = actionsForLayer(view, 'workspace-cli');
    const metrics = drawVersionActionModal(wsGrid, {
      layerId: 'workspace-cli',
      view,
      selected: 0,
      scroll: 0,
      ascii: false,
      color: true,
    });
    expect(metrics).toEqual(versionActionModalMetrics(80, 20, wsActions.length, 0, 0));
    expect(metrics.rect.x).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.y).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.x + metrics.rect.width).toBeLessThanOrEqual(80);
    expect(metrics.rect.y + metrics.rect.height).toBeLessThanOrEqual(20);

    // Opaque interior clear
    for (let y = metrics.rect.y + 1; y < metrics.rect.y + metrics.rect.height - 1; y += 1) {
      const interior = wsGrid.lines()[y]!.slice(metrics.rect.x + 1, metrics.rect.x + metrics.rect.width - 1);
      expect(interior).not.toContain('BACKGROUND');
    }

    const wsPlain = wsGrid.lines().join('\n');
    expect(wsPlain).toContain('Workspace CLI — Choose Action');
    expect(wsPlain).toContain('3 actions');
    expect(wsPlain).toContain('(Recommended)');
    expect(wsPlain).toContain('[repo]');
    expect(wsPlain).toContain('[user]');
    expect(wsPlain).toContain('Writes: [repo]');
    // Numbered multi-step commands for upgrade recipe
    const upgradeAction = wsActions[0]!;
    expect(wsPlain).toContain(`1. ${displayFix(upgradeAction.steps[0]!)}`);
    expect(wsPlain).toContain(`2. ${displayFix(upgradeAction.steps[1]!)}`);
    expect(wsPlain).toContain(`3. ${displayFix(upgradeAction.steps[2]!)}`);
    // Preview-first footer hint — NEVER suggests bare Enter writes directly
    expect(wsPlain).toContain('↑↓ choose · enter preview · esc back');
    expect(wsPlain).not.toMatch(/enter (?:to )?(?:apply|write|confirm|run)\b/i);

    // 2. Global CLI modal: explicit [machine] and [user] write scopes
    const globalGrid = new Grid(80, 20);
    drawVersionActionModal(globalGrid, {
      layerId: 'global-cli',
      view,
      selected: 0,
      scroll: 0,
      ascii: false,
      color: false,
    });
    const globalPlain = globalGrid.lines().join('\n');
    expect(globalPlain).toContain('Global CLI — Choose Action');
    expect(globalPlain).toContain('[machine]');
    expect(globalPlain).toContain('[user]');
    expect(globalPlain).toContain('Writes: [machine]');
    expect(globalPlain).toContain('Command: npm install --global @inventarch/cli@3.14.0');

    // 3. --ascii mode + pasteSuppressed footer: strictly printable ASCII only
    const asciiGrid = new Grid(80, 20);
    drawVersionActionModal(asciiGrid, {
      layerId: 'workspace-cli',
      view,
      selected: 0,
      scroll: 0,
      ascii: true,
      color: false,
      pasteSuppressed: true,
    });
    for (const line of asciiGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    const asciiText = asciiGrid.lines().join('\n');
    expect(asciiText).toContain('Workspace CLI - Choose Action');
    expect(asciiText).toContain('Paste suppressed');

    // 4. ASCII normal footer (not paste suppressed)
    const asciiNormalGrid = new Grid(80, 20);
    drawVersionActionModal(asciiNormalGrid, {
      layerId: 'workspace-cli',
      view,
      selected: 1,
      scroll: 0,
      ascii: true,
      color: false,
    });
    for (const line of asciiNormalGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(asciiNormalGrid.lines().join('\n')).toContain('j/k choose | enter preview | esc back');
    expect(asciiNormalGrid.lines().join('\n')).toContain('Command: ia versions trust --apply');

    // 5. Overflow scrolling with > 6 actions and empty-action modal
    const manyActions: VersionAction[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `sync-${idx}`,
      layer: 'mcp-door',
      kind: 'mcp-door-sync',
      title: `Sync host pin ${idx + 1}`,
      explain: `Syncs host ${idx + 1}.`,
      recommended: idx === 0,
      steps: [mustFix(['host', 'claude', '--commit'], 'repo')],
      writesTo: ['repo'],
      changes: ['.mcp.json'],
    }));
    const scrollGrid = new Grid(80, 20);
    const scrollMetrics = drawVersionActionModal(scrollGrid, {
      layerId: 'mcp-door',
      actions: manyActions,
      selected: 9,
      scroll: 0,
      ascii: false,
      color: false,
    });
    expect(scrollMetrics.maxOffset).toBeGreaterThan(0);
    expect(scrollMetrics.clampedOffset).toBe(scrollMetrics.maxOffset);
    expect(scrollGrid.lines().join('\n')).toContain('Sync host pin 10');

    const emptyGrid = new Grid(80, 20);
    const emptyMetrics = drawVersionActionModal(emptyGrid, {
      layerId: 'language-base',
      actions: [],
      selected: 0,
      ascii: false,
      color: false,
    });
    expect(emptyMetrics.contentHeight).toBe(0);
    expect(emptyGrid.lines().join('\n')).toContain('0 actions');
    expect(emptyGrid.lines().join('\n')).toContain('esc back');
  });
});

describe('view-versions.ts: versionActionToOffer safety and runOfferInline compatibility', () => {
  it('keeps user, machine, mixed, and none actions non-batchable and preserves requires: repo-copy', () => {
    const view = makeVersionsView();
    const upgradeAction = view.actions.find((action) => action.id === 'workspace-cli-upgrade')!;
    const trustAction = view.actions.find((action) => action.id === 'workspace-cli-trust')!;
    const machineAction = view.actions.find((action) => action.id === 'global-cli-update')!;

    // 1. Pure repo multi-step action -> batchable: true, group: 'attention', preserves requires: 'repo-copy'
    const upgradeOffer = versionActionToOffer(upgradeAction);
    expect(upgradeOffer.id).toBe('version-action:workspace-cli-upgrade');
    expect(upgradeOffer.title).toBe(upgradeAction.title);
    expect(upgradeOffer.area).toBe('cli');
    expect(upgradeOffer.group).toBe('attention');
    expect(upgradeOffer.writesTo).toEqual(['repo']);
    expect(upgradeOffer.batchable).toBe(true);
    expect(upgradeOffer.steps).toHaveLength(3);
    expect(upgradeOffer.steps[0]!.requires).toBeUndefined();
    expect(upgradeOffer.steps[1]!.requires).toBe('repo-copy');
    expect(upgradeOffer.steps[2]!.requires).toBe('repo-copy');

    // 2. User-scoped action -> NEVER batchable, group: 'more' when not recommended
    const trustOffer = versionActionToOffer(trustAction);
    expect(trustOffer.id).toBe('version-action:workspace-cli-trust');
    expect(trustOffer.group).toBe('more');
    expect(trustOffer.writesTo).toEqual(['user']);
    expect(trustOffer.batchable).toBe(false);

    // 3. Machine-scoped action -> NEVER batchable even when recommended
    const machineOffer = versionActionToOffer(machineAction);
    expect(machineOffer.id).toBe('version-action:global-cli-update');
    expect(machineOffer.group).toBe('attention');
    expect(machineOffer.writesTo).toEqual(['machine']);
    expect(machineOffer.batchable).toBe(false);

    // 4. Mixed repo + user or repo + machine action -> NEVER batchable
    const mixedUserOffer = versionActionToOffer({
      ...upgradeAction,
      id: 'mixed-user',
      writesTo: ['repo', 'user'],
    });
    expect(mixedUserOffer.batchable).toBe(false);

    const mixedMachineOffer = versionActionToOffer({
      ...upgradeAction,
      id: 'mixed-machine',
      writesTo: ['repo', 'machine'],
    });
    expect(mixedMachineOffer.batchable).toBe(false);

    // 5. Read-only (`none` or empty) -> NEVER batchable
    const noneOffer = versionActionToOffer({
      ...upgradeAction,
      id: 'read-only',
      writesTo: ['none'],
    });
    expect(noneOffer.batchable).toBe(false);
    expect(versionActionToOffer({ ...upgradeAction, id: 'empty-writes', writesTo: [] }).batchable).toBe(false);
  });

  it('executes converted VersionAction offers through Decision 2 runOfferInline cleanly', async () => {
    const view = makeVersionsView();
    const state = makeMinimalConsoleState('/srv/ws/notes');

    // 1. Machine confirm-only action: 0 launches on decline, 1 launch on explicit 'y'
    const machineOffer = versionActionToOffer(view.actions.find((action) => action.id === 'global-cli-update')!);
    const calls: (readonly string[])[] = [];
    const spawner: StreamingSpawner = async (_file, args, options) => {
      calls.push(args);
      options.onLine?.('installed', 'stdout');
      return { exitCode: 0, aborted: false };
    };

    const declined = await runOfferInline(machineOffer, state, {
      spawn: spawner,
      requestConsent: async () => '',
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/notes',
    });
    expect(declined.phase).toBe('declined');
    expect(calls).toHaveLength(0);

    // 2. Repo preview-apply action (`mcp-door-sync:gemini`): runs preview, approves on 'y'
    const syncOffer = versionActionToOffer(view.actions.find((action) => action.id === 'mcp-door-sync:gemini')!);
    const syncCalls: (readonly string[])[] = [];
    const syncSpawner: StreamingSpawner = async (_file, args, options) => {
      syncCalls.push(args.slice(1));
      options.onLine?.('Plan: update .gemini/settings.json', 'stdout');
      return { exitCode: 0, aborted: false };
    };
    const approved = await runOfferInline(syncOffer, state, {
      spawn: syncSpawner,
      requestConsent: async (request) => {
        expect(request.hasPreview).toBe(true);
        expect(request.writesTo).toBe('repo');
        return 'y';
      },
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/notes',
    });
    expect(approved.phase).toBe('done');
    expect(syncCalls).toEqual([
      ['host', 'gemini', '--commit'],
      ['host', 'gemini', '--commit', '--apply', '--yes'],
    ]);

    // 3. Multi-step upgrade offer preserves requires: 'repo-copy' — stops before launching step 2 when repo copy is unavailable
    const upgradeOffer = versionActionToOffer(view.actions.find((action) => action.id === 'workspace-cli-upgrade')!);
    const upgradeCalls: (readonly string[])[] = [];
    const upgradeSpawner: StreamingSpawner = async (_file, args, options) => {
      upgradeCalls.push(args);
      options.onLine?.('pinned', 'stdout');
      return { exitCode: 0, aborted: false };
    };
    const stopped = await runOfferInline(upgradeOffer, state, {
      spawn: upgradeSpawner,
      requestConsent: async () => 'y',
      resolveRepo: () => null,
      env: { PATH: '/usr/bin' },
      cwd: '/srv/ws/notes',
      programSystem: {
        platform: 'linux',
        fs: {
          statSync: (target) => ({
            isDirectory: () => target === '/usr/bin',
            isFile: () => target === '/usr/bin/pnpm',
          }),
          accessSync: () => {},
        },
      },
    });
    expect(stopped.phase).toBe('failed');
    expect(stopped.completed).toBe(1);
    expect(upgradeCalls).toHaveLength(1);
    expect(stopped.outcome).toContain('Stopped at step 2');
  });
});

describe('view-versions.ts: versionsPaneMetrics clamping and control-character sanitization', () => {
  it('versionsPaneMetrics clamps overflowing panes to maxOffset and keeps non-overflowing panes at 0', () => {
    const view = makeVersionsView();
    expect(versionsPaneMetrics(view, 0, null, false)).toEqual({ contentHeight: 0, viewportHeight: 0 });

    // Overflowing case at 80x20 on Workspace CLI (rich inspector > 7-row viewport)
    const smallGeom = shellGeometry(1, 80, 20)!;
    const smallMetrics = versionsPaneMetrics(view, 1, smallGeom, false);
    expect(smallMetrics.contentHeight).toBeGreaterThan(smallMetrics.viewportHeight);
    const maxOffset = smallMetrics.contentHeight - smallMetrics.viewportHeight;

    let offset = 0;
    for (let i = 0; i < 80; i += 1) {
      offset = scrollBy(offset, 1, smallMetrics.contentHeight, smallMetrics.viewportHeight);
    }
    expect(offset).toBe(maxOffset);
    expect(scrollBy(offset, -1, smallMetrics.contentHeight, smallMetrics.viewportHeight)).toBe(maxOffset - 1);

    const overflowGrid = new Grid(80, 20);
    const drawnMetrics = drawVersionsView(overflowGrid, smallGeom, {
      view,
      selected: 1,
      scroll: { list: 0, pane: offset },
      focusedPane: 'pane',
      ascii: false,
    });
    expect(drawnMetrics).toEqual(smallMetrics);
    const scrollbarChars = Array.from(
      { length: smallGeom.pane.height },
      (_, i) => overflowGrid.cellAt(79, smallGeom.pane.top + i)?.text ?? '',
    );
    expect(scrollbarChars.some((ch) => ch === '█' || ch === '┃')).toBe(true);

    // Non-overflowing case: tall viewport with compact Global CLI (up-to-date, no actions) -> strictly 0
    const compactView = makeVersionsView({
      globalCli: { status: 'ok', behind: false, updateCommand: null },
      actions: [],
    });
    const tallGeom = shellGeometry(1, 140, 48)!;
    const tallMetrics = versionsPaneMetrics(compactView, 0, tallGeom, false);
    expect(tallMetrics.contentHeight).toBeLessThanOrEqual(tallMetrics.viewportHeight);
    expect(scrollBy(0, 20, tallMetrics.contentHeight, tallMetrics.viewportHeight)).toBe(0);
    expect(scrollBy(10, 1, tallMetrics.contentHeight, tallMetrics.viewportHeight)).toBe(0);
  });

  it('sanitizes control characters and ANSI escapes across all layer fields and modal actions', () => {
    const evil = '\x1b[31mRED\x1b[0m\x07\x9b2J\tline\nbreak\rcr';
    const hostileView = makeVersionsView({
      globalCli: {
        channelDetail: `npm ${evil}`,
        updateCommand: `npm i -g ${evil}`,
        summary: `global ${evil}`,
      },
      workspaceCli: {
        manifestPath: `/repo/${evil}/package.json`,
        declaredRange: `^3.12.0${evil}`,
        installedVersion: `3.13.1${evil}`,
        installedPackageRoot: `/repo/${evil}/node_modules/@inventarch/cli`,
        trustDetail: `trust ${evil}`,
        summary: `ws ${evil}`,
      },
      mcpDoor: {
        pins: [
          {
            hostId: 'claude',
            hostLabel: `Claude ${evil}`,
            file: `.mcp/${evil}.json`,
            pinnedVersion: `3.12.0${evil}`,
            state: 'drifted',
          },
        ],
        summary: `mcp ${evil}`,
      },
      pluginsNode: {
        claudePluginDetail: `plugin ${evil}`,
        summary: `node ${evil}`,
      },
      actions: [
        {
          id: 'hostile-action',
          layer: 'workspace-cli',
          kind: 'workspace-cli-trust',
          title: `Trust ${evil}`,
          explain: `Explain ${evil}`,
          recommended: true,
          steps: [
            {
              program: 'ia',
              argv: ['versions', 'trust', '--apply'],
              flow: 'preview-apply',
              writesTo: 'user',
            },
          ],
          writesTo: ['user'],
          changes: [`/home/${evil}/config.json`],
        },
      ],
    });

    const geometry = shellGeometry(1, 100, 24)!;

    // 1. Unicode NO_COLOR view & modal: zero raw C0/C1 control characters, replacement U+FFFD present
    for (let layerIdx = 0; layerIdx < VERSION_LAYERS.length; layerIdx += 1) {
      const uniGrid = new Grid(100, 24);
      drawVersionsView(uniGrid, geometry, {
        view: hostileView,
        selected: layerIdx,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'pane',
        ascii: false,
      });
      for (let y = 0; y < uniGrid.rows; y += 1) {
        expect(uniGrid.row(y, false)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      }
      expect(uniGrid.lines().join('\n')).toContain('\uFFFD');
    }

    const uniModal = new Grid(80, 20);
    drawVersionActionModal(uniModal, {
      layerId: 'workspace-cli',
      view: hostileView,
      selected: 0,
      ascii: false,
      color: false,
    });
    for (let y = 0; y < uniModal.rows; y += 1) {
      expect(uniModal.row(y, false)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    }
    expect(uniModal.lines().join('\n')).toContain('\uFFFD');

    // 2. --ascii view & modal: strictly printable ASCII only, controls replaced by '?'
    for (const layer of VERSION_LAYERS) {
      const detail = versionDetailLines(hostileView, layer.id, 72, true).map((line) => line.text);
      for (const line of detail) expect(line).toMatch(/^[\x20-\x7e]*$/);
    }

    const ascGrid = new Grid(100, 24);
    drawVersionsView(ascGrid, geometry, {
      view: hostileView,
      selected: 1,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: true,
    });
    for (const line of ascGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(ascGrid.lines().join('\n')).toContain('?');

    const ascModal = new Grid(80, 20);
    drawVersionActionModal(ascModal, {
      layerId: 'workspace-cli',
      view: hostileView,
      selected: 0,
      ascii: true,
      color: false,
    });
    for (const line of ascModal.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(ascModal.lines().join('\n')).toContain('?');
  });

  it('integrates cleanly with live collectVersionsView output across all 5 layers in Unicode and --ascii', () => {
    const live = collectVersionsView({
      root: null,
      env: {},
      home: null,
      packageRoot: '/nonexistent-package-root',
      version: '3.13.1',
      userHome: '/nonexistent-user-home',
    });

    const geometry = shellGeometry(1, 100, 24)!;
    for (const [index, layer] of VERSION_LAYERS.entries()) {
      const uniGrid = new Grid(100, 24);
      const metrics = drawVersionsView(uniGrid, geometry, {
        view: live,
        selected: index,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii: false,
      });
      expect(metrics).toEqual(versionsPaneMetrics(live, index, geometry, false));

      const asciiGrid = new Grid(100, 24);
      drawVersionsView(asciiGrid, geometry, {
        view: live,
        selected: index,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii: true,
      });
      for (const line of asciiGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);

      const modalGrid = new Grid(80, 20);
      drawVersionActionModal(modalGrid, {
        layerId: layer.id,
        view: live,
        selected: 0,
        ascii: true,
        color: false,
      });
      for (const line of modalGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    }
  });
});
