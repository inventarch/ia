/**
 * Stage B / M4 (Decision 3) acceptance tests for persistent, opt-in, pin-scoped workspace handoff trust:
 * - Launching CLI exclusively owns `ia versions` and `ia versions trust [--remove]`.
 * - Two distinguishable real executable CLI stubs: before trust -> grant -> handoff without env -> revoke without
 *   invoking pinned copy -> after revocation stays on launching copy.
 * - Canonical symlink / junction / Windows case & separator alias resolution for `root` and `packageRoot`.
 * - Declared range vs installed version change sets `trust-expired` and stops `requires: 'repo-copy'` steps BEFORE
 *   launch in both `runOffer` (`console/run.ts`) and `runOfferInline` (`console/inline-run.ts`), reporting completed
 *   prior steps, installed version, `ia versions trust --apply`, and the exact resume command.
 * - Strict safety precedence: `IA_NO_HANDOFF=1`, git-tracked copy, and inconclusive Git check inside a work tree all
 *   refuse handoff even when trusted.
 * - `config.json` preserves `worktreeRoot`, `updateCheck`, `accountOffer`, and unknown keys across grant and revoke,
 *   and refuses workspace-like homes (`src/`) and symlinked `config.json`.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { sameFile } from '@inventarch/db';
import { runBounded } from '@tools/testing/subprocess.js';
import { CORE_TOKENS } from '../src/commands.js';
import { iaFix } from '../src/fix.js';
import {
  ALLOW_HANDOFF,
  EXITED,
  HANDOFF_FROM,
  handOff,
  handoffTarget,
  NO_HANDOFF,
  rememberCommitted,
  runnableCopy,
} from '../src/handoff.js';
import {
  evaluateWorkspaceTrust,
  findTrustedWorkspace,
  grantWorkspaceTrust,
  matchesTrustedCopy,
  readTrustedWorkspaces,
  revokeWorkspaceTrust,
  TRUSTED_WORKSPACES_KEY,
} from '../src/handoff-trust.js';
import type { LocalCli } from '../src/local-cli.js';
import { resolveWorkspaceCli } from '../src/local-cli.js';
import type { InlineRunIO } from '../src/console/inline-run.js';
import { runOfferInline } from '../src/console/inline-run.js';
import type { Offer, Step } from '../src/console/offers.js';
import type { RunIO } from '../src/console/run.js';
import { runOffer } from '../src/console/run.js';
import type { ConsoleState } from '../src/console/state.js';
import { cleanup, cli, scratch } from './workspace-fixture.js';

afterAll(cleanup);

const CLI_BIN = resolve(cli, 'dist/bin.js');

const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
};

const putJson = (path: string, value: unknown): void => put(path, `${JSON.stringify(value, null, 2)}\n`);

/** Creates a real executable Node CLI stub that appends its identity + argv to `logFile`. */
function cliStub(
  dir: string,
  options: { readonly who: string; readonly version: string; readonly logFile?: string },
): LocalCli {
  const entry = resolve(dir, 'dist/main.js');
  putJson(resolve(dir, 'package.json'), {
    name: '@inventarch/cli',
    version: options.version,
    bin: { ia: 'dist/main.js' },
  });
  const body = [
    "const { appendFileSync } = require('node:fs');",
    'const record = {',
    `  who: ${JSON.stringify(options.who)},`,
    `  version: ${JSON.stringify(options.version)},`,
    '  argv: process.argv.slice(2),',
    '  from: process.env.IA_HANDOFF_FROM ?? null,',
    '};',
    ...(options.logFile === undefined
      ? ['process.stdout.write(JSON.stringify(record) + "\\n");']
      : [`appendFileSync(${JSON.stringify(options.logFile)}, JSON.stringify(record) + "\\n");`]),
    '',
  ].join('\n');
  put(entry, body);
  const packageRoot = realpathSync(dir);
  return { packageRoot, version: options.version, entry: resolve(packageRoot, 'dist/main.js') };
}

/** Creates a workspace pinning `range` and optionally installing `installedVersion`. */
function makeWorkspace(
  prefix: string,
  options: {
    readonly range?: string | null;
    readonly installedVersion?: string | null;
    readonly logFile?: string;
  } = {},
): { readonly root: string; readonly local: LocalCli | null } {
  const root = realpathSync(scratch(prefix));
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  const range = options.range === undefined ? '^3.13.0' : options.range;
  putJson(
    resolve(root, 'package.json'),
    range === null ? { name: 'test-ws' } : { name: 'test-ws', devDependencies: { '@inventarch/cli': range } },
  );
  const installedVersion = options.installedVersion === undefined ? '3.13.0' : options.installedVersion;
  let local: LocalCli | null = null;
  if (installedVersion !== null) {
    local = cliStub(resolve(root, 'node_modules/@inventarch/cli'), {
      who: 'pinned',
      version: installedVersion,
      ...(options.logFile === undefined ? {} : { logFile: options.logFile }),
    });
  }
  return { root, local };
}

/** Runs `body` with PATH set to `dir`, restoring PATH afterwards. */
function withPath<T>(dir: string, body: () => T): T {
  const before = process.env['PATH'];
  process.env['PATH'] = dir;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env['PATH'];
    else process.env['PATH'] = before;
  }
}

/** A directory whose `git` always exits non-zero. */
function failingGitDir(prefix: string): string {
  const dir = scratch(prefix);
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, resolve(dir, 'git.exe'));
  } else {
    put(resolve(dir, 'git'), '#!/bin/sh\nexit 128\n');
    chmodSync(resolve(dir, 'git'), 0o755);
  }
  return dir;
}

/** Attempts a directory link (junction on Windows, dir symlink on POSIX); returns null on unprivileged EPERM. */
function tryDirLink(target: string, linkPath: string): string | null {
  try {
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return linkPath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return null;
    throw error;
  }
}

