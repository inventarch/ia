import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { packageManagerCommand } from '../entry/package-manager.mjs';
import { exportBuildCache, mergeBuildCache } from './cache-handoff.js';
import { PLATFORMS, readManifest, type Manifest, type TaskRecord } from './inventory.js';
import { buildReport, currentPlatform, readVitestResults, writeEvidence, type GateEvidence } from './report.js';
import {
  BORROWED_PLATFORM,
  CONSERVATIVE_ESTIMATE_SECONDS,
  MACOS_CONCURRENT_JOBS,
  PULL_REQUEST_PLATFORMS,
  RUNNERS,
  borrowedRatio,
  ciMatrices,
  emptySchedule,
  estimateFor,
  eventPlatforms,
  gateMatrix,
  laneOf,
  planShards,
  platformCounts,
  readSchedule,
  reusesVerdict,
  runNeeded,
  selectedPlatforms,
  updateSchedule,
  upperMedian,
  type Schedule,
} from './plan.js';
import { GATE_JOB, qualifyNeeds, qualifyRows, workflowJobs } from './workflow.js';
import { MAX_PARALLEL, parallelOf, runManyArgs } from './orchestrate.js';

const root = resolve(import.meta.dirname, '../..');
// The profile's subprocess bound, which pnpm tests:run passes to Vitest; a direct Vitest run uses the fallback.
const SUBPROCESS = Number(process.env['IA_TEST_SUBPROCESS_TIMEOUT_MS']) || 120_000;
const workflow = (): string => readFileSync(resolve(root, '.github/workflows/platform-quality.yml'), 'utf8');
/** The Plan job's planner arguments, with the GitHub expressions it passes replaced by one run's values. */
function planArgs(run: {
  readonly event: string;
  readonly sha: string;
  readonly verified: string;
  readonly action?: string;
  readonly baseChanged?: boolean;
}): string[] {
  const command = /pnpm --silent tests:plan (.*?) >> "\$GITHUB_OUTPUT"/.exec(workflow())?.[1];
  if (command === undefined) throw new Error('The Plan job does not run tests:plan into $GITHUB_OUTPUT');
  const filled = command
    .replaceAll('${{ github.event_name }}', run.event)
    .replaceAll('${{ github.sha }}', run.sha)
    .replaceAll('${{ steps.verified.outputs.sha }}', run.verified)
    .replaceAll('${{ github.event.action }}', run.action ?? '')
    .replaceAll("${{ github.event.changes.base && 'true' || 'false' }}", String(run.baseChanged ?? false));
  if (filled.includes('${{')) throw new Error(`Unexpected expression in the planner arguments: ${filled}`);
  return filled.split(' ').map((arg) => arg.replace(/^"(.*)"$/, '$1'));
}

const base: TaskRecord = {
  id: 'thing:test',
  kind: 'vitest',
  project: 'packages/thing',
  files: ['tests/a.test.ts'],
  profile: 'unit',
  platforms: ['linux', 'windows'],
  mode: 'source',
  inputProfile: 'owner-source',
  dependsOn: [],
  outputs: ['artifacts/tests/thing-test'],
  cache: true,
  workerLimit: 1,
  resourceClass: 'pure',
};
const test = (id: string, resourceClass: TaskRecord['resourceClass'] = 'pure'): TaskRecord => ({
  ...base,
  id,
  resourceClass,
  outputs: [`artifacts/tests/${id.replace(':', '-')}`],
});
const command = (id: string, mode: TaskRecord['mode'] = 'source'): TaskRecord =>
  ({
    ...base,
    id,
    kind: 'command',
    command: 'pnpm build',
    mode,
    outputs: [`artifacts/tests/${id.replace(':', '-')}`],
  }) as TaskRecord;
const manifest = (tasks: readonly TaskRecord[]): Manifest => ({
  schemaVersion: 1,
  profiles: {},
  inputProfiles: {},
  tasks,
});
const schedule = (seconds: Readonly<Record<string, number>>): Schedule => ({
  version: 1,
  platforms: { linux: seconds, windows: {}, macos: {} },
});

it('sorts tasks into build, static, test and emitted lanes', () => {
  expect(laneOf(command('thing:build'))).toBe('build');
  expect(laneOf(command('thing:typecheck'))).toBe('static');
  expect(laneOf(test('thing:test'))).toBe('tests');
  expect(laneOf(command('service:qualify', 'emitted'))).toBe('emitted');
});

it('puts every prerequisite in the build lane so dependants can restore it', () => {
  const producer = command('assets:generate');
  const consumers = [
    { ...command('thing:typecheck'), dependsOn: ['assets:generate'] },
    { ...test('thing:test'), dependsOn: ['assets:generate'] },
  ];
  expect(laneOf(producer, true)).toBe('build');
  expect(laneOf(command('service:qualify', 'emitted'), true)).toBe('emitted');
  const plan = planShards(manifest([producer, ...consumers]), emptySchedule(), {
    platform: 'linux',
    shards: 1,
    nativeShards: 0,
  });
  expect(plan.lanes).toMatchObject({ build: ['assets:generate'], static: ['thing:typecheck'], tests: ['thing:test'] });
});

it('places the longest task first into the least loaded compatible shard', () => {
  const tasks = [test('a:test'), test('b:test'), test('c:test'), test('d:test')];
  const plan = planShards(manifest(tasks), schedule({ 'a:test': 100, 'b:test': 60, 'c:test': 50, 'd:test': 10 }), {
    platform: 'linux',
    shards: 2,
    nativeShards: 0,
  });
  expect(plan.shards.map((shard) => shard.tasks)).toEqual([
    ['a:test', 'd:test'],
    ['b:test', 'c:test'],
  ]);
  expect(plan.estimated.longestShardSeconds).toBe(110);
});

it('breaks ties by task identity so the same inputs always produce the same plan', () => {
  const tasks = [test('b:test'), test('a:test'), test('d:test'), test('c:test')];
  const durations = { 'a:test': 10, 'b:test': 10, 'c:test': 10, 'd:test': 10 };
  const first = planShards(manifest(tasks), schedule(durations), { platform: 'linux', shards: 2, nativeShards: 0 });
  const shuffled = planShards(manifest([...tasks].reverse()), schedule(durations), {
    platform: 'linux',
    shards: 2,
    nativeShards: 0,
  });
  expect(shuffled.shards).toEqual(first.shards);
  expect(first.shards[0]!.tasks).toEqual(['a:test', 'c:test']);
});

it('keeps native-heavy work on its reserved shards', () => {
  const tasks = [
    test('heavy:test', 'native-heavy'),
    test('also:test', 'native-heavy'),
    test('light:test'),
    test('small:test'),
  ];
  const plan = planShards(manifest(tasks), schedule({}), { platform: 'linux', shards: 3, nativeShards: 1 });
  expect(plan.shards[0]!.resourceClass).toBe('native-heavy');
  expect(plan.shards[0]!.tasks).toEqual(['also:test', 'heavy:test']);
  expect(
    plan.shards
      .slice(1)
      .flatMap((shard) => shard.tasks)
      .sort(),
  ).toEqual(['light:test', 'small:test']);
});

it('gives an unknown task a conservative estimate and still schedules it', () => {
  expect(estimateFor(emptySchedule(), 'linux', 'new:test')).toEqual({
    seconds: CONSERVATIVE_ESTIMATE_SECONDS,
    known: false,
    borrowed: false,
  });
  expect(estimateFor(schedule({ 'slow:test': 5_000 }), 'linux', 'new:test').seconds).toBe(5_000);
  const plan = planShards(manifest([test('new:test')]), emptySchedule(), {
    platform: 'linux',
    shards: 2,
    nativeShards: 0,
  });
  expect(plan.shards.flatMap((shard) => shard.tasks)).toEqual(['new:test']);
  expect(plan.estimated.unknownTasks).toEqual(['new:test']);
});

it('fills spare native capacity with general work after placing constrained tasks', () => {
  const tasks = [test('heavy:test', 'native-heavy'), test('large:test'), test('medium:test'), test('small:test')];
  const durations = schedule({ 'heavy:test': 40, 'large:test': 100, 'medium:test': 60, 'small:test': 40 });
  const options = { platform: 'linux' as const, shards: 3, nativeShards: 1 };
  const plan = planShards(manifest(tasks), durations, options);
  expect(plan.shards.map((shard) => shard.tasks)).toEqual([
    ['heavy:test', 'small:test'],
    ['large:test'],
    ['medium:test'],
  ]);
  expect(plan.estimated.longestShardSeconds).toBe(100);
  expect(planShards(manifest([...tasks].reverse()), durations, options).shards).toEqual(plan.shards);
  expect(plan.shards.flatMap((shard) => shard.tasks).sort()).toEqual(tasks.map((task) => task.id).sort());
});

