/**
 * Comprehensive unit tests for Stage B / M3 `Hosts` console tab (`console/view-hosts.ts`):
 * - Rendering all 6 hosts (`claude`, `codex`, `gemini`, `antigravity`, `copilot`, `cursor`) at `80×20`, `100×24`,
 *   and `140×32` in color, `NO_COLOR`, and `--ascii` (strictly printable ASCII only in `--ascii`).
 * - Capability scoping in the detail inspector and `HostActionModal`:
 *   - Copilot offers ONLY committed bootstrap actions and explicitly states local registration is unsupported.
 *   - Claude exposes Committed Bootstrap (recommended), Local, Projection, and User Plugin (`--user`) actions.
 *   - Gemini CLI and Google Antigravity expose Committed Bootstrap + Local + Projection + read-only marketplace
 *     bundle guidance (`hosts/gemini/ia`, `hosts/antigravity/ia`) and NEVER claim `ia host --user`.
 *   - Cursor displays as `planned` with 0 actions.
 *   - Multi-host availability: registering one host keeps all other hosts and additional modes accessible.
 * - `hostActionToOffer` compatibility with Decision 2 `runOfferInline` (`preview-apply`, `writesTo`, `batchable`).
 * - `hostsPaneMetrics` scroll clamping (non-overflowing stays `0`, overflowing clamps at `maxOffset`), `HostActionModal`
 *   bounds/copy at `80×20` (never suggesting bare Enter writes directly), and control-character sanitization.
 */
import { describe, expect, it } from 'vitest';
import { COPILOT_FOLDER } from '@inventarch/distribution/hosts';
import type { Fix } from '../src/fix.js';
import { displayFix, iaFix } from '../src/fix.js';
import type { HostAction, HostMatrix, HostMatrixRow } from '../src/host-status.js';
import { collectHostMatrix } from '../src/host-status.js';
import { scrollBy } from '../src/console/focus.js';
import { Grid } from '../src/console/grid.js';
import type { StreamingSpawner } from '../src/console/inline-run.js';
import { runOfferInline } from '../src/console/inline-run.js';
import { shellGeometry } from '../src/console/layout-shell.js';
import type { ConsoleState } from '../src/console/state.js';
import { SPINNER_FRAMES } from '../src/console/theme.js';
import {
  drawHostActionModal,
  drawHostsView,
  hostActionModalMetrics,
  hostActionToOffer,
  hostDetailLines,
  hostMatrixSummaryLines,
  hostsAttentionCount,
  hostsPaneMetrics,
} from '../src/console/view-hosts.js';
import { stringWidth } from '../src/console/width.js';

function mustFix(argv: readonly string[], writesTo: Fix['writesTo']): Fix {
  const { fix } = iaFix(argv, writesTo);
  if (fix === null) throw new Error(`Expected derived fix for: ia ${argv.join(' ')}`);
  return fix;
}

