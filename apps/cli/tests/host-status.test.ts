/**
 * Unified host status matrix (`host-status.ts`), `ia host status`, and TTY-gated `ia host` picker (Stage B / M3).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { COPILOT_FOLDER } from '@inventarch/distribution/hosts';
import { parseArguments } from '../src/args.js';
import { findCommand } from '../src/commands.js';
import type { Context } from '../src/consumer.js';
import type { HostPromptSelect } from '../src/host.js';
import { runHost } from '../src/host.js';
import type { HostAction, HostMatrixRow } from '../src/host-status.js';
import { collectHostMatrix, hostStatusEnvelope, renderHostMatrix } from '../src/host-status.js';
import { writeMarketplaceRecord } from '../src/marketplace-record.js';
import type { SelectPromptOptions } from '../src/prompts.js';
import { resolveCapabilities } from '../src/render.js';
import { host, initialized, put } from './host-fixture.js';
import { cleanup, cli, makeHost, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 180_000 });
afterAll(cleanup, 120_000);

const findRow = (hosts: readonly HostMatrixRow[], id: string): HostMatrixRow => {
  const found = hosts.find((row) => row.id === id);
  expect(found, `missing host row ${id}`).toBeDefined();
  return found!;
};

function makeContext(
  argv: readonly string[],
  options: Parameters<typeof makeHost>[0] = {},
): { readonly context: Context; readonly prompts: string[] } {
  const prompts: string[] = [];
  const h = makeHost({ ...options, prompts });
  const command = findCommand('host')!;
  const args = parseArguments(argv, command.grammar);
  const json = args.flag('json');
  const caps = resolveCapabilities(h.stdout, {
    ...(args.flag('color') ? { color: true } : args.flag('no-color') ? { color: false } : {}),
    ...(args.flag('ascii') ? { ascii: true } : {}),
    json,
  });
  return { context: { host: h, command, args, caps, json }, prompts };
}

describe('collectHostMatrix capability scoping and read-only observation', () => {
  it('enforces M3 host restrictions: Copilot bootstrap-only, --user Claude-only, Gemini/Antigravity read-only bundles, Cursor planned', async () => {
    const { root, env } = await initialized();
    const userHome = scratch('matrix-user-home');
    const matrix = collectHostMatrix({
      root,
      env,
      version: '3.13.1',
      packageRoot: cli,
      userHome,
    });

    expect(matrix.hosts.map((row) => row.id)).toEqual([
      'claude',
      'codex',
      'gemini',
      'antigravity',
      'copilot',
      'cursor',
    ]);

    // Copilot: committed bootstrap ONLY (never local, never projection, never --user).
    const copilot = findRow(matrix.hosts, 'copilot');
    expect(copilot.bootstrap).toMatchObject({ supported: true, state: 'absent' });
    expect(copilot.local).toMatchObject({ supported: false, state: 'unsupported', summary: 'bootstrap only' });
    expect(copilot.plugin).toMatchObject({ supported: false, bundleAvailable: false, state: 'none' });
    expect(copilot.actions.map((a) => a.kind)).toEqual(['bootstrap-apply']);
    expect(copilot.actions[0]).toMatchObject({
      recommended: true,
      fix: { program: 'ia', argv: ['host', 'copilot', '--commit'], flow: 'preview-apply', writesTo: 'repo' },
    });

    // Claude: bootstrap (recommended), local, and user plugin (--user).
    const claude = findRow(matrix.hosts, 'claude');
    expect(claude.bootstrap).toMatchObject({ supported: true, state: 'absent' });
    expect(claude.local).toMatchObject({ supported: true, state: 'absent', mcpPath: '.mcp.json' });
    expect(claude.plugin).toMatchObject({ supported: true, bundleAvailable: true, state: 'absent' });
    expect(claude.actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply', 'user-plugin-apply']);
    expect(claude.actions.find((a) => a.kind === 'bootstrap-apply')!.recommended).toBe(true);
    expect(claude.actions.find((a) => a.kind === 'user-plugin-apply')!.fix).toMatchObject({
      program: 'ia',
      argv: ['host', 'claude', '--user', '--apply'],
      flow: 'preview-apply',
      writesTo: 'user',
    });

    // Codex: bootstrap + local only, no user plugin or bundle.
    const codex = findRow(matrix.hosts, 'codex');
    expect(codex.plugin).toMatchObject({ supported: false, bundleAvailable: false, state: 'none' });
    expect(codex.actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply']);

    // Gemini & Antigravity: read-only bundle status with marketplace guidance, NEVER --user actions!
    for (const [id, bundle] of [
      ['gemini', 'hosts/gemini/ia'],
      ['antigravity', 'hosts/antigravity/ia'],
    ] as const) {
      const row = findRow(matrix.hosts, id);
      expect(row.plugin).toMatchObject({ supported: false, bundleAvailable: true, state: 'absent' });
      expect(row.plugin.guidance).toContain(bundle);
      expect(row.plugin.guidance).not.toContain('--user');
      expect(row.actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply']);
      expect(row.actions.every((a) => !a.fix.argv.includes('--user'))).toBe(true);
    }

    // Cursor: planned with 0 actions.
    const cursor = findRow(matrix.hosts, 'cursor');
    expect(cursor.status).toBe('planned');
    expect(cursor.bootstrap).toMatchObject({ supported: false, state: 'planned' });
    expect(cursor.local).toMatchObject({ supported: false, state: 'planned' });
    expect(cursor.plugin).toMatchObject({ supported: false, bundleAvailable: false, state: 'none' });
    expect(cursor.actions).toEqual([]);

    // Strictly read-only: nothing written to workspace or IA home.
    expect(existsSync(resolve(root, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(resolve(root, '.mcp.json'))).toBe(false);
    expect(existsSync(resolve(root, '.vscode/mcp.json'))).toBe(false);
  });

  it('keeps other hosts and additional modes available even after registering Claude locally', async () => {
    const { root, env } = await initialized();
    const applied = await host(root, env, 'claude', '--apply', '--yes');
    expect(applied.exitCode, applied.stdout).toBe(0);

    const matrix = collectHostMatrix({
      root,
      env,
      version: '3.13.1',
      packageRoot: cli,
      userHome: scratch('multi-host-user'),
    });

    const claude = findRow(matrix.hosts, 'claude');
    expect(claude.local.state).toBe('registered');
    expect(claude.local.files.some((f) => f.path === '.mcp.json')).toBe(true);
    expect(claude.local.files.some((f) => f.path === '.claude/rules/ia-workspace.md')).toBe(true);
    // Additional Claude modes (bootstrap-apply, local-apply, local-remove, projection-refresh, user-plugin-apply) stay available.
    expect(claude.actions.map((a) => a.kind)).toEqual([
      'bootstrap-apply',
      'local-apply',
      'local-remove',
      'projection-refresh',
      'user-plugin-apply',
    ]);

    // Every other active host still exposes its own actions!
    expect(findRow(matrix.hosts, 'codex').actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply']);
    expect(findRow(matrix.hosts, 'gemini').actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply']);
    expect(findRow(matrix.hosts, 'antigravity').actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'local-apply']);
    expect(findRow(matrix.hosts, 'copilot').actions.map((a) => a.kind)).toEqual(['bootstrap-apply']);
  });

  it('detects bootstrap current, outdated (older door pin), conflict, and non-bootstrap markdown accurately', async () => {
    const { root, env } = await initialized();

    // Pre-existing user-authored CLAUDE.md without bootstrap block is still 'absent' (not outdated, no bootstrap-remove).
    put(root, 'CLAUDE.md', '# Our project notes\n');
    const before = collectHostMatrix({ root, env, version: '3.13.1', packageRoot: cli, userHome: scratch('bs-u1') });
    const claudeBefore = findRow(before.hosts, 'claude');
    expect(claudeBefore.bootstrap.state).toBe('absent');
    expect(claudeBefore.actions.some((a) => a.kind === 'bootstrap-remove')).toBe(false);

    // Apply Copilot committed bootstrap -> 'current' with pinnedDoorVersion + bootstrap-remove offered.
    const appliedCopilot = await run(['host', 'copilot', '--commit', '--apply', '--yes', '--root', root, '--json'], {
      env,
    });
    expect(appliedCopilot.exitCode, appliedCopilot.stdout).toBe(0);
    const doorVersion = (JSON.parse(appliedCopilot.stdout) as { door: string }).door.slice(
      '@inventarch/mcp-door@'.length,
    );

    const current = collectHostMatrix({
      root,
      env,
      version: doorVersion,
      packageRoot: cli,
      userHome: scratch('bs-u2'),
    });
    const copilotCurrent = findRow(current.hosts, 'copilot');
    expect(copilotCurrent.bootstrap.state).toBe('current');
    expect(copilotCurrent.bootstrap.pinnedDoorVersion).toBe(doorVersion);
    expect(copilotCurrent.actions.map((a) => a.kind)).toEqual(['bootstrap-apply', 'bootstrap-remove']);
    expect(copilotCurrent.actions.find((a) => a.kind === 'bootstrap-apply')!.recommended).toBe(false);

    // Observe the same Copilot bootstrap with a newer CLI version -> 'outdated' and recommended again!
    const outdated = collectHostMatrix({ root, env, version: '99.0.0', packageRoot: cli, userHome: scratch('bs-u3') });
    const copilotOutdated = findRow(outdated.hosts, 'copilot');
    expect(copilotOutdated.bootstrap.state).toBe('outdated');
    expect(copilotOutdated.bootstrap.pinnedDoorVersion).toBe(doorVersion);
    expect(copilotOutdated.actions.find((a) => a.kind === 'bootstrap-apply')!.recommended).toBe(true);
    expect(copilotOutdated.actions.some((a) => a.kind === 'bootstrap-remove')).toBe(true);

    // Unmanaged `ia` server in `.mcp.json` -> bootstrap 'conflict' without throwing.
    put(root, '.mcp.json', JSON.stringify({ mcpServers: { ia: { command: 'custom-server' } } }) + '\n');
    const conflicted = collectHostMatrix({
      root,
      env,
      version: doorVersion,
      packageRoot: cli,
      userHome: scratch('bs-u4'),
    });
    const claudeConflict = findRow(conflicted.hosts, 'claude');
    expect(claudeConflict.bootstrap.state).toBe('conflict');
    expect(claudeConflict.bootstrap.detail).toContain('ia');
  });

  it('detects local stale and projection drift, Claude user plugin installed/outdated, and Gemini/Antigravity bundles', async () => {
    const { root, env } = await initialized();
    const userHome = scratch('detect-user-home');

    // Register Claude locally then edit projected file -> 'drift'.
    expect((await host(root, env, 'claude', '--apply', '--yes')).exitCode).toBe(0);
    const rulesPath = resolve(root, '.claude/rules/ia-workspace.md');
    writeFileSync(rulesPath, readFileSync(rulesPath, 'utf8') + '\n# hand edit\n');

    // Record Claude marketplace plugin for current vs older version.
    writeMarketplaceRecord(env.IA_HOST_HOME, 'ia@inventarch', '3.13.1', '2026-12-30T00:00:00.000Z');

    // Create read-only Gemini & Antigravity bundle markers.
    mkdirSync(join(userHome, '.gemini', 'extensions', 'ia'), { recursive: true });
    mkdirSync(join(userHome, '.gemini', 'config', 'plugins', 'ia'), { recursive: true });

    const matrix = collectHostMatrix({ root, env, version: '3.13.1', packageRoot: cli, userHome });
    const claude = findRow(matrix.hosts, 'claude');
    expect(claude.local.state).toBe('drift');
    expect(claude.local.hooksSummary).not.toBeNull();
    expect(claude.local.detail).not.toBeNull();
    const driftedAscii = renderHostMatrix(matrix, { color: false, ascii: true, width: 80 });
    expect(/^[\x20-\x7e\r\n]*$/.test(driftedAscii), `Non-ASCII in drifted renderHostMatrix: ${driftedAscii}`).toBe(
      true,
    );
    expect(driftedAscii).toContain(' | ');
    expect(claude.plugin).toMatchObject({ supported: true, bundleAvailable: true, state: 'installed' });
    expect(claude.actions.map((a) => a.kind)).toContain('user-plugin-remove');
    expect(claude.actions.map((a) => a.kind)).toContain('projection-refresh');

    expect(findRow(matrix.hosts, 'gemini').plugin).toMatchObject({
      supported: false,
      bundleAvailable: true,
      state: 'detected',
    });
    expect(findRow(matrix.hosts, 'antigravity').plugin).toMatchObject({
      supported: false,
      bundleAvailable: true,
      state: 'detected',
    });

    // Version mismatch makes Claude plugin 'outdated', and tampering .mcp.json makes local 'stale'.
    put(root, '.mcp.json', JSON.stringify({ mcpServers: { 'ia-workspace': { command: 'tampered' } } }) + '\n');
    const stale = collectHostMatrix({ root, env, version: '4.0.0', packageRoot: cli, userHome });
    expect(findRow(stale.hosts, 'claude').local.state).toBe('stale');
    expect(findRow(stale.hosts, 'claude').plugin.state).toBe('outdated');
  });

  it('omits repo actions outside a workspace while retaining Claude user-scoped actions', () => {
    const home = scratch('no-ws-home');
    const matrix = collectHostMatrix({
      root: null,
      env: { IA_HOME: home },
      version: '3.13.1',
      packageRoot: cli,
      userHome: scratch('no-ws-user'),
    });

    expect(matrix.root).toBeNull();
    expect(findRow(matrix.hosts, 'claude').bootstrap.state).toBe('unavailable');
    expect(findRow(matrix.hosts, 'claude').local.state).toBe('unavailable');
    expect(findRow(matrix.hosts, 'claude').actions.map((a) => a.kind)).toEqual(['user-plugin-apply']);
    for (const id of ['codex', 'gemini', 'antigravity', 'copilot', 'cursor']) {
      expect(findRow(matrix.hosts, id).actions, id).toEqual([]);
    }
  });

  it('renders human matrix cleanly in Unicode and strict printable ASCII', async () => {
    const { root, env } = await initialized();
    const matrix = collectHostMatrix({ root, env, version: '3.13.1', packageRoot: cli, userHome: scratch('render-u') });
    const ascii = renderHostMatrix(matrix, { color: false, ascii: true, width: 80 });
    expect(ascii).toContain('Claude Code');
    expect(ascii).toContain('GitHub Copilot');
    expect(ascii).toContain('Cursor');
    expect(/^[\x20-\x7e\r\n]*$/.test(ascii), `Non-ASCII in renderHostMatrix: ${ascii}`).toBe(true);

    const envelope = hostStatusEnvelope(matrix);
    expect(envelope).toMatchObject({
      version: 1,
      command: 'host',
      action: 'status',
      root,
      cliVersion: '3.13.1',
    });
    expect(envelope.hosts).toHaveLength(6);
  });
});

describe('ia host status CLI verb', () => {
  it('outputs human and --json status inside and outside a workspace', async () => {
    const { root, env } = await initialized();

    const insideJson = await run(['host', 'status', '--root', root, '--json'], { env });
    expect(insideJson.exitCode, insideJson.stdout + insideJson.stderr).toBe(0);
    const body = JSON.parse(insideJson.stdout) as ReturnType<typeof hostStatusEnvelope>;
    expect(body).toMatchObject({
      version: 1,
      command: 'host',
      action: 'status',
      root: realpathSync(root),
    });
    expect(body.hosts.map((h) => h.id)).toEqual(['claude', 'codex', 'gemini', 'antigravity', 'copilot', 'cursor']);

    const insideHuman = await run(['host', 'status', '--root', root], { env });
    expect(insideHuman.exitCode, insideHuman.stderr).toBe(0);
    expect(insideHuman.stdout).toContain('Claude Code');
    expect(insideHuman.stdout).toContain('GitHub Copilot');
    expect(insideHuman.stdout).toContain('hosts/gemini/ia');
    expect(insideHuman.stdout).toContain('hosts/antigravity/ia');

    // Outside any workspace: does NOT refuse; exits 0 with root: null and only user-scoped actions.
    const outsideDir = scratch('host-status-outside');
    const outsideJson = await run(['host', 'status', '--json'], { cwd: outsideDir, env });
    expect(outsideJson.exitCode, outsideJson.stdout + outsideJson.stderr).toBe(0);
    const outsideBody = JSON.parse(outsideJson.stdout) as ReturnType<typeof hostStatusEnvelope>;
    expect(outsideBody.root).toBeNull();
    expect(findRow(outsideBody.hosts, 'claude').actions.map((a) => a.kind)).toEqual(['user-plugin-apply']);
    expect(findRow(outsideBody.hosts, 'copilot').actions).toEqual([]);

    // Explicit invalid --root refuses cleanly (exit 3, IA-DB-ROOT-INVALID).
    const badRoot = resolve(outsideDir, 'does-not-exist');
    const invalid = await run(['host', 'status', '--root', badRoot, '--json'], { cwd: outsideDir, env });
    expect(invalid.exitCode).toBe(3);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ ok: false, code: 'IA-DB-ROOT-INVALID' });
  });

  it('refuses write and action flags on ia host status with exit 2', async () => {
    const { root, env } = await initialized();
    const cases: readonly (readonly string[])[] = [
      ['host', 'status', '--apply', '--yes'],
      ['host', 'status', '--apply'],
      ['host', 'status', '--commit'],
      ['host', 'status', '--user'],
      ['host', 'status', '--local'],
      ['host', 'status', '--remove'],
      ['host', 'status', '--context', 'x/y'],
      ['host', 'status', '--actor', 'demo'],
    ];
    for (const argv of cases) {
      const result = await run([...argv, '--root', root, '--json'], { env });
      expect(result.exitCode, argv.join(' ')).toBe(2);
      expect(JSON.parse(result.stdout), argv.join(' ')).toMatchObject({ ok: false, code: 'IA-CLI-USAGE' });
    }
  });
});

describe('bare ia host picker eligibility matrix and interactive flow', () => {
  it('NEVER launches a picker and exits 2 under CI, redirected stdin/stdout, TERM=dumb, IA_NO_CONSOLE=1, or --json', async () => {
    const { root, env } = await initialized();
    const cases: readonly {
      readonly name: string;
      readonly argv?: readonly string[];
      readonly opts: Parameters<typeof makeHost>[0];
    }[] = [
      { name: 'CI=1', opts: { cwd: root, env: { ...env, CI: '1' }, isTTY: true, interactive: true } },
      { name: 'CI=true', opts: { cwd: root, env: { ...env, CI: 'true' }, isTTY: true, interactive: true } },
      { name: 'piped stdin (interactive: false)', opts: { cwd: root, env, isTTY: true, interactive: false } },
      { name: 'piped stdout (isTTY: false)', opts: { cwd: root, env, isTTY: false, interactive: true } },
      { name: 'both piped', opts: { cwd: root, env, isTTY: false, interactive: false } },
      { name: 'TERM=dumb', opts: { cwd: root, env: { ...env, TERM: 'dumb' }, isTTY: true, interactive: true } },
      {
        name: 'IA_NO_CONSOLE=1',
        opts: { cwd: root, env: { ...env, IA_NO_CONSOLE: '1' }, isTTY: true, interactive: true },
      },
      {
        name: '--json on eligible TTY',
        argv: ['host', '--json'],
        opts: { cwd: root, env, isTTY: true, interactive: true },
      },
    ];

    for (const scenario of cases) {
      const result = await run(scenario.argv ?? ['host'], scenario.opts);
      expect(result.exitCode, scenario.name).toBe(2);
      if (scenario.argv?.includes('--json')) {
        expect(JSON.parse(result.stdout), scenario.name).toMatchObject({ ok: false, code: 'IA-CLI-USAGE' });
      } else {
        expect(result.stderr, scenario.name).toContain('IA-CLI-USAGE');
      }
      // Also verify directly through runHost that an injected select spy is NEVER invoked.
      const selectSpy = vi.fn();
      const { context } = makeContext(scenario.argv ? scenario.argv.slice(1) : [], scenario.opts);
      await expect(runHost(context, { select: selectSpy }), scenario.name).rejects.toThrow(/ia host takes/);
      expect(selectSpy, scenario.name).not.toHaveBeenCalled();
    }

    // Bare ia host with action flags also exits 2 even on an eligible TTY without launching the picker.
    for (const flag of [
      ['--apply', '--yes'],
      ['--commit'],
      ['--user'],
      ['--remove'],
      ['--local'],
      ['--context', 'a/b'],
      ['--actor', 'demo'],
    ]) {
      const selectSpy = vi.fn();
      const { context } = makeContext(flag, { cwd: root, env, isTTY: true, interactive: true });
      await expect(runHost(context, { select: selectSpy }), flag.join(' ')).rejects.toThrow();
      expect(selectSpy, flag.join(' ')).not.toHaveBeenCalled();
    }
  });

  it('on eligible TTY picks host -> capability-scoped action -> runs preview/confirm cleanly (decline writes nothing, y applies)', async () => {
    const { root, env } = await initialized();

    // 1. Pick Copilot -> verify only bootstrap-apply is offered -> decline with bare Enter -> zero files written!
    const offeredCopilotActions: string[][] = [];
    const selectCopilot: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      if (offeredCopilotActions.length === 0) {
        offeredCopilotActions.push([]);
        const row = opts.items.find((i) => (i.value as unknown as HostMatrixRow).id === 'copilot');
        return row?.value ?? null;
      }
      const actions = opts.items.map((i) => i.value as unknown as HostAction);
      offeredCopilotActions[0] = actions.map((a) => a.kind);
      return opts.items[0]?.value ?? null;
    };

    const declined = makeContext(['--root', root], {
      cwd: root,
      env,
      isTTY: true,
      interactive: true,
      answers: [''], // bare Enter must decline!
    });
    const declinedResult = await runHost(declined.context, { select: selectCopilot });
    expect(declinedResult.exitCode).toBe(0);
    expect(declinedResult.stdout).toContain('Nothing was written.');
    expect(declined.prompts.join('')).toContain('Write this committed bootstrap? [y/N]');
    expect(offeredCopilotActions[0]).toEqual(['bootstrap-apply']);
    expect(existsSync(resolve(root, `${COPILOT_FOLDER}/copilot-instructions.md`))).toBe(false);
    expect(existsSync(resolve(root, '.vscode/mcp.json'))).toBe(false);

    // 2. Pick Copilot -> bootstrap-apply -> confirm with fresh 'y' -> writes committed bootstrap!
    let step = 0;
    const selectCopilotApply: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      step += 1;
      if (step === 1) {
        const row = opts.items.find((i) => (i.value as unknown as HostMatrixRow).id === 'copilot');
        return row?.value ?? null;
      }
      return opts.items[0]?.value ?? null;
    };
    const confirmed = makeContext(['--root', root], {
      cwd: root,
      env,
      isTTY: true,
      interactive: true,
      answers: ['y'],
    });
    const confirmedResult = await runHost(confirmed.context, { select: selectCopilotApply });
    expect(confirmedResult.exitCode).toBe(0);
    expect(confirmedResult.stdout).toContain('Wrote the committed IA bootstrap for GitHub Copilot');
    expect(existsSync(resolve(root, `${COPILOT_FOLDER}/copilot-instructions.md`))).toBe(true);
    expect(existsSync(resolve(root, '.vscode/mcp.json'))).toBe(true);

    // 3. Pick Claude -> local-apply -> confirm with 'yes' -> registers Claude locally, then pick projection-refresh -> confirm 'y'.
    let claudeStep = 0;
    const selectClaudeLocal: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      claudeStep += 1;
      if (claudeStep === 1) {
        const row = opts.items.find((i) => (i.value as unknown as HostMatrixRow).id === 'claude');
        return row?.value ?? null;
      }
      const action = opts.items.find((i) => (i.value as unknown as HostAction).kind === 'local-apply');
      return action?.value ?? null;
    };
    const claudeLocal = makeContext(['--root', root], {
      cwd: root,
      env,
      isTTY: true,
      interactive: true,
      answers: ['yes'],
    });
    const claudeLocalResult = await runHost(claudeLocal.context, { select: selectClaudeLocal });
    expect(claudeLocalResult.exitCode).toBe(0);
    expect(claudeLocal.prompts.join('')).toContain('Apply this host registration? [y/N]');
    expect(existsSync(resolve(root, '.mcp.json'))).toBe(true);

    let projectStep = 0;
    const selectProjectionRefresh: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      projectStep += 1;
      if (projectStep === 1) {
        const row = opts.items.find((i) => (i.value as unknown as HostMatrixRow).id === 'claude');
        return row?.value ?? null;
      }
      const action = opts.items.find((i) => (i.value as unknown as HostAction).kind === 'projection-refresh');
      return action?.value ?? null;
    };
    const refreshed = makeContext(['--root', root], {
      cwd: root,
      env,
      isTTY: true,
      interactive: true,
      answers: ['y'],
    });
    const refreshResult = await runHost(refreshed.context, { select: selectProjectionRefresh });
    expect(refreshResult.exitCode).toBe(0);
    expect(refreshed.prompts.join('')).toContain('Apply this projection? [y/N]');

    // Clean up Copilot bootstrap file before next check.
    rmSync(resolve(root, `${COPILOT_FOLDER}/copilot-instructions.md`));
  });

  it('cancels cleanly when Esc/Ctrl-C cancels host selection or action selection', async () => {
    const { root, env } = await initialized();

    // Cancel on step 1 (host picker).
    let cancelHostCalls = 0;
    const cancelHost: HostPromptSelect = async () => {
      cancelHostCalls += 1;
      return null;
    };
    const first = makeContext(['--root', root], { cwd: root, env, isTTY: true, interactive: true });
    const firstResult = await runHost(first.context, { select: cancelHost });
    expect(firstResult.exitCode).toBe(0);
    expect(firstResult.stdout).toContain('Cancelled. Nothing was changed.');
    expect(cancelHostCalls).toBe(1);

    // Cancel on step 2 (action picker).
    let calls = 0;
    const cancelAction: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      calls += 1;
      if (calls === 1) {
        const row = opts.items.find((i) => (i.value as unknown as HostMatrixRow).id === 'claude');
        return row?.value ?? null;
      }
      return null;
    };
    const second = makeContext(['--root', root], { cwd: root, env, isTTY: true, interactive: true });
    const secondResult = await runHost(second.context, { select: cancelAction });
    expect(secondResult.exitCode).toBe(0);
    expect(secondResult.stdout).toContain('Cancelled. Nothing was changed.');
    expect(calls).toBe(2);
    expect(existsSync(resolve(root, '.mcp.json'))).toBe(false);
    expect(existsSync(resolve(root, 'CLAUDE.md'))).toBe(false);
  });

  it('keeps interactive picker titles, subtitles, and hints strictly printable ASCII under --ascii', async () => {
    const outsideDir = scratch('picker-ascii-outside');
    const captured: { readonly title: string; readonly subtitle?: string | undefined; readonly hints: string[] }[] = [];
    let step = 0;
    const captureAscii: HostPromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      step += 1;
      captured.push({
        title: opts.title,
        subtitle: opts.subtitle,
        hints: opts.items.flatMap((item) => [item.label, item.hint ?? '', item.badge ?? '', item.disabled ?? '']),
      });
      if (step === 1) {
        const claude = opts.items.find((item) => (item.value as unknown as HostMatrixRow).id === 'claude');
        return claude?.value ?? null;
      }
      return null;
    };

    const { context } = makeContext(['--ascii'], { cwd: outsideDir, isTTY: true, interactive: true });
    const result = await runHost(context, { select: captureAscii });
    expect(result.exitCode).toBe(0);
    expect(captured).toHaveLength(2);
    expect(captured[0]!.subtitle).toContain('No workspace open - only user-scoped host actions are available');
    expect(captured[1]!.title).toBe('Claude Code - select an action');
    for (const entry of captured) {
      for (const text of [entry.title, entry.subtitle ?? '', ...entry.hints]) {
        expect(/^[\x20-\x7e]*$/.test(text), `Non-ASCII picker string: ${JSON.stringify(text)}`).toBe(true);
      }
    }
  });
});