it('places each task a platform has not recorded by its Linux duration, scaled by the median ratio', () => {
  const recorded: Schedule = {
    version: 1,
    platforms: {
      linux: { 'a:test': 100, 'b:test': 5, 'c:test': 20 },
      windows: { 'b:test': 50, 'c:test': 100 },
      macos: {},
    },
  };
  expect(BORROWED_PLATFORM).toBe('linux');
  // With no record of its own, a platform takes Linux's durations as they are.
  expect(borrowedRatio(recorded, 'macos')).toBe(1);
  expect(estimateFor(recorded, 'macos', 'a:test')).toEqual({ seconds: 100, known: true, borrowed: true });
  expect(estimateFor(recorded, 'macos', 'new:test')).toEqual({
    seconds: CONSERVATIVE_ESTIMATE_SECONDS,
    known: false,
    borrowed: false,
  });
  // A partial record (ratios 10 and 5, median 7.5) scales Linux's duration for each task it lacks, instead of giving every
  // one of them the conservative estimate.
  expect(borrowedRatio(recorded, 'windows')).toBe(7.5);
  expect(estimateFor(recorded, 'windows', 'a:test')).toEqual({ seconds: 750, known: true, borrowed: true });
  expect(estimateFor(recorded, 'windows', 'b:test')).toEqual({ seconds: 50, known: true, borrowed: false });
  // A task neither this platform nor Linux recorded still costs at least the slowest known estimate, scaled ones included.
  expect(estimateFor(recorded, 'windows', 'new:test')).toEqual({ seconds: 750, known: false, borrowed: false });
  // Linux never borrows.
  expect(borrowedRatio(recorded, 'linux')).toBe(1);
  expect(estimateFor(recorded, 'linux', 'x:test')).toEqual({
    seconds: CONSERVATIVE_ESTIMATE_SECONDS,
    known: false,
    borrowed: false,
  });
  const unrecorded = { version: 1, platforms: { linux: { 'a:test': 100 } } } as unknown as Schedule;
  expect(estimateFor(unrecorded, 'macos', 'a:test').seconds).toBe(100);
  // Borrowed durations place the tasks exactly as on Linux; with equal estimates they would be split by identity instead.
  const tasks = [test('a:test'), test('b:test'), test('c:test'), test('d:test')].map((task) => ({
    ...task,
    platforms: [...PLATFORMS],
  }));
  const durations: Schedule = {
    version: 1,
    platforms: { linux: { 'a:test': 100, 'b:test': 60, 'c:test': 50, 'd:test': 10 }, windows: {}, macos: {} },
  };
  const linux = planShards(manifest(tasks), durations, { platform: 'linux', shards: 2, nativeShards: 0 });
  const macos = planShards(manifest(tasks), durations, { platform: 'macos', shards: 2, nativeShards: 0 });
  expect(macos.shards).toEqual(linux.shards);
  expect(macos.shards.map((shard) => shard.tasks)).toEqual([
    ['a:test', 'd:test'],
    ['b:test', 'c:test'],
  ]);
  expect(macos.estimated).toMatchObject({
    borrowedFrom: 'linux',
    borrowedTasks: ['a:test', 'b:test', 'c:test', 'd:test'],
    borrowedRatio: 1,
    unknownTasks: [],
  });
  expect(linux.estimated).toMatchObject({ borrowedFrom: null, borrowedTasks: [] });
  // Recording a borrowing platform never moves another's plan: only Linux lends, and Linux never borrows.
  const withMacos: Schedule = {
    ...durations,
    platforms: { ...durations.platforms, macos: { 'a:test': 1, 'b:test': 1_000 } },
  };
  expect(planShards(manifest(tasks), withMacos, { platform: 'windows', shards: 2, nativeShards: 0 })).toEqual(
    planShards(manifest(tasks), durations, { platform: 'windows', shards: 2, nativeShards: 0 }),
  );
});

it('scales a partial record by the median ratio, and reports only the tasks it borrowed', () => {
  // Windows ratios of 10, 5 and 1000: the median is 10, where a mean would be about 338.
  const recorded: Schedule = {
    version: 1,
    platforms: {
      linux: { 'a:test': 100, 'b:test': 5, 'c:test': 20, 'd:test': 1, 'e:test': 40 },
      windows: { 'b:test': 50, 'c:test': 100, 'd:test': 1_000 },
      macos: {},
    },
  };
  expect(borrowedRatio(recorded, 'windows')).toBe(10);
  expect(estimateFor(recorded, 'windows', 'a:test')).toEqual({ seconds: 1_000, known: true, borrowed: true });
  const tasks = ['a:test', 'b:test', 'c:test', 'd:test', 'e:test'].map((id) => ({
    ...test(id),
    platforms: [...PLATFORMS],
  }));
  const plan = planShards(manifest(tasks), recorded, { platform: 'windows', shards: 2, nativeShards: 0 });
  expect(plan.shards.map((shard) => shard.tasks)).toEqual([
    ['a:test', 'e:test'],
    ['b:test', 'c:test', 'd:test'],
  ]);
  expect(plan.estimated).toMatchObject({
    borrowedFrom: 'linux',
    borrowedTasks: ['a:test', 'e:test'],
    borrowedRatio: 10,
    unknownTasks: [],
  });
});

it('reads one shard count for every platform, or one count per platform', () => {
  expect(platformCounts('8', '--shards')).toEqual({ linux: 8, windows: 8, macos: 8 });
  expect(platformCounts('linux=8,windows=8,macos=2', '--shards')).toEqual({ linux: 8, windows: 8, macos: 2 });
  for (const value of [
    '',
    'linux=8,windows=8',
    'linux=8,windows=8,macos=2,macos=3',
    'linux=8,windows=8,solaris=2',
    'linux=8,windows=8,macos=',
    'linux=8,windows=8,macos=-1',
  ])
    expect(() => platformCounts(value, '--shards')).toThrow('--shards expects N or linux=N,windows=N,macos=N');
});

it('plans each platform with its own shard counts', () => {
  const tasks = [test('a:test'), test('b:test'), test('c:test'), test('heavy:test', 'native-heavy')].map((task) => ({
    ...task,
    platforms: [...PLATFORMS],
  }));
  const matrices = ciMatrices(manifest(tasks), emptySchedule(), {
    shards: { linux: 3, windows: 3, macos: 2 },
    nativeShards: { linux: 1, windows: 1, macos: 1 },
  });
  const shards = (platform: string) =>
    matrices.tests.include
      .filter((row) => row.platform === platform)
      .map((row) => `${row.shard} ${row.class} ${row.tasks}`);
  expect(shards('linux')).toEqual(['1 native-heavy c:test heavy:test', '2 general a:test', '3 general b:test']);
  expect(shards('macos')).toEqual(['1 native-heavy b:test heavy:test', '2 general a:test c:test']);
  // A single count still applies to every platform.
  expect(
    ciMatrices(manifest(tasks), emptySchedule(), { shards: 2, nativeShards: 1 }).tests.include.map(
      (row) => row.platform,
    ),
  ).toEqual(PLATFORMS.flatMap((platform) => [platform, platform]));
});

it('keeps a schedule section for every platform', () => {
  expect(Object.keys(emptySchedule().platforms)).toEqual([...PLATFORMS]);
});

it('changes placement but never task identity when estimates change', () => {
  const tasks = [test('a:test'), test('b:test')];
  const first = planShards(manifest(tasks), schedule({ 'a:test': 100, 'b:test': 1 }), {
    platform: 'linux',
    shards: 2,
    nativeShards: 0,
  });
  const second = planShards(manifest(tasks), schedule({ 'a:test': 1, 'b:test': 100 }), {
    platform: 'linux',
    shards: 2,
    nativeShards: 0,
  });
  expect(first.shards[0]!.tasks).toEqual(['a:test']);
  expect(second.shards[0]!.tasks).toEqual(['b:test']);
  expect(first.lanes.tests).toEqual(second.lanes.tests);
});

it('excludes a platform a task does not declare and refuses an impossible shard shape', () => {
  const windowsOnly: TaskRecord = { ...test('windows:test'), platforms: ['windows'] };
  expect(
    planShards(manifest([windowsOnly]), emptySchedule(), { platform: 'linux', shards: 2, nativeShards: 0 }).lanes.tests,
  ).toEqual([]);
  expect(() => planShards(manifest([]), emptySchedule(), { platform: 'linux', shards: 0 })).toThrow(
    /at least one test shard/,
  );
  expect(() => planShards(manifest([]), emptySchedule(), { platform: 'linux', shards: 1, nativeShards: 1 })).toThrow(
    /at least one general shard/,
  );
});