/** Attempts a file symlink; returns null on Windows when unprivileged symlink creation raises EPERM. */
function tryFileLink(target: string, linkPath: string): string | null {
  try {
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath, 'file');
    return linkPath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') return null;
    throw error;
  }
}

/** Clean env map with no handoff overrides and an explicit scratch IA_HOME. */
function cleanEnv(iaHome: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, IA_HOME: iaHome, ...extra };
  for (const key of [ALLOW_HANDOFF, HANDOFF_FROM, NO_HANDOFF]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

describe('Decision 3: distinguishable real executable binaries lifecycle', () => {
  it('runs launching before trust -> pinned after grant (no IA_ALLOW_HANDOFF) -> launching owns revoke -> launching after revoke', () => {
    const logFile = resolve(scratch('trust-lifecycle-log'), 'exec.jsonl');
    const iaHome = resolve(scratch('trust-lifecycle-home'), '.ia');
    const launching = cliStub(scratch('trust-lifecycle-launching'), {
      who: 'launching',
      version: '3.13.1',
      logFile,
    });
    const { root, local } = makeWorkspace('trust-lifecycle-ws', {
      range: '3.12.0',
      installedVersion: '3.12.0',
      logFile,
    });
    expect(local).not.toBeNull();
    const env = cleanEnv(iaHome);

    type LogRow = {
      readonly who: string;
      readonly version: string;
      readonly argv: string[];
      readonly from: string | null;
    };
    const readLog = (): LogRow[] =>
      readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as LogRow);

    /** Executes one invocation through the exact `bin.ts` decision (`handoffTarget` -> `handOff` or launching stub). */
    const invoke = (argv: readonly string[]): { readonly target: LocalCli | null; readonly code: number } => {
      const target = handoffTarget({
        argv,
        cwd: root,
        env,
        packageRoot: launching.packageRoot,
        iaHome,
        extensions: [],
        coreTokens: CORE_TOKENS,
      });
      if (target !== null) {
        return { target, code: handOff(target, argv, env, launching.packageRoot) };
      }
      const res = spawnSync(process.execPath, [launching.entry, ...argv], { cwd: root, env, encoding: 'utf8' });
      expect(res.error).toBeUndefined();
      return { target: null, code: res.status ?? 1 };
    };

    // 1. Before trust (NO IA_ALLOW_HANDOFF): launching binary runs.
    const step1 = invoke(['validate', '--json']);
    expect(step1.target).toBeNull();
    expect(step1.code).toBe(0);
    expect(readLog()).toEqual([{ who: 'launching', version: '3.13.1', argv: ['validate', '--json'], from: null }]);

    // 2. Grant trust -> next normal command hands off to pinned binary with NO IA_ALLOW_HANDOFF.
    const granted = grantWorkspaceTrust(iaHome, root, local!, new Date('2026-12-31T00:00:00.000Z'));
    expect(granted.previous).toBeNull();
    expect(granted.entry).toEqual({
      root: realpathSync(root),
      version: '3.12.0',
      packageRoot: realpathSync(local!.packageRoot),
      addedAt: '2026-12-31T00:00:00.000Z',
    });

    const step2 = invoke(['validate', '--json']);
    expect(step2.target?.packageRoot).toBe(local!.packageRoot);
    expect(step2.code).toBe(0);
    expect(readLog().at(-1)).toEqual({
      who: 'pinned',
      version: '3.12.0',
      argv: ['validate', '--json'],
      from: launching.packageRoot,
    });

    // 3. Revoke trust: `versions` ALWAYS stays on launching CLI — pinned binary is NEVER invoked!
    const revokeArgv = ['versions', 'trust', '--remove', '--apply'];
    const step3 = invoke(revokeArgv);
    expect(step3.target).toBeNull();
    expect(step3.code).toBe(0);
    expect(readLog().at(-1)).toEqual({
      who: 'launching',
      version: '3.13.1',
      argv: revokeArgv,
      from: null,
    });
    const revoked = revokeWorkspaceTrust(iaHome, root);
    expect(revoked.removed).toEqual(granted.entry);

    // 4. After revocation -> next normal command stays on launching binary with NO env var.
    const step4 = invoke(['validate', '--json']);
    expect(step4.target).toBeNull();
    expect(step4.code).toBe(0);
    expect(readLog()).toEqual([
      { who: 'launching', version: '3.13.1', argv: ['validate', '--json'], from: null },
      { who: 'pinned', version: '3.12.0', argv: ['validate', '--json'], from: launching.packageRoot },
      { who: 'launching', version: '3.13.1', argv: revokeArgv, from: null },
      { who: 'launching', version: '3.13.1', argv: ['validate', '--json'], from: null },
    ]);
  });

  it('handoffTarget excludes all forms of `versions` even when trusted or IA_ALLOW_HANDOFF=1', () => {
    const iaHome = resolve(scratch('trust-versions-home'), '.ia');
    const launching = cliStub(scratch('trust-versions-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-versions-ws', { range: '3.12.0', installedVersion: '3.12.0' });
    grantWorkspaceTrust(iaHome, root, local!);

    for (const env of [cleanEnv(iaHome), cleanEnv(iaHome, { [ALLOW_HANDOFF]: '1' })]) {
      for (const argv of [
        ['versions'],
        ['versions', '--json'],
        ['versions', 'trust'],
        ['versions', 'trust', '--apply'],
        ['versions', 'trust', '--remove', '--apply'],
        ['versions', '--root', root],
      ]) {
        expect(
          handoffTarget({
            argv,
            cwd: root,
            env,
            packageRoot: launching.packageRoot,
            iaHome,
            extensions: [],
            coreTokens: CORE_TOKENS,
          }),
          `argv=${argv.join(' ')}`,
        ).toBeNull();
      }
    }
  });

  it('built dist/bin.js hands off via persisted config.json without IA_ALLOW_HANDOFF and stays lightweight', async () => {
    const iaHome = resolve(scratch('trust-bin-home'), '.ia');
    const { root, local } = makeWorkspace('trust-bin-ws', { range: '9.9.9', installedVersion: '9.9.9' });
    const env = cleanEnv(iaHome);

    // Before trust: dist/bin.js answers itself.
    const before = await runBounded(process.execPath, [CLI_BIN, '--version'], { cwd: root, env, timeoutMs: 30_000 });
    expect(before.status, before.stderr).toBe(0);
    expect(before.stdout).not.toContain('"who":"pinned"');

    // Grant trust -> dist/bin.js hands off to pinned copy with NO IA_ALLOW_HANDOFF and without loading main.js/consumer.js.
    grantWorkspaceTrust(iaHome, root, local!);
    const hookDir = scratch('trust-bin-hook');
    const loadedLog = resolve(hookDir, 'loaded.txt');
    const hook = resolve(hookDir, 'hook.mjs');
    put(loadedLog, '');
    put(
      hook,
      [
        "import { appendFileSync } from 'node:fs';",
        "import { registerHooks } from 'node:module';",
        'registerHooks({ load(url, context, next) { appendFileSync(process.env.LOADED_LOG, url + "\\n"); return next(url, context); } });',
        '',
      ].join('\n'),
    );
    const after = await runBounded(process.execPath, ['--import', pathToFileURL(hook).href, CLI_BIN, 'validate'], {
      cwd: root,
      env: { ...env, LOADED_LOG: loadedLog },
      timeoutMs: 30_000,
    });
    expect(after.status, after.stderr).toBe(0);
    const parsed = JSON.parse(after.stdout) as { who: string; version: string; argv: string[]; from: string };
    expect(parsed).toEqual({
      who: 'pinned',
      version: '9.9.9',
      argv: ['validate'],
      from: realpathSync(cli),
    });
    const loaded = readFileSync(loadedLog, 'utf8')
      .split('\n')
      .filter((url) => url.startsWith('file:'))
      .map((url) => fileURLToPath(url));
    const own = (file: string) => loaded.some((path) => sameFile(path, resolve(cli, 'dist', file)));
    expect(own('bin.js') && own('handoff.js') && own('handoff-trust.js'), loaded.join('\n')).toBe(true);
    expect(own('main.js') || own('consumer.js'), loaded.join('\n')).toBe(false);

    // Revoke -> dist/bin.js stays on itself again.
    revokeWorkspaceTrust(iaHome, root);
    const afterRevoke = await runBounded(process.execPath, [CLI_BIN, '--version'], {
      cwd: root,
      env,
      timeoutMs: 30_000,
    });
    expect(afterRevoke.status, afterRevoke.stderr).toBe(0);
    expect(afterRevoke.stdout).not.toContain('"who":"pinned"');
  });
});

describe('Symlink, junction, and platform case/separator alias resolution', () => {
  it('resolves symlinked/junctioned workspace root and packageRoot canonically across grant, lookup, match, and revoke', () => {
    const iaHome = resolve(scratch('trust-link-home'), '.ia');
    const launching = cliStub(scratch('trust-link-launching'), { who: 'launching', version: '3.13.1' });
    const root = realpathSync(scratch('trust-link-ws'));
    mkdirSync(resolve(root, '.ia/src'), { recursive: true });
    putJson(resolve(root, 'package.json'), { devDependencies: { '@inventarch/cli': '3.12.5' } });
    const realPkg = cliStub(scratch('trust-link-real-pkg'), { who: 'pinned', version: '3.12.5' });
    const pkgLink = tryDirLink(realPkg.packageRoot, resolve(root, 'node_modules/@inventarch/cli'));
    const rootLink = tryDirLink(root, resolve(scratch('trust-link-alias'), 'ws-link'));
    if (pkgLink === null || rootLink === null) {
      // Skip gracefully on restricted Windows hosts without junction/symlink permission.
      return;
    }

    const resolved = resolveWorkspaceCli(rootLink);
    expect(resolved.local).not.toBeNull();
    const granted = grantWorkspaceTrust(iaHome, rootLink, resolved.local!);
    expect(granted.entry.root).toBe(realpathSync(root));
    expect(granted.entry.packageRoot).toBe(realpathSync(realPkg.packageRoot));

    expect(findTrustedWorkspace(iaHome, root)).toEqual(granted.entry);
    expect(findTrustedWorkspace(iaHome, rootLink)).toEqual(granted.entry);
    expect(matchesTrustedCopy(granted.entry, root, resolved.local!)).toBe(true);
    expect(matchesTrustedCopy(granted.entry, rootLink, resolved.local!)).toBe(true);

    const env = cleanEnv(iaHome);
    expect(runnableCopy(rootLink, { env, running: launching.packageRoot, iaHome })).toMatchObject({
      version: '3.12.5',
      packageRoot: realpathSync(realPkg.packageRoot),
    });
    expect(evaluateWorkspaceTrust({ root: rootLink, running: launching.packageRoot, env, iaHome })).toMatchObject({
      state: 'trusted-in-home',
      runnable: true,
      installedVersion: '3.12.5',
    });

    // Revoking through the alias removes the canonical entry cleanly.
    expect(revokeWorkspaceTrust(iaHome, rootLink).removed).toEqual(granted.entry);
    expect(findTrustedWorkspace(iaHome, root)).toBeNull();
  });

  it('resolves trailing separators, relative segments, and Windows case/forward-slash aliases', () => {
    const iaHome = resolve(scratch('trust-alias-home'), '.ia');
    const launching = cliStub(scratch('trust-alias-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-alias-ws', { range: '^3.12.0', installedVersion: '3.12.3' });
    const granted = grantWorkspaceTrust(iaHome, root, local!);
    const env = cleanEnv(iaHome);

    const aliases = [
      `${root}/`,
      resolve(root, '.', '.'),
      ...(process.platform === 'win32'
        ? [
            root.replaceAll('\\', '/'),
            `${root.replaceAll('\\', '/')}/`,
            root.toLowerCase(),
            root.toUpperCase().replaceAll('\\', '/'),
          ]
        : []),
    ];

    for (const alias of aliases) {
      expect(findTrustedWorkspace(iaHome, alias), alias).toEqual(granted.entry);
      expect(matchesTrustedCopy(granted.entry, alias, local!), alias).toBe(true);
      expect(runnableCopy(alias, { env, running: launching.packageRoot, iaHome })?.version, alias).toBe('3.12.3');
      expect(evaluateWorkspaceTrust({ root: alias, running: launching.packageRoot, env, iaHome }).state, alias).toBe(
        'trusted-in-home',
      );
    }

    const revokeAlias = process.platform === 'win32' ? root.toLowerCase().replaceAll('\\', '/') : `${root}/`;
    expect(revokeWorkspaceTrust(iaHome, revokeAlias).removed).toEqual(granted.entry);
    expect(findTrustedWorkspace(iaHome, root)).toBeNull();
  });
});

describe('Declared range vs installed version change & post-pin stop-before-launch', () => {
  it('changing installed version within the same declared range sets trust-expired and blocks handoff', () => {
    const iaHome = resolve(scratch('trust-range-home'), '.ia');
    const launching = cliStub(scratch('trust-range-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-range-ws', { range: '^3.13.0', installedVersion: '3.13.0' });
    const env = cleanEnv(iaHome);

    grantWorkspaceTrust(iaHome, root, local!);
    expect(evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome })).toMatchObject({
      state: 'trusted-in-home',
      runnable: true,
      declaredRange: '^3.13.0',
      installedVersion: '3.13.0',
    });

    // Upgrade installed package to 3.13.2 while declared range stays "^3.13.0".
    cliStub(resolve(root, 'node_modules/@inventarch/cli'), { who: 'pinned', version: '3.13.2' });

    const evaluated = evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome });
    expect(evaluated).toMatchObject({
      state: 'trust-expired',
      runnable: false,
      declaredRange: '^3.13.0',
      installedVersion: '3.13.2',
    });
    expect(evaluated.trustedEntry?.version).toBe('3.13.0');
    expect(evaluated.detail).toContain('3.13.0');
    expect(evaluated.detail).toContain('3.13.2');
    expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome })).toBeNull();
    expect(
      handoffTarget({
        argv: ['validate'],
        cwd: root,
        env,
        packageRoot: launching.packageRoot,
        iaHome,
        extensions: [],
        coreTokens: CORE_TOKENS,
      }),
    ).toBeNull();
  });

  it('moving packageRoot (e.g., hoisting) with the same installed version sets trust-expired', () => {
    const iaHome = resolve(scratch('trust-move-home'), '.ia');
    const launching = cliStub(scratch('trust-move-launching'), { who: 'launching', version: '3.13.1' });
    const repo = realpathSync(scratch('trust-move-repo'));
    putJson(resolve(repo, 'package.json'), { workspaces: ['packages/*'] });
    const member = resolve(repo, 'packages/app');
    mkdirSync(resolve(member, '.ia/src'), { recursive: true });
    putJson(resolve(member, 'package.json'), { devDependencies: { '@inventarch/cli': '3.13.0' } });
    const localInMember = cliStub(resolve(member, 'node_modules/@inventarch/cli'), {
      who: 'pinned',
      version: '3.13.0',
    });
    const env = cleanEnv(iaHome);

    grantWorkspaceTrust(iaHome, member, localInMember);
    expect(evaluateWorkspaceTrust({ root: member, running: launching.packageRoot, env, iaHome }).state).toBe(
      'trusted-in-home',
    );

    // Move the copy to the hoisted workspaces root with the same version 3.13.0.
    rmSync(resolve(member, 'node_modules'), { recursive: true, force: true });
    cliStub(resolve(repo, 'node_modules/@inventarch/cli'), { who: 'pinned', version: '3.13.0' });

    expect(evaluateWorkspaceTrust({ root: member, running: launching.packageRoot, env, iaHome })).toMatchObject({
      state: 'trust-expired',
      runnable: false,
      installedVersion: '3.13.0',
    });
    expect(runnableCopy(member, { env, running: launching.packageRoot, iaHome })).toBeNull();
  });

  function makeConsoleState(root: string, runningPkg: string, repo: LocalCli | null, home: string): ConsoleState {
    return {
      root,
      running: { packageRoot: runningPkg, version: '3.13.1' },
      repo,
      checks: [],
      areas: [],
      repoFailure: null,
      tracked: true,
      refreshNow: null,
      refreshNowWhy: 'off',
      facts: {
        home,
        latest: '3.14.0',
        manifestDir: root,
        manager: 'npm',
        managerConflict: [],
        generation: true,
        marketplace: false,
      },
    };
  }

  function makePinAndRestoreOffer(): Offer {
    const pinStep: Step = {
      program: 'external',
      argv: [process.execPath, '-e', '/* pin @inventarch/cli@3.14.0 */'],
      flow: 'confirm',
      writesTo: 'repo',
    };
    const restoreStep: Step = {
      ...iaFix(['restore', '--apply'], 'repo').fix!,
      requires: 'repo-copy',
    };
    return {
      id: 'upgrade-workspace-cli',
      answers: ['cli-version'],
      title: 'Upgrade workspace CLI to 3.14.0',
      explain: 'Pins @inventarch/cli to 3.14.0 and restores the active generation.',
      steps: [pinStep, restoreStep],
      changes: ['this repo (package.json, lockfile)', 'this repo (.ia/)'],
      group: 'attention',
      area: 'cli',
      writesTo: ['repo'],
      batchable: false,
    };
  }

  it('runOffer stops BEFORE launching restore --apply when pin installs a new version and trust expires', async () => {
    const iaHome = resolve(scratch('trust-run-home'), '.ia');
    const launching = cliStub(scratch('trust-run-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-run-ws', { range: '^3.13.0', installedVersion: '3.13.0' });
    grantWorkspaceTrust(iaHome, root, local!);
    const env = cleanEnv(iaHome);

    const spawned: { readonly file: string; readonly args: readonly string[] }[] = [];
    const printed: string[] = [];
    const questions: string[] = [];
    const io: RunIO = {
      screen: { leave: () => {}, enter: () => {}, invalidate: () => {} },
      spawn: async (file, args) => {
        spawned.push({ file, args });
        // Step 1 simulates package manager installing @inventarch/cli 3.14.0.
        putJson(resolve(root, 'package.json'), { devDependencies: { '@inventarch/cli': '3.14.0' } });
        cliStub(resolve(root, 'node_modules/@inventarch/cli'), { who: 'pinned', version: '3.14.0' });
        return 0;
      },
      ask: async (question) => {
        questions.push(question);
        return true;
      },
      prompt: async () => null,
      waitKey: async () => {},
      print: (text) => printed.push(text),
      resolveRepo: (targetRoot) => runnableCopy(targetRoot, { env, running: launching.packageRoot, iaHome }),
      env,
      cwd: root,
    };

    const result = await runOffer(
      makePinAndRestoreOffer(),
      makeConsoleState(root, launching.packageRoot, local, iaHome),
      io,
    );

    expect(result).toEqual({ completed: 1, exitCode: null });
    // Step 2 (`restore --apply`) MUST have 0 launches and 0 confirmation prompts!
    expect(spawned).toHaveLength(1);
    expect(questions).toHaveLength(1);
    const out = printed.join('\n');
    expect(out).toContain(
      'Stopped at step 2: @inventarch/cli 3.14.0 is installed in this workspace but handoff trust expired after the version change. Run "ia versions trust --apply" to authorize @inventarch/cli 3.14.0, then resume with "ia restore --apply".',
    );
    expect(out).toContain('Completed prior step:');
  });

  it('runOfferInline stops BEFORE launching restore --apply when pin installs a new version and trust expires, then allows resume after re-trust', async () => {
    const iaHome = resolve(scratch('trust-inline-home'), '.ia');
    const launching = cliStub(scratch('trust-inline-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-inline-ws', { range: '^3.13.0', installedVersion: '3.13.0' });
    grantWorkspaceTrust(iaHome, root, local!);
    const env = cleanEnv(iaHome);

    const spawned: { readonly file: string; readonly args: readonly string[] }[] = [];
    const consentCommands: string[] = [];
    const io: InlineRunIO = {
      spawn: async (file, args) => {
        spawned.push({ file, args });
        putJson(resolve(root, 'package.json'), { devDependencies: { '@inventarch/cli': '3.14.0' } });
        cliStub(resolve(root, 'node_modules/@inventarch/cli'), { who: 'pinned', version: '3.14.0' });
        return { exitCode: 0, aborted: false };
      },
      requestConsent: async (request) => {
        consentCommands.push(request.command);
        return 'y';
      },
      resolveRepo: (targetRoot) => runnableCopy(targetRoot, { env, running: launching.packageRoot, iaHome }),
      env,
      cwd: root,
    };

    const result = await runOfferInline(
      makePinAndRestoreOffer(),
      makeConsoleState(root, launching.packageRoot, local, iaHome),
      io,
    );

    expect(result.phase).toBe('failed');
    expect(result.completed).toBe(1);
    expect(result.exitCode).toBeNull();
    // Step 2 (`restore --apply`) MUST have 0 launches and 0 consent prompts!
    expect(spawned).toHaveLength(1);
    expect(consentCommands).toHaveLength(1);
    expect(result.outcome).toContain(
      'Stopped at step 2: @inventarch/cli 3.14.0 is installed in this workspace but handoff trust expired after the version change. Run "ia versions trust --apply" to authorize @inventarch/cli 3.14.0, then resume with "ia restore --apply".',
    );
    expect(result.outcome).toContain('Completed prior step:');

    // Re-authorizing the new 3.14.0 copy lets the user resume `ia restore --apply` on the new workspace copy.
    const upgraded = resolveWorkspaceCli(root).local!;
    expect(upgraded.version).toBe('3.14.0');
    grantWorkspaceTrust(iaHome, root, upgraded);

    const resumedSpawns: { readonly file: string; readonly args: readonly string[] }[] = [];
    const restoreOnly: Offer = {
      ...makePinAndRestoreOffer(),
      steps: [{ ...iaFix(['restore', '--apply'], 'repo').fix!, requires: 'repo-copy' }],
    };
    const resumed = await runOfferInline(restoreOnly, makeConsoleState(root, launching.packageRoot, upgraded, iaHome), {
      spawn: async (file, args) => {
        resumedSpawns.push({ file, args });
        return { exitCode: 0, aborted: false };
      },
      requestConsent: async () => 'y',
      resolveRepo: (targetRoot) => runnableCopy(targetRoot, { env, running: launching.packageRoot, iaHome }),
      env,
      cwd: root,
    });
    expect(resumed.phase).toBe('done');
    expect(resumed.completed).toBe(1);
    expect(resumedSpawns).toEqual([{ file: process.execPath, args: [upgraded.entry, 'restore', '--apply', '--yes'] }]);
  });

  it('runOfferInline reports untrusted, blocked-committed, and disabled-by-env accurately instead of claiming not installed', async () => {
    const iaHome = resolve(scratch('trust-reasons-home'), '.ia');
    const launching = cliStub(scratch('trust-reasons-launching'), { who: 'launching', version: '3.13.1' });
    const restoreStep: Step = { ...iaFix(['restore', '--apply'], 'repo').fix!, requires: 'repo-copy' };
    const singleOffer: Offer = { ...makePinAndRestoreOffer(), steps: [restoreStep] };

    // 1. Untrusted (never authorized)
    const untrustedWs = makeWorkspace('trust-reasons-untrusted', { range: '3.12.0', installedVersion: '3.12.0' });
    const untrustedEnv = cleanEnv(iaHome);
    const untrustedRes = await runOfferInline(
      singleOffer,
      makeConsoleState(untrustedWs.root, launching.packageRoot, null, iaHome),
      {
        spawn: async () => ({ exitCode: 0, aborted: false }),
        requestConsent: async () => 'y',
        resolveRepo: (r) => runnableCopy(r, { env: untrustedEnv, running: launching.packageRoot, iaHome }),
        env: untrustedEnv,
        cwd: untrustedWs.root,
      },
    );
    expect(untrustedRes.phase).toBe('failed');
    expect(untrustedRes.outcome).toBe(
      'Stopped at step 1: @inventarch/cli 3.12.0 is installed in this workspace but handoff trust is not authorized. Run "ia versions trust --apply" to authorize @inventarch/cli 3.12.0, then resume with "ia restore --apply".',
    );

    // 2. IA_NO_HANDOFF=1
    grantWorkspaceTrust(iaHome, untrustedWs.root, untrustedWs.local!);
    const disabledEnv = cleanEnv(iaHome, { [NO_HANDOFF]: '1' });
    const disabledRes = await runOfferInline(
      singleOffer,
      makeConsoleState(untrustedWs.root, launching.packageRoot, null, iaHome),
      {
        spawn: async () => ({ exitCode: 0, aborted: false }),
        requestConsent: async () => 'y',
        resolveRepo: (r) => runnableCopy(r, { env: disabledEnv, running: launching.packageRoot, iaHome }),
        env: disabledEnv,
        cwd: untrustedWs.root,
      },
    );
    expect(disabledRes.phase).toBe('failed');
    expect(disabledRes.outcome).toContain('IA_NO_HANDOFF=1');
    expect(disabledRes.outcome).toContain('ia restore --apply');

    // 3. Git-tracked copy
    const committedWs = makeWorkspace('trust-reasons-committed', { range: '3.12.0', installedVersion: '3.12.0' });
    expect(spawnSync('git', ['init', '-q'], { cwd: committedWs.root }).status).toBe(0);
    expect(
      spawnSync('git', ['add', '-f', 'node_modules/@inventarch/cli/package.json'], { cwd: committedWs.root }).status,
    ).toBe(0);
    grantWorkspaceTrust(iaHome, committedWs.root, committedWs.local!);
    const committedRes = await runOfferInline(
      singleOffer,
      makeConsoleState(committedWs.root, launching.packageRoot, null, iaHome),
      {
        spawn: async () => ({ exitCode: 0, aborted: false }),
        requestConsent: async () => 'y',
        resolveRepo: (r) => runnableCopy(r, { env: untrustedEnv, running: launching.packageRoot, iaHome }),
        env: untrustedEnv,
        cwd: committedWs.root,
      },
    );
    expect(committedRes.phase).toBe('failed');
    expect(committedRes.outcome).toContain('tracked by Git');
  });
});

