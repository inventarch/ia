/**
 * The console's state (console/state.ts, console/load.ts): which copy each doctor row comes from (six
 * user-state rows and every extension row from the running copy, every other row from the workspace's own copy), what
 * a repo copy's `doctor --json` run counts as a report, and how rows group into areas. Doctor collection is effectful,
 * so the tests inject fixed views and runs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { recordDecision } from '@inventarch/distribution/decisions';
import { afterAll, describe, expect, it } from 'vitest';
import type { Extension } from '../src/consumer.js';
import type { Check, CheckStatus, DoctorView } from '../src/doctor.js';
import type { ExtensionConsole } from '../src/doctor-extensions.js';
import { EXTENSION_CHECKS_FORMAT } from '../src/doctor-extensions.js';
import { iaFix } from '../src/fix.js';
import type { LocalCli } from '../src/local-cli.js';
import { createDoctorWorkerPool, resolveWorkerLaunch } from '../src/console/doctor-worker.js';
import {
  applySharedUserRows,
  createRefreshCoordinator,
  DIRECTORY_INDEPENDENT_USER_ROWS,
  extractSharedUserRows,
  loadState,
} from '../src/console/load.js';
import { offersFor } from '../src/console/offers.js';
import type { AreaRow, ConsoleCheck } from '../src/console/state.js';
import {
  AREA_TABLE,
  areaOf,
  areasOf,
  assembleRows,
  DEFAULT_AREA,
  RUNNING_ROWS,
  readDoctorReport,
  runningOwner,
} from '../src/console/state.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

const check = (id: string, status: CheckStatus = 'ok', extra: Partial<Check> = {}): Check => ({
  id,
  section: 'Environment',
  title: id,
  status,
  detail: `${id} detail`,
  remedy: null,
  fix: null,
  ...extra,
});
const SIX = ['install-channel', 'ia-home', 'plugin-claude', 'updates', 'updates-account', 'workspace-decision'];
const copy: LocalCli = { packageRoot: '/srv/ws/node_modules/@inventarch/cli', version: '3.4.0', entry: '/srv/ws/e.js' };
const report = (checks: readonly unknown[], status = 0) => ({
  status,
  stdout: JSON.stringify({ version: 1, checks, counts: {} }),
});
const json = (row: Check) => ({
  id: row.id,
  title: row.title,
  status: row.status,
  detail: row.detail,
  remedy: row.remedy,
  fix: row.fix,
});
const byId = (rows: readonly ConsoleCheck[]) => Object.fromEntries(rows.map((row) => [row.id, row]));
const ACCOUNT: ExtensionConsole = {
  areas: [{ id: 'account', title: 'Account', checks: ['acme-account', 'acme-mcp'] }],
  offers: [],
  state: 'acme/state.json',
};
const acme: Extension = {
  token: 'acme',
  summary: 'Acme',
  run: async () => ({ exitCode: 0, stdout: '' }),
  console: ACCOUNT,
};

describe('readDoctorReport', () => {
  const failing = check('records', 'fail', {
    remedy: 'ia validate',
    fix: { program: 'ia', argv: ['validate'], flow: 'immediate', writesTo: 'none' },
  });
  it('exit 0 with valid JSON is a report', () => {
    expect(readDoctorReport(report([json(check('node'))]))).toEqual({ ok: true, checks: [check('node')] });
  });
  it('exit 1 with valid JSON and a failing check is a report, its checks and fixes kept', () => {
    const read = readDoctorReport(report([json(failing)], 1));
    expect(read).toEqual({ ok: true, checks: [failing] });
  });
  it('exit 2 is a failed copy (usage)', () => {
    expect(readDoctorReport(report([json(check('node'))], 2))).toEqual({ ok: false, why: 'exit 2' });
  });
  it('exit 3 is a failed copy', () => {
    expect(readDoctorReport({ status: 3, stdout: '' })).toEqual({ ok: false, why: 'exit 3' });
  });
  it('a crash: exit 1 with non-JSON stdout is a failed copy', () => {
    expect(readDoctorReport({ status: 1, stdout: 'TypeError: boom\n' })).toEqual({ ok: false, why: 'no JSON' });
  });
  it('a timeout (status null, timedOut) is a failed copy', () => {
    expect(readDoctorReport({ status: null, stdout: '', timedOut: true })).toEqual({
      ok: false,
      why: 'timed out after 20 s',
    });
  });
  it('a signal (status null) is a failed copy', () => {
    expect(readDoctorReport({ status: null, stdout: '' })).toEqual({ ok: false, why: 'ended by a signal' });
  });
  it('empty stdout, malformed JSON, version 2, a missing checks array and a check without id are failed copies', () => {
    expect(readDoctorReport({ status: 0, stdout: '' })).toEqual({ ok: false, why: 'no JSON' });
    expect(readDoctorReport({ status: 0, stdout: '{"version":1,' })).toEqual({ ok: false, why: 'no JSON' });
    const shapes = [
      { version: 2, checks: [] },
      { version: 1 },
      { version: 1, checks: [{ status: 'ok', detail: 'x' }] },
      { version: 1, checks: [{ id: 'node', status: 'great', detail: 'x' }] },
      [],
    ];
    for (const shape of shapes)
      expect(readDoctorReport({ status: 0, stdout: JSON.stringify(shape) })).toEqual({
        ok: false,
        why: 'unrecognised output',
      });
  });
});

describe('assembleRows', () => {
  const running = SIX.map((id) => check(id, 'ok', { detail: `${id} running` }));
  const inProcess = ['cli-version', 'node', 'records', 'kits', 'marketplace'].map((id) =>
    check(id, 'ok', { detail: `${id} in-process` }),
  );
  const noCliVersion = (): Check => {
    throw new Error('not expected');
  };
  it('RUNNING_ROWS has exactly the six user-state ids', () => {
    expect([...RUNNING_ROWS].sort()).toEqual([...SIX].sort());
  });
  it('the six user-state rows come from the running copy, every other row from the repo copy', () => {
    const repo = readDoctorReport(
      report([
        json(check('cli-version', 'warn', { detail: 'repo says' })),
        json(check('records', 'ok', { detail: 'repo records' })),
        json(check('marketplace', 'info', { detail: 'repo marketplace' })),
        json(check('kits', 'ok', { detail: 'repo kits' })),
        json(check('install-channel', 'fail', { detail: 'repo channel' })),
        json(check('units', 'warn', { detail: 'a row no console knows' })),
      ]),
    );
    const { checks, repoFailure } = assembleRows({
      running,
      inProcess,
      repo,
      repoCopy: copy,
      cliVersion: noCliVersion,
    });
    const rows = byId(checks);
    expect(repoFailure).toBeNull();
    for (const id of SIX) expect(rows[id]).toMatchObject({ from: 'running', detail: `${id} running` });
    expect(rows['install-channel']?.status).toBe('ok');
    expect(rows['records']).toMatchObject({ from: 'repo', detail: 'repo records' });
    expect(rows['units']).toMatchObject({ from: 'repo', status: 'warn' });
    expect(rows['node']).toBeUndefined();
  });
  it('marketplace comes from the repo copy', () => {
    const repo = readDoctorReport(report([json(check('cli-version')), json(check('marketplace', 'warn'))]));
    const rows = byId(assembleRows({ running, inProcess, repo, repoCopy: copy, cliVersion: noCliVersion }).checks);
    expect(rows['marketplace']).toMatchObject({ from: 'repo', status: 'warn' });
  });
  it('extension-declared rows come from the running copy even when a repo copy reports an id of the same name', () => {
    const repo = readDoctorReport(
      report([json(check('cli-version')), json(check('acme-account', 'fail', { detail: 'repo' }))]),
    );
    const rows = byId(
      assembleRows({
        running: [...running, check('acme-account', 'warn', { detail: 'running' })],
        inProcess,
        repo,
        repoCopy: copy,
        cliVersion: noCliVersion,
        owned: runningOwner([acme]),
      }).checks,
    );
    expect(rows['acme-account']).toMatchObject({ from: 'running', status: 'warn', detail: 'running' });
    // A declared id the running copy did not report is still never taken from the repo copy.
    const silent = assembleRows({
      running,
      inProcess,
      repo: readDoctorReport(report([json(check('cli-version')), json(check('acme-mcp', 'fail'))])),
      repoCopy: copy,
      cliVersion: noCliVersion,
      owned: runningOwner([acme]),
    });
    expect(byId(silent.checks)['acme-mcp']).toBeUndefined();
  });
  it('an older repo copy without cli-version keeps its rows, gets only cli-version computed with that copy as packageRoot, and its unreported rows stay unreported', () => {
    const seen: LocalCli[] = [];
    const repo = readDoctorReport(report([json(check('records', 'warn')), json(check('node'))]));
    const { checks } = assembleRows({
      running,
      inProcess,
      repo,
      repoCopy: copy,
      cliVersion: (from) => {
        seen.push(from);
        return check('cli-version', 'ok', { detail: `copy at ${from.packageRoot}` });
      },
    });
    expect(seen).toEqual([copy]);
    expect(checks.map((row) => row.id).sort()).toEqual([...SIX, 'cli-version', 'node', 'records'].sort());
    expect(checks.map((row) => row.id)).not.toContain('kits');
    expect(byId(checks)['cli-version']).toMatchObject({ from: 'in-process', detail: `copy at ${copy.packageRoot}` });
    expect(byId(checks)['records']).toMatchObject({ from: 'repo', status: 'warn' });
  });
  it('a failed repo doctor marks repo rows unknown with its cause and does not fall back to in-process rows', () => {
    const { checks, repoFailure } = assembleRows({
      running,
      inProcess,
      repo: { ok: false, why: 'exit 3' },
      repoCopy: copy,
      cliVersion: noCliVersion,
    });
    expect(repoFailure).toBe('exit 3');
    for (const id of ['cli-version', 'node', 'records', 'kits', 'marketplace'])
      expect(byId(checks)[id]).toMatchObject({ status: 'unknown', detail: 'doctor failed: exit 3', from: 'repo' });
    expect(checks.some((row) => row.detail.includes('in-process'))).toBe(false);
  });
  it('no local copy computes every row in-process', () => {
    const { checks, repoFailure } = assembleRows({
      running,
      inProcess,
      repo: null,
      repoCopy: null,
      cliVersion: noCliVersion,
    });
    expect(repoFailure).toBeNull();
    for (const id of ['cli-version', 'node', 'records', 'kits', 'marketplace'])
      expect(byId(checks)[id]).toMatchObject({ from: 'in-process', detail: `${id} in-process` });
    for (const id of SIX) expect(byId(checks)[id]?.from).toBe('running');
  });
});

describe('areas', () => {
  const rows = (entries: readonly [string, CheckStatus, ConsoleCheck['from']?][]): ConsoleCheck[] =>
    entries.map(([id, status, from = 'repo']) => ({ ...check(id, status), from, reported: true }));
  const area = (areas: ReturnType<typeof areasOf>, id: string) => areas.find((entry) => entry.id === id);
  it('the core areas are in design order, then Other, then extension areas', () => {
    const areas = areasOf(
      rows([
        ['marketplace', 'ok'],
        ['node', 'ok'],
        ['units', 'warn'],
        ['records', 'ok'],
        ['acme-account', 'ok', 'running'],
      ]),
      new Set(),
      [ACCOUNT],
    );
    expect(areas.map((entry) => entry.id)).toEqual([
      'cli',
      'records',
      'kits',
      'updates',
      'lock',
      'host',
      'plugin',
      'marketplace',
      'other',
      'account',
    ]);
    expect(areas.map((entry) => entry.title)).toEqual([
      'CLI',
      'Records',
      'Kits',
      'Updates',
      'Lock',
      'Host',
      'Plugin',
      'Marketplace',
      'Other',
      'Account',
    ]);
  });
  it('an older repo copy that predates marketplace leaves the Marketplace area showing —', () => {
    const areas = areasOf(
      rows([
        ['cli-version', 'ok'],
        ['records', 'ok'],
        ['install-channel', 'ok', 'running'],
      ]),
      new Set(),
    );
    expect(area(areas, 'marketplace')).toMatchObject({ status: 'absent', checks: [] });
    expect(area(areas, 'records')?.status).toBe('ok');
  });
  it('an unreported row shows — and does not count', () => {
    const areas = areasOf(rows([['acme-account', 'ok', 'running']]), new Set(), [ACCOUNT]);
    const account = area(areas, 'account')!;
    expect(account.status).toBe('ok');
    expect(account.checks.map((row) => [row.id, row.reported])).toEqual([
      ['acme-account', true],
      ['acme-mcp', false],
    ]);
    // With nothing reported at all, the area is there and shows —.
    expect(area(areasOf([], new Set(), [ACCOUNT]), 'account')).toMatchObject({ status: 'absent' });
  });
  it('worst status wins and info with an offer is setup', () => {
    const areas = areasOf(
      rows([
        ['records', 'ok'],
        ['root', 'warn'],
        ['kits', 'info'],
        ['host', 'info'],
        ['generation', 'info'],
        ['node', 'unknown'],
        ['vocabulary', 'fail'],
      ]),
      new Set(['kits', 'host']),
    );
    expect(area(areas, 'records')).toMatchObject({ status: 'warn', summary: 'root detail' });
    expect(area(areas, 'kits')?.status).toBe('setup');
    expect(area(areas, 'host')?.status).toBe('setup');
    expect(area(areas, 'lock')?.status).toBe('ok');
    expect(area(areas, 'cli')).toMatchObject({ status: 'fail', summary: 'vocabulary detail' });
  });
  it('a settled area is summarised from its representative row, a troubled one from its worst row', () => {
    const records = (detail: string, status: CheckStatus = 'ok'): ConsoleCheck => ({
      ...check('records', status),
      detail,
      from: 'repo',
      reported: true,
    });
    const root: ConsoleCheck = { ...check('root'), detail: '/srv/ws', from: 'repo', reported: true };
    const settled = areasOf([root, records('257 records, 0 errors, 2 warnings at revision a1b2c3d4e5f6')], new Set());
    expect(area(settled, 'records')?.summary).toBe('257 records · 2 warn');
    const failing = areasOf([root, records('257 records, 3 errors, 0 warnings at revision a1', 'fail')], new Set());
    expect(area(failing, 'records')?.summary).toBe('257 records · 3 errors');
    const cli: ConsoleCheck = {
      ...check('cli-version'),
      detail: "this workspace's copy 3.5.1, CLI dependency ^3.5.0",
      from: 'repo',
      reported: true,
    };
    const node: ConsoleCheck = { ...check('node'), detail: 'v22', from: 'repo', reported: true };
    expect(area(areasOf([node, cli], new Set()), 'cli')?.summary).toBe('3.5.1 repo');
  });
  it('an absent provider leaves no area', () => {
    // No repo copy reported and nothing in-process for these areas (outside a workspace): no Kits, Lock or Host cell,
    // and no Account cell without an extension that declares it.
    const areas = areasOf(
      rows([
        ['install-channel', 'ok', 'running'],
        ['updates', 'unknown', 'running'],
      ]),
      new Set(),
    );
    expect(areas.map((entry) => entry.id)).toEqual(['cli', 'updates']);
  });
  it('an extension area maps its declared checks', () => {
    expect(areaOf('acme-account', [ACCOUNT])).toBe('account');
    expect(areaOf('acme-account')).toBe(DEFAULT_AREA);
    expect(area(areasOf(rows([['acme-account', 'warn', 'running']]), new Set(), [ACCOUNT]), 'account')?.status).toBe(
      'warn',
    );
  });
  it('an unknown id lands in the default area without throwing', () => {
    for (const id of ['units', 'prepared', 'activation', 'pin-locks', 'version-line:3.x'])
      expect(areaOf(id)).toBe('other');
    const areas = areasOf(
      rows([
        ['units', 'warn'],
        ['node', 'ok'],
      ]),
      new Set(),
    );
    expect(area(areas, 'other')).toMatchObject({ title: 'Other', status: 'warn' });
    expect(area(areasOf(rows([['node', 'ok']]), new Set()), 'other')).toBeUndefined();
  });
  it('workspace-decision maps to no area, which is not the default', () => {
    expect(areaOf('workspace-decision')).toBeNull();
    const areas = areasOf(
      rows([
        ['workspace-decision', 'warn', 'running'],
        ['node', 'ok'],
      ]),
      new Set(),
    );
    expect(areas.flatMap((entry) => entry.checks.map((row) => row.id))).not.toContain('workspace-decision');
    expect(area(areas, 'other')).toBeUndefined();
  });
  it('the table maps every listed id and prefix', () => {
    const expected: Record<string, string | null> = {
      'cli-version': 'cli',
      'support-target': 'cli',
      'source-docs': 'records',
      'source-protection': 'records',
      joins: 'records',
      'kit-update:acme/kit': 'kits',
      'registry-npm': 'kits',
      compatibility: 'updates',
      cache: 'lock',
      host: 'host',
      'host-payload': 'host',
      'host-plugin': 'other',
      'projection-claude:x': 'host',
      'join-claude': 'host',
      'ia-home': 'plugin',
      'ia-home-moved-claude': 'plugin',
      marketplace: 'marketplace',
    };
    for (const [id, owner] of Object.entries(expected)) expect([id, areaOf(id)]).toEqual([id, owner]);
  });
  it('AREA_TABLE is data', () => {
    const table: readonly AreaRow[] = [...AREA_TABLE, { area: 'units', title: 'Units', ids: ['units'], prefixes: [] }];
    const areas = areasOf(
      rows([
        ['units', 'fail'],
        ['node', 'ok'],
      ]),
      new Set(),
      [],
      table,
    );
    expect(area(areas, 'units')).toMatchObject({ title: 'Units', status: 'fail' });
    expect(area(areas, 'other')).toBeUndefined();
  });
});

describe('loadState', () => {
  const view = (checks: readonly Check[]): DoctorView => ({
    checks,
    counts: { ok: 0, warn: 0, fail: 0, unknown: 0, info: 0 },
  });
  const viewRows = [
    check('node'),
    check('root', 'warn', { detail: 'No .ia/src directory here or in any parent' }),
    check('records', 'unknown'),
    check('generation', 'unknown'),
    check('host', 'unknown'),
    ...SIX.filter((id) => id !== 'updates-account').map((id) => check(id)),
  ];
  it('outside a workspace the view keeps the running-copy areas and the root row', async () => {
    const cwd = scratch('console-state-outside');
    const state = await loadState({
      cwd,
      env: { IA_HOME: join(cwd, 'home') },
      packageRoot: cwd,
      version: '3.5.1',
      collect: () => view(viewRows),
      spawnDoctor: async () => {
        throw new Error('no copy to run');
      },
    });
    expect(state.root).toBeNull();
    expect(state.repo).toBeNull();
    expect(state.checks.map((row) => row.id)).not.toContain('records');
    expect(state.checks.map((row) => row.id)).toContain('root');
    expect(state.areas.map((entry) => entry.id)).toEqual(['cli', 'records', 'updates', 'plugin']);
  });
  it('a workspace whose own copy is another runs that copy once and splits the rows', async () => {
    const root = scratch('console-state-repo');
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.4.0' } }));
    const installed = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(installed, 'dist'), { recursive: true });
    writeFileSync(
      join(installed, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.4.0', bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(installed, 'dist/bin.js'), '');
    const runs: [string, string][] = [];
    const state = await loadState({
      cwd: root,
      env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1' },
      packageRoot: resolve(root, 'elsewhere'),
      version: '3.5.1',
      collect: () => view([...viewRows, check('cli-version'), check('kits')]),
      spawnDoctor: async (entry, at) => {
        runs.push([entry, at]);
        return report([json(check('cli-version', 'warn', { detail: 'repo cli' })), json(check('records', 'ok'))]);
      },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]![0]).toMatch(/bin\.js$/);
    expect(state.repo?.version).toBe('3.4.0');
    expect(byId(state.checks)['cli-version']).toMatchObject({ from: 'repo', detail: 'repo cli' });
    expect(byId(state.checks)['kits']).toBeUndefined();
    expect(byId(state.checks)['install-channel']?.from).toBe('running');
    expect(state.repoFailure).toBeNull();
  });

  /** A copy of the CLI installed at `dir`, whose entry exists. */
  const installCopy = (dir: string): void => {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.4.0', bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(dir, 'dist/bin.js'), '');
  };
  /** A workspace that pins the CLI and has a copy installed in its own `node_modules`. */
  const pinned = (prefix: string): string => {
    const root = scratch(prefix);
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.4.0' } }));
    installCopy(join(root, 'node_modules/@inventarch/cli'));
    return root;
  };
  const load = (root: string, env: Record<string, string | undefined> = {}) => {
    const runs: string[] = [];
    const loaded = loadState({
      cwd: root,
      env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1', ...env },
      packageRoot: resolve(root, 'elsewhere'),
      version: '3.5.1',
      collect: () => view([...viewRows, check('cli-version'), check('kits')]),
      spawnDoctor: async (entry) => {
        runs.push(entry);
        return report([json(check('records', 'ok'))]);
      },
    });
    return { loaded, runs };
  };
  it('a copy the repository commits is never run: rows come in-process and steps run on the running copy', async () => {
    const root = pinned('console-state-committed');
    const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '-f', 'node_modules/@inventarch/cli/package.json').status).toBe(0);
    const { loaded, runs } = load(root);
    const state = await loaded;
    expect(runs).toEqual([]);
    expect(state.repo).toBeNull();
    expect(byId(state.checks)['kits']?.from).toBe('in-process');
  });
  it('under the user’s IA_NO_HANDOFF=1 the workspace’s copy is never run', async () => {
    const { loaded, runs } = load(pinned('console-state-no-handoff'), { IA_NO_HANDOFF: '1' });
    const state = await loaded;
    expect(runs).toEqual([]);
    expect(state.repo).toBeNull();
    expect(byId(state.checks)['kits']?.from).toBe('in-process');
  });
  it('without explicit trust the workspace’s copy is never run', async () => {
    const { loaded, runs } = load(pinned('console-state-not-allowed'), { IA_ALLOW_HANDOFF: undefined });
    const state = await loaded;
    expect(runs).toEqual([]);
    expect(state.repo).toBeNull();
    expect(byId(state.checks)['kits']?.from).toBe('in-process');
  });
  it('a copy hoisted to the workspaces root is run, as hand-off finds it', async () => {
    const repo = scratch('console-state-hoisted');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    installCopy(join(repo, 'node_modules/@inventarch/cli'));
    const member = join(repo, 'packages/app');
    mkdirSync(join(member, '.ia/src'), { recursive: true });
    writeFileSync(join(member, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.4.0' } }));
    const { loaded, runs } = load(member);
    const state = await loaded;
    expect(runs).toHaveLength(1);
    expect(state.repo?.packageRoot).toBe(realpathSync(join(repo, 'node_modules/@inventarch/cli')));
  });

  it('repo doctor failure (exit 3, timeout, malformed JSON, signal) retains expected row ids as unknown with cleared remedies and fixes', async () => {
    const root = pinned('console-state-repo-failures');
    const fix = iaFix(['validate'], 'none').fix!;
    const hostFix = iaFix(['host', 'claude', '--apply'], 'repo').fix!;
    const richView = view([
      ...SIX.map((id) => check(id, 'ok', { detail: `${id} running` })),
      check('node', 'ok'),
      check('root', 'ok', { detail: root }),
      check('records', 'fail', { detail: '1 record error', remedy: 'ia validate', fix }),
      check('cli-version', 'warn', { detail: 'pin mismatch', remedy: 'npm install', fix: hostFix }),
      check('kits', 'warn', { detail: 'kit update available', remedy: 'ia update acme/kit', fix }),
      check('host', 'fail', { detail: 'host stale', remedy: 'ia host claude --apply', fix: hostFix }),
    ]);

    const failures: readonly {
      readonly name: string;
      readonly run: { readonly status: number | null; readonly stdout: string; readonly timedOut?: boolean };
      readonly timeoutMs?: number;
      readonly expectedWhy: string;
    }[] = [
      { name: 'exit 3', run: { status: 3, stdout: '' }, expectedWhy: 'exit 3' },
      {
        name: 'timeout',
        run: { status: null, stdout: '', timedOut: true },
        timeoutMs: 12_000,
        expectedWhy: 'timed out after 12 s',
      },
      { name: 'malformed JSON', run: { status: 0, stdout: '{"version":1,' }, expectedWhy: 'no JSON' },
      { name: 'signal', run: { status: null, stdout: '' }, expectedWhy: 'ended by a signal' },
    ];

    for (const failure of failures) {
      const state = await loadState({
        cwd: root,
        env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1' },
        packageRoot: resolve(root, 'elsewhere'),
        version: '3.5.1',
        collect: () => richView,
        committed: () => false,
        ...(failure.timeoutMs === undefined ? {} : { timeoutMs: failure.timeoutMs }),
        spawnDoctor: async () => failure.run,
      });
      expect(state.repoFailure, failure.name).toBe(failure.expectedWhy);
      const rows = byId(state.checks);
      for (const id of ['node', 'root', 'records', 'cli-version', 'kits', 'host']) {
        expect(rows[id], `${failure.name}: ${id}`).toMatchObject({
          id,
          status: 'unknown',
          detail: `doctor failed: ${failure.expectedWhy}`,
          remedy: null,
          fix: null,
          from: 'repo',
          reported: true,
        });
      }
      // Running-owned rows stay intact and never get overwritten by the repo failure.
      for (const id of SIX) {
        expect(rows[id], `${failure.name}: running ${id}`).toMatchObject({
          from: 'running',
          status: 'ok',
          detail: `${id} running`,
        });
      }
      // Cleared repo fixes must not produce actionable fix offers.
      const offers = offersFor(state);
      expect(
        offers.filter((offer) => offer.id.startsWith('fix:')),
        failure.name,
      ).toEqual([]);
    }
  });

  it('older successful repo CLI lacking cli-version computes only cli-version with repo copy as packageRoot and keeps unreported rows unreported', async () => {
    const root = pinned('console-state-older-cli');
    const state = await loadState({
      cwd: root,
      env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1' },
      packageRoot: resolve(root, 'elsewhere'),
      version: '3.5.1',
      collect: () => view([...viewRows, check('cli-version'), check('kits'), check('marketplace')]),
      committed: () => false,
      spawnDoctor: async () =>
        report([json(check('records', 'warn', { detail: 'old repo records' })), json(check('node'))]),
    });
    expect(state.repoFailure).toBeNull();
    const rows = byId(state.checks);
    expect(rows['cli-version']).toMatchObject({
      from: 'in-process',
      status: 'ok',
    });
    expect(rows['cli-version']?.detail).toContain("this workspace's copy 3.4.0");
    expect(rows['records']).toMatchObject({ from: 'repo', status: 'warn', detail: 'old repo records' });
    expect(rows['node']).toMatchObject({ from: 'repo', status: 'ok' });
    expect(rows['kits']).toBeUndefined();
    expect(rows['marketplace']).toBeUndefined();
    expect(state.areas.find((area) => area.id === 'marketplace')?.status).toBe('absent');
  });

  it('delayed git check (committedAsync) and delayed diagnostics (collectAsync) do not block the event loop', async () => {
    const root = pinned('console-state-delayed-git');
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      const committedCalls: string[] = [];
      let spawned = 0;
      const blocked = await loadState({
        cwd: root,
        env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1' },
        packageRoot: resolve(root, 'elsewhere'),
        version: '3.5.1',
        committedAsync: async (pkgRoot) => {
          committedCalls.push(pkgRoot);
          await new Promise((done) => setTimeout(done, 80));
          return true;
        },
        collectAsync: async () => {
          await new Promise((done) => setTimeout(done, 60));
          return view([...viewRows, check('cli-version'), check('kits')]);
        },
        spawnDoctor: async () => {
          spawned += 1;
          return report([json(check('records', 'ok'))]);
        },
      });
      expect(ticks).toBeGreaterThanOrEqual(4);
      expect(committedCalls).toHaveLength(1);
      // Committed copy is refused: spawnDoctor never ran and rows stay in-process.
      expect(spawned).toBe(0);
      expect(blocked.repo).toBeNull();
      expect(byId(blocked.checks)['kits']?.from).toBe('in-process');

      // When delayed committedAsync returns false, handoff proceeds cleanly.
      const allowed = await loadState({
        cwd: root,
        env: { IA_HOME: join(root, 'home'), IA_ALLOW_HANDOFF: '1' },
        packageRoot: resolve(root, 'elsewhere'),
        version: '3.5.1',
        committedAsync: async () => {
          await new Promise((done) => setTimeout(done, 40));
          return false;
        },
        collectAsync: async () => view([...viewRows, check('cli-version'), check('kits')]),
        spawnDoctor: async () => {
          spawned += 1;
          return report([json(check('cli-version')), json(check('records', 'ok'))]);
        },
      });
      expect(spawned).toBe(1);
      expect(allowed.repo?.version).toBe('3.4.0');
      expect(byId(allowed.checks)['records']?.from).toBe('repo');
    } finally {
      clearInterval(ticker);
    }
  });
});