it('records executed durations and excludes restored ones from the schedule', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'ia-schedule-'));
  // Checked before the cases run: a throw in `finally` would replace a failing assertion's error.
  if (!directory.startsWith(resolve(tmpdir(), 'ia-schedule-'))) throw new Error('Unexpected temporary cleanup path');
  try {
    const platform = currentPlatform();
    const report = (durationMs: number) =>
      buildReport(base, {
        ...readVitestResults('.', 'packages/thing', {
          success: true,
          testResults: [
            {
              name: resolve('packages/thing', 'tests/a.test.ts'),
              assertionResults: [{ fullName: 'holds', status: 'passed', duration: 1 }],
            },
          ],
        }),
        passed: true,
        durationMs,
        startedAt: 'x',
        commit: null,
        run: null,
      });
    const evidence = (task: string, outcome: GateEvidence['outcome'], durationMs: number): GateEvidence => ({
      version: 1,
      task,
      platform,
      outcome,
      source: outcome === 'executed' ? 'execution' : 'remote-cache',
      hash: 'abc',
      current: { run: null, commit: null },
      provenanceAvailable: true,
      report: { ...report(durationMs), task },
    });
    writeEvidence(resolve(directory, 'ran/evidence.json'), evidence('ran:test', 'executed', 42_000));
    writeEvidence(resolve(directory, 'hit/evidence.json'), evidence('hit:test', 'restored', 1));
    // A task that executed and failed may have stopped early, so its time estimates nothing.
    const failed = evidence('bad:test', 'executed', 9_000);
    writeEvidence(resolve(directory, 'bad/evidence.json'), {
      ...failed,
      report: { ...failed.report, status: 'failed' },
    });
    const updated = updateSchedule(emptySchedule(), directory);
    expect(updated.platforms[platform]!['ran:test']).toBe(42);
    expect(updated.platforms[platform]!['hit:test']).toBeUndefined();
    expect(updated.platforms[platform]!['bad:test']).toBeUndefined();
    // Every platform keeps its section, including those the evidence does not mention.
    expect(Object.keys(updated.platforms)).toEqual([...PLATFORMS]);
    const original = readFileSync(resolve(root, 'tools/testing/schedule.json'), 'utf8');
    const output = resolve(directory, 'planning/schedule.json');
    const exported = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tools/testing/plan.ts', '--record', directory, '--record-out', output],
      { cwd: root, encoding: 'utf8', timeout: SUBPROCESS },
    );
    expect(exported.status, exported.stderr).toBe(0);
    const recorded = JSON.parse(readFileSync(output, 'utf8')) as Schedule;
    expect(recorded.platforms[platform]!['ran:test']).toBe(42);
    expect(recorded.platforms[platform]!['hit:test']).toBeUndefined();
    expect(readFileSync(resolve(root, 'tools/testing/schedule.json'), 'utf8')).toBe(original);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('takes the upper median of an observed sample, so it is always a value some run measured', () => {
  expect(upperMedian([7])).toBe(7);
  expect(upperMedian([1010, 611, 889, 850, 1002])).toBe(889);
  expect(upperMedian([40, 10, 30, 20])).toBe(30);
  expect(() => upperMedian([])).toThrow('at least one sample');
});

it('records several runs as each task’s median over the runs that executed it', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'ia-schedule-'));
  if (!directory.startsWith(resolve(tmpdir(), 'ia-schedule-'))) throw new Error('Unexpected temporary cleanup path');
  try {
    const platform = currentPlatform(),
      other = PLATFORMS.find((candidate) => candidate !== platform)!;
    const write = (run: string, task: string, outcome: GateEvidence['outcome'], seconds: number, on = platform) => {
      const report = buildReport(base, {
        ...readVitestResults('.', 'packages/thing', {
          success: true,
          testResults: [
            {
              name: resolve('packages/thing', 'tests/a.test.ts'),
              assertionResults: [{ fullName: 'holds', status: 'passed', duration: 1 }],
            },
          ],
        }),
        passed: true,
        durationMs: seconds * 1000,
        startedAt: 'x',
        commit: null,
        run: null,
      });
      writeEvidence(resolve(directory, run, task.replace(':', '-'), 'evidence.json'), {
        version: 1,
        task,
        platform: on,
        outcome,
        source: outcome === 'executed' ? 'execution' : 'remote-cache',
        hash: 'abc',
        current: { run: null, commit: null },
        provenanceAvailable: true,
        report: { ...report, task },
      });
    };
    // Four runs of b:test, one of them restored and so not a sample; four executed runs of a:test.
    for (const [run, seconds] of [
      ['r1', 50],
      ['r2', 10],
      ['r3', 30],
    ] as const)
      write(run, 'b:test', 'executed', seconds);
    write('r4', 'b:test', 'restored', 1);
    for (const [run, seconds] of [
      ['r1', 4],
      ['r2', 8],
      ['r3', 6],
      ['r4', 2],
    ] as const)
      write(run, 'a:test', 'executed', seconds);
    // Another platform's observation lands in that platform's section only.
    write('r1', 'a:test', 'executed', 99, other);
    const before = {
      version: 1,
      platforms: { linux: {}, windows: {}, macos: {}, [platform]: { 'z:test': 5, 'b:test': 1, 'Y:test': 3 } },
    } as Schedule;
    const runs = ['r1', 'r2', 'r3', 'r4'].map((run) => resolve(directory, run));
    const updated = updateSchedule(before, runs);
    // The upper median of 2/4/6/8 is 6 and of 10/30/50 is 30; a task no run executed keeps its estimate.
    expect(updated.platforms[platform]).toEqual({ 'a:test': 6, 'b:test': 30, 'Y:test': 3, 'z:test': 5 });
    // Keys sort by code point, not by the machine's locale, so 'Y' comes before 'a' everywhere.
    expect(Object.keys(updated.platforms[platform]!)).toEqual(['Y:test', 'a:test', 'b:test', 'z:test']);
    expect(updated.platforms[other]).toEqual({ 'a:test': 99 });
    // One directory is one run, so recording the runs one at a time keeps only the last.
    expect(runs.reduce((schedule, run) => updateSchedule(schedule, run), before).platforms[platform]).toMatchObject({
      'a:test': 2,
    });
    // The command line takes --record once per run and writes the same schedule.
    const output = resolve(directory, 'planning/schedule.json');
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', 'tools/testing/plan.ts', ...args], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: SUBPROCESS,
      });
    const exported = cli(...runs.flatMap((run) => ['--record', run]), '--record-out', output);
    expect(exported.status, exported.stderr).toBe(0);
    const recorded = JSON.parse(readFileSync(output, 'utf8')) as Schedule;
    expect(recorded.platforms[platform]).toMatchObject({ 'a:test': 6, 'b:test': 30 });
    expect(cli('--record', '--record-out', output)).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('--record expects an evidence directory'),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('reads gate rows and needs through comments, quotes, either key order and CRLF', () => {
  const text = [
    'jobs:',
    '  plan:   # the planner',
    '    runs-on: ubuntu-latest',
    '  qualify:   # the gate',
    "    name: 'Gate #1 (${{ matrix.os }})'",
    "    needs: [plan, 'smoke']",
    '    strategy:',
    '      matrix:',
    '        include:',
    '          # hosted runners',
    '          - os: ubuntu-latest   # the Linux row',
    '            platform: linux',
    '          - platform: "windows"',
    "            os: 'windows-latest'",
    '  smoke:',
    '    runs-on: macos-latest',
  ].join('\r\n');
  expect(qualifyRows(text)).toEqual([
    { os: 'ubuntu-latest', platform: 'linux' },
    { os: 'windows-latest', platform: 'windows' },
  ]);
  expect(qualifyNeeds(text)).toEqual(['plan', 'smoke']);
  expect([...workflowJobs(text).keys()]).toEqual(['plan', 'qualify', 'smoke']);
  expect(workflowJobs(text).get('qualify')).toContain("name: 'Gate #1 (${{ matrix.os }})'");
  expect(qualifyNeeds(text.replace("needs: [plan, 'smoke']", 'needs:\r\n      - plan\r\n      - smoke'))).toEqual([
    'plan',
    'smoke',
  ]);
  expect(qualifyRows('jobs:\n  build:\n    runs-on: ubuntu-latest\n')).toEqual([]);
});

it('gates every planned platform on its runner, from the plan rather than rows written by hand', () => {
  // A planned platform without a gate row runs and is never compared; a row without a planned platform waits for
  // evidence nothing produces. The gate's rows therefore come from the same selection as the lanes.
  expect(qualifyRows(workflow())).toEqual([]);
  expect(workflowJobs(workflow()).get(GATE_JOB)).toContain('matrix: ${{ fromJSON(needs.plan.outputs.gate) }}');
  expect(workflowJobs(workflow()).get('plan')).toContain('gate: ${{ steps.matrices.outputs.gate }}');
  expect(gateMatrix(PLATFORMS).include.map((row) => `${row.platform} ${row.os}`)).toEqual(
    PLATFORMS.map((platform) => `${platform} ${RUNNERS[platform]}`),
  );
  expect(gateMatrix(['linux']).include).toEqual([{ os: RUNNERS.linux, platform: 'linux' }]);
});

it('runs the Homebrew smoke on the pinned macOS label the lanes and the gate use, so a bump moves every macOS job', () => {
  // The macOS label names a versioned arm64 image and is bumped deliberately, never followed through macos-latest (crowncodes/ia#323).
  // The lanes and the gate row take it from RUNNERS; the smoke job spells it itself, in its runner and its check name.
  expect(RUNNERS.macos).toMatch(/^macos-\d+$/);
  const smoke = workflowJobs(workflow()).get('homebrew-node');
  expect(smoke).toMatch(new RegExp(`^runs-on: ${RUNNERS.macos}$`, 'm'));
  expect(smoke).toMatch(new RegExp(`^name: Homebrew Node smoke \\(${RUNNERS.macos}\\)$`, 'm'));
});