describe('Strict safety precedence (IA_NO_HANDOFF, committed, inconclusive Git)', () => {
  it('IA_NO_HANDOFF=1 always overrides persisted trust', () => {
    const iaHome = resolve(scratch('trust-no-handoff-home'), '.ia');
    const launching = cliStub(scratch('trust-no-handoff-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-no-handoff-ws', { range: '3.12.0', installedVersion: '3.12.0' });
    grantWorkspaceTrust(iaHome, root, local!);

    const trustedEnv = cleanEnv(iaHome);
    expect(runnableCopy(root, { env: trustedEnv, running: launching.packageRoot, iaHome })).not.toBeNull();

    const blockedEnv = cleanEnv(iaHome, { [NO_HANDOFF]: '1' });
    expect(runnableCopy(root, { env: blockedEnv, running: launching.packageRoot, iaHome })).toBeNull();
    expect(
      handoffTarget({
        argv: ['validate'],
        cwd: root,
        env: blockedEnv,
        packageRoot: launching.packageRoot,
        iaHome,
        extensions: [],
        coreTokens: CORE_TOKENS,
      }),
    ).toBeNull();
    expect(evaluateWorkspaceTrust({ root, running: launching.packageRoot, env: blockedEnv, iaHome })).toMatchObject({
      state: 'disabled-by-env',
      runnable: false,
    });
  });

  it('git-tracked node_modules/@inventarch/cli refuses handoff even when trusted', () => {
    const iaHome = resolve(scratch('trust-committed-home'), '.ia');
    const launching = cliStub(scratch('trust-committed-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-committed-ws', { range: '3.12.0', installedVersion: '3.12.0' });
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    expect(spawnSync('git', ['add', '-f', 'node_modules/@inventarch/cli/package.json'], { cwd: root }).status).toBe(0);

    grantWorkspaceTrust(iaHome, root, local!);
    const env = cleanEnv(iaHome);

    expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome })).toBeNull();
    expect(
      handoffTarget({
        argv: ['validate'],
        cwd: root,
        env,
        packageRoot: launching.packageRoot,
        iaHome,
        extensions: [],
        coreTokens: CORE_TOKENS,
      }),
    ).toBeNull();
    expect(evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome })).toMatchObject({
      state: 'blocked-committed',
      runnable: false,
    });
  });

  it('inconclusive Git check (non-zero, timeout/null, missing git) inside a work tree refuses handoff even when trusted', () => {
    const iaHome = resolve(scratch('trust-inconclusive-home'), '.ia');
    const launching = cliStub(scratch('trust-inconclusive-launching'), { who: 'launching', version: '3.13.1' });
    const { root, local } = makeWorkspace('trust-inconclusive-ws', { range: '3.12.0', installedVersion: '3.12.0' });
    // Real git repository with UNTRACKED node_modules/@inventarch/cli.
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    grantWorkspaceTrust(iaHome, root, local!);
    const env = cleanEnv(iaHome);

    // Sanity check: with working git, untracked trusted copy IS runnable.
    expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome })?.version).toBe('3.12.0');

    // 1. Failing git (non-zero exit) on PATH inside a work tree -> refused.
    const badGit = failingGitDir('trust-inconclusive-badgit');
    withPath(badGit, () => {
      expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome })).toBeNull();
      expect(evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome })).toMatchObject({
        state: 'blocked-committed',
        runnable: false,
      });
    });

    // 2. Missing git on PATH inside a work tree -> refused.
    const emptyPath = scratch('trust-inconclusive-nogit');
    withPath(emptyPath, () => {
      expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome })).toBeNull();
      expect(evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome })).toMatchObject({
        state: 'blocked-committed',
        runnable: false,
      });
    });

    // 3. Timed-out / killed git (`null`) and non-zero (`EXITED`) via rememberCommitted inside a work tree -> refused.
    for (const answer of [null, EXITED] as const) {
      const ask = rememberCommitted(() => answer, {});
      expect(runnableCopy(root, { env, running: launching.packageRoot, iaHome, committed: ask })).toBeNull();
      expect(
        evaluateWorkspaceTrust({ root, running: launching.packageRoot, env, iaHome, committed: ask }),
      ).toMatchObject({
        state: 'blocked-committed',
        runnable: false,
      });
    }
  });
});

