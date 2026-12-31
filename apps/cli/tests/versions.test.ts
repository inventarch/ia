/**
 * Tests for `ia versions`, `ia versions trust`, and `collectVersionsView` (Stage B / M4, Decision 3).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { INSTALL_PATHS } from '@inventarch/db/distribution';
import { COPILOT_FOLDER } from '@inventarch/distribution/hosts';
import { IA_CONFIG, UPDATE_CHECK } from '@inventarch/distribution/updates';
import { confirmedArgv, deriveFlow, iaFix, previewArgv } from '../src/fix.js';
import { TRUSTED_WORKSPACES_KEY, grantWorkspaceTrust } from '../src/handoff-trust.js';
import { resolveCapabilities } from '../src/render.js';
import { collectVersionsView, renderVersionsView, runVersions, versionsEnvelope } from '../src/versions.js';
import { findCommand } from '../src/commands.js';
import { parseArguments } from '../src/args.js';
import { cleanup, cli, makeHost, run, scratch, workspace } from './workspace-fixture.js';

afterAll(cleanup);

function makeFakeCliPackage(
  dir: string,
  version: string,
  name = '@inventarch/cli',
): { readonly packageRoot: string; readonly entry: string; readonly version: string } {
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version, bin: { ia: 'dist/main.js' } }, null, 2) + '\n',
  );
  writeFileSync(join(dir, 'dist', 'main.js'), '#!/usr/bin/env node\nconsole.log("stub");\n');
  return { packageRoot: realpathSync(dir), entry: realpathSync(join(dir, 'dist', 'main.js')), version };
}

function makePinnedWorkspace(options: {
  readonly range?: string;
  readonly installedVersion?: string | null;
  readonly lockfile?: 'package-lock.json' | 'pnpm-lock.yaml' | null;
  readonly generation?: boolean;
}): {
  readonly root: string;
  readonly installed: ReturnType<typeof makeFakeCliPackage> | null;
} {
  const root = workspace();
  const pkg: Record<string, unknown> = { name: 'demo-workspace', version: '1.0.0' };
  if (options.range !== undefined) {
    pkg['devDependencies'] = { '@inventarch/cli': options.range };
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  if (options.lockfile === 'package-lock.json') {
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  } else if (options.lockfile === 'pnpm-lock.yaml') {
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');
  }
  let installed: ReturnType<typeof makeFakeCliPackage> | null = null;
  if (options.installedVersion !== undefined && options.installedVersion !== null) {
    installed = makeFakeCliPackage(join(root, 'node_modules', '@inventarch', 'cli'), options.installedVersion);
  }
  if (options.generation) {
    mkdirSync(join(root, '.ia', 'distributions'), { recursive: true });
    writeFileSync(
      join(root, INSTALL_PATHS.active),
      JSON.stringify({ formatVersion: 1, generation: 'a'.repeat(64), previous: null, counter: 1 }) + '\n',
    );
  }
  return { root: realpathSync(root), installed };
}

function writeUpdateCache(
  home: string,
  cliInfo: {
    readonly channel: string;
    readonly current: string;
    readonly latest: string | null;
    readonly behind?: number | null;
  },
): void {
  mkdirSync(join(home, 'state'), { recursive: true });
  writeFileSync(
    join(home, UPDATE_CHECK),
    JSON.stringify(
      {
        schema: 'ia.update-check.v1',
        checkedAt: '2026-12-30T12:00:00.000Z',
        cli: {
          channel: cliInfo.channel,
          current: cliInfo.current,
          latest: cliInfo.latest,
          behind: cliInfo.behind ?? null,
          checked: true,
        },
        packages: { checked: false },
      },
      null,
      2,
    ) + '\n',
  );
}

describe('commands.ts and fix.ts integration for ia versions', () => {
  it('parses ia versions trust actions as preview-apply writing to user', () => {
    const grant = iaFix(['versions', 'trust', '--apply'], 'user');
    expect(grant.remedy).toBe('ia versions trust --apply');
    expect(grant.fix).toEqual({
      program: 'ia',
      argv: ['versions', 'trust', '--apply'],
      flow: 'preview-apply',
      writesTo: 'user',
    });
    expect(previewArgv(grant.fix!)).toEqual(['versions', 'trust']);
    expect(confirmedArgv(grant.fix!)).toEqual(['versions', 'trust', '--apply', '--yes']);

    const revoke = iaFix(['versions', 'trust', '--remove', '--apply'], 'user');
    expect(revoke.remedy).toBe('ia versions trust --remove --apply');
    expect(revoke.fix).toEqual({
      program: 'ia',
      argv: ['versions', 'trust', '--remove', '--apply'],
      flow: 'preview-apply',
      writesTo: 'user',
    });
    expect(previewArgv(revoke.fix!)).toEqual(['versions', 'trust', '--remove']);
    expect(confirmedArgv(revoke.fix!)).toEqual(['versions', 'trust', '--remove', '--apply', '--yes']);
  });

  it('derives no flow for bare ia versions or unknown actions', () => {
    expect(deriveFlow(['versions'])).toBeNull();
    expect(deriveFlow(['versions', '--apply'])).toBeNull();
    expect(deriveFlow(['versions', '--remove'])).toBeNull();
    expect(deriveFlow(['versions', 'bogus'])).toBeNull();
  });
});

describe('collectVersionsView across all 5 layers', () => {
  it('works cleanly outside a workspace and surfaces npm global CLI update, carried bases, and Node/plugin status', () => {
    const home = scratch('versions-outside-home');
    const globalPkg = makeFakeCliPackage(
      join(scratch('versions-global-npm'), 'node_modules', '@inventarch', 'cli'),
      '3.13.0',
    );
    writeUpdateCache(home, { channel: 'npm', current: '3.13.0', latest: '3.14.0' });

    // Write an outdated marketplace plugin record in IA home.
    mkdirSync(join(home, 'claude'), { recursive: true });
    writeFileSync(
      join(home, 'claude', 'marketplace-install.json'),
      JSON.stringify({
        schema: 'ia.claude-marketplace.v1',
        marketplace: 'inventarch',
        plugin: 'ia@inventarch',
        cli: '3.12.0',
        installedAt: '2026-12-01T00:00:00.000Z',
        checkedAt: null,
      }) + '\n',
    );

    const view = collectVersionsView({
      root: null,
      env: { IA_HOME: home },
      home,
      packageRoot: globalPkg.packageRoot,
      version: '3.13.0',
      runtime: { version: 'v22.22.0', platform: 'linux', arch: 'x64' },
      refreshNow: ['/usr/bin/node', '/fake/dist/cli.js', 'refresh-updates'],
    });

    expect(view.root).toBeNull();
    expect(view.home).toBe(home);
    expect(view.layers.globalCli).toMatchObject({
      status: 'warn',
      version: '3.13.0',
      channel: 'npm',
      latest: '3.14.0',
      behind: true,
    });
    expect(view.layers.globalCli.updateCommand).toContain('@inventarch/cli');
    expect(view.layers.workspaceCli).toMatchObject({
      status: 'info',
      trustState: 'no-workspace',
      declaredRange: null,
      installedVersion: null,
      trustedVersion: null,
      generation: false,
    });
    expect(view.layers.mcpDoor).toMatchObject({
      status: 'info',
      expectedVersion: '3.13.0',
      pins: [],
      driftedCount: 0,
    });
    expect(view.layers.pluginsNode).toMatchObject({
      status: 'warn',
      claudePluginState: 'outdated',
      nodeVersion: 'v22.22.0',
      platform: 'linux',
      arch: 'x64',
      targetSupported: true,
    });

    const globalAction = view.actions.find((a) => a.kind === 'global-cli-update');
    expect(globalAction).toBeDefined();
    expect(globalAction!.writesTo).toEqual(['machine']);
    expect(globalAction!.steps[0]).toMatchObject({
      program: 'external',
      argv: ['npm', 'install', '--global', '@inventarch/cli@3.14.0'],
      flow: 'confirm',
      writesTo: 'machine',
    });

    const pluginAction = view.actions.find((a) => a.kind === 'user-plugin-refresh');
    expect(pluginAction).toBeDefined();
    expect(pluginAction!.writesTo).toEqual(['user']);
    expect(pluginAction!.recommended).toBe(true);

    const refreshAction = view.actions.find((a) => a.kind === 'check-updates');
    expect(refreshAction).toBeDefined();
    expect(refreshAction!.writesTo).toEqual(['user']);
    expect(refreshAction!.steps[0]).toMatchObject({
      program: 'external',
      flow: 'immediate',
      writesTo: 'user',
    });
  });

  it('distinguishes declared range vs installed version vs trusted version across all trust states and keeps repo vs user/machine scopes separate', () => {
    const home = scratch('versions-ws-home');
    const globalPkg = makeFakeCliPackage(
      join(scratch('versions-ws-global'), 'node_modules', '@inventarch', 'cli'),
      '3.13.0',
    );
    writeUpdateCache(home, { channel: 'npm', current: '3.13.0', latest: '3.14.0' });

    const { root, installed } = makePinnedWorkspace({
      range: '^3.12.0',
      installedVersion: '3.12.4',
      lockfile: 'package-lock.json',
      generation: true,
    });

    // 1. Untrusted
    const untrustedView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: globalPkg.packageRoot,
      version: '3.13.0',
      committed: () => false,
      refreshNow: null,
    });
    expect(untrustedView.layers.workspaceCli).toMatchObject({
      status: 'warn',
      declaredRange: '^3.12.0',
      installedVersion: '3.12.4',
      trustedVersion: null,
      trustState: 'untrusted',
      manager: 'npm',
      generation: true,
    });
    expect(untrustedView.actions.some((a) => a.kind === 'workspace-cli-trust' && a.writesTo.includes('user'))).toBe(
      true,
    );
    expect(untrustedView.actions.some((a) => a.kind === 'workspace-cli-revoke-trust')).toBe(false);

    // Upgrade action is strictly repo-scoped with restore --apply (requires: 'repo-copy'), never bundling user/machine!
    const upgradeAction = untrustedView.actions.find((a) => a.kind === 'workspace-cli-upgrade');
    expect(upgradeAction).toBeDefined();
    expect(upgradeAction!.writesTo).toEqual(['repo']);
    expect(upgradeAction!.steps).toHaveLength(2);
    expect(upgradeAction!.steps[0]).toMatchObject({ program: 'external', writesTo: 'repo' });
    expect(upgradeAction!.steps[1]).toMatchObject({
      program: 'ia',
      argv: ['restore', '--apply'],
      writesTo: 'repo',
      requires: 'repo-copy',
    });

    // Every single action has strictly one scope class (never mixes repo with user/machine).
    for (const action of untrustedView.actions) {
      const hasRepo = action.writesTo.includes('repo');
      const hasUserOrMachine = action.writesTo.includes('user') || action.writesTo.includes('machine');
      expect(hasRepo && hasUserOrMachine, action.id).toBe(false);
    }

    // 2. Trusted in home
    grantWorkspaceTrust(home, root, installed!);
    const trustedView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: globalPkg.packageRoot,
      version: '3.13.0',
      committed: () => false,
      refreshNow: null,
    });
    expect(trustedView.layers.workspaceCli).toMatchObject({
      declaredRange: '^3.12.0',
      installedVersion: '3.12.4',
      trustedVersion: '3.12.4',
      trustState: 'trusted-in-home',
    });
    expect(trustedView.actions.some((a) => a.kind === 'workspace-cli-trust')).toBe(false);
    expect(trustedView.actions.some((a) => a.kind === 'workspace-cli-revoke-trust')).toBe(true);

    // 3. Trust expired (installed version changed within the SAME declared range!)
    makeFakeCliPackage(join(root, 'node_modules', '@inventarch', 'cli'), '3.12.5');
    const expiredView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: globalPkg.packageRoot,
      version: '3.13.0',
      committed: () => false,
      refreshNow: null,
    });
    expect(expiredView.layers.workspaceCli).toMatchObject({
      status: 'warn',
      declaredRange: '^3.12.0',
      installedVersion: '3.12.5',
      trustedVersion: '3.12.4',
      trustState: 'trust-expired',
    });
    expect(expiredView.actions.some((a) => a.kind === 'workspace-cli-trust')).toBe(true);
    expect(expiredView.actions.some((a) => a.kind === 'workspace-cli-revoke-trust')).toBe(true);

    // 4. Blocked committed (git-tracked copy overrides trust!)
    const blockedView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: globalPkg.packageRoot,
      version: '3.13.0',
      committed: () => true,
      refreshNow: null,
    });
    expect(blockedView.layers.workspaceCli).toMatchObject({
      status: 'fail',
      trustState: 'blocked-committed',
    });
    expect(blockedView.actions.some((a) => a.kind === 'workspace-cli-trust')).toBe(false);
  });

  it('detects inventarch/language locked version, static floor, carried bases, and upgrade eligibility', () => {
    const root = realpathSync(scratch('versions-lang-ws'));
    mkdirSync(join(root, '.ia', 'src'), { recursive: true });
    writeFileSync(
      join(root, '.ia', 'src', 'note.ia'),
      [
        '#! ia 1.0',
        '',
        '@agent-profile note-profile',
        '  meaning',
        '    says "Bind the note writer to its capability."',
        '    answers "Which profile writes notes?"',
        '  composition',
        '    agent @agent note-writer',
        '    capabilities [@capability write-note]',
        '  execution',
        '    role writer',
        '    outcomes note-outcomes',
        '    mandate-contract note-contract',
        '    effort high',
        '',
      ].join('\n'),
    );
    const home = scratch('versions-lang-home');

    // Lock 3.1.0 with matching ^3.1.0 range (floor for `effort high` is 3.1.0; CLI carries 3.2.0+).
    writeFileSync(
      join(root, INSTALL_PATHS.lock),
      JSON.stringify({
        formatVersion: 1,
        engine: '^3.0.0',
        requests: [{ id: 'inventarch/language', range: '^3.1.0' }],
        packages: [
          {
            id: 'inventarch/language',
            version: '3.1.0',
            archive: 'a'.repeat(64),
            manifest: 'b'.repeat(64),
          },
        ],
      }) + '\n',
    );

    const view = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: cli,
      version: '3.13.1',
      committed: () => false,
      refreshNow: null,
    });

    expect(view.layers.languageBase.lockedVersion).toBe('3.1.0');
    expect(view.layers.languageBase.declaredRange).toBe('^3.1.0');
    expect(view.layers.languageBase.carriedCount).toBeGreaterThan(0);
    expect(view.layers.languageBase.newestCarried).not.toBeNull();
    expect(view.layers.languageBase.canUpgrade).toBe(true);
    expect(view.layers.languageBase.floorMinimum).toBe('3.1.0');
    expect(view.layers.languageBase.floorStatus).toBe('ok');
    expect(view.layers.languageBase.status).toBe('warn');

    const langAction = view.actions.find((a) => a.kind === 'language-base-upgrade');
    expect(langAction).toBeDefined();
    expect(langAction!.writesTo).toEqual(['repo']);
    expect(langAction!.steps[0]).toMatchObject({
      program: 'ia',
      argv: ['update', 'inventarch/language'],
      flow: 'preview-apply',
      writesTo: 'repo',
    });

    // When locked at the newest carried version with matching range, canUpgrade is false and status is ok.
    writeFileSync(
      join(root, INSTALL_PATHS.lock),
      JSON.stringify({
        formatVersion: 1,
        engine: '^3.0.0',
        requests: [{ id: 'inventarch/language', range: '^3.1.0' }],
        packages: [
          {
            id: 'inventarch/language',
            version: view.layers.languageBase.newestCarried,
            archive: 'a'.repeat(64),
            manifest: 'b'.repeat(64),
          },
        ],
      }) + '\n',
    );
    const currentView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: cli,
      version: '3.13.1',
      committed: () => false,
      refreshNow: null,
    });
    expect(currentView.layers.languageBase.canUpgrade).toBe(false);
    expect(currentView.layers.languageBase.status).toBe('ok');
    expect(currentView.actions.some((a) => a.kind === 'language-base-upgrade')).toBe(false);

    // When declared range admits a base below the minimum floor, status is fail (`range-too-low`).
    writeFileSync(
      join(root, INSTALL_PATHS.lock),
      JSON.stringify({
        formatVersion: 1,
        engine: '^3.0.0',
        requests: [{ id: 'inventarch/language', range: '^3.0.0' }],
        packages: [
          {
            id: 'inventarch/language',
            version: view.layers.languageBase.newestCarried,
            archive: 'a'.repeat(64),
            manifest: 'b'.repeat(64),
          },
        ],
      }) + '\n',
    );
    const tooLowView = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: cli,
      version: '3.13.1',
      committed: () => false,
      refreshNow: null,
    });
    expect(tooLowView.layers.languageBase.floorStatus).toBe('range-too-low');
    expect(tooLowView.layers.languageBase.status).toBe('fail');
  });

  it('detects MCP door pin drift across committed host files and emits per-host sync actions for drifted hosts only', () => {
    const { root } = makePinnedWorkspace({ lockfile: null });
    const home = scratch('versions-mcp-home');

    // Claude: current (3.13.1)
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { ia: { command: 'npx', args: ['-y', '@inventarch/mcp-door@3.13.1'] } } }) + '\n',
    );
    // Codex: drifted (3.11.0)
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(
      join(root, '.codex', 'config.toml'),
      '[mcp_servers.ia]\ncommand = "npx"\nargs = ["-y", "@inventarch/mcp-door@3.11.0"]\n',
    );
    // Copilot: BOTH files drifted (3.10.0) -> must deduplicate to ONE copilot sync action!
    mkdirSync(join(root, '.vscode'), { recursive: true });
    writeFileSync(
      join(root, '.vscode', 'mcp.json'),
      JSON.stringify({
        servers: { ia: { type: 'stdio', command: 'npx', args: ['-y', '@inventarch/mcp-door@3.10.0'] } },
      }) + '\n',
    );
    mkdirSync(join(root, COPILOT_FOLDER), { recursive: true });
    writeFileSync(
      join(root, COPILOT_FOLDER, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          ia: { type: 'local', command: 'npx', args: ['-y', '@inventarch/mcp-door@3.10.0'], tools: ['*'] },
        },
      }) + '\n',
    );
    // Gemini and Antigravity: absent

    const view = collectVersionsView({
      root,
      env: { IA_HOME: home },
      home,
      packageRoot: cli,
      version: '3.13.1',
      committed: () => false,
      refreshNow: null,
    });

    expect(view.layers.mcpDoor.status).toBe('warn');
    expect(view.layers.mcpDoor.expectedVersion).toBe('3.13.1');
    expect(view.layers.mcpDoor.driftedCount).toBe(3);
    expect(view.layers.mcpDoor.pins).toEqual([
      expect.objectContaining({ hostId: 'claude', file: '.mcp.json', pinnedVersion: '3.13.1', state: 'current' }),
      expect.objectContaining({
        hostId: 'codex',
        file: '.codex/config.toml',
        pinnedVersion: '3.11.0',
        state: 'drifted',
      }),
      expect.objectContaining({
        hostId: 'gemini',
        file: '.gemini/settings.json',
        pinnedVersion: null,
        state: 'absent',
      }),
      expect.objectContaining({
        hostId: 'antigravity',
        file: '.agents/mcp_config.json',
        pinnedVersion: null,
        state: 'absent',
      }),
      expect.objectContaining({
        hostId: 'copilot',
        file: '.vscode/mcp.json',
        pinnedVersion: '3.10.0',
        state: 'drifted',
      }),
      expect.objectContaining({
        hostId: 'copilot',
        file: `${COPILOT_FOLDER}/mcp.json`,
        pinnedVersion: '3.10.0',
        state: 'drifted',
      }),
    ]);

    const syncActions = view.actions.filter((a) => a.kind === 'mcp-door-sync');
    expect(syncActions.map((a) => a.id)).toEqual(['mcp-door-sync:codex', 'mcp-door-sync:copilot']);
    expect(syncActions[0]!.writesTo).toEqual(['repo']);
    expect(syncActions[0]!.steps[0]).toMatchObject({
      program: 'ia',
      argv: ['host', 'codex', '--commit'],
      flow: 'preview-apply',
      writesTo: 'repo',
    });
    expect(syncActions[1]!.steps[0]).toMatchObject({
      program: 'ia',
      argv: ['host', 'copilot', '--commit'],
      flow: 'preview-apply',
      writesTo: 'repo',
    });
  });

  it('never crashes on an empty or malformed workspace or unsupported Node runtime', () => {
    const empty = scratch('versions-malformed');
    mkdirSync(join(empty, '.ia'), { recursive: true });
    writeFileSync(join(empty, '.ia', 'distributions.lock.json'), '{not-valid-json');
    const view = collectVersionsView({
      root: empty,
      env: {},
      home: null,
      packageRoot: scratch('versions-no-assets'),
      version: '3.13.1',
      runtime: { version: 'v20.11.0', platform: 'darwin', arch: 'x64' },
      committed: () => false,
      refreshNow: null,
    });
    expect(view.layers.languageBase.floorStatus).toBe('unavailable');
    expect(view.layers.pluginsNode.status).toBe('fail');
    expect(view.layers.pluginsNode.targetSupported).toBe(false);
    expect(view.layers.pluginsNode.claudePluginState).toBe('unknown');
  });
});

describe('ia versions CLI surface', () => {
  it('renders human, strictly printable --ascii, and --json envelopes inside and outside a workspace', async () => {
    const outside = scratch('versions-cli-outside');
    const home = scratch('versions-cli-home');
    const env = { IA_HOME: home, NO_COLOR: '1' };

    const outsideJson = await run(['versions', '--json'], { cwd: outside, env });
    expect(outsideJson.exitCode).toBe(0);
    expect(outsideJson.stderr).toBe('');
    const parsedOutside = JSON.parse(outsideJson.stdout) as ReturnType<typeof versionsEnvelope>;
    expect(parsedOutside).toMatchObject({
      version: 1,
      command: 'versions',
      root: null,
      home,
      cliVersion: '9.9.9',
    });

    const { root } = makePinnedWorkspace({
      range: '^3.12.0',
      installedVersion: '3.12.4',
      lockfile: 'package-lock.json',
    });
    const asciiRes = await run(['versions', '--root', root, '--ascii', '--no-color'], { cwd: outside, env });
    expect(asciiRes.exitCode).toBe(0);
    expect(asciiRes.stderr).toBe('');
    // Strictly printable ASCII only (no Unicode symbols, no ANSI SGR escapes).
    expect(asciiRes.stdout).toMatch(/^[\x20-\x7e\r\n\t]*$/);
    expect(asciiRes.stdout).toContain('Global CLI');
    expect(asciiRes.stdout).toContain('Workspace CLI');
    expect(asciiRes.stdout).toContain('Language Base');
    expect(asciiRes.stdout).toContain('MCP Door Pins');
    expect(asciiRes.stdout).toContain('Plugins & Node');

    const humanView = collectVersionsView({
      root,
      env,
      home,
      packageRoot: cli,
      version: '9.9.9',
      committed: () => false,
      refreshNow: null,
    });
    const renderedAscii = renderVersionsView(
      humanView,
      resolveCapabilities({ env: { NO_COLOR: '1' }, isTTY: false }, { ascii: true, color: false }),
    );
    expect(renderedAscii).toMatch(/^[\x20-\x7e\r\n\t]*$/);
  });

  it('refuses --apply, --remove, and unknown actions on bare ia versions with exit 2', async () => {
    const outside = scratch('versions-usage');
    for (const argv of [
      ['versions', '--apply'],
      ['versions', '--apply', '--yes'],
      ['versions', '--remove'],
      ['versions', 'bogus'],
    ]) {
      const res = await run([...argv, '--json'], { cwd: outside });
      expect(res.exitCode, argv.join(' ')).toBe(2);
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: 'IA-CLI-USAGE', exit: 2 });
    }
  });

  it('refuses an explicit invalid --root with exit 3 IA-DB-ROOT-INVALID', async () => {
    const absent = join(scratch('versions-bad-root'), 'does-not-exist');
    const res = await run(['versions', '--root', absent, '--json']);
    expect(res.exitCode).toBe(3);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: 'IA-DB-ROOT-INVALID', exit: 3 });
  });
});

describe('ia versions trust lifecycle and refusals', () => {
  it('previews without writing, requires §2.0 confirmation, writes preserving other config.json keys, and revokes even after local copy is uninstalled', async () => {
    const home = scratch('versions-trust-home');
    const configPath = join(home, IA_CONFIG);
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          updateCheck: false,
          accountOffer: false,
          worktreeRoot: '/custom/worktrees',
          customKey: { keep: true },
        },
        null,
        2,
      ) + '\n',
    );
    const { root, installed } = makePinnedWorkspace({
      range: '^3.12.0',
      installedVersion: '3.12.4',
      lockfile: 'package-lock.json',
    });
    const env = { IA_HOME: home };

    // 1. Preview writes nothing and shows declared range, installed version, package root, and config path.
    const preview = await run(['versions', 'trust', '--root', root, '--ascii', '--no-color'], { env });
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.stdout).toMatch(/^[\x20-\x7e\r\n\t]*$/);
    expect(preview.stdout).toContain('^3.12.0');
    expect(preview.stdout).toContain('3.12.4');
    expect(preview.stdout).toContain(installed!.packageRoot);
    expect(preview.stdout).toContain(configPath);
    expect(preview.stdout).toContain('Preview only; nothing was written.');
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[TRUSTED_WORKSPACES_KEY]).toBeUndefined();

    // 2. Non-interactive --apply without --yes refuses at parse time (exit 2).
    const noYes = await run(['versions', 'trust', '--root', root, '--apply', '--json'], { env });
    expect(noYes.exitCode).toBe(2);
    expect(JSON.parse(noYes.stdout)).toMatchObject({ ok: false, code: 'IA-CLI-USAGE' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[TRUSTED_WORKSPACES_KEY]).toBeUndefined();

    // 3. Interactive decline writes nothing.
    const prompts: string[] = [];
    const declined = await run(['versions', 'trust', '--root', root, '--apply'], {
      env,
      interactive: true,
      answers: ['n'],
      prompts,
    });
    expect(declined.exitCode).toBe(0);
    expect(declined.stdout).toContain('Nothing was applied.');
    expect(prompts.join('')).toContain('[y/N]');
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[TRUSTED_WORKSPACES_KEY]).toBeUndefined();

    // 4. --apply --yes --json writes canonical entry and preserves all other config.json keys.
    const granted = await run(['versions', 'trust', '--root', root, '--apply', '--yes', '--json'], { env });
    expect(granted.exitCode, granted.stderr).toBe(0);
    const grantedBody = JSON.parse(granted.stdout);
    expect(grantedBody).toMatchObject({
      version: 1,
      command: 'versions',
      action: 'trust',
      remove: false,
      apply: true,
      applied: true,
      root,
      declaredRange: '^3.12.0',
      installedVersion: '3.12.4',
      packageRoot: installed!.packageRoot,
      entry: {
        root,
        version: '3.12.4',
        packageRoot: installed!.packageRoot,
      },
      previous: null,
    });
    const afterGrant = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(afterGrant.updateCheck).toBe(false);
    expect(afterGrant.accountOffer).toBe(false);
    expect(afterGrant.worktreeRoot).toBe('/custom/worktrees');
    expect(afterGrant.customKey).toEqual({ keep: true });
    expect(afterGrant[TRUSTED_WORKSPACES_KEY]).toHaveLength(1);

    // 5. Uninstall the local copy, then revoke trust: revocation MUST still succeed cleanly!
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });

    const revokePreview = await run(['versions', 'trust', '--root', root, '--remove', '--json'], { env });
    expect(revokePreview.exitCode).toBe(0);
    expect(JSON.parse(revokePreview.stdout)).toMatchObject({
      version: 1,
      command: 'versions',
      action: 'trust',
      remove: true,
      apply: false,
      applied: false,
      existing: { root, version: '3.12.4' },
      removed: null,
    });

    const revoked = await run(['versions', 'trust', '--root', root, '--remove', '--apply', '--yes', '--json'], { env });
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(JSON.parse(revoked.stdout)).toMatchObject({
      version: 1,
      command: 'versions',
      action: 'trust',
      remove: true,
      apply: true,
      applied: true,
      removed: { root, version: '3.12.4' },
    });

    const afterRevoke = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(afterRevoke.updateCheck).toBe(false);
    expect(afterRevoke.accountOffer).toBe(false);
    expect(afterRevoke.worktreeRoot).toBe('/custom/worktrees');
    expect(afterRevoke.customKey).toEqual({ keep: true });
    expect(afterRevoke[TRUSTED_WORKSPACES_KEY] ?? []).toEqual([]);

    // 6. Revoking when no config.json exists succeeds without creating the file.
    const freshHome = scratch('versions-trust-fresh-home');
    const revokeAbsent = await run(['versions', 'trust', '--root', root, '--remove', '--apply', '--yes', '--json'], {
      env: { IA_HOME: freshHome },
    });
    expect(revokeAbsent.exitCode).toBe(0);
    expect(JSON.parse(revokeAbsent.stdout)).toMatchObject({ applied: true, removed: null });
    expect(existsSync(join(freshHome, IA_CONFIG))).toBe(false);
  });

  it('previews and revokes stale trust for a deleted workspace directory while keeping strict root checks elsewhere', async () => {
    const home = scratch('versions-trust-deleted-home');
    const outside = scratch('versions-trust-deleted-outside');
    const configPath = join(home, IA_CONFIG);
    writeFileSync(
      configPath,
      JSON.stringify({ updateCheck: false, worktreeRoot: '/custom/worktrees', customKey: { keep: true } }, null, 2) +
        '\n',
    );
    const env = { IA_HOME: home };

    const deletedWs = makePinnedWorkspace({
      range: '^3.12.0',
      installedVersion: '3.12.4',
      lockfile: 'package-lock.json',
    });
    const keptWs = makePinnedWorkspace({
      range: '^3.12.0',
      installedVersion: '3.12.4',
      lockfile: 'package-lock.json',
    });

    // Grant trust to both workspaces.
    const grantDeleted = await run(['versions', 'trust', '--root', deletedWs.root, '--apply', '--yes', '--json'], {
      cwd: outside,
      env,
    });
    expect(grantDeleted.exitCode, grantDeleted.stderr).toBe(0);
    const grantKept = await run(['versions', 'trust', '--root', keptWs.root, '--apply', '--yes', '--json'], {
      cwd: outside,
      env,
    });
    expect(grantKept.exitCode, grantKept.stderr).toBe(0);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[TRUSTED_WORKSPACES_KEY]).toHaveLength(2);

    // Delete the entire workspace directory from disk.
    rmSync(deletedWs.root, { recursive: true, force: true });
    expect(existsSync(deletedWs.root)).toBe(false);

    // 1. Preview revocation without --apply succeeds (exit 0), finds the stale entry, and writes nothing.
    const previewJson = await run(['versions', 'trust', '--remove', '--root', deletedWs.root, '--json'], {
      cwd: outside,
      env,
    });
    expect(previewJson.exitCode, previewJson.stderr).toBe(0);
    expect(previewJson.stderr).toBe('');
    expect(JSON.parse(previewJson.stdout)).toMatchObject({
      version: 1,
      command: 'versions',
      action: 'trust',
      remove: true,
      apply: false,
      applied: false,
      root: deletedWs.root,
      existing: {
        root: deletedWs.root,
        version: '3.12.4',
        packageRoot: deletedWs.installed!.packageRoot,
      },
      removed: null,
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[TRUSTED_WORKSPACES_KEY]).toHaveLength(2);

    // Relative --root to the deleted directory also resolves cleanly for preview.
    const previewRel = await run(['versions', 'trust', '--remove', '--root', basename(deletedWs.root), '--json'], {
      cwd: dirname(deletedWs.root),
      env,
    });
    expect(previewRel.exitCode, previewRel.stderr).toBe(0);
    expect(JSON.parse(previewRel.stdout)).toMatchObject({
      root: deletedWs.root,
      existing: { root: deletedWs.root, version: '3.12.4' },
      removed: null,
    });

    // Human preview stays strictly printable ASCII and reports the stale trust record.
    const previewAscii = await run(
      ['versions', 'trust', '--remove', '--root', deletedWs.root, '--ascii', '--no-color'],
      {
        cwd: outside,
        env,
      },
    );
    expect(previewAscii.exitCode, previewAscii.stderr).toBe(0);
    expect(previewAscii.stdout).toMatch(/^[\x20-\x7e\r\n\t]*$/);
    expect(previewAscii.stdout).toContain('Preview only; nothing was written.');
    expect(previewAscii.stdout).toContain('3.12.4');

    // 2. Apply revocation removes only the deleted workspace's entry and preserves other config keys & workspaces.
    const revoked = await run(
      ['versions', 'trust', '--remove', '--root', deletedWs.root, '--apply', '--yes', '--json'],
      {
        cwd: outside,
        env,
      },
    );
    expect(revoked.exitCode, revoked.stderr).toBe(0);
    expect(revoked.stderr).toBe('');
    expect(JSON.parse(revoked.stdout)).toMatchObject({
      version: 1,
      command: 'versions',
      action: 'trust',
      remove: true,
      apply: true,
      applied: true,
      root: deletedWs.root,
      existing: {
        root: deletedWs.root,
        version: '3.12.4',
        packageRoot: deletedWs.installed!.packageRoot,
      },
      removed: {
        root: deletedWs.root,
        version: '3.12.4',
        packageRoot: deletedWs.installed!.packageRoot,
      },
    });

    const afterRevoke = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(afterRevoke.updateCheck).toBe(false);
    expect(afterRevoke.worktreeRoot).toBe('/custom/worktrees');
    expect(afterRevoke.customKey).toEqual({ keep: true });
    expect(afterRevoke[TRUSTED_WORKSPACES_KEY]).toEqual([
      expect.objectContaining({
        root: keptWs.root,
        version: '3.12.4',
        packageRoot: keptWs.installed!.packageRoot,
      }),
    ]);

    // 3. Repeating revocation for the already-removed deleted directory is idempotent (exit 0, removed: null).
    const revokeAgain = await run(
      ['versions', 'trust', '--remove', '--root', deletedWs.root, '--apply', '--yes', '--json'],
      { cwd: outside, env },
    );
    expect(revokeAgain.exitCode, revokeAgain.stderr).toBe(0);
    expect(JSON.parse(revokeAgain.stdout)).toMatchObject({
      remove: true,
      apply: true,
      applied: true,
      existing: null,
      removed: null,
    });

    // 4. Granting trust to a deleted directory still refuses strictly with IA-DB-ROOT-INVALID (exit 3).
    const grantMissing = await run(['versions', 'trust', '--root', deletedWs.root, '--json'], { cwd: outside, env });
    expect(grantMissing.exitCode).toBe(3);
    expect(JSON.parse(grantMissing.stdout)).toMatchObject({ ok: false, code: 'IA-DB-ROOT-INVALID', exit: 3 });

    // 5. Revoking without --root outside any workspace still requires workspace discovery (exit 3).
    const removeNoRoot = await run(['versions', 'trust', '--remove', '--json'], { cwd: outside, env });
    expect(removeNoRoot.exitCode).toBe(3);
    expect(JSON.parse(removeNoRoot.stdout)).toMatchObject({ ok: false, code: 'IA-DB-ROOT-INVALID', exit: 3 });

    // 6. Revoking when --root points to an existing regular file still refuses with IA-DB-ROOT-INVALID (exit 3).
    const regularFile = join(outside, 'not-a-directory.txt');
    writeFileSync(regularFile, 'hello\n');
    const removeFile = await run(['versions', 'trust', '--remove', '--root', regularFile, '--json'], {
      cwd: outside,
      env,
    });
    expect(removeFile.exitCode).toBe(3);
    expect(JSON.parse(removeFile.stdout)).toMatchObject({ ok: false, code: 'IA-DB-ROOT-INVALID', exit: 3 });
  });

  it('refuses grant on unpinned, uninstalled, and git-tracked workspace CLI copies', async () => {
    const home = scratch('versions-refusals-home');
    const env = { IA_HOME: home };

    // 1. Unpinned
    const unpinned = makePinnedWorkspace({});
    const unpinnedRes = await run(['versions', 'trust', '--root', unpinned.root, '--json'], { env });
    expect(unpinnedRes.exitCode).toBe(3);
    expect(JSON.parse(unpinnedRes.stdout)).toMatchObject({
      ok: false,
      code: 'IA-CLI-VERSION-UNPINNED',
      exit: 3,
    });

    // 2. Pinned but not installed
    const uninstalled = makePinnedWorkspace({ range: '^3.12.0', installedVersion: null });
    const uninstalledRes = await run(['versions', 'trust', '--root', uninstalled.root, '--json'], { env });
    expect(uninstalledRes.exitCode).toBe(3);
    expect(JSON.parse(uninstalledRes.stdout)).toMatchObject({
      ok: false,
      code: 'IA-CLI-VERSION-NOT-INSTALLED',
      exit: 3,
    });

    // 3. Git-tracked copy (real git repo with committed/staged node_modules/@inventarch/cli!)
    const tracked = makePinnedWorkspace({ range: '^3.12.0', installedVersion: '3.12.4' });
    const gitInit = spawnSync('git', ['init'], { cwd: tracked.root, encoding: 'utf8' });
    if (gitInit.status === 0) {
      spawnSync('git', ['add', '-f', 'node_modules/@inventarch/cli/package.json'], {
        cwd: tracked.root,
        encoding: 'utf8',
      });
      const gitTrackedRes = await run(['versions', 'trust', '--root', tracked.root, '--json'], { env });
      expect(gitTrackedRes.exitCode).toBe(3);
      const gitBody = JSON.parse(gitTrackedRes.stdout) as { code: string; message: string; next: string };
      expect(gitBody.code).toBe('IA-CLI-HANDOFF-COMMITTED');
      expect(gitBody.message).toContain('git-tracked');
      expect(gitBody.next).toContain('ia versions');
    }

    // 4. Direct committed-injection refusal check (covers inconclusive Git check inside work tree too)
    const command = findCommand('versions')!;
    const host = makeHost({ env });
    const args = parseArguments(['trust', '--root', tracked.root], command.grammar);
    await expect(
      runVersions(
        {
          host,
          command,
          args,
          caps: resolveCapabilities(host.stdout, {}),
          json: false,
        },
        { committed: () => true },
      ),
    ).rejects.toMatchObject({
      code: 'IA-CLI-HANDOFF-COMMITTED',
      exit: 3,
    });
  });
});