it('plans every platform for main pull requests and all other CI events', () => {
  const source = workflow().replace(/\r\n/g, '\n');
  expect(source).toMatch(
    /^  pull_request:\n    branches: \[main\]\n    types: \[opened, synchronize, reopened, edited\]$/m,
  );
  expect(source).toMatch(/^permissions:\n  contents: read$/m);
  // The one secret is the remote cache token. Each job that reads it selects nx-cache-main, which only main may use,
  // for a push or dispatch on main and nx-cache-pr otherwise, so a pull request never receives main's token.
  const cacheToken = 'secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN';
  expect(source.replaceAll(cacheToken, '')).not.toMatch(
    /pull_request_target:|secrets\.|permissions:\s*write-all|^\s+[\w-]+: write$/m,
  );
  const readers = [...workflowJobs(source)].filter(([, body]) => body.includes(cacheToken));
  expect(readers.map(([name]) => name)).toEqual(['build', 'static', 'tests', 'emitted']);
  for (const [, body] of readers)
    expect(body).toContain(
      "environment:\nname: ${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' && 'nx-cache-main' || 'nx-cache-pr' }}\ndeployment: false",
    );
  expect(PULL_REQUEST_PLATFORMS).toEqual(PLATFORMS);
  for (const event of ['pull_request', 'push', 'schedule', 'workflow_dispatch', 'merge_group', undefined]) {
    expect(eventPlatforms(event)).toEqual(PLATFORMS);
    expect(gateMatrix(eventPlatforms(event)).include).toEqual(
      PLATFORMS.map((platform) => ({ os: RUNNERS[platform], platform })),
    );
  }
});

it('narrows every lane to the selected platforms without moving any of their tasks', () => {
  const tasks = [
    test('a:test'),
    test('b:test'),
    test('heavy:test', 'native-heavy'),
    command('thing:build'),
    command('thing:typecheck'),
    command('service:qualify', 'emitted'),
  ].map((task) => ({ ...task, platforms: [...PLATFORMS] }));
  const options = { shards: { linux: 3, windows: 3, macos: 2 }, nativeShards: { linux: 1, windows: 1, macos: 1 } };
  const all = ciMatrices(manifest(tasks), emptySchedule(), options),
    linux = ciMatrices(manifest(tasks), emptySchedule(), { ...options, platforms: ['linux'] });
  for (const lane of ['tests', 'build', 'static', 'emitted'] as const) {
    expect(linux[lane].include.length).toBeGreaterThan(0);
    expect(linux[lane].include).toEqual(all[lane].include.filter((row) => row.platform === 'linux'));
  }
  // Selection order never matters: rows follow PLATFORMS.
  expect(
    ciMatrices(manifest(tasks), emptySchedule(), { ...options, platforms: ['macos', 'linux'] }).build.include.map(
      (row) => row.platform,
    ),
  ).toEqual(['linux', 'macos']);
  expect(selectedPlatforms(['windows', 'linux'])).toEqual(['linux', 'windows']);
  expect(() => selectedPlatforms([])).toThrow(/distinct platforms/);
  expect(() => selectedPlatforms(['linux', 'linux'])).toThrow(/distinct platforms/);
  expect(() => selectedPlatforms(['linux', 'solaris'])).toThrow(/Unknown platform solaris/);
});

it('skips a scheduled run only when main is the commit the last successful scheduled run verified', () => {
  expect(runNeeded('schedule', 'abc', 'abc')).toBe(false);
  expect(runNeeded('schedule', 'abc', 'def')).toBe(true);
  // No earlier successful scheduled run, or a lookup that failed, verifies anyway.
  expect(runNeeded('schedule', 'abc', '')).toBe(true);
  expect(runNeeded('schedule', 'abc', undefined)).toBe(true);
  expect(runNeeded('schedule', '', '')).toBe(true);
  expect(runNeeded('schedule', undefined, undefined)).toBe(true);
  // Every other event always runs, a dispatched full run included, whatever commit it names.
  for (const event of ['push', 'pull_request', 'workflow_dispatch', undefined])
    expect(runNeeded(event, 'abc', 'abc')).toBe(true);
});

it('copies the verdict only for a pull request edit that keeps its base', () => {
  expect(reusesVerdict('pull_request', 'edited', false)).toBe(true);
  // Retargeting changes the merge commit, so it runs in full; so does every other action and event.
  expect(reusesVerdict('pull_request', 'edited', true)).toBe(false);
  for (const action of ['opened', 'synchronize', 'reopened', '', undefined])
    expect(reusesVerdict('pull_request', action, false)).toBe(false);
  for (const event of ['push', 'schedule', 'workflow_dispatch', undefined])
    expect(reusesVerdict(event, 'edited', false)).toBe(false);
});

it("emits run=reuse through the Plan job's own arguments for an edit, and runs in full when the base changed", () => {
  const run = (action: string, baseChanged: boolean) => {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'tools/testing/plan.ts',
        ...planArgs({ event: 'pull_request', sha: 'abc', verified: '', action, baseChanged }),
      ],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: SUBPROCESS },
    );
    expect(result.status, result.stderr).toBe(0);
    return /^run=(.*)$/m.exec(result.stdout)?.[1];
  };
  expect(run('edited', false)).toBe('reuse');
  expect(run('edited', true)).toBe('true');
  expect(run('synchronize', false)).toBe('true');
  // Anything but true or false for --base-changed is refused rather than read as no change.
  const refused = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'tools/testing/plan.ts',
      '--ci-matrix',
      '--event',
      'pull_request',
      '--action',
      'edited',
      '--base-changed',
      '',
    ],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: SUBPROCESS },
  );
  expect(refused).toMatchObject({ status: 1, stderr: expect.stringContaining('--base-changed expects true or false') });
});

it('gives a reuse run its own concurrency group, runs no lane in it, and never skips the gate', () => {
  const text = workflow(),
    jobs = workflowJobs(text);
  // The same condition as reusesVerdict, so an edit neither cancels a running check nor is cancelled by one.
  expect(text).toContain(
    "group: public-${{ github.workflow }}-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}${{ github.event.action == 'edited' && !github.event.changes.base && '-edit' || '' }}",
  );
  // Every lane runs only on run == 'true', so reuse, like any other value, runs none of them.
  for (const job of ['build', 'static', 'tests', 'emitted', 'homebrew-node'])
    expect(jobs.get(job)).toMatch(/^if: needs\.plan\.outputs\.run == 'true'/m);
  // The Plan job copies the verdict only on reuse; the gate runs on reuse and fails unless that copy passed.
  const plan = jobs.get('plan')!,
    gate = jobs.get(GATE_JOB)!;
  expect(plan).toContain(
    "- name: Copy the verdict of this commit's last full run\nid: verdict\nif: steps.matrices.outputs.run == 'reuse'\n",
  );
  expect(plan).toContain('verdict: ${{ steps.verdict.outputs.verdict }}');
  expect(plan).toContain('--head-sha ${{ github.event.pull_request.head.sha }}');
  // The whole line: a gate that also skipped on reuse would report a pass for a commit nothing verified.
  expect(gate).toMatch(/^if: always\(\) && needs\.plan\.outputs\.run != 'false'$/m);
  // The whole line, its failure exit included: an echo of ::error:: alone does not fail the step.
  expect(gate).toContain(
    `if [ "\${{ needs.plan.result }}" != "success" ] || [ "\${{ needs.plan.outputs.verdict }}" != "success" ]; then echo "::error::this head commit has no passed full run to report"; exit 1; fi\n`,
  );
  // A reuse row reads nothing of its platform, so it runs on Linux and takes no scarce macOS slot.
  expect(gate).toContain("runs-on: ${{ needs.plan.outputs.run == 'reuse' && 'ubuntu-latest' || matrix.os }}\n");
  // On reuse, every other gate step is off, the refusal loop included, and the report step is the only one that runs.
  const steps = gate.split(/^- /m).slice(1);
  expect(steps[0]).toMatch(
    /^name: Report the verdict of this commit's last full run\nif: needs\.plan\.outputs\.run == 'reuse'\n/,
  );
  for (const step of steps.slice(1))
    expect(step).toMatch(/^(?:.*\n)*?if: (?:always\(\) && )?needs\.plan\.outputs\.run != 'reuse'$/m);
});

it('passes the planner the shard counts it accepts, with fewer on macOS than on Linux', () => {
  // Every macOS job shares the organization's macOS slots with every other run, and macOS is not the critical path.
  const step = /tests:plan --ci-matrix --shards (\S+) --native-shards (\S+)/.exec(workflow());
  expect(step).not.toBeNull();
  const shards = platformCounts(step![1]!, '--shards'),
    native = platformCounts(step![2]!, '--native-shards');
  for (const platform of PLATFORMS) expect(native[platform]).toBeLessThan(shards[platform]);
  expect(shards.macos).toBeLessThan(shards.linux);
});

it("plans each platform with the workflow's shard counts through the command line", () => {
  // The workflow's own arguments, so a change to the argument handling fails here rather than in the Plan job.
  const step = /tests:plan --ci-matrix --shards (\S+) --native-shards (\S+)/.exec(workflow());
  expect(step).not.toBeNull();
  const [, shards, native] = step as unknown as [string, string, string];
  const plan = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'tools/testing/plan.ts', ...args], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: SUBPROCESS,
    });
  const outputs = (run: Parameters<typeof planArgs>[0]) => {
    const result = plan(...planArgs(run));
    expect(result).toMatchObject({ status: 0 });
    const value = (name: string): unknown =>
      JSON.parse(new RegExp(`^${name}=(.*)$`, 'm').exec(result.stdout)?.[1] ?? 'null');
    const perPlatform = (name: string) =>
      Object.fromEntries(
        PLATFORMS.map((platform) => [
          platform,
          (value(name) as { include: readonly { platform: string }[] }).include.filter(
            (row) => row.platform === platform,
          ).length,
        ]),
      );
    return { value, perPlatform };
  };
  const counts = platformCounts(shards, '--shards');
  // Pull requests and non-PR triggers qualify every supported platform with the same shard counts.
  for (const event of ['pull_request', 'push', 'workflow_dispatch', 'schedule']) {
    const full = outputs({ event, sha: 'abc', verified: '' });
    expect(full.perPlatform('tests')).toEqual(counts);
    for (const lane of ['build', 'static', 'emitted', 'gate'])
      expect(full.perPlatform(lane)).toEqual({ linux: 1, windows: 1, macos: 1 });
    expect(full.value('platforms')).toEqual(PLATFORMS);
    expect(full.value('run')).toBe(true);
  }
  // A scheduled run on the commit the last successful scheduled run verified has nothing to do; a dispatched run always runs.
  expect(outputs({ event: 'schedule', sha: 'abc', verified: 'abc' }).value('run')).toBe(false);
  expect(outputs({ event: 'schedule', sha: 'abc', verified: 'def' }).value('run')).toBe(true);
  expect(outputs({ event: 'workflow_dispatch', sha: 'abc', verified: 'abc' }).value('run')).toBe(true);
  const macos = plan('--platform', 'macos', '--shards', shards, '--native-shards', native, '--json');
  expect(macos).toMatchObject({ status: 0 });
  expect((JSON.parse(macos.stdout) as { shards: readonly unknown[] }).shards).toHaveLength(counts.macos);
});