describe('config.json persistence, key preservation, and safety refusals', () => {
  it('preserves worktreeRoot, updateCheck, accountOffer, and unknown keys across grant, update, and revoke', () => {
    const iaHome = resolve(scratch('trust-preserve-home'), '.ia');
    const configPath = resolve(iaHome, 'config.json');
    const ws1 = makeWorkspace('trust-preserve-ws1', { range: '3.12.0', installedVersion: '3.12.0' });
    const ws2 = makeWorkspace('trust-preserve-ws2', { range: '3.13.0', installedVersion: '3.13.0' });

    const originalOtherKeys = {
      updateCheck: false,
      accountOffer: false,
      worktreeRoot: '/custom/worktrees',
      customFeatureFlag: { enabled: true, tags: ['a', 'b'] },
    };
    putJson(configPath, originalOtherKeys);

    // Grant ws1
    const g1 = grantWorkspaceTrust(iaHome, ws1.root, ws1.local!, new Date('2026-12-01T00:00:00.000Z'));
    expect(g1.previous).toBeNull();
    expect(g1.path).toBe(configPath);

    // Grant ws2
    const g2 = grantWorkspaceTrust(iaHome, ws2.root, ws2.local!, new Date('2026-12-02T00:00:00.000Z'));
    expect(g2.previous).toBeNull();

    // Update ws1 to 3.12.1 -> replaces ws1 entry cleanly, keeps ws2 + all other keys.
    const ws1Upgraded = cliStub(resolve(ws1.root, 'node_modules/@inventarch/cli'), {
      who: 'pinned',
      version: '3.12.1',
    });
    const g1Next = grantWorkspaceTrust(iaHome, ws1.root, ws1Upgraded, new Date('2026-12-03T00:00:00.000Z'));
    expect(g1Next.previous).toEqual(g1.entry);
    expect(readTrustedWorkspaces(iaHome)).toEqual([g2.entry, g1Next.entry]);

    const afterGrant = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(afterGrant['updateCheck']).toBe(false);
    expect(afterGrant['accountOffer']).toBe(false);
    expect(afterGrant['worktreeRoot']).toBe('/custom/worktrees');
    expect(afterGrant['customFeatureFlag']).toEqual({ enabled: true, tags: ['a', 'b'] });
    expect(afterGrant[TRUSTED_WORKSPACES_KEY]).toEqual([g2.entry, g1Next.entry]);

    // Revoke ws1 -> keeps ws2 and all other keys verbatim.
    const r1 = revokeWorkspaceTrust(iaHome, ws1.root);
    expect(r1.removed).toEqual(g1Next.entry);
    const afterRevoke1 = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(afterRevoke1['updateCheck']).toBe(false);
    expect(afterRevoke1['accountOffer']).toBe(false);
    expect(afterRevoke1['worktreeRoot']).toBe('/custom/worktrees');
    expect(afterRevoke1['customFeatureFlag']).toEqual({ enabled: true, tags: ['a', 'b'] });
    expect(afterRevoke1[TRUSTED_WORKSPACES_KEY]).toEqual([g2.entry]);

    // Revoke ws2 -> keeps all other keys verbatim.
    const r2 = revokeWorkspaceTrust(iaHome, ws2.root);
    expect(r2.removed).toEqual(g2.entry);
    const afterRevoke2 = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(afterRevoke2['updateCheck']).toBe(false);
    expect(afterRevoke2['accountOffer']).toBe(false);
    expect(afterRevoke2['worktreeRoot']).toBe('/custom/worktrees');
    expect(afterRevoke2['customFeatureFlag']).toEqual({ enabled: true, tags: ['a', 'b'] });
    expect(afterRevoke2[TRUSTED_WORKSPACES_KEY]).toEqual([]);
  });

  it('revoke returns removed: null cleanly without creating a missing home or config.json', () => {
    const missingHome = resolve(scratch('trust-missing-home'), 'never-created/.ia');
    const ws = makeWorkspace('trust-missing-ws');
    const res = revokeWorkspaceTrust(missingHome, ws.root);
    expect(res).toEqual({ removed: null, path: resolve(missingHome, 'config.json') });
    expect(existsSync(missingHome)).toBe(false);
    expect(existsSync(res.path)).toBe(false);
  });

  it('revoke cleanly removes trust even after local copy is uninstalled or workspace directory is deleted', () => {
    const iaHome = resolve(scratch('trust-revoke-gone-home'), '.ia');
    const ws1 = makeWorkspace('trust-revoke-uninstalled');
    const g1 = grantWorkspaceTrust(iaHome, ws1.root, ws1.local!);
    rmSync(resolve(ws1.root, 'node_modules'), { recursive: true, force: true });
    expect(revokeWorkspaceTrust(iaHome, ws1.root).removed).toEqual(g1.entry);

    const ws2 = makeWorkspace('trust-revoke-deleted');
    const g2 = grantWorkspaceTrust(iaHome, ws2.root, ws2.local!);
    rmSync(ws2.root, { recursive: true, force: true });
    expect(revokeWorkspaceTrust(iaHome, ws2.root).removed).toEqual(g2.entry);
    expect(readTrustedWorkspaces(iaHome)).toEqual([]);
  });

  it('grant creates a missing IA home directory automatically and refuses workspace-like homes containing src/', () => {
    const freshHome = resolve(scratch('trust-create-home'), 'nested/.ia');
    const ws = makeWorkspace('trust-create-ws');
    const granted = grantWorkspaceTrust(freshHome, ws.root, ws.local!);
    expect(existsSync(granted.path)).toBe(true);
    expect(readTrustedWorkspaces(freshHome)).toEqual([granted.entry]);

    const workspaceLikeHome = resolve(scratch('trust-src-home'), '.ia');
    mkdirSync(resolve(workspaceLikeHome, 'src'), { recursive: true });
    expect(() => grantWorkspaceTrust(workspaceLikeHome, ws.root, ws.local!)).toThrow(/contains src\//);
    expect(existsSync(resolve(workspaceLikeHome, 'config.json'))).toBe(false);
    expect(readTrustedWorkspaces(workspaceLikeHome)).toEqual([]);
  });

  it('refuses symlinked config.json on grant, revoke, and read', () => {
    const iaHome = resolve(scratch('trust-symcfg-home'), '.ia');
    const targetFile = resolve(scratch('trust-symcfg-target'), 'real-config.json');
    putJson(targetFile, { updateCheck: true });
    mkdirSync(iaHome, { recursive: true });
    const link = tryFileLink(targetFile, resolve(iaHome, 'config.json'));
    if (link === null) {
      // Skip gracefully on unprivileged Windows hosts where file symlinks require Developer Mode / elevation.
      return;
    }

    const ws = makeWorkspace('trust-symcfg-ws');
    expect(() => grantWorkspaceTrust(iaHome, ws.root, ws.local!)).toThrow(/symlinked/);
    expect(() => revokeWorkspaceTrust(iaHome, ws.root)).toThrow(/symlinked/);
    expect(readTrustedWorkspaces(iaHome)).toEqual([]);
  });

  it('readTrustedWorkspaces never throws and safely skips malformed entries', () => {
    expect(readTrustedWorkspaces(null)).toEqual([]);
    expect(readTrustedWorkspaces(undefined)).toEqual([]);
    expect(readTrustedWorkspaces('')).toEqual([]);

    const badJsonHome = resolve(scratch('trust-badjson-home'), '.ia');
    put(resolve(badJsonHome, 'config.json'), '{not valid json');
    expect(readTrustedWorkspaces(badJsonHome)).toEqual([]);

    const mixedHome = resolve(scratch('trust-mixed-home'), '.ia');
    const ws = makeWorkspace('trust-mixed-ws');
    const validEntry = {
      root: ws.root,
      version: '3.13.0',
      packageRoot: ws.local!.packageRoot,
      addedAt: '2026-12-31T00:00:00.000Z',
    };
    putJson(resolve(mixedHome, 'config.json'), {
      [TRUSTED_WORKSPACES_KEY]: [
        null,
        42,
        {
          root: 'relative/path',
          version: '3.13.0',
          packageRoot: ws.local!.packageRoot,
          addedAt: '2026-12-31T00:00:00Z',
        },
        { root: ws.root, version: '', packageRoot: ws.local!.packageRoot, addedAt: '2026-12-31T00:00:00Z' },
        { root: ws.root, version: '3.13.0', packageRoot: ws.local!.packageRoot, addedAt: 'not-a-date' },
        validEntry,
      ],
    });
    expect(readTrustedWorkspaces(mixedHome)).toEqual([validEntry]);
  });

  it('evaluateWorkspaceTrust covers unpinned, not-installed, same-as-running, env-allowed, and untrusted states', () => {
    const iaHome = resolve(scratch('trust-states-home'), '.ia');
    const launching = cliStub(scratch('trust-states-launching'), { who: 'launching', version: '3.13.1' });
    const env = cleanEnv(iaHome);

    const unpinned = makeWorkspace('trust-state-unpinned', { range: null, installedVersion: null });
    expect(evaluateWorkspaceTrust({ root: unpinned.root, running: launching.packageRoot, env, iaHome })).toMatchObject({
      state: 'unpinned',
      runnable: false,
      declaredRange: null,
      installedVersion: null,
    });

    const notInstalled = makeWorkspace('trust-state-notinstalled', { range: '^3.13.0', installedVersion: null });
    expect(
      evaluateWorkspaceTrust({ root: notInstalled.root, running: launching.packageRoot, env, iaHome }),
    ).toMatchObject({
      state: 'not-installed',
      runnable: false,
      declaredRange: '^3.13.0',
      installedVersion: null,
    });

    const installed = makeWorkspace('trust-state-installed', { range: '^3.13.0', installedVersion: '3.13.0' });
    expect(
      evaluateWorkspaceTrust({ root: installed.root, running: installed.local!.packageRoot, env, iaHome }),
    ).toMatchObject({
      state: 'same-as-running',
      runnable: true,
      installedVersion: '3.13.0',
    });

    expect(evaluateWorkspaceTrust({ root: installed.root, running: launching.packageRoot, env, iaHome })).toMatchObject(
      {
        state: 'untrusted',
        runnable: false,
        installedVersion: '3.13.0',
      },
    );

    expect(
      evaluateWorkspaceTrust({
        root: installed.root,
        running: launching.packageRoot,
        env: cleanEnv(iaHome, { [ALLOW_HANDOFF]: '1' }),
        iaHome,
      }),
    ).toMatchObject({
      state: 'env-allowed',
      runnable: true,
      installedVersion: '3.13.0',
    });
  });
});