function makeSixHostMatrix(options: { readonly root?: string | null; readonly wide?: boolean } = {}): HostMatrix {
  const root = options.root === undefined ? '/srv/ws/notes' : options.root;
  const wide = options.wide === true;
  const hasRoot = root !== null;

  const claudeActions: HostAction[] = [
    ...(hasRoot
      ? [
          {
            id: 'claude:bootstrap-apply',
            hostId: 'claude',
            kind: 'bootstrap-apply' as const,
            title: 'Apply committed bootstrap',
            explain: 'Writes CLAUDE.md and .mcp.json pinned to @inventarch/mcp-door@3.13.1.',
            recommended: true,
            fix: mustFix(['host', 'claude', '--commit'], 'repo'),
            changes: ['CLAUDE.md', '.mcp.json'],
          },
          {
            id: 'claude:local-apply',
            hostId: 'claude',
            kind: 'local-apply' as const,
            title: 'Register local workspace host',
            explain: 'Registers Claude Code in this workspace for local development.',
            recommended: false,
            fix: mustFix(['host', 'claude'], 'repo'),
            changes: ['.mcp.json', 'CLAUDE.md'],
          },
          {
            id: 'claude:local-remove',
            hostId: 'claude',
            kind: 'local-remove' as const,
            title: 'Remove local registration',
            explain: 'Removes the local Claude Code MCP registration from this workspace.',
            recommended: false,
            fix: mustFix(['host', 'claude', '--remove'], 'repo'),
            changes: ['.mcp.json'],
          },
          {
            id: 'claude:projection-refresh',
            hostId: 'claude',
            kind: 'projection-refresh' as const,
            title: 'Refresh Claude projection',
            explain: 'Re-renders generated Claude workspace instructions and hooks.',
            recommended: false,
            fix: mustFix(['project', 'claude'], 'repo'),
            changes: ['CLAUDE.md'],
          },
        ]
      : []),
    {
      id: 'claude:user-plugin-apply',
      hostId: 'claude',
      kind: 'user-plugin-apply',
      title: 'Refresh Claude user plugin',
      explain: 'Updates the materialized Claude Code user plugin in ~/.claude and IA home.',
      recommended: false,
      fix: mustFix(['host', 'claude', '--user', '--apply'], 'user'),
      changes: ['~/.claude plugin and IA home'],
    },
    {
      id: 'claude:user-plugin-remove',
      hostId: 'claude',
      kind: 'user-plugin-remove',
      title: 'Remove Claude user plugin',
      explain: 'Removes the materialized Claude Code user plugin.',
      recommended: false,
      fix: mustFix(['host', 'claude', '--user', '--remove'], 'user'),
      changes: ['~/.claude plugin and IA home'],
    },
  ];

  const codexActions: HostAction[] = hasRoot
    ? [
        {
          id: 'codex:bootstrap-apply',
          hostId: 'codex',
          kind: 'bootstrap-apply',
          title: 'Refresh committed bootstrap',
          explain: 'Verifies or updates AGENTS.md and .codex/config.toml.',
          recommended: false,
          fix: mustFix(['host', 'codex', '--commit'], 'repo'),
          changes: ['AGENTS.md', '.codex/config.toml'],
        },
        {
          id: 'codex:bootstrap-remove',
          hostId: 'codex',
          kind: 'bootstrap-remove',
          title: 'Remove committed bootstrap',
          explain: 'Removes managed Codex committed bootstrap blocks.',
          recommended: false,
          fix: mustFix(['host', 'codex', '--commit', '--remove'], 'repo'),
          changes: ['AGENTS.md', '.codex/config.toml'],
        },
        {
          id: 'codex:local-apply',
          hostId: 'codex',
          kind: 'local-apply',
          title: 'Register local workspace host',
          explain: 'Registers Codex locally in this workspace.',
          recommended: false,
          fix: mustFix(['host', 'codex'], 'repo'),
          changes: ['.codex/config.toml', 'AGENTS.md'],
        },
        {
          id: 'codex:projection-refresh',
          hostId: 'codex',
          kind: 'projection-refresh',
          title: 'Refresh Codex projection',
          explain: 'Re-renders AGENTS.md from workspace records.',
          recommended: false,
          fix: mustFix(['project', 'codex'], 'repo'),
          changes: ['AGENTS.md'],
        },
      ]
    : [];

  const geminiActions: HostAction[] = hasRoot
    ? [
        {
          id: 'gemini:bootstrap-apply',
          hostId: 'gemini',
          kind: 'bootstrap-apply',
          title: 'Update committed bootstrap',
          explain: 'Updates GEMINI.md and .gemini/settings.json to @inventarch/mcp-door@3.13.1.',
          recommended: true,
          fix: mustFix(['host', 'gemini', '--commit'], 'repo'),
          changes: ['GEMINI.md', '.gemini/settings.json'],
        },
        {
          id: 'gemini:bootstrap-remove',
          hostId: 'gemini',
          kind: 'bootstrap-remove',
          title: 'Remove committed bootstrap',
          explain: 'Removes managed Gemini CLI committed bootstrap files.',
          recommended: false,
          fix: mustFix(['host', 'gemini', '--commit', '--remove'], 'repo'),
          changes: ['GEMINI.md', '.gemini/settings.json'],
        },
        {
          id: 'gemini:local-apply',
          hostId: 'gemini',
          kind: 'local-apply',
          title: 'Register local workspace host',
          explain: 'Registers Gemini CLI locally in this workspace.',
          recommended: false,
          fix: mustFix(['host', 'gemini'], 'repo'),
          changes: ['.gemini/settings.json', 'GEMINI.md'],
        },
        {
          id: 'gemini:projection-refresh',
          hostId: 'gemini',
          kind: 'projection-refresh',
          title: 'Refresh Gemini projection',
          explain: 'Re-renders GEMINI.md from workspace records.',
          recommended: false,
          fix: mustFix(['project', 'gemini'], 'repo'),
          changes: ['GEMINI.md'],
        },
      ]
    : [];

  const antigravityActions: HostAction[] = hasRoot
    ? [
        {
          id: 'antigravity:bootstrap-apply',
          hostId: 'antigravity',
          kind: 'bootstrap-apply',
          title: 'Apply committed bootstrap',
          explain: 'Writes AGENTS.md and .agents/mcp_config.json pinned to @inventarch/mcp-door@3.13.1.',
          recommended: true,
          fix: mustFix(['host', 'antigravity', '--commit'], 'repo'),
          changes: ['AGENTS.md', '.agents/mcp_config.json'],
        },
        {
          id: 'antigravity:local-apply',
          hostId: 'antigravity',
          kind: 'local-apply',
          title: 'Register local workspace host',
          explain: 'Registers Google Antigravity locally in this workspace.',
          recommended: false,
          fix: mustFix(['host', 'antigravity'], 'repo'),
          changes: ['.agents/mcp_config.json', 'AGENTS.md'],
        },
        {
          id: 'antigravity:local-remove',
          hostId: 'antigravity',
          kind: 'local-remove',
          title: 'Remove local registration',
          explain: 'Removes the local Google Antigravity MCP registration.',
          recommended: false,
          fix: mustFix(['host', 'antigravity', '--remove'], 'repo'),
          changes: ['.agents/mcp_config.json'],
        },
        {
          id: 'antigravity:projection-refresh',
          hostId: 'antigravity',
          kind: 'projection-refresh',
          title: 'Refresh Antigravity projection',
          explain: 'Re-renders AGENTS.md for Google Antigravity.',
          recommended: false,
          fix: mustFix(['project', 'antigravity'], 'repo'),
          changes: ['AGENTS.md'],
        },
      ]
    : [];

  const copilotActions: HostAction[] = hasRoot
    ? [
        {
          id: 'copilot:bootstrap-apply',
          hostId: 'copilot',
          kind: 'bootstrap-apply',
          title: 'Apply committed bootstrap',
          explain: 'Writes GitHub Copilot instructions and committed MCP configs.',
          recommended: true,
          fix: mustFix(['host', 'copilot', '--commit'], 'repo'),
          changes: [
            `${COPILOT_FOLDER}/copilot-instructions.md`,
            'AGENTS.md',
            '.vscode/mcp.json',
            `${COPILOT_FOLDER}/mcp.json`,
          ],
        },
        {
          id: 'copilot:bootstrap-remove',
          hostId: 'copilot',
          kind: 'bootstrap-remove',
          title: 'Remove committed bootstrap',
          explain: 'Removes managed GitHub Copilot bootstrap files.',
          recommended: false,
          fix: mustFix(['host', 'copilot', '--commit', '--remove'], 'repo'),
          changes: [
            `${COPILOT_FOLDER}/copilot-instructions.md`,
            'AGENTS.md',
            '.vscode/mcp.json',
            `${COPILOT_FOLDER}/mcp.json`,
          ],
        },
      ]
    : [];

  const hosts: HostMatrixRow[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      status: 'supported',
      bootstrap: {
        supported: true,
        state: hasRoot ? 'absent' : 'unavailable',
        summary: hasRoot ? 'not committed' : 'no workspace',
        files: hasRoot
          ? [
              { path: 'CLAUDE.md', kind: 'instructions', action: 'create' },
              { path: '.mcp.json', kind: 'mcp', action: 'create' },
            ]
          : [],
        pinnedDoorVersion: null,
        detail: hasRoot ? 'Recommended for team repositories.' : null,
      },
      local: {
        supported: true,
        state: hasRoot ? 'registered' : 'unavailable',
        summary: hasRoot ? 'registered locally' : 'no workspace',
        mcpPath: hasRoot ? (wide ? '/srv/用户/项目🚀/.mcp.json' : '.mcp.json') : null,
        files: hasRoot ? [{ path: 'CLAUDE.md', action: 'unchanged' }] : [],
        hooksSummary: hasRoot ? '2 authored @hook records bound' : null,
        detail: hasRoot ? (wide ? 'Workspace 笔记🚀 active' : 'Local MCP entry owned by IA') : null,
      },
      plugin: {
        supported: true,
        bundleAvailable: true,
        state: 'outdated',
        summary: 'materialized by ia 3.12.0; running 3.13.1',
        guidance: null,
      },
      actions: claudeActions,
    },
    {
      id: 'codex',
      label: 'Codex',
      status: 'partial',
      bootstrap: {
        supported: true,
        state: hasRoot ? 'current' : 'unavailable',
        summary: hasRoot ? '2 managed files current' : 'no workspace',
        files: hasRoot
          ? [
              { path: 'AGENTS.md', kind: 'instructions', action: 'unchanged' },
              { path: '.codex/config.toml', kind: 'mcp', action: 'unchanged' },
            ]
          : [],
        pinnedDoorVersion: hasRoot ? '3.13.1' : null,
        detail: null,
      },
      local: {
        supported: true,
        state: hasRoot ? 'drift' : 'unavailable',
        summary: hasRoot ? 'projection drift' : 'no workspace',
        mcpPath: hasRoot ? '.codex/config.toml' : null,
        files: hasRoot ? [{ path: 'AGENTS.md', action: 'drift' }] : [],
        hooksSummary: null,
        detail: hasRoot ? 'Projection receipt differs from current records.' : null,
      },
      plugin: {
        supported: false,
        bundleAvailable: false,
        state: 'none',
        summary: 'none',
        guidance: null,
      },
      actions: codexActions,
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      status: 'supported',
      bootstrap: {
        supported: true,
        state: hasRoot ? 'outdated' : 'unavailable',
        summary: hasRoot ? 'door pin 3.12.0 behind 3.13.1' : 'no workspace',
        files: hasRoot
          ? [
              { path: 'GEMINI.md', kind: 'instructions', action: 'unchanged' },
              { path: '.gemini/settings.json', kind: 'mcp', action: 'update' },
            ]
          : [],
        pinnedDoorVersion: hasRoot ? '3.12.0' : null,
        detail: hasRoot ? 'Update .gemini/settings.json to pin @inventarch/mcp-door@3.13.1.' : null,
      },
      local: {
        supported: true,
        state: hasRoot ? 'absent' : 'unavailable',
        summary: hasRoot ? 'not registered' : 'no workspace',
        mcpPath: hasRoot ? '.gemini/settings.json' : null,
        files: [],
        hooksSummary: null,
        detail: null,
      },
      plugin: {
        supported: false,
        bundleAvailable: true,
        state: 'detected',
        summary: 'extension detected in ~/.gemini/extensions/ia',
        guidance: 'Install or update via the marketplace bundle hosts/gemini/ia.',
      },
      actions: geminiActions,
    },
    {
      id: 'antigravity',
      label: 'Google Antigravity',
      status: 'supported',
      bootstrap: {
        supported: true,
        state: hasRoot ? 'absent' : 'unavailable',
        summary: hasRoot ? 'not committed' : 'no workspace',
        files: hasRoot
          ? [
              { path: 'AGENTS.md', kind: 'instructions', action: 'create' },
              { path: '.agents/mcp_config.json', kind: 'mcp', action: 'create' },
            ]
          : [],
        pinnedDoorVersion: null,
        detail: null,
      },
      local: {
        supported: true,
        state: hasRoot ? 'stale' : 'unavailable',
        summary: hasRoot ? 'stale door target' : 'no workspace',
        mcpPath: hasRoot ? '.agents/mcp_config.json' : null,
        files: hasRoot ? [{ path: 'AGENTS.md', action: 'update' }] : [],
        hooksSummary: hasRoot ? '1 authored @hook record' : null,
        detail: hasRoot ? 'Re-register to refresh local MCP entry.' : null,
      },
      plugin: {
        supported: false,
        bundleAvailable: true,
        state: 'absent',
        summary: 'bundle not detected',
        guidance: 'Install via the marketplace bundle hosts/antigravity/ia.',
      },
      actions: antigravityActions,
    },
    {
      id: 'copilot',
      label: 'GitHub Copilot',
      status: 'partial',
      bootstrap: {
        supported: true,
        state: hasRoot ? 'conflict' : 'unavailable',
        summary: hasRoot ? 'unmanaged .vscode/mcp.json entry' : 'no workspace',
        files: hasRoot
          ? [
              { path: `${COPILOT_FOLDER}/copilot-instructions.md`, kind: 'instructions', action: 'unchanged' },
              { path: '.vscode/mcp.json', kind: 'mcp', action: 'conflict' },
              { path: `${COPILOT_FOLDER}/mcp.json`, kind: 'mcp', action: 'create' },
            ]
          : [],
        pinnedDoorVersion: null,
        detail: hasRoot ? 'Existing ia server entry in .vscode/mcp.json is not managed by IA.' : null,
      },
      local: {
        supported: false,
        state: 'unsupported',
        summary: 'bootstrap only',
        mcpPath: null,
        files: [],
        hooksSummary: null,
        detail: null,
      },
      plugin: {
        supported: false,
        bundleAvailable: false,
        state: 'none',
        summary: 'none',
        guidance: null,
      },
      actions: copilotActions,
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
      plugin: {
        supported: false,
        bundleAvailable: false,
        state: 'none',
        summary: 'none',
        guidance: null,
      },
      actions: [],
    },
  ];

  return {
    root,
    home: '/srv/ia-home',
    cliVersion: '3.13.1',
    hosts,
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
      latest: null,
      manifestDir: root,
      manager: 'pnpm',
      managerConflict: [],
      generation: true,
      marketplace: false,
    },
  };
}