it("keeps one run's concurrent macOS jobs within the organization's macOS slots", () => {
  // Static, emitted and test jobs all start when the build finishes and run together, and the gate runs after them. The
  // Homebrew smoke needs only the plan and runs its own build, so it can outlast the macOS build: while it does, the run
  // asks for one job more than the limit and that job waits for a slot. Only the smoke may overlap that way.
  const step = /tests:plan --ci-matrix --shards (\S+) --native-shards (\S+)/.exec(workflow());
  expect(step).not.toBeNull();
  const jobs = workflowJobs(workflow());
  for (const job of ['static', 'emitted', 'tests']) expect(jobs.get(job)).toMatch(/^needs: \[plan, build\]$/m);
  expect(jobs.get('homebrew-node')).toMatch(/^needs: plan$/m);
  const others = [...jobs].filter(
    ([name, body]) =>
      !['plan', 'build', 'static', 'emitted', 'tests', 'homebrew-node', GATE_JOB].includes(name) && /macos/.test(body),
  );
  expect(others.map(([name]) => name)).toEqual([]);
  const matrices = ciMatrices(readManifest(root), readSchedule(root), {
    shards: platformCounts(step![1]!, '--shards'),
    nativeShards: platformCounts(step![2]!, '--native-shards'),
  });
  const macos = (['static', 'emitted', 'tests'] as const).flatMap((lane) =>
    matrices[lane].include.filter((row) => row.platform === 'macos'),
  );
  // The organization's limit, stated here rather than read back from the planner's constant.
  expect(MACOS_CONCURRENT_JOBS).toBe(5);
  expect(macos.length).toBeLessThanOrEqual(MACOS_CONCURRENT_JOBS);
});

it('exports each platform’s durations from the gate and warns on a test shard near its timeout, never failing', () => {
  const jobs = workflowJobs(workflow());
  const gate = jobs.get(GATE_JOB)!,
    tests = jobs.get('tests')!;
  // Export and upload come before the refusal step, the gate's last, so they still run after a failed comparison.
  const exported = gate.indexOf('run: pnpm tests:plan --record artifacts/tests --record-out artifacts/schedule/');
  expect(exported).toBeGreaterThan(gate.indexOf('id: gate'));
  expect(gate.indexOf('name: schedule-${{ matrix.platform }}')).toBeGreaterThan(exported);
  expect(gate.indexOf('name: Refuse an aggregate built on unfinished work')).toBeGreaterThan(
    gate.indexOf('name: schedule-${{ matrix.platform }}'),
  );
  expect(gate.slice(gate.lastIndexOf('- ', exported), exported)).toContain('continue-on-error: true');
  // The start time is taken before any other step, and the warning runs whatever the tasks did.
  expect(tests).toMatch(/^steps:\n- name: Note when the job started\n/m);
  expect(tests).toMatch(/- name: Warn when the shard nears its timeout\nif: always\(\)\ncontinue-on-error: true\n/);
  expect(tests).toMatch(/^timeout-minutes: 70$/m);
  // The task step stops itself well inside the job's timeout, so a shard out of time still reaches the warning.
  expect(tests).toMatch(/- name: Run assigned tasks\ntimeout-minutes: 55\n/);
  expect(tests.indexOf('name: Warn when the shard nears its timeout')).toBeGreaterThan(
    tests.indexOf('name: Run assigned tasks'),
  );
  expect(tests).toContain('if [ "$minutes" -ge 40 ]; then echo "::warning::');
});