describe('off-thread worker execution and directory-dependent row safety', () => {
  const realPackageRoot = resolve(import.meta.dirname, '..');

  const writeExtensionState = (home: string): void => {
    mkdirSync(join(home, 'acme'), { recursive: true });
    writeFileSync(
      join(home, 'acme/state.json'),
      JSON.stringify({
        format: EXTENSION_CHECKS_FORMAT,
        checks: [
          {
            id: 'acme-account',
            title: 'Acme account',
            status: 'ok',
            detail: 'signed in as test-org',
            remedy: null,
            fix: null,
          },
        ],
      }),
      'utf8',
    );
  };

  const makePinnedWorkspace = (prefix: string): string => {
    const root = scratch(prefix);
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.4.0' } }));
    const installed = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(installed, 'dist'), { recursive: true });
    writeFileSync(
      join(installed, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.4.0', bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(installed, 'dist/bin.js'), '');
    return root;
  };

  it('resolveWorkerLaunch supports both compiled .js and TypeScript .ts entry points', async () => {
    const tsUrl = pathToFileURL(resolve(realPackageRoot, 'src/console/doctor-worker.ts')).href;
    const tsLaunch = resolveWorkerLaunch(tsUrl);
    expect(tsLaunch).not.toBeNull();
    expect(tsLaunch!.execArgv).toContain('--conditions=development');
    expect(tsLaunch!.execArgv).toContain('--import');

    const jsPath = resolve(realPackageRoot, 'dist/console/doctor-worker.js');
    const jsUrl = pathToFileURL(jsPath).href;
    const jsLaunch = resolveWorkerLaunch(jsUrl);
    expect(jsLaunch).toEqual({
      url: new URL(jsUrl),
      execArgv: [],
    });

    // When compiled JS exists (after build), verify the compiled worker executes cleanly too.
    if (existsSync(jsPath)) {
      const compiledPool = createDoctorWorkerPool({ limit: 1, moduleUrl: jsUrl });
      try {
        expect(compiledPool.threaded).toBe(true);
        const ws = makePinnedWorkspace('worker-compiled-js');
        const loaded = await loadState({
          cwd: ws,
          env: { IA_HOME: join(ws, 'home'), IA_NO_UPDATE_CHECK: '1' },
          packageRoot: realPackageRoot,
          version: '3.13.1',
          workerPool: compiledPool,
        });
        expect(loaded.root).toBe(realpathSync(ws));
        expect(byId(loaded.checks)['records']?.from).toBe('in-process');
      } finally {
        await compiledPool.close();
      }
    }
  }, 20_000);

  it('runs discovery, git check, and collectDoctor off-thread with coverage parity (handoff on/off, extensions, workspace-decision, failures, older CLI)', async () => {
    const pool = createDoctorWorkerPool({ limit: 2 });
    expect(pool.threaded).toBe(true);
    try {
      const home = scratch('worker-home');
      writeExtensionState(home);

      // 1. Outside a workspace with a recorded initialization decision: workspace-decision is evaluated per directory.
      const outsideA = scratch('worker-outside-a');
      const outsideB = scratch('worker-outside-b');
      recordDecision(home, outsideA, 'forever', 'claude', new Date('2026-12-30T00:00:00.000Z'));
      const envBase = { IA_HOME: home, IA_NO_UPDATE_CHECK: '1' };
      const stateA = await loadState({
        cwd: outsideA,
        env: envBase,
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
      });
      const stateB = await loadState({
        cwd: outsideB,
        env: envBase,
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
      });
      expect(stateA.root).toBeNull();
      expect(stateB.root).toBeNull();
      expect(byId(stateA.checks)['workspace-decision']?.detail).toContain('Declined permanently');
      expect(byId(stateB.checks)['workspace-decision']?.detail).toBe('None recorded');
      expect(byId(stateA.checks)['acme-account']).toMatchObject({ from: 'running', detail: 'signed in as test-org' });
      expect(byId(stateB.checks)['acme-account']).toMatchObject({ from: 'running', detail: 'signed in as test-org' });

      // 2. Inside a workspace: coverage parity WITHOUT handoff vs WITH handoff.
      const ws = makePinnedWorkspace('worker-ws');
      const withoutHandoff = await loadState({
        cwd: ws,
        env: envBase,
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
      });
      expect(withoutHandoff.root).toBe(realpathSync(ws));
      expect(withoutHandoff.repo).toBeNull();
      expect(byId(withoutHandoff.checks)['workspace-decision']).toBeUndefined();
      expect(byId(withoutHandoff.checks)['acme-account']).toMatchObject({
        from: 'running',
        detail: 'signed in as test-org',
      });
      expect(byId(withoutHandoff.checks)['records']?.from).toBe('in-process');
      expect(byId(withoutHandoff.checks)['cli-version']?.from).toBe('in-process');
      expect(byId(withoutHandoff.checks)['compatibility']?.from).toBe('in-process');

      // With handoff enabled: running-owned rows & extension rows still come from running copy; repo rows from repo copy.
      const withHandoff = await loadState({
        cwd: ws,
        env: { ...envBase, IA_ALLOW_HANDOFF: '1' },
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
        spawnDoctor: async () =>
          report([
            json(check('cli-version', 'ok', { detail: 'repo cli 3.4.0' })),
            json(check('records', 'ok', { detail: '0 records, 0 errors, 0 warnings at revision deadbeef1234' })),
            json(check('install-channel', 'fail', { detail: 'repo tried to spoof channel' })),
            json(check('acme-account', 'fail', { detail: 'repo tried to spoof extension' })),
          ]),
      });
      expect(withHandoff.repo?.version).toBe('3.4.0');
      expect(withHandoff.repoFailure).toBeNull();
      expect(byId(withHandoff.checks)['records']).toMatchObject({ from: 'repo', status: 'ok' });
      expect(byId(withHandoff.checks)['install-channel']?.from).toBe('running');
      expect(byId(withHandoff.checks)['install-channel']?.detail).not.toContain('spoof');
      expect(byId(withHandoff.checks)['acme-account']).toMatchObject({
        from: 'running',
        status: 'ok',
        detail: 'signed in as test-org',
      });

      // With handoff enabled and repo doctor exiting 3: every expected in-process row id is preserved as unknown!
      const failedHandoff = await loadState({
        cwd: ws,
        env: { ...envBase, IA_ALLOW_HANDOFF: '1' },
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
        spawnDoctor: async () => ({ status: 3, stdout: '' }),
      });
      expect(failedHandoff.repoFailure).toBe('exit 3');
      const expectedRepoIds = withoutHandoff.checks
        .filter((row) => row.from !== 'running')
        .map((row) => row.id)
        .sort();
      const failedRepoRows = failedHandoff.checks.filter((row) => row.from === 'repo');
      expect(failedRepoRows.map((row) => row.id).sort()).toEqual(expectedRepoIds);
      for (const row of failedRepoRows) {
        expect(row).toMatchObject({
          status: 'unknown',
          detail: 'doctor failed: exit 3',
          remedy: null,
          fix: null,
        });
      }

      // With handoff enabled and an older repo CLI lacking cli-version: worker-precomputed cli-version is used.
      const olderHandoff = await loadState({
        cwd: ws,
        env: { ...envBase, IA_ALLOW_HANDOFF: '1' },
        packageRoot: realPackageRoot,
        version: '3.13.1',
        extensions: [acme],
        workerPool: pool,
        spawnDoctor: async () => report([json(check('records', 'ok'))]),
      });
      expect(olderHandoff.repoFailure).toBeNull();
      expect(byId(olderHandoff.checks)['cli-version']?.from).toBe('in-process');
      expect(byId(olderHandoff.checks)['cli-version']?.detail).toContain("this workspace's copy 3.4.0");
      expect(byId(olderHandoff.checks)['kits']).toBeUndefined();

      // Event loop remains unblocked while worker performs collection.
      let ticks = 0;
      const ticker = setInterval(() => {
        ticks += 1;
      }, 5);
      try {
        await Promise.all([
          loadState({ cwd: ws, env: envBase, packageRoot: realPackageRoot, version: '3.13.1', workerPool: pool }),
          loadState({ cwd: ws, env: envBase, packageRoot: realPackageRoot, version: '3.13.1', workerPool: pool }),
        ]);
      } finally {
        clearInterval(ticker);
      }
      expect(ticks).toBeGreaterThanOrEqual(1);
    } finally {
      await pool.close();
    }
  }, 30_000);

  it('DIRECTORY_INDEPENDENT_USER_ROWS shares only the 5 safe user rows and never shares directory-dependent or extension rows', () => {
    expect([...DIRECTORY_INDEPENDENT_USER_ROWS].sort()).toEqual([
      'ia-home',
      'install-channel',
      'plugin-claude',
      'updates',
      'updates-account',
    ]);
    const sourceChecks = [
      check('install-channel', 'ok', { detail: 'shared channel' }),
      check('ia-home', 'ok', { detail: 'shared home' }),
      check('plugin-claude', 'ok', { detail: 'shared plugin' }),
      check('updates', 'ok', { detail: 'shared updates' }),
      check('updates-account', 'info', { detail: 'shared notice 1' }),
      check('workspace-decision', 'info', { detail: 'dir A decision' }),
      check('cli-version', 'ok', { detail: 'dir A cli' }),
      check('compatibility', 'ok', { detail: 'dir A compat' }),
      check('acme-account', 'ok', { detail: 'dir A extension' }),
      check('records', 'ok', { detail: 'dir A records' }),
    ];
    const shared = extractSharedUserRows(sourceChecks);
    expect([...shared.byId.keys()].sort()).toEqual(['ia-home', 'install-channel', 'plugin-claude', 'updates']);
    expect(shared.accountNotices?.map((row) => row.detail)).toEqual(['shared notice 1']);

    // Even if a caller maliciously injects directory-dependent or extension ids into shared.byId,
    // applySharedUserRows refuses to overwrite them.
    const poisoned = {
      byId: new Map<string, Check>([
        ...shared.byId,
        ['workspace-decision', check('workspace-decision', 'warn', { detail: 'POISONED' })],
        ['cli-version', check('cli-version', 'fail', { detail: 'POISONED' })],
        ['compatibility', check('compatibility', 'fail', { detail: 'POISONED' })],
        ['acme-account', check('acme-account', 'fail', { detail: 'POISONED' })],
      ]),
      accountNotices: shared.accountNotices,
    };
    const targetChecks = [
      check('install-channel', 'warn', { detail: 'old channel' }),
      check('workspace-decision', 'info', { detail: 'dir B decision' }),
      check('cli-version', 'ok', { detail: 'dir B cli' }),
      check('compatibility', 'warn', { detail: 'dir B compat' }),
      check('acme-account', 'ok', { detail: 'dir B extension' }),
      check('updates-account', 'info', { detail: 'old notice' }),
    ];
    const applied = byId(
      applySharedUserRows(targetChecks, poisoned).map((row) => ({ ...row, from: 'running' as const, reported: true })),
    );
    expect(applied['install-channel']?.detail).toBe('shared channel');
    expect(applied['updates-account']?.detail).toBe('shared notice 1');
    expect(applied['workspace-decision']?.detail).toBe('dir B decision');
    expect(applied['cli-version']?.detail).toBe('dir B cli');
    expect(applied['compatibility']?.detail).toBe('dir B compat');
    expect(applied['acme-account']?.detail).toBe('dir B extension');
  });

  it('createRefreshCoordinator issues monotonic generations and invalidates/aborts superseded loads', () => {
    const coordinator = createRefreshCoordinator();
    expect(coordinator.current).toBe(0);

    const first = coordinator.next();
    expect(first.generation).toBe(1);
    expect(first.isCurrent()).toBe(true);
    expect(first.signal.aborted).toBe(false);

    const second = coordinator.next();
    expect(second.generation).toBe(2);
    expect(first.isCurrent()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(second.isCurrent()).toBe(true);
    expect(second.signal.aborted).toBe(false);

    coordinator.cancel();
    expect(second.isCurrent()).toBe(false);
    expect(second.signal.aborted).toBe(true);
    expect(coordinator.current).toBe(3);
  });

  it('aborting a worker load settles cleanly without throwing and terminates the busy worker', async () => {
    const pool = createDoctorWorkerPool({ limit: 1 });
    try {
      const ws = makePinnedWorkspace('worker-abort');
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const immediate = await pool.collect(
        {
          cwd: ws,
          env: { IA_HOME: join(ws, 'home'), IA_NO_UPDATE_CHECK: '1' },
          packageRoot: realPackageRoot,
          version: '3.13.1',
        },
        alreadyAborted.signal,
      );
      expect(immediate).toBeNull();

      const inflight = new AbortController();
      const pending = pool.collect(
        {
          cwd: ws,
          env: { IA_HOME: join(ws, 'home'), IA_NO_UPDATE_CHECK: '1' },
          packageRoot: realPackageRoot,
          version: '3.13.1',
        },
        inflight.signal,
      );
      inflight.abort();
      expect(await pending).toBeNull();

      // Pool remains healthy for subsequent loads after an aborted worker was terminated.
      const next = await pool.collect({
        cwd: ws,
        env: { IA_HOME: join(ws, 'home'), IA_NO_UPDATE_CHECK: '1' },
        packageRoot: realPackageRoot,
        version: '3.13.1',
      });
      expect(next?.root).toBe(realpathSync(ws));
    } finally {
      await pool.close();
    }
  }, 20_000);
});