describe('view-hosts.ts: summary helpers and attention counting', () => {
  it('hostsAttentionCount counts each host with stale, drift, outdated, or conflict once', () => {
    expect(hostsAttentionCount(null)).toBe(0);

    const matrix = makeSixHostMatrix();
    // claude (plugin outdated), codex (local drift), gemini (bootstrap outdated),
    // antigravity (local stale), copilot (bootstrap conflict); cursor has none -> 5
    expect(hostsAttentionCount(matrix)).toBe(5);

    // Double-trouble host (both bootstrap outdated AND plugin outdated) still counts as 1 host
    const singleHostMatrix: HostMatrix = {
      ...matrix,
      hosts: [
        {
          ...matrix.hosts[0]!,
          bootstrap: { ...matrix.hosts[0]!.bootstrap, state: 'outdated' },
          plugin: { ...matrix.hosts[0]!.plugin, state: 'outdated' },
        },
        matrix.hosts[5]!,
      ],
    };
    expect(hostsAttentionCount(singleHostMatrix)).toBe(1);

    // Clean matrix with no drift returns 0
    const cleanMatrix: HostMatrix = {
      ...matrix,
      hosts: [
        {
          ...matrix.hosts[1]!,
          local: { ...matrix.hosts[1]!.local, state: 'registered' },
        },
      ],
    };
    expect(hostsAttentionCount(cleanMatrix)).toBe(0);
    expect(hostMatrixSummaryLines(cleanMatrix, false, false)[0]).toContain('No drift');
  });

  it('hostMatrixSummaryLines handles loading, null, workspace, no-workspace, and --ascii', () => {
    expect(hostMatrixSummaryLines(null, true, false)).toEqual(['Inspecting hosts…']);
    expect(hostMatrixSummaryLines(null, true, true)).toEqual(['Inspecting hosts...']);
    expect(hostMatrixSummaryLines(null, false, false)).toEqual(['Host status unavailable.']);

    const matrix = makeSixHostMatrix();
    const unicodeLine = hostMatrixSummaryLines(matrix, false, false)[0]!;
    expect(unicodeLine).toContain('Bootstrap 3/5');
    expect(unicodeLine).toContain('Local 3/4');
    expect(unicodeLine).toContain('Plugins 2');
    expect(unicodeLine).toContain('5 hosts need attention');

    const asciiLine = hostMatrixSummaryLines(matrix, false, true)[0]!;
    expect(asciiLine).toMatch(/^[\x20-\x7e]*$/);
    expect(asciiLine).toContain(' | ');

    const noRepo = makeSixHostMatrix({ root: null });
    const noRepoLine = hostMatrixSummaryLines(noRepo, false, false)[0]!;
    expect(noRepoLine).toContain('No workspace');
    expect(noRepoLine).toContain('1 host needs attention');
  });
});