it('writes every matrix line before it exits, however slowly the Plan job reads them', async () => {
  // A child's piped stdout is a socket off Windows, which Node writes asynchronously: what the socket cannot take yet is
  // queued in the process, and process.exit() drops it. macOS gives such a socket an 8 KiB buffer, so a planner that
  // exits that way can lose matrix lines whenever its reader falls behind (crowncodes/ia#323). Here the reader takes nothing until the
  // planner has output queued, behind a socket a preload filled first; Windows writes pipes synchronously, so there
  // nothing is queued and the reader starts when the planner exits.
  const directory = mkdtempSync(resolve(tmpdir(), 'ia-plan-')),
    preload = resolve(directory, 'observe.mjs');
  writeFileSync(
    preload,
    [
      "import { writeSync } from 'node:fs';",
      "const out = process.stdout, write = out.write.bind(out), filler = Buffer.from('#'.repeat(4095) + '\\n');",
      "if (process.platform !== 'win32') for (;;) { try { writeSync(1, filler); } catch (error) { if (error.code === 'EAGAIN') break; throw error; } }",
      "out.write = (...args) => { const written = write(...args); if (out.writableLength > 0) writeSync(2, 'queued\\n'); return written; };",
      "process.on('exit', () => writeSync(2, 'unwritten ' + out.writableLength + '\\n'));",
    ].join('\n'),
  );
  const server = createServer({ pauseOnConnect: true }),
    path = process.platform === 'win32' ? `\\\\.\\pipe\\${basename(directory)}` : resolve(directory, 'out');
  try {
    server.listen(path);
    await once(server, 'listening');
    const accepted = once(server, 'connection') as Promise<[Socket]>,
      client = connect(path);
    await once(client, 'connect');
    const [reader] = await accepted,
      ended = once(reader, 'end');
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        pathToFileURL(preload).href,
        'tools/testing/plan.ts',
        ...planArgs({ event: 'push', sha: 'abc', verified: '' }),
      ],
      { cwd: root, stdio: ['ignore', client, 'pipe'], windowsHide: true, timeout: SUBPROCESS },
    );
    client.destroy();
    let stdout = '',
      stderr = '',
      reading = false;
    const read = (): void => {
      if (!reading) {
        reading = true;
        reader
          .setEncoding('utf8')
          .on('data', (chunk: string) => {
            stdout += chunk;
          })
          .resume();
      }
    };
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.includes('queued\n')) read();
    });
    const [code] = (await once(child, 'close')) as [number | null];
    read();
    await ended;
    expect({ code, unwritten: /^unwritten (\d+)$/m.exec(stderr)?.[1] }).toEqual({ code: 0, unwritten: '0' });
    if (process.platform !== 'win32') expect(stderr).toContain('queued\n');
    const lines = stdout
      .replace(/^[#\n]*/, '')
      .split('\n')
      .filter(Boolean);
    expect(lines.map((line) => line.slice(0, line.indexOf('=')))).toEqual([
      'tests',
      'build',
      'static',
      'emitted',
      'gate',
      'platforms',
      'run',
    ]);
    expect(lines.at(-1)).toBe('run=true');
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('skips every job after the plan on an already verified scheduled run, and runs the full run weekly', () => {
  const text = workflow(),
    jobs = workflowJobs(text);
  expect(text).toContain("- cron: '0 3 * * 0'");
  // Only the plan reads earlier runs, so only it holds actions: read.
  expect(jobs.get('plan')).toMatch(/permissions:\ncontents: read\nactions: read\n/);
  expect(text.split(/\r?\n/).filter((line) => /^\s*actions: read\s*$/.test(line))).toHaveLength(1);
  const plan = jobs.get('plan')!;
  expect(plan).toContain("if: github.event_name == 'schedule'");
  expect(plan).toMatch(/actions\/workflows\/platform-quality\.yml\/runs\?event=schedule&status=success&branch=main/);
  expect(plan).toContain('run: ${{ steps.matrices.outputs.run }}');
  expect(plan).toContain('platforms: ${{ steps.matrices.outputs.platforms }}');
  // Each heavy job skips on run=false; the Homebrew smoke also skips when macOS is not planned.
  for (const job of ['build', 'static', 'tests', 'emitted'])
    expect(jobs.get(job)).toContain("if: needs.plan.outputs.run == 'true'");
  expect(jobs.get('homebrew-node')).toContain('needs: plan');
  expect(jobs.get('homebrew-node')).toContain(
    "if: needs.plan.outputs.run == 'true' && contains(fromJSON(needs.plan.outputs.platforms), 'macos')",
  );
  // The gate runs whatever its prerequisites did, unless the plan decided there was nothing to verify; a plan that
  // emitted nothing leaves run empty, so the gate still runs and fails.
  expect(jobs.get(GATE_JOB)).toContain("if: always() && needs.plan.outputs.run != 'false'");
  expect(jobs.get(GATE_JOB)).toContain("!contains(fromJSON(needs.plan.outputs.platforms), 'macos')) && 'not-planned'");
});

it('makes the gate wait for every other job in the workflow and refuse unless each succeeded', () => {
  // A job outside the gate's needs can fail while every Emitted platform check still passes.
  const jobs = workflowJobs(workflow());
  const others = [...jobs.keys()].filter((job) => job !== GATE_JOB).sort();
  expect(others).toEqual(expect.arrayContaining(['plan', 'homebrew-node']));
  expect([...qualifyNeeds(workflow())].sort()).toEqual(others);
  for (const job of others) expect(jobs.get(GATE_JOB)).toContain(`needs.${job}.result`);
});

it('selects a Windows I/O arm only through a dispatch input, and keeps the physical temporary directory after it', () => {
  const text = workflow().replace(/\r\n/g, '\n');
  // The input defaults to the baseline, and an arm refuses unless the run executes everything, off main.
  expect(text).toMatch(
    /^      windows-io:\n(?:        #.*\n)*        description: .*\n        type: choice\n        options: \[baseline, runner-temp, defender, dev-drive-temp\]\n        default: baseline$/m,
  );
  expect(workflowJobs(text).get('plan')).toContain(
    "- name: Refuse a Windows I/O arm without a full run, or on main or release/next\nif: github.event_name == 'workflow_dispatch' && inputs.windows-io != 'baseline' && (!inputs.full || github.ref == 'refs/heads/main' || github.ref == 'refs/heads/release/next')\n",
  );
  // An arm run marks itself, and its gate rows report under another name than the required check.
  const experiment =
    "github.event_name == 'workflow_dispatch' && (inputs.windows-io != 'baseline' || inputs.task-parallelism != '1')";
  expect(workflowJobs(text).get('plan')).toContain(`- name: Mark this run as an experiment\nif: ${experiment}\n`);
  expect(workflowJobs(text).get(GATE_JOB)).toMatch(
    new RegExp(
      `^name: \\$\\{\\{ ${experiment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} && 'Experiment platform' \\|\\| 'Emitted platform' \\}\\} \\(\\$\\{\\{ matrix\\.os \\}\\}\\)$`,
      'm',
    ),
  );
  const action = readFileSync(resolve(root, '.github/actions/setup/action.yml'), 'utf8').replace(/\r\n/g, '\n');
  const steps = action.split(/^    - /m).slice(1);
  const at = (match: string): number => steps.findIndex((step) => step.includes(match));
  // Every arm step, found by its name, runs only on Windows and only for its own arm; the baseline has no step.
  const arms = steps.filter((step) => /^name: 'Windows I\/O arm: /.test(step));
  expect(arms).toHaveLength(4);
  const count = new Map<string, number>();
  for (const step of arms) {
    const arm = /^\s*if: runner\.os == 'Windows' && github\.event\.inputs\.windows-io == '([a-z-]+)'$/m.exec(step)?.[1];
    expect(arm, step.split('\n')[0]).toBeDefined();
    count.set(arm!, (count.get(arm!) ?? 0) + 1);
  }
  expect(Object.fromEntries(count)).toEqual({ 'dev-drive-temp': 2, 'runner-temp': 1, defender: 1 });
  expect(action).not.toContain("== 'baseline'");
  // pnpm reads pnpm_config_* settings, so the Dev Drive store is set and checked through that name.
  expect(action).toContain('pnpm_config_store_dir=$drive\\pnpm-store');
  expect(action).not.toMatch(/(?<!p)npm_config_store_dir/);
  // The arms that move the temporary directory run before canonical-temp, which still runs on every Windows job.
  const select = at('node tools/temp/canonical-temp.mjs');
  expect(steps[select]).toMatch(/^\s*if: runner\.os == 'Windows'$/m);
  expect(at("windows-io == 'dev-drive-temp'")).toBeLessThan(select);
  expect(at("windows-io == 'runner-temp'")).toBeLessThan(select);
  // Defender excludes the temporary directory canonical-temp selected, so it runs after it, and before the install.
  expect(at("windows-io == 'defender'")).toBeGreaterThan(select);
  expect(at("windows-io == 'defender'")).toBeLessThan(at('pnpm install --frozen-lockfile'));
  expect(steps[at("windows-io == 'defender'")]).toContain('Get-MpComputerStatus');
});

it('runs one task at a time per shard unless a full dispatch sets task parallelism', () => {
  // The runner passes --parallel to Nx only when given, so nx.json's parallel (1) holds for every ordinary run.
  expect(runManyArgs(['a-test'], false)).toEqual(['nx', 'run-many', '--targets', 'a-test', '--output-style', 'stream']);
  expect(runManyArgs(['a-test', 'b-test'], true, 2)).toEqual([
    'nx',
    'run-many',
    '--targets',
    'a-test,b-test',
    '--output-style',
    'stream',
    '--skip-nx-cache',
    '--parallel',
    '2',
  ]);
  expect(parallelOf(undefined)).toBeUndefined();
  for (const value of ['1', '2', String(MAX_PARALLEL)]) expect(parallelOf(value)).toBe(Number(value));
  for (const value of ['0', String(MAX_PARALLEL + 1), '1.5', 'two', '', '-1'])
    expect(() => parallelOf(value), value).toThrow(`--parallel expects an integer from 1 to ${MAX_PARALLEL}`);
  const refused = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/testing/orchestrate.ts', '--tasks', 'thing:test', '--parallel', '9'],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: SUBPROCESS },
  );
  expect(refused).toMatchObject({ status: 2, stderr: expect.stringContaining('--parallel expects an integer') });
  const trailing = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/testing/orchestrate.ts', '--tasks', 'thing:test', '--parallel'],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: SUBPROCESS },
  );
  expect(trailing).toMatchObject({ status: 2, stderr: expect.stringContaining('--parallel expects an integer') });
  // The flag reaches Nx: the CLI hands it to orchestrate, which hands it to every run-many invocation.
  const source = readFileSync(resolve(root, 'tools/testing/orchestrate.ts'), 'utf8');
  expect(source).toContain('[...runManyArgs(targets, skipCache, options.parallel)]');
  expect(source).toContain('...(parallel === undefined ? {} : { parallel }),');
  // The workflow: a dispatch input defaulting to 1, refused without full, and read only by the test lane.
  const text = workflow().replace(/\r\n/g, '\n'),
    jobs = workflowJobs(text);
  expect(text).toMatch(
    /^      task-parallelism:\n(?:        #.*\n)*        description: .*\n        type: choice\n        options: \['1', '2'\]\n        default: '1'$/m,
  );
  expect(jobs.get('plan')).toContain(
    "- name: Refuse task parallelism without a full run, or on main or release/next\nif: github.event_name == 'workflow_dispatch' && inputs.task-parallelism != '1' && (!inputs.full || github.ref == 'refs/heads/main' || github.ref == 'refs/heads/release/next')\n",
  );
  expect(jobs.get('tests')).toContain(
    "${{ inputs.task-parallelism && inputs.task-parallelism != '1' && format('--parallel {0}', inputs.task-parallelism) || '' }}",
  );
  for (const job of ['build', 'static', 'emitted']) expect(jobs.get(job), job).not.toContain('task-parallelism');
});

it('hands off non-main build caches through a 1-day artifact without hiding main lane caches or overwriting artifacts', () => {
  const text = workflow().replace(/\r\n/g, '\n');
  const jobs = workflowJobs(text);
  const stepsOf = (jobBody: string): readonly string[] =>
    jobBody
      .split(/^steps:\n/m)[1]!
      .split(/^- /m)
      .slice(1);
  const handoffCondition = "if: env.IA_FULL == '' && github.ref != 'refs/heads/main'";
  const handoffPath = '${{ runner.temp }}/run-build-cache';
  const handoffArtifact = 'name: run-build-cache-${{ matrix.platform }}';

  // Artifacts keep earlier attempts' logs for flake diagnosis; no upload deletes prior copies.
  expect(text).not.toContain('overwrite: true');

  // Build exports and uploads a 1-day artifact with hidden files preserved, gated on export success.
  const buildSteps = stepsOf(jobs.get('build')!);
  expect(jobs.get('build')).not.toContain('public-run-build-');
  const exportIndex = buildSteps.findIndex((step) => step.includes('name: Export build cache for downstream lanes'));
  const uploadIndex = buildSteps.findIndex((step) => step.includes(handoffArtifact));
  const buildRunIndex = buildSteps.findIndex((step) => step.includes('name: Run assigned tasks'));
  expect(exportIndex).toBeGreaterThan(buildRunIndex);
  expect(uploadIndex).toBeGreaterThan(exportIndex);
  const exportStep = buildSteps[exportIndex]!;
  expect(exportStep).toMatch(/^id: export-build-cache$/m);
  expect(exportStep).toMatch(new RegExp(`^${handoffCondition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  expect(exportStep).toMatch(/^continue-on-error: true$/m);
  expect(exportStep).toContain(`pnpm tests:cache-handoff export --out "${handoffPath}"`);
  const uploadStep = buildSteps[uploadIndex]!;
  expect(uploadStep).toContain('uses: actions/upload-artifact@v7');
  expect(uploadStep).toMatch(
    /^if: env\.IA_FULL == '' && github\.ref != 'refs\/heads\/main' && steps\.export-build-cache\.outcome == 'success'$/m,
  );
  expect(uploadStep).toMatch(/^continue-on-error: true$/m);
  expect(uploadStep).toMatch(/^name: run-build-cache-\$\{\{ matrix\.platform \}\}$/m);
  expect(uploadStep).toMatch(/^path: \$\{\{ runner\.temp \}\}\/run-build-cache$/m);
  expect(uploadStep).toMatch(/^include-hidden-files: true$/m);
  expect(uploadStep).toMatch(/^retention-days: 1$/m);

  // The restore action names the key it matched only once everything is unpacked. A failure on the way is a mere warning
  // that can leave part of an entry, and even an index that lists it, so each lane removes what such a restore left.
  for (const lane of ['build', 'static', 'tests', 'emitted']) {
    const steps = stepsOf(jobs.get(lane)!);
    const restoreIndex = steps.findIndex((step) => step.includes('uses: actions/cache/restore@v6'));
    expect(steps[restoreIndex], lane).toMatch(/^id: restore-cache$/m);
    expect(steps[restoreIndex + 1], lane).toMatch(
      /^if: env\.IA_FULL == '' && steps\.restore-cache\.outputs\.cache-matched-key == ''$/m,
    );
    expect(steps[restoreIndex + 1], lane).toMatch(/^shell: bash$/m);
    expect(steps[restoreIndex + 1], lane).toMatch(/^run: rm -rf \.nx\/cache \.nx\/workspace-data$/m);
  }
  expect(text.match(/uses: actions\/cache\/restore@/g)).toHaveLength(4);

  // Downstream lanes restore main's lane cache first, then download and merge this run's build cache before running.
  for (const [lane, prefix] of [
    ['static', 'public-static-'],
    ['tests', 'public-tests-'],
    ['emitted', 'public-emitted-'],
  ] as const) {
    const body = jobs.get(lane)!;
    expect(body, lane).not.toContain('public-run-build-');
    const steps = stepsOf(body);
    const restoreIndex = steps.findIndex((step) => step.includes('uses: actions/cache/restore@v6'));
    const downloadIndex = steps.findIndex((step) => step.includes(handoffArtifact));
    const mergeIndex = steps.findIndex((step) => step.includes('pnpm tests:cache-handoff merge'));
    const runIndex = steps.findIndex((step) => step.includes('name: Run assigned tasks'));
    expect(restoreIndex, lane).toBeGreaterThanOrEqual(0);
    expect(downloadIndex, lane).toBeGreaterThan(restoreIndex);
    expect(mergeIndex, lane).toBeGreaterThan(downloadIndex);
    expect(runIndex, lane).toBeGreaterThan(mergeIndex);
    expect(steps[restoreIndex], lane).toContain(`restore-keys: ${prefix}`);

    const downloadStep = steps[downloadIndex]!;
    expect(downloadStep, `${lane} download`).toContain('uses: actions/download-artifact@v8');
    expect(downloadStep, `${lane} download`).toMatch(/^id: download-build-cache$/m);
    expect(downloadStep, `${lane} download`).toMatch(
      new RegExp(`^${handoffCondition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'),
    );
    expect(downloadStep, `${lane} download`).toMatch(/^continue-on-error: true$/m);
    expect(downloadStep, `${lane} download`).toMatch(/^name: run-build-cache-\$\{\{ matrix\.platform \}\}$/m);
    expect(downloadStep, `${lane} download`).toMatch(/^path: \$\{\{ runner\.temp \}\}\/run-build-cache$/m);

    const mergeStep = steps[mergeIndex]!;
    // The download action checks the digest only after unpacking, so a failed download can leave damaged files behind.
    expect(mergeStep, `${lane} merge`).toMatch(
      /^if: env\.IA_FULL == '' && github\.ref != 'refs\/heads\/main' && steps\.download-build-cache\.outcome == 'success'$/m,
    );
    expect(mergeStep, `${lane} merge`).toMatch(/^continue-on-error: true$/m);
    expect(mergeStep, `${lane} merge`).toContain(`pnpm tests:cache-handoff merge --from "${handoffPath}"`);
  }
  // Qualify only downloads evidence-* artifacts, never the build-cache handoff artifact.
  expect(jobs.get(GATE_JOB)).toContain('pattern: evidence-${{ matrix.platform }}-*');

  // Unit-check export + merge: preserves overlapping lane entries, keeps hidden outputs, rejects invalid indexes.
  const scratch = mkdtempSync(resolve(tmpdir(), 'ia-handoff-unit-'));
  const previousCache = process.env['NX_CACHE_DIRECTORY'];
  const previousData = process.env['NX_WORKSPACE_DATA_DIRECTORY'];
  delete process.env['NX_CACHE_DIRECTORY'];
  delete process.env['NX_WORKSPACE_DATA_DIRECTORY'];
  try {
    const initDb = (file: string, rows: readonly { hash: string; project: string; target: string }[]) => {
      mkdirSync(resolve(file, '..'), { recursive: true });
      const db = new DatabaseSync(file);
      try {
        db.exec(
          'CREATE TABLE task_details (hash TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, target TEXT NOT NULL, configuration TEXT)',
        );
        db.exec(
          'CREATE TABLE cache_outputs (hash TEXT PRIMARY KEY NOT NULL, code INTEGER NOT NULL, size INTEGER NOT NULL, is_cache_entry BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, accessed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)',
        );
        for (const row of rows) {
          db.prepare('INSERT INTO task_details (hash, project, target, configuration) VALUES (?, ?, ?, NULL)').run(
            row.hash,
            row.project,
            row.target,
          );
          db.prepare('INSERT INTO cache_outputs (hash, code, size, is_cache_entry) VALUES (?, 0, 42, 1)').run(row.hash);
        }
      } finally {
        db.close();
      }
    };
    const buildRoot = resolve(scratch, 'build');
    const laneRoot = resolve(scratch, 'lane');
    const emptyLaneRoot = resolve(scratch, 'empty-lane');
    const corruptLaneRoot = resolve(scratch, 'corrupt-lane');
    const exported = resolve(scratch, 'exported');
    // Build cache has a unique entry with a dot-prefixed .ia output AND an overlapping entry 222 with different content.
    mkdirSync(resolve(buildRoot, '.nx/cache/111/.ia/src/systems/session-system/dist'), { recursive: true });
    writeFileSync(resolve(buildRoot, '.nx/cache/111/.ia/src/systems/session-system/dist/index.js'), 'hidden-build');
    mkdirSync(resolve(buildRoot, '.nx/cache/222/out'), { recursive: true });
    writeFileSync(resolve(buildRoot, '.nx/cache/222/out/file.txt'), 'build-should-not-overwrite');
    mkdirSync(resolve(buildRoot, '.nx/cache/terminalOutputs'), { recursive: true });
    writeFileSync(resolve(buildRoot, '.nx/cache/terminalOutputs/111'), 'build-log');
    writeFileSync(resolve(buildRoot, '.nx/cache/terminalOutputs/222'), 'build-log-222');
    initDb(resolve(buildRoot, '.nx/workspace-data/ws-v6.db'), [
      { hash: '111', project: 'a', target: 'build' },
      { hash: '222', project: 'b', target: 'test' },
    ]);

    mkdirSync(resolve(laneRoot, '.nx/cache/222/out'), { recursive: true });
    writeFileSync(resolve(laneRoot, '.nx/cache/222/out/file.txt'), 'lane-original');
    mkdirSync(resolve(laneRoot, '.nx/cache/terminalOutputs'), { recursive: true });
    writeFileSync(resolve(laneRoot, '.nx/cache/terminalOutputs/222'), 'lane-log-original');
    initDb(resolve(laneRoot, '.nx/workspace-data/ws-v6.db'), [{ hash: '222', project: 'b', target: 'test' }]);

    expect(exportBuildCache(buildRoot, exported)).toEqual({ entries: 2, terminalOutputs: 2, databases: 1 });
    expect(mergeBuildCache(laneRoot, exported)).toEqual({
      copiedEntries: 1,
      copiedTerminalOutputs: 1,
      mergedRows: 1,
      copiedDatabases: 0,
      skippedInvalidDatabases: 0,
    });
    expect(readFileSync(resolve(laneRoot, '.nx/cache/111/.ia/src/systems/session-system/dist/index.js'), 'utf8')).toBe(
      'hidden-build',
    );
    expect(readFileSync(resolve(laneRoot, '.nx/cache/222/out/file.txt'), 'utf8')).toBe('lane-original');
    expect(readFileSync(resolve(laneRoot, '.nx/cache/terminalOutputs/222'), 'utf8')).toBe('lane-log-original');
    const mergedDb = new DatabaseSync(resolve(laneRoot, '.nx/workspace-data/ws-v6.db'), { readOnly: true });
    try {
      const hashes = (mergedDb.prepare('SELECT hash FROM cache_outputs ORDER BY hash').all() as { hash: string }[]).map(
        (r) => r.hash,
      );
      expect(hashes).toEqual(['111', '222']);
    } finally {
      mergedDb.close();
    }
    // Cold lane with no restored DB copies a valid build DB directly.
    expect(mergeBuildCache(emptyLaneRoot, exported)).toEqual({
      copiedEntries: 2,
      copiedTerminalOutputs: 2,
      mergedRows: 0,
      copiedDatabases: 1,
      skippedInvalidDatabases: 0,
    });
    expect(existsSync(resolve(emptyLaneRoot, '.nx/workspace-data/ws-v6.db'))).toBe(true);
    // Damaged/empty/schema-missing exported indexes are never copied onto a cold lane.
    for (const [label, setup] of [
      ['empty', (file: string) => writeFileSync(file, '')],
      ['corrupt', (file: string) => writeFileSync(file, 'not a sqlite file')],
      [
        'missing-tables',
        (file: string) => {
          const db = new DatabaseSync(file);
          try {
            db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
          } finally {
            db.close();
          }
        },
      ],
    ] as const) {
      const badExport = resolve(scratch, `bad-${label}`);
      const target = resolve(corruptLaneRoot, label);
      mkdirSync(resolve(badExport, 'cache/111/out'), { recursive: true });
      writeFileSync(resolve(badExport, 'cache/111/out/file.txt'), 'x');
      mkdirSync(resolve(badExport, 'workspace-data'), { recursive: true });
      setup(resolve(badExport, 'workspace-data/ws-v6.db'));
      const result = mergeBuildCache(target, badExport);
      expect(result.copiedEntries, label).toBe(0);
      expect(result.copiedDatabases, label).toBe(0);
      expect(result.skippedInvalidDatabases, label).toBe(1);
      expect(existsSync(resolve(target, '.nx/workspace-data/ws-v6.db')), label).toBe(false);
    }
    // Missing handoff directory is a no-op.
    expect(mergeBuildCache(emptyLaneRoot, resolve(scratch, 'absent'))).toEqual({
      copiedEntries: 0,
      copiedTerminalOutputs: 0,
      mergedRows: 0,
      copiedDatabases: 0,
      skippedInvalidDatabases: 0,
    });
    // Alternate DB filename on the lane merges rows bidirectionally so either DB filename hits both sets.
    const altLaneRoot = resolve(scratch, 'alt-lane');
    mkdirSync(resolve(altLaneRoot, '.nx/cache/333/out'), { recursive: true });
    writeFileSync(resolve(altLaneRoot, '.nx/cache/333/out/file.txt'), 'alt-lane');
    initDb(resolve(altLaneRoot, '.nx/workspace-data/other-v6.db'), [{ hash: '333', project: 'c', target: 'test' }]);
    const altResult = mergeBuildCache(altLaneRoot, exported);
    expect(altResult.mergedRows).toBe(3);
    expect(altResult.copiedDatabases).toBe(1);
    for (const dbFile of ['other-v6.db', 'ws-v6.db']) {
      const altDb = new DatabaseSync(resolve(altLaneRoot, '.nx/workspace-data', dbFile), { readOnly: true });
      try {
        const hashes = (altDb.prepare('SELECT hash FROM cache_outputs ORDER BY hash').all() as { hash: string }[]).map(
          (r) => r.hash,
        );
        expect(hashes, dbFile).toEqual(['111', '222', '333']);
      } finally {
        altDb.close();
      }
    }
    // Multi-index cases: (1) export ws-v6.db into lane with ws-v6.db + other-v6.db;
    // (2) export a-v6.db + b-v6.db into lane with b-v6.db. Every valid index ends up with all rows.
    const multiLane1 = resolve(scratch, 'multi-lane-1');
    mkdirSync(resolve(multiLane1, '.nx/cache/333/out'), { recursive: true });
    writeFileSync(resolve(multiLane1, '.nx/cache/333/out/file.txt'), 'm1');
    initDb(resolve(multiLane1, '.nx/workspace-data/ws-v6.db'), [{ hash: '222', project: 'b', target: 'test' }]);
    initDb(resolve(multiLane1, '.nx/workspace-data/other-v6.db'), [{ hash: '333', project: 'c', target: 'test' }]);
    mergeBuildCache(multiLane1, exported);
    for (const dbFile of ['ws-v6.db', 'other-v6.db']) {
      const db = new DatabaseSync(resolve(multiLane1, '.nx/workspace-data', dbFile), { readOnly: true });
      try {
        const hashes = (db.prepare('SELECT hash FROM cache_outputs ORDER BY hash').all() as { hash: string }[]).map(
          (r) => r.hash,
        );
        expect(hashes, `multi1:${dbFile}`).toEqual(['111', '222', '333']);
      } finally {
        db.close();
      }
    }
    const multiExport = resolve(scratch, 'multi-export');
    mkdirSync(resolve(multiExport, 'cache/555/out'), { recursive: true });
    writeFileSync(resolve(multiExport, 'cache/555/out/file.txt'), 'a');
    mkdirSync(resolve(multiExport, 'cache/666/out'), { recursive: true });
    writeFileSync(resolve(multiExport, 'cache/666/out/file.txt'), 'b');
    initDb(resolve(multiExport, 'workspace-data/a-v6.db'), [{ hash: '555', project: 'a', target: 'build' }]);
    initDb(resolve(multiExport, 'workspace-data/b-v6.db'), [{ hash: '666', project: 'b', target: 'build' }]);
    const multiLane2 = resolve(scratch, 'multi-lane-2');
    mkdirSync(resolve(multiLane2, '.nx/cache/777/out'), { recursive: true });
    writeFileSync(resolve(multiLane2, '.nx/cache/777/out/file.txt'), 'lane');
    initDb(resolve(multiLane2, '.nx/workspace-data/b-v6.db'), [{ hash: '777', project: 'l', target: 'test' }]);
    mergeBuildCache(multiLane2, multiExport);
    for (const dbFile of ['a-v6.db', 'b-v6.db']) {
      const db = new DatabaseSync(resolve(multiLane2, '.nx/workspace-data', dbFile), { readOnly: true });
      try {
        const hashes = (db.prepare('SELECT hash FROM cache_outputs ORDER BY hash').all() as { hash: string }[]).map(
          (r) => r.hash,
        );
        expect(hashes, `multi2:${dbFile}`).toEqual(['555', '666', '777']);
      } finally {
        db.close();
      }
    }
    // End-to-end CLI check through the declared package.json script (`pnpm tests:cache-handoff export|merge`).
    const cliExported = resolve(scratch, 'cli-exported');
    const cliTarget = resolve(scratch, 'cli-target');
    mkdirSync(resolve(cliTarget, '.nx/cache/444/out'), { recursive: true });
    writeFileSync(resolve(cliTarget, '.nx/cache/444/out/file.txt'), 'cli-lane');
    initDb(resolve(cliTarget, '.nx/workspace-data/ws-v6.db'), [{ hash: '444', project: 'd', target: 'test' }]);
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv['NX_CACHE_DIRECTORY'];
    delete cleanEnv['NX_WORKSPACE_DATA_DIRECTORY'];
    const runPnpm = (args: readonly string[]) => {
      const launcher = process.env['npm_execpath'];
      const invocation = launcher ? packageManagerCommand(launcher, args) : { command: 'pnpm', args: [...args] };
      return spawnSync(invocation.command, invocation.args, {
        cwd: root,
        env: cleanEnv,
        encoding: 'utf8',
        shell: !launcher && process.platform === 'win32',
        windowsHide: true,
        timeout: SUBPROCESS,
      });
    };
    expect(runPnpm(['tests:cache-handoff', 'export', '--bogus']).status).toBe(2);
    expect(runPnpm(['tests:cache-handoff', 'merge']).status).toBe(2);
    const cliExp = runPnpm(['tests:cache-handoff', 'export', '--root', buildRoot, '--out', cliExported]);
    expect(cliExp.status, `${cliExp.stdout}\n${cliExp.stderr}`).toBe(0);
    const cliMrg = runPnpm(['tests:cache-handoff', 'merge', '--root', cliTarget, '--from', cliExported]);
    expect(cliMrg.status, `${cliMrg.stdout}\n${cliMrg.stderr}`).toBe(0);
    expect(readFileSync(resolve(cliTarget, '.nx/cache/111/.ia/src/systems/session-system/dist/index.js'), 'utf8')).toBe(
      'hidden-build',
    );
    const cliDb = new DatabaseSync(resolve(cliTarget, '.nx/workspace-data/ws-v6.db'), { readOnly: true });
    try {
      const hashes = (cliDb.prepare('SELECT hash FROM cache_outputs ORDER BY hash').all() as { hash: string }[]).map(
        (r) => r.hash,
      );
      expect(hashes).toEqual(['111', '222', '444']);
    } finally {
      cliDb.close();
    }
  } finally {
    if (previousCache === undefined) delete process.env['NX_CACHE_DIRECTORY'];
    else process.env['NX_CACHE_DIRECTORY'] = previousCache;
    if (previousData === undefined) delete process.env['NX_WORKSPACE_DATA_DIRECTORY'];
    else process.env['NX_WORKSPACE_DATA_DIRECTORY'] = previousData;
    rmSync(scratch, { recursive: true, force: true });
  }
});

it('names every platform in the planner and gate usage messages', () => {
  const cli = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', `tools/testing/${script}`, ...args], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: SUBPROCESS,
    });
  const choice = `--platform <${PLATFORMS.join('|')}>`;
  expect(cli('plan.ts', '--unknown')).toMatchObject({ status: 2, stderr: expect.stringContaining(`[${choice}]`) });
  expect(cli('plan.ts', '--platform', 'solaris')).toMatchObject({ status: 1, stderr: expect.stringContaining(choice) });
  expect(cli('report.ts', '--unknown')).toMatchObject({ status: 2, stderr: expect.stringContaining(`[${choice}]`) });
});