describe('view-hosts.ts: rendering all 6 hosts across sizes and terminal modes', () => {
  it.each([
    { cols: 80, rows: 20, label: '80x20 stacked' },
    { cols: 100, rows: 24, label: '100x24 side-by-side' },
    { cols: 140, rows: 32, label: '140x32 wide side-by-side' },
  ])('renders all 6 hosts cleanly at $label in color, NO_COLOR, and --ascii', ({ cols, rows }) => {
    const matrix = makeSixHostMatrix();
    const geometry = shellGeometry(1, cols, rows)!;
    expect(geometry).not.toBeNull();

    // 1. Color mode
    const colorGrid = new Grid(cols, rows);
    const metrics = drawHostsView(colorGrid, geometry, {
      matrix,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    });
    expect(metrics).toEqual(hostsPaneMetrics(matrix, 0, geometry, false));

    const coloredOutput = Array.from({ length: rows }, (_, y) => colorGrid.row(y, true, 'truecolor')).join('\n');
    expect(coloredOutput).toContain('\x1b[');

    // 2. NO_COLOR mode (zero SGR codes, unmistakable non-color focus & cursor cues)
    const noColorOutput = Array.from({ length: rows }, (_, y) => colorGrid.row(y, false)).join('\n');
    expect(noColorOutput).not.toContain('\x1b[');
    expect(noColorOutput).toContain('[ACTIVE]');
    expect(noColorOutput).toContain('›');
    expect(noColorOutput).toContain('Host');
    expect(noColorOutput).toContain('Bootstrap');
    expect(noColorOutput).toContain('Local');
    expect(noColorOutput).toContain('Plugin');
    expect(noColorOutput).toContain('Claude Code');
    expect(noColorOutput).toContain('Codex');
    expect(noColorOutput).toContain('Gemini CLI');
    expect(noColorOutput).toContain('GitHub Copilot');
    // Semantic Unicode badges
    expect(noColorOutput).toContain('✔');
    expect(noColorOutput).toContain('▲');
    expect(noColorOutput).toContain('○');
    expect(noColorOutput).toContain('—');

    // Selecting row 5 (Cursor) brings Cursor into view even at 80x20 (where list viewport is 5 rows)
    const cursorGrid = new Grid(cols, rows);
    drawHostsView(cursorGrid, geometry, {
      matrix,
      selected: 5,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    });
    const cursorText = cursorGrid.lines().join('\n');
    expect(cursorText).toContain('Cursor');
    expect(cursorText).toContain('[planned]');

    // Verify Google Antigravity renders cleanly at 140x32 (full label) and 80x20 (full label in stacked)
    if (cols === 80 || cols === 140) {
      expect(noColorOutput).toContain('Google Antigravity');
    }

    // 3. --ascii mode: strictly printable ASCII only across EVERY row
    const asciiGrid = new Grid(cols, rows);
    drawHostsView(asciiGrid, geometry, {
      matrix,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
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
    expect(asciiText).toContain('+');
    expect(asciiText).toContain('!');
    expect(asciiText).toContain('o');
    expect(asciiText).toContain('-');
  });

  it('renders loading placeholder with spinner frame when loading and matrix is null', () => {
    const geometry = shellGeometry(1, 100, 24)!;

    const unicodeGrid = new Grid(100, 24);
    const unicodeMetrics = drawHostsView(unicodeGrid, geometry, {
      matrix: null,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      loading: true,
      spinnerTick: 3,
      ascii: false,
    });
    expect(unicodeMetrics).toEqual(hostsPaneMetrics(null, 0, geometry, false, true, 3));
    const unicodeText = unicodeGrid.lines().join('\n');
    expect(unicodeText).toContain(SPINNER_FRAMES.unicode[3]!);
    expect(unicodeText).toContain('Inspecting hosts…');
    expect(unicodeText).toContain('unavailable');

    const asciiGrid = new Grid(100, 24);
    drawHostsView(asciiGrid, geometry, {
      matrix: null,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      loading: true,
      spinnerTick: 2,
      ascii: true,
    });
    for (const line of asciiGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    expect(asciiGrid.lines().join('\n')).toContain(`${SPINNER_FRAMES.ascii[2]!} Inspecting hosts...`);
  });

  it('keeps side-by-side divider aligned with wide CJK/emoji paths and updates focus chrome between panes', () => {
    const matrix = makeSixHostMatrix({ wide: true });
    const geometry = shellGeometry(1, 100, 24)!;
    const grid = new Grid(100, 24);
    drawHostsView(grid, geometry, {
      matrix,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'pane',
      ascii: false,
    });

    const lines = grid.lines();
    // Divider column stays exact across every body row
    for (let y = geometry.list.top; y < geometry.list.top + geometry.list.height; y += 1) {
      expect(grid.cellAt(geometry.split!, y)?.text).toBe('│');
      expect(stringWidth(lines[y]!)).toBeLessThanOrEqual(100);
    }
    // Focus indicator moves to HOST DETAILS divider when focusedPane === 'pane'
    const dividerLine = lines[geometry.dividerRow]!;
    expect(dividerLine).toContain('HOST DETAILS [ACTIVE]');
    expect(dividerLine).not.toContain('HOSTS [ACTIVE]');
  });
});

describe('view-hosts.ts: host capability scoping in inspector and HostActionModal', () => {
  it('Copilot shows ONLY committed bootstrap actions and explicitly marks local workspace unsupported', () => {
    const matrix = makeSixHostMatrix();
    const copilot = matrix.hosts.find((row) => row.id === 'copilot')!;

    const detail = hostDetailLines(copilot, 72, false, { root: matrix.root })
      .map((line) => line.text)
      .join('\n');
    expect(detail).toContain('GitHub Copilot  [partial]');
    expect(detail).toContain('COMMITTED BOOTSTRAP (recommended)');
    expect(detail).toContain('.vscode/mcp.json');
    expect(detail).toContain('[conflict]');
    expect(detail).toContain('Not supported — GitHub Copilot uses Committed Bootstrap only');
    expect(detail).toContain('USER PLUGIN / BUNDLE');
    expect(detail).toContain('None');
    expect(detail).toContain('ia host copilot --commit');
    expect(detail).not.toContain('--user');
    expect(detail).not.toContain('ia project copilot');
    // Every action is strictly a bootstrap action
    expect(
      copilot.actions.every((action) => action.kind === 'bootstrap-apply' || action.kind === 'bootstrap-remove'),
    ).toBe(true);

    const modalGrid = new Grid(80, 20);
    drawHostActionModal(modalGrid, { row: copilot, selected: 0, ascii: false, color: false });
    const modalText = modalGrid.lines().join('\n');
    expect(modalText).toContain('GitHub Copilot — Choose Action');
    expect(modalText).toContain('2 actions');
    expect(modalText).toContain('(Recommended)');
    expect(modalText).toContain('ia host copilot --commit');
    expect(modalText).not.toContain('--user');
    expect(modalText).not.toContain('Register local');
  });

  it('Claude shows Committed Bootstrap (recommended), Local, Projection, and User Plugin (--user) actions', () => {
    const matrix = makeSixHostMatrix();
    const claude = matrix.hosts.find((row) => row.id === 'claude')!;

    const detail = hostDetailLines(claude, 72, false, { root: matrix.root })
      .map((line) => line.text)
      .join('\n');
    expect(detail).toContain('Claude Code  [supported]');
    expect(detail).toContain('COMMITTED BOOTSTRAP (recommended)');
    expect(detail).toContain('[create] CLAUDE.md (instructions)');
    expect(detail).toContain('[create] .mcp.json (mcp)');
    expect(detail).toContain('LOCAL WORKSPACE');
    expect(detail).toContain('MCP config: .mcp.json');
    expect(detail).toContain('Hooks: 2 authored @hook records bound');
    expect(detail).toContain('USER PLUGIN / BUNDLE');
    expect(detail).toContain('ia host claude --user [--local]');
    expect(detail).toContain('Apply committed bootstrap (Recommended)');
    expect(detail).toContain('ia host claude --commit');
    expect(detail).toContain('ia host claude --user --apply');
    expect(detail).toContain('ia project claude');

    // Selecting the user-plugin action in modal displays its exact command and `[user]` scope
    const userIdx = claude.actions.findIndex((action) => action.kind === 'user-plugin-apply');
    expect(userIdx).toBeGreaterThan(0);
    const modalGrid = new Grid(80, 20);
    drawHostActionModal(modalGrid, { row: claude, selected: userIdx, ascii: false, color: false });
    const modalText = modalGrid.lines().join('\n');
    expect(modalText).toContain('Command: ia host claude --user --apply');
    expect(modalText).toContain('Writes: user');
  });

  it('Gemini CLI and Antigravity show Committed Bootstrap + Local + Projection + read-only bundle guidance (NEVER --user)', () => {
    const matrix = makeSixHostMatrix();

    for (const [hostId, expectedBundle] of [
      ['gemini', 'hosts/gemini/ia'],
      ['antigravity', 'hosts/antigravity/ia'],
    ] as const) {
      const row = matrix.hosts.find((entry) => entry.id === hostId)!;
      const detail = hostDetailLines(row, 72, false, { root: matrix.root })
        .map((line) => line.text)
        .join('\n');

      expect(detail).toContain('COMMITTED BOOTSTRAP (recommended)');
      expect(detail).toContain('LOCAL WORKSPACE');
      expect(detail).toContain('USER PLUGIN / BUNDLE');
      expect(detail).toContain('(read-only)');
      expect(detail).toContain(expectedBundle);
      expect(detail).toContain(`ia host ${hostId} --commit`);
      expect(detail).toContain(`ia project ${hostId}`);
      expect(detail).not.toContain('--user');

      // Even when guidance is omitted on the row, fallback guidance names the bundle and never mentions --user
      const withoutGuidance: HostMatrixRow = {
        ...row,
        plugin: { ...row.plugin, guidance: null },
      };
      const fallbackDetail = hostDetailLines(withoutGuidance, 72, false, { root: matrix.root })
        .map((line) => line.text)
        .join('\n');
      expect(fallbackDetail).toContain(expectedBundle);
      expect(fallbackDetail).not.toContain('--user');

      const modalGrid = new Grid(80, 20);
      drawHostActionModal(modalGrid, { row, selected: 0, ascii: false, color: false });
      const modalText = modalGrid.lines().join('\n');
      expect(modalText).toContain(`ia host ${hostId} --commit`);
      expect(modalText).not.toContain('--user');
    }
  });

  it('Cursor shows planned status with 0 actions in inspector and modal', () => {
    const matrix = makeSixHostMatrix();
    const cursor = matrix.hosts.find((row) => row.id === 'cursor')!;

    const detail = hostDetailLines(cursor, 72, false, { root: matrix.root })
      .map((line) => line.text)
      .join('\n');
    expect(detail).toContain('Cursor  [planned]');
    expect(detail).toContain('Planned');
    expect(detail).toContain('None');
    expect(detail).toContain('No actions available (planned).');

    const modalGrid = new Grid(80, 20);
    const metrics = drawHostActionModal(modalGrid, { row: cursor, selected: 0, ascii: false, color: false });
    expect(metrics.contentHeight).toBe(0);
    const modalText = modalGrid.lines().join('\n');
    expect(modalText).toContain('Cursor — Choose Action');
    expect(modalText).toContain('0 actions');
    expect(modalText).toContain('No actions available (planned).');
    expect(modalText).toContain('esc back');
  });

  it('keeps other hosts and additional modes fully accessible when one or more hosts are already registered', () => {
    const matrix = makeSixHostMatrix();
    const claude = matrix.hosts.find((row) => row.id === 'claude')!;
    const codex = matrix.hosts.find((row) => row.id === 'codex')!;
    const gemini = matrix.hosts.find((row) => row.id === 'gemini')!;
    const antigravity = matrix.hosts.find((row) => row.id === 'antigravity')!;
    const copilot = matrix.hosts.find((row) => row.id === 'copilot')!;

    // Claude is registered locally and Codex has current Committed Bootstrap, yet:
    expect(claude.local.state).toBe('registered');
    expect(codex.bootstrap.state).toBe('current');

    // 1. Additional Claude modes remain available (bootstrap + projection + user plugin)
    const claudeKinds = claude.actions.map((action) => action.kind);
    expect(claudeKinds).toContain('bootstrap-apply');
    expect(claudeKinds).toContain('projection-refresh');
    expect(claudeKinds).toContain('user-plugin-apply');

    // 2. Every other active host stays accessible in the rendered matrix and inspector
    for (const host of [codex, gemini, antigravity, copilot]) {
      expect(host.actions.length).toBeGreaterThan(0);
      const detail = hostDetailLines(host, 72, false, { root: matrix.root })
        .map((line) => line.text)
        .join('\n');
      expect(detail).toContain('AVAILABLE ACTIONS');
      expect(detail).not.toContain('No actions available');
    }
  });

  it('shows workspace-absent notice cleanly when matrix.root is null', () => {
    const noRepo = makeSixHostMatrix({ root: null });
    const claude = noRepo.hosts.find((row) => row.id === 'claude')!;
    const copilot = noRepo.hosts.find((row) => row.id === 'copilot')!;

    const copilotDetail = hostDetailLines(copilot, 72, false, { root: null })
      .map((line) => line.text)
      .join('\n');
    expect(copilotDetail).toContain('Open a workspace for repo actions.');

    // Claude keeps user-scoped actions while also noting repo actions require a workspace
    const claudeDetail = hostDetailLines(claude, 72, false, { root: null })
      .map((line) => line.text)
      .join('\n');
    expect(claudeDetail).toContain('ia host claude --user --apply');
    expect(claudeDetail).toContain('Open a workspace for repo actions.');
  });
});

describe('view-hosts.ts: hostActionToOffer and runOfferInline compatibility', () => {
  it('converts repo and user HostActions to valid Offers with accurate writesTo and batchable flags', () => {
    const matrix = makeSixHostMatrix();
    const claude = matrix.hosts.find((row) => row.id === 'claude')!;
    const bootAction = claude.actions.find((action) => action.kind === 'bootstrap-apply')!;
    const userAction = claude.actions.find((action) => action.kind === 'user-plugin-apply')!;

    const bootOffer = hostActionToOffer(claude, bootAction);
    expect(bootOffer).toEqual({
      id: `host-action:${bootAction.id}`,
      answers: ['host'],
      title: `Claude Code — ${bootAction.title}`,
      explain: bootAction.explain,
      steps: [bootAction.fix],
      changes: bootAction.changes,
      group: 'setup',
      area: 'host',
      writesTo: ['repo'],
      batchable: true,
    });

    const userOffer = hostActionToOffer(claude, userAction);
    expect(userOffer.id).toBe(`host-action:${userAction.id}`);
    expect(userOffer.group).toBe('more');
    expect(userOffer.area).toBe('host');
    expect(userOffer.writesTo).toEqual(['user']);
    expect(userOffer.batchable).toBe(false);
  });

  it('executes converted HostAction offers through Decision 2 runOfferInline preview-apply flow', async () => {
    const matrix = makeSixHostMatrix();
    const claude = matrix.hosts.find((row) => row.id === 'claude')!;
    const bootAction = claude.actions.find((action) => action.kind === 'bootstrap-apply')!;
    const offer = hostActionToOffer(claude, bootAction);
    const state = makeMinimalConsoleState('/srv/ws/notes');

    // 1. Declining with bare '' (Enter) runs preview ONLY, zero write launches
    const declinedCalls: (readonly string[])[] = [];
    const declineSpawner: StreamingSpawner = async (_file, args, options) => {
      declinedCalls.push(args.slice(1));
      options.onLine?.('Plan: create CLAUDE.md and .mcp.json', 'stdout');
      return { exitCode: 0, aborted: false };
    };
    let barrierFired = false;
    const declined = await runOfferInline(offer, state, {
      spawn: declineSpawner,
      onConfirmReady: () => {
        barrierFired = true;
      },
      requestConsent: async () => '',
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/notes',
    });
    expect(barrierFired).toBe(true);
    expect(declined.phase).toBe('declined');
    expect(declinedCalls).toEqual([['host', 'claude', '--commit']]);

    // 2. Approving with fresh 'y' runs preview then exact confirmed apply argv
    const approvedCalls: (readonly string[])[] = [];
    const approveSpawner: StreamingSpawner = async (_file, args, options) => {
      approvedCalls.push(args.slice(1));
      options.onLine?.('ok', 'stdout');
      return { exitCode: 0, aborted: false };
    };
    const approved = await runOfferInline(offer, state, {
      spawn: approveSpawner,
      requestConsent: async (request) => {
        expect(request.hasPreview).toBe(true);
        expect(request.writesTo).toBe('repo');
        expect(request.command).toContain('--apply');
        return 'y';
      },
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/notes',
    });
    expect(approved.phase).toBe('done');
    expect(approved.completed).toBe(1);
    expect(approvedCalls).toEqual([
      ['host', 'claude', '--commit'],
      ['host', 'claude', '--commit', '--apply', '--yes'],
    ]);

    // 3. User-scoped Claude plugin offer runs on the running CLI copy (`writesTo: 'user'`)
    const userAction = claude.actions.find((action) => action.kind === 'user-plugin-apply')!;
    const userOffer = hostActionToOffer(claude, userAction);
    const userResult = await runOfferInline(userOffer, state, {
      spawn: approveSpawner,
      requestConsent: async (request) => {
        expect(request.copy).toBe('running');
        expect(request.writesTo).toBe('user');
        return 'yes';
      },
      resolveRepo: () => state.repo,
      env: {},
      cwd: '/srv/ws/notes',
    });
    expect(userResult.phase).toBe('done');
  });
});

describe('view-hosts.ts: hostsPaneMetrics clamping, HostActionModal at 80x20, and sanitization', () => {
  it('hostsPaneMetrics clamps overflowing panes to maxOffset and keeps non-overflowing panes at 0', () => {
    const matrix = makeSixHostMatrix();
    expect(hostsPaneMetrics(matrix, 0, null, false)).toEqual({ contentHeight: 0, viewportHeight: 0 });

    // Overflowing case at 80x20 (Claude detail inspector has ~25+ lines, viewportHeight is 7)
    const smallGeom = shellGeometry(1, 80, 20)!;
    const smallMetrics = hostsPaneMetrics(matrix, 0, smallGeom, false);
    expect(smallMetrics.contentHeight).toBeGreaterThan(smallMetrics.viewportHeight);
    const maxOffset = smallMetrics.contentHeight - smallMetrics.viewportHeight;
    let offset = 0;
    for (let i = 0; i < 100; i += 1) {
      offset = scrollBy(offset, 1, smallMetrics.contentHeight, smallMetrics.viewportHeight);
    }
    expect(offset).toBe(maxOffset);
    // Single Up press immediately decrements by 1 (zero overshoot)
    expect(scrollBy(offset, -1, smallMetrics.contentHeight, smallMetrics.viewportHeight)).toBe(maxOffset - 1);

    // Draw overflowing pane -> scrollbar renders at rightmost column
    const overflowGrid = new Grid(80, 20);
    const drawnMetrics = drawHostsView(overflowGrid, smallGeom, {
      matrix,
      selected: 0,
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

    // Non-overflowing case: tall viewport on Cursor (few detail lines) -> scrollBy stays strictly 0
    const tallGeom = shellGeometry(1, 140, 48)!;
    const tallMetrics = hostsPaneMetrics(matrix, 5, tallGeom, false);
    expect(tallMetrics.contentHeight).toBeLessThanOrEqual(tallMetrics.viewportHeight);
    expect(scrollBy(0, 10, tallMetrics.contentHeight, tallMetrics.viewportHeight)).toBe(0);
    expect(scrollBy(5, 1, tallMetrics.contentHeight, tallMetrics.viewportHeight)).toBe(0);
  });

  it('HostActionModal fits cleanly at 80x20, clears background opaquely, scrolls, and never suggests bare Enter writes', () => {
    const matrix = makeSixHostMatrix();
    const claude = matrix.hosts.find((row) => row.id === 'claude')!;
    const grid = new Grid(80, 20);
    for (let y = 0; y < 20; y += 1) grid.put(0, y, 'BACKGROUND_NOISE_'.repeat(6));

    const metrics = drawHostActionModal(grid, {
      row: claude,
      selected: 0,
      scroll: 0,
      ascii: false,
      color: true,
    });
    expect(metrics).toEqual(hostActionModalMetrics(80, 20, claude.actions.length, 0, 0));
    expect(metrics.rect.x).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.y).toBeGreaterThanOrEqual(0);
    expect(metrics.rect.x + metrics.rect.width).toBeLessThanOrEqual(80);
    expect(metrics.rect.y + metrics.rect.height).toBeLessThanOrEqual(20);

    // Opaque interior clearing
    for (let y = metrics.rect.y + 1; y < metrics.rect.y + metrics.rect.height - 1; y += 1) {
      const interior = grid.lines()[y]!.slice(metrics.rect.x + 1, metrics.rect.x + metrics.rect.width - 1);
      expect(interior).not.toContain('BACKGROUND');
    }

    const plain = grid.lines().join('\n');
    expect(plain).toContain('Claude Code — Choose Action');
    expect(plain).toContain('(Recommended)');
    expect(plain).toContain(`Command: ${displayFix(claude.actions[0]!.fix)}`);
    expect(plain).toContain('Writes: repo');
    expect(plain).toContain('↑↓ choose · enter preview · esc back');
    // NEVER suggests bare Enter writes, applies, or confirms directly
    expect(plain).not.toMatch(/enter (?:to )?(?:apply|write|confirm|run)\b/i);

    // Verify scrolling with > 8 actions overflows cleanly and renders scrollbar
    const manyActions: HostAction[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `claude:action-${idx}`,
      hostId: 'claude',
      kind: 'bootstrap-apply',
      title: `Action item ${idx + 1}`,
      explain: `Explains action ${idx + 1}`,
      recommended: idx === 0,
      fix: mustFix(['host', 'claude', '--commit'], 'repo'),
      changes: ['CLAUDE.md'],
    }));
    const overflowRow: HostMatrixRow = { ...claude, actions: manyActions };
    const scrollGrid = new Grid(80, 20);
    const scrollMetrics = drawHostActionModal(scrollGrid, {
      row: overflowRow,
      selected: 11,
      scroll: 0,
      ascii: false,
      color: false,
    });
    expect(scrollMetrics.maxOffset).toBeGreaterThan(0);
    expect(scrollMetrics.clampedOffset).toBe(scrollMetrics.maxOffset);
    expect(scrollGrid.lines().join('\n')).toContain('Action item 12');

    // Verify --ascii mode & pasteSuppressed footer
    const asciiGrid = new Grid(80, 20);
    drawHostActionModal(asciiGrid, {
      row: claude,
      selected: 0,
      scroll: 0,
      ascii: true,
      color: false,
      pasteSuppressed: true,
    });
    const asciiLines = asciiGrid.lines();
    for (const line of asciiLines) expect(line).toMatch(/^[\x20-\x7e]*$/);
    const asciiText = asciiLines.join('\n');
    expect(asciiText).toContain('Claude Code - Choose Action');
    expect(asciiText).toContain('Paste suppressed');
  });

  it('sanitizes control characters and ANSI escapes in host paths, details, guidance, and actions', () => {
    const matrix = makeSixHostMatrix();
    const evil = '\x1b[31mRED\x1b[0m\x07\x9b2J\tline\nbreak\rcr';
    const hostileRow: HostMatrixRow = {
      ...matrix.hosts[0]!,
      label: `Claude ${evil}`,
      bootstrap: {
        ...matrix.hosts[0]!.bootstrap,
        summary: `summary ${evil}`,
        files: [{ path: `/repo/${evil}/.mcp.json`, kind: 'mcp', action: 'create' }],
        pinnedDoorVersion: `3.13.1${evil}`,
        detail: `detail ${evil}`,
      },
      local: {
        ...matrix.hosts[0]!.local,
        mcpPath: `/local/${evil}/.mcp.json`,
        hooksSummary: `hooks ${evil}`,
        detail: `local-detail ${evil}`,
      },
      plugin: {
        ...matrix.hosts[0]!.plugin,
        summary: `plugin ${evil}`,
        guidance: `guide ${evil}`,
      },
      actions: [
        {
          ...matrix.hosts[0]!.actions[0]!,
          title: `Action ${evil}`,
          explain: `Explain ${evil}`,
          changes: [`/change/${evil}`],
        },
      ],
    };
    const hostileMatrix: HostMatrix = { ...matrix, hosts: [hostileRow] };
    const geometry = shellGeometry(1, 100, 24)!;

    // Unicode NO_COLOR view & modal
    const uniGrid = new Grid(100, 24);
    drawHostsView(uniGrid, geometry, {
      matrix: hostileMatrix,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: false,
    });
    const uniModal = new Grid(80, 20);
    drawHostActionModal(uniModal, { row: hostileRow, selected: 0, ascii: false, color: false });

    for (const grid of [uniGrid, uniModal]) {
      for (let y = 0; y < grid.rows; y += 1) {
        const plainRow = grid.row(y, false);
        expect(plainRow).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      }
      expect(grid.lines().join('\n')).toContain('\uFFFD');
    }

    // ASCII view & modal: strictly printable ASCII only, controls replaced by '?'
    const asciiGrid = new Grid(100, 24);
    drawHostsView(asciiGrid, geometry, {
      matrix: hostileMatrix,
      selected: 0,
      scroll: { list: 0, pane: 0 },
      focusedPane: 'list',
      ascii: true,
    });
    const asciiModal = new Grid(80, 20);
    drawHostActionModal(asciiModal, { row: hostileRow, selected: 0, ascii: true, color: false });

    for (const grid of [asciiGrid, asciiModal]) {
      for (const line of grid.lines()) {
        expect(line).toMatch(/^[\x20-\x7e]*$/);
      }
      expect(grid.lines().join('\n')).toContain('?');
    }

    // Direct hostDetailLines output also contains zero raw control chars
    const detailText = hostDetailLines(hostileRow, 70, false)
      .map((line) => line.text)
      .join('\n');
    expect(detailText).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(detailText).toContain('\uFFFD');
  });

  it('integrates cleanly with live collectHostMatrix output across all 6 hosts in Unicode and --ascii', () => {
    const live = collectHostMatrix({
      root: null,
      env: {},
      home: null,
      version: '3.13.1',
      packageRoot: '/nonexistent-package-root',
      userHome: '/nonexistent-user-home',
    });
    expect(live.hosts.map((row) => row.id)).toEqual(['claude', 'codex', 'gemini', 'antigravity', 'copilot', 'cursor']);

    const geometry = shellGeometry(1, 100, 24)!;
    for (const [index, row] of live.hosts.entries()) {
      const asciiGrid = new Grid(100, 24);
      drawHostsView(asciiGrid, geometry, {
        matrix: live,
        selected: index,
        scroll: { list: 0, pane: 0 },
        focusedPane: 'list',
        ascii: true,
      });
      for (const line of asciiGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);

      const modalGrid = new Grid(80, 20);
      drawHostActionModal(modalGrid, { row, selected: 0, ascii: true, color: false });
      for (const line of modalGrid.lines()) expect(line).toMatch(/^[\x20-\x7e]*$/);

      const detail = hostDetailLines(row, 70, false, { root: live.root })
        .map((line) => line.text)
        .join('\n');
      if (row.id === 'gemini' || row.id === 'antigravity') {
        expect(detail).toContain(`hosts/${row.id}/ia`);
        expect(detail).not.toContain('--user');
      }
      if (row.id === 'cursor') {
        expect(detail).toContain('No actions available (planned).');
      }
    }
  });
});
