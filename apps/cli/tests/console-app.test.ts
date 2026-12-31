/**
 * Running offers and the console's loop (console/run.ts, console/app.ts), with a fake terminal, a scripted input stream
 * and a recording spawner: the argv each flow spawns, which copy's entry runs each step (resolved at that step, from
 * the disk), that a decline spawns nothing, and that the terminal is restored on quit, on a throw and on a signal.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { COPILOT_FOLDER } from '@inventarch/distribution/hosts';
import type { Extension } from '../src/consumer.js';
import type { Check, CheckStatus, DoctorRequest, DoctorView } from '../src/doctor.js';
import { collectDoctor } from '../src/doctor.js';
import type { Fix } from '../src/fix.js';
import { externalFix, iaFix } from '../src/fix.js';
import { grantWorkspaceTrust } from '../src/handoff-trust.js';
import type { HostMatrix } from '../src/host-status.js';
import { collectHostMatrix } from '../src/host-status.js';
import type { KitAction, KitsView } from '../src/kit-catalog.js';
import type { LocalCli } from '../src/local-cli.js';
import type { Env } from '../src/program.js';
import type { VersionsView } from '../src/versions.js';
import { collectVersionsView } from '../src/versions.js';
import type { ProcessHooks } from '../src/console/app.js';
import type { Runner } from '../src/console/batch-run.js';
import { defaultRunner } from '../src/console/batch-run.js';
import { consoleSignals, resolveRepo, runConsole } from '../src/console/app.js';
import { createDoctorWorkerPool } from '../src/console/doctor-worker.js';
import type { StreamingSpawner, StreamingSpawnOptions } from '../src/console/inline-run.js';
import { PASTE_SUPPRESSED_UNICODE } from '../src/console/layout-repo.js';
import type { SpawnDoctor } from '../src/console/load.js';
import { loadState } from '../src/console/load.js';
import type { Offer, Step } from '../src/console/offers.js';
import { offersFor } from '../src/console/offers.js';
import type { RunIO, SpawnOptions } from '../src/console/run.js';
import { runOffer, runningEntry, shownArgument } from '../src/console/run.js';
import { cmdArgument, windowsShellArgs } from '../src/program.js';
import type { ConsoleCheck, ConsoleState } from '../src/console/state.js';
import { readConsoleCache, writeConsoleCache } from '../src/console/state-cache.js';
import type { TerminalIO } from '../src/console/terminal.js';
import { readTracked, trackWorkspaces } from '../src/tracked.js';
import { fixture, repo } from './batch-fixture.js';
import { TRACKED_LOCK_FILE } from '../src/tracked-lock.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

const ROOT = '/srv/ws';
const RUNNING = '/srv/global/cli';
const A: LocalCli = { packageRoot: `${ROOT}/node_modules/@inventarch/cli`, version: '3.5.0', entry: '/srv/a/bin.js' };
const B: LocalCli = { packageRoot: `${ROOT}/node_modules/@inventarch/cli`, version: '3.6.0', entry: '/srv/b/bin.js' };
const state = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  root: ROOT,
  running: { packageRoot: RUNNING, version: '3.5.1' },
  repo: A,
  checks: [],
  areas: [],
  repoFailure: null,
  tracked: true,
  refreshNow: null,
  refreshNowWhy: 'off',
  facts: {
    home: '/srv/home',
    latest: null,
    manifestDir: ROOT,
    manager: 'npm',
    managerConflict: [],
    generation: false,
    marketplace: false,
  },
  ...extra,
});
const offer = (steps: readonly Step[], extra: Partial<Offer> = {}): Offer => ({
  id: 'test',
  answers: [],
  title: 'Test offer',
  explain: '',
  steps,
  changes: [],
  group: 'attention',
  area: null,
  writesTo: [],
  batchable: false,
  ...extra,
});
interface Spawned {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}
/** A fake RunIO: answers, exit codes and the repo copy the disk "has" are scripted; every call is recorded. */
function harness(
  script: {
    answers?: boolean[];
    codes?: number[];
    repo?: () => LocalCli | null;
    onSpawn?: (call: Spawned) => void;
  } = {},
) {
  const events: string[] = [];
  const spawned: Spawned[] = [];
  const printed: string[] = [];
  const answers = [...(script.answers ?? [])];
  const codes = [...(script.codes ?? [])];
  const io: RunIO = {
    screen: {
      leave: () => events.push('leave'),
      enter: () => events.push('enter'),
      invalidate: () => events.push('invalidate'),
    },
    spawn: async (file, args, options) => {
      events.push('spawn');
      const call = { file, args, options };
      spawned.push(call);
      script.onSpawn?.(call);
      return codes.shift() ?? 0;
    },
    ask: async (question) => {
      events.push(`ask ${question}`);
      return answers.shift() ?? false;
    },
    prompt: async () => null,
    waitKey: async () => {
      events.push('waitKey');
    },
    print: (text) => printed.push(text),
    resolveRepo: () => (script.repo ?? (() => A))(),
    env: { PATH: '' },
    cwd: ROOT,
  };
  return { io, events, spawned, printed };
}
const argvOf = (call: Spawned): readonly string[] => call.args.slice(1);

describe('runOffer', () => {
  it('preview-apply previews without --apply or --yes, then applies with both', async () => {
    const run = harness({ answers: [true] });
    const result = await runOffer(offer([iaFix(['install', 'acme/kit', '--apply'], 'repo').fix!]), state(), run.io);
    expect(result).toEqual({ completed: 1, exitCode: null });
    expect(run.spawned.map(argvOf)).toEqual([
      ['install', 'acme/kit'],
      ['install', 'acme/kit', '--apply', '--yes'],
    ]);
  });
  it('a required apply gets --yes: restore --apply runs as restore --apply --yes', async () => {
    const run = harness({ answers: [true] });
    await runOffer(offer([iaFix(['restore', '--apply'], 'repo').fix!]), state(), run.io);
    expect(run.spawned.map(argvOf)).toEqual([['restore', '--apply', '--yes']]);
  });
  it('a confirm step with no apply is run as given (recover, workspaces add)', async () => {
    const run = harness({ answers: [true, true] });
    await runOffer(
      offer([iaFix(['recover'], 'repo', ROOT).fix!, iaFix(['workspaces', 'add', ROOT], 'user').fix!]),
      state(),
      run.io,
    );
    expect(run.spawned.map(argvOf)).toEqual([
      ['recover', '--root', ROOT],
      ['workspaces', 'add', ROOT],
    ]);
  });
  it('a decline stops the recipe', async () => {
    const run = harness({ answers: [false] });
    const result = await runOffer(
      offer([iaFix(['install', 'acme/kit'], 'repo').fix!, iaFix(['validate'], 'none').fix!]),
      state(),
      run.io,
    );
    expect(run.spawned.map(argvOf)).toEqual([['install', 'acme/kit']]);
    expect(result).toEqual({ completed: 0, exitCode: null });
    expect(run.printed.join('\n')).toContain('Declined');
  });
  it('declining Track writes nothing', async () => {
    const home = scratch('console-track');
    const file = join(home, 'tracked-workspaces.json');
    writeFileSync(file, `${JSON.stringify({ format: 'ia-tracked-workspaces-1', workspaces: [] }, null, 2)}\n`);
    const before = readFileSync(file);
    const track = offersFor(state({ tracked: false })).find((entry) => entry.id === 'track')!;
    const declined = harness({ answers: [false] });
    await runOffer(track, state({ tracked: false }), declined.io);
    expect(declined.spawned).toEqual([]);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(join(home, 'tracked-workspaces.json.lock'))).toBe(false);
    const accepted = harness({ answers: [true] });
    await runOffer(track, state({ tracked: false }), accepted.io);
    expect(accepted.spawned).toHaveLength(1);
    expect(argvOf(accepted.spawned[0]!)).toEqual(['workspaces', 'add', ROOT]);
    // Track writes the user's home, so the running copy runs it.
    expect(accepted.spawned[0]!.args[0]).toBe(runningEntry(RUNNING));
  });
  it('a non-zero exit stops the recipe and is shown', async () => {
    const run = harness({ codes: [1] });
    const result = await runOffer(
      offer([iaFix(['validate'], 'none').fix!, iaFix(['validate'], 'none').fix!]),
      state(),
      run.io,
    );
    expect(run.spawned).toHaveLength(1);
    expect(result).toEqual({ completed: 0, exitCode: 1 });
    expect(run.printed.join('\n')).toContain('ia validate exited 1');
  });
  it('an exit 2 from the repo copy says that copy refused the command as usage', async () => {
    const run = harness({ codes: [2] });
    await runOffer(offer([iaFix(['validate'], 'none').fix!]), state(), run.io);
    expect(run.printed.join('\n')).toContain("this workspace's ia 3.5.0 refused the command as usage (exit 2)");
  });
  const pin: Fix = {
    program: 'external',
    argv: [process.execPath, '-e', ''],
    flow: 'confirm',
    writesTo: 'repo',
  };
  const recipe = (): Step[] => [
    pin,
    { ...iaFix(['validate'], 'none').fix!, requires: 'repo-copy' },
    iaFix(['host', 'claude', '--user', '--apply'], 'user').fix!,
  ];
  it('the entry is resolved before each step', async () => {
    let disk: LocalCli | null = A;
    const run = harness({
      answers: [true, true],
      repo: () => disk,
      onSpawn: (call) => {
        if (call.file === process.execPath && call.args[0] === '-e') disk = B;
      },
    });
    await runOffer(offer(recipe()), state(), run.io);
    expect(run.spawned.map((call) => call.args[0])).toEqual([
      '-e',
      B.entry,
      runningEntry(RUNNING),
      runningEntry(RUNNING),
    ]);
  });
  it('a repo copy that appears during the recipe is used; one that vanishes stops a requires-repo-copy step', async () => {
    let disk: LocalCli | null = null;
    const appears = harness({ answers: [true, true], repo: () => disk, onSpawn: () => (disk = B) });
    await runOffer(offer(recipe()), state({ repo: null }), appears.io);
    expect(appears.spawned[1]!.args[0]).toBe(B.entry);
    let present: LocalCli | null = A;
    const vanishes = harness({ answers: [true], repo: () => present, onSpawn: () => (present = null) });
    const result = await runOffer(offer(recipe()), state(), vanishes.io);
    expect(vanishes.spawned).toHaveLength(1);
    expect(result.completed).toBe(1);
    expect(vanishes.printed.join('\n')).toContain('the repo copy is not installed');
  });
  it('the running copy still runs user-writing steps after the pin', async () => {
    const run = harness({ answers: [true, true], repo: () => B });
    await runOffer(offer(recipe()), state(), run.io);
    expect(run.spawned.slice(2).map((call) => [call.args[0], ...argvOf(call)])).toEqual([
      [runningEntry(RUNNING), 'host', 'claude', '--user'],
      [runningEntry(RUNNING), 'host', 'claude', '--user', '--apply', '--yes'],
    ]);
  });
  it('the screen is left before a spawn and repainted after', async () => {
    const run = harness({ answers: [true] });
    await runOffer(offer([iaFix(['validate'], 'none').fix!]), state(), run.io);
    expect(run.events).toEqual(['leave', 'spawn', 'waitKey', 'enter', 'invalidate']);
  });
  it('ia steps spawn the resolved entry with IA_NO_HANDOFF=1', async () => {
    const run = harness();
    await runOffer(offer([iaFix(['validate'], 'none').fix!]), state(), run.io);
    expect(run.spawned[0]).toMatchObject({
      file: process.execPath,
      args: [A.entry, 'validate'],
      options: { cwd: ROOT, env: { IA_NO_HANDOFF: '1' } },
    });
  });
  it('an absolute external program is run as given, in the workspace', async () => {
    const run = harness({ answers: [true] });
    await runOffer(offer([pin]), state(), run.io);
    expect(run.spawned[0]).toMatchObject({ file: process.execPath, args: ['-e', ''], options: { cwd: ROOT } });
  });
  it('control characters in a title or argv never reach the normal screen; the original argv still runs', async () => {
    const root = '/srv/ws\x1b[?1000h\x9b2J';
    const track = offersFor(state({ root, tracked: false })).find((entry) => entry.id === 'track')!;
    const run = harness({ answers: [true] });
    const questions: string[] = [];
    const io: RunIO = {
      ...run.io,
      ask: async (question) => {
        questions.push(question);
        return true;
      },
    };
    await runOffer({ ...track, title: 'Track\x1b]0;forged\x07 this' }, state({ root, tracked: false }), io);
    for (const text of [...run.printed, ...questions]) {
      expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(text).not.toContain('\x1b');
    }
    expect(questions[0]).toContain('"/srv/ws\\u001b[?1000h\\u009b2J"');
    expect(run.printed.join('\n')).toContain('"Track\\u001b]0;forged\\u0007 this"');
    expect(argvOf(run.spawned[0]!)).toEqual(['workspaces', 'add', root]);
  });
  it('a confirmation shows ordinary arguments verbatim and any other as a JSON string, so it reads back exactly', async () => {
    for (const [root, shown] of [
      ['C:\\ws', 'C:\\ws'],
      ['C:\\Program Files\\app', 'C:\\Program Files\\app'],
      ['/srv/a\tb', '"/srv/a\\tb"'],
      ['/srv/a\nb', '"/srv/a\\nb"'],
      ['/srv/a\rb', '"/srv/a\\rb"'],
      ['"x"', '"\\"x\\""'],
    ] as const) {
      const track = offersFor(state({ root, tracked: false })).find((entry) => entry.id === 'track')!;
      const questions: string[] = [];
      const run = harness();
      await runOffer(track, state({ root, tracked: false }), {
        ...run.io,
        ask: async (question) => {
          questions.push(question);
          return false;
        },
      });
      expect(questions[0]).toBe(`Run: ia workspaces add ${shown}?`);
    }
    // Two different control characters never render the same, and none reaches the terminal raw.
    const controls = [...Array(0x20).keys(), ...Array.from({ length: 0x21 }, (_, at) => 0x7f + at)].map((code) =>
      String.fromCharCode(code),
    );
    const rendered = controls.map((character) => shownArgument(`x${character}y`));
    expect(new Set(rendered).size).toBe(controls.length);
    for (const text of rendered) expect(text).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(shownArgument('\x1b')).toBe('"\\u001b"');
    expect(shownArgument('\x9b')).toBe('"\\u009b"');
    expect(shownArgument('a\\"b')).toBe('a\\"b');
  });
  it('every shown argument decodes back to the argument: JSON when it starts with a quote, else as written', () => {
    const decode = (shown: string): string => (shown.startsWith('"') ? (JSON.parse(shown) as string) : shown);
    const pieces = [
      '',
      'a',
      ' ',
      '"',
      '\\',
      'C:',
      '用户',
      '🚀',
      '\t',
      '\n',
      '\x1b',
      '\x7f',
      '\x85',
      '\x9b',
      '\u2028',
      '\uD800',
      '\uDC00',
      "'",
    ];
    const samples = new Set<string>(['', '""', '"x"', 'x"', '\\"', 'C:\\w^s\\', '\\\\server\\share\\']);
    for (const a of pieces) for (const b of pieces) for (const c of pieces) samples.add(a + b + c);
    for (const sample of samples) {
      const shown = shownArgument(sample);
      expect([sample, decode(shown)]).toEqual([sample, sample]);
      expect(shown).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      // A lone surrogate would print as U+FFFD in UTF-8 output, so it is never shown raw.
      expect(shown).not.toMatch(/\p{Cs}/u);
    }
    expect(shownArgument('a\uD800 b')).toBe('"a\\ud800 b"');
    expect(shownArgument('a\uD800b')).toBe('"a\\ud800b"');
    expect(shownArgument('🚀')).toBe('🚀');
  });
  it('cmd.exe arguments: plain ones pass as typed, everything cmd would read is quoted or refused', () => {
    expect(cmdArgument('install')).toBe('install');
    expect(cmdArgument('@inventarch/cli@3.6.0')).toBe('@inventarch/cli@3.6.0');
    expect(cmdArgument('C:\\ws\\app')).toBe('C:\\ws\\app');
    expect(cmdArgument('C:\\w^s')).toBe('"C:\\w^s"');
    for (const value of ['a&b', 'a|b', 'a<b', 'a>b', 'a!b', 'a b', 'a(b)'])
      expect(cmdArgument(value)).toBe(`"${value}"`);
    expect(cmdArgument('a%PATH%b')).toBeNull();
    // cmd.exe has no escape for a quote: any quote toggles its quoting for the rest of the line, so every one is refused.
    for (const value of ['a"b&c', 'a"b', '"', 'a\\"b', 'x"']) expect(cmdArgument(value)).toBeNull();
    // cmd.exe ends the command at a line break, so a control character could never pass unchanged.
    for (const value of ['a\nb', 'a\rb', 'a\tb', '\x1b']) expect(cmdArgument(value)).toBeNull();
    const args = ['--cwd', 'C:\\w^s', 'add', '-D', '@inventarch/cli@3.6.0'].map((value) => cmdArgument(value)!);
    expect(windowsShellArgs('C:\\Program Files\\nodejs\\yarn.cmd', args)).toEqual([
      '/d',
      '/v:off',
      '/s',
      '/c',
      '""C:\\Program Files\\nodejs\\yarn.cmd" --cwd "C:\\w^s" add -D @inventarch/cli@3.6.0"',
    ]);
  });
  it('a quoted cmd.exe argument reads back exactly through the Windows argv rules', () => {
    for (const value of ['C:\\w=s\\', 'C:\\w^s', 'a b\\', '\\server\\share\\', '', 'x\\\\', 'a&b\\', '!x!']) {
      const encoded = cmdArgument(value);
      expect([value, encoded]).not.toEqual([value, null]);
      const line = windowsShellArgs('C:\\tools\\npm.cmd', [encoded!, 'next'])[4]!.slice(1, -1);
      expect([value, commandLineToArgv(line).slice(1)]).toEqual([value, [value, 'next']]);
    }
  });
  it('a long run of backslashes is quoted in linear time and still reads back exactly', () => {
    // A run of backslashes that does not end the argument: a trailing-backslash regex retries it from every start.
    const run = '\\'.repeat(100_000);
    const started = performance.now();
    const encoded = cmdArgument(`${run} x`);
    expect(performance.now() - started).toBeLessThan(250);
    expect(encoded).toBe(`"${run} x"`);
    expect(cmdArgument(`a ${run}`)).toBe(`"a ${run}${run}"`);
  });
  it('no accepted argument list leaves a character cmd.exe acts on outside its quotes', () => {
    // The re-review's probe: a quote in one argument used to leave a later argument's & live.
    expect(['a"b', 'a&echo REVIEW_SENTINEL'].map(cmdArgument)).toContain(null);
    const pieces = ['a', ' ', '&', '|', '<', '>', '^', '(', ')', '!', '\\', '"', '%', '=', ';', ',', '\n'];
    const values = new Set<string>();
    for (const a of pieces) for (const b of pieces) values.add(a + b);
    const accepted = [...values].map(cmdArgument).filter((value): value is string => value !== null);
    expect(accepted.length).toBeGreaterThan(100);
    for (const first of accepted)
      for (const second of accepted) {
        // /s strips the outer quotes; what is left is the line cmd.exe parses.
        const line = windowsShellArgs('C:\\tools\\npm.cmd', [first, second])[4]!.slice(1, -1);
        if (liveCharacters(line).length > 0) expect([first, second, liveCharacters(line)]).toEqual([first, second, []]);
      }
  });
  it('an input offer prompts first, and a cancel runs nothing', async () => {
    const run = harness();
    const add = offersFor(state({ checks: [kitsInfo] })).find((entry) => entry.id === 'add-kit')!;
    const result = await runOffer(add, state(), run.io);
    expect(result).toEqual({ completed: 0, exitCode: null });
    expect(run.events).toEqual([]);
  });
  it('a step whose program cannot start stops the recipe as a failed step, and the console goes on', async () => {
    const run = harness({
      onSpawn: () => {
        throw Object.assign(new Error('spawn /srv/bin/npm ENOENT'), { code: 'ENOENT' });
      },
    });
    const result = await runOffer(
      offer([iaFix(['validate'], 'none').fix!, iaFix(['validate'], 'none').fix!]),
      state(),
      run.io,
    );
    expect(result).toEqual({ completed: 0, exitCode: null });
    expect(run.spawned).toHaveLength(1);
    expect(run.printed).toContain('Stopped at step 1: could not start: spawn /srv/bin/npm ENOENT.');
    expect(run.events.slice(-3)).toEqual(['waitKey', 'enter', 'invalidate']);
  });
});

describe('resolveRepo', () => {
  /** A workspace at `member` pinning the CLI, with a copy installed in `root`'s `node_modules`; its real path. */
  const pinnedAt = (root: string, member = root): string => {
    mkdirSync(join(member, '.ia/src'), { recursive: true });
    writeFileSync(join(member, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.6.0' } }));
    const copy = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(copy, 'dist'), { recursive: true });
    writeFileSync(
      join(copy, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.6.0', bin: { ia: './dist/main.js' } }),
    );
    writeFileSync(join(copy, 'dist/main.js'), '');
    return realpathSync(copy);
  };
  it('an explicitly trusted installed copy is the one steps run on', () => {
    const root = scratch('console-resolve-installed');
    const copy = pinnedAt(root);
    expect(resolveRepo(root, { IA_ALLOW_HANDOFF: '1' }, RUNNING)?.packageRoot).toBe(copy);
    expect(resolveRepo(root, {}, RUNNING)).toBeNull();
  });
  it('a committed copy, or any other copy under IA_NO_HANDOFF=1, is not: steps run on the running copy', () => {
    const committedRoot = scratch('console-resolve-committed');
    pinnedAt(committedRoot);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: committedRoot, encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '-f', 'node_modules/@inventarch/cli/package.json').status).toBe(0);
    expect(resolveRepo(committedRoot, { IA_ALLOW_HANDOFF: '1' }, RUNNING)).toBeNull();
    const off = scratch('console-resolve-no-handoff');
    pinnedAt(off);
    expect(resolveRepo(off, { IA_ALLOW_HANDOFF: '1', IA_NO_HANDOFF: '1' }, RUNNING)).toBeNull();
  });
  it('a copy hoisted to the workspaces root is found, as hand-off finds it', () => {
    const repo = scratch('console-resolve-hoisted');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    const member = join(repo, 'packages/app');
    const copy = pinnedAt(repo, member);
    expect(resolveRepo(member, { IA_ALLOW_HANDOFF: '1' }, RUNNING)?.packageRoot).toBe(copy);
  });
});
/** The characters cmd.exe acts on (&, |, <, >, ^, parentheses) that its own quote state leaves outside quotes. */
function liveCharacters(line: string): string[] {
  const live: string[] = [];
  let quoted = false;
  for (const character of line) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && /[&|<>^()]/.test(character)) live.push(character);
  }
  return live;
}
/** The Windows argv split (CommandLineToArgvW and the C runtime): what a program receives from the line cmd.exe hands it. */
function commandLineToArgv(line: string): string[] {
  const args: string[] = [];
  let at = 0;
  while (at < line.length) {
    while (line[at] === ' ' || line[at] === '\t') at += 1;
    if (at >= line.length) break;
    let arg = '',
      quoted = false;
    while (at < line.length) {
      const character = line[at]!;
      if (character === '\\') {
        let slashes = 0;
        while (line[at] === '\\') {
          slashes += 1;
          at += 1;
        }
        if (line[at] === '"') {
          arg += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            arg += '"';
            at += 1;
          }
        } else arg += '\\'.repeat(slashes);
        continue;
      }
      if (character === '"') {
        if (quoted && line[at + 1] === '"') {
          arg += '"';
          at += 2;
          continue;
        }
        quoted = !quoted;
        at += 1;
        continue;
      }
      if (!quoted && (character === ' ' || character === '\t')) break;
      arg += character;
      at += 1;
    }
    args.push(arg);
  }
  return args;
}
const kitsInfo: ConsoleCheck = {
  id: 'kits',
  section: 'Environment',
  title: 'Kits',
  status: 'info',
  detail: 'no kits installed',
  remedy: null,
  fix: null,
  from: 'in-process',
  reported: true,
};

const stripSgr = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

/** A recording terminal whose size can be changed dynamically to exercise resize re-clamping. */
class FakeTerminal implements TerminalIO {
  out = '';
  /** What a synchronous write (the `exit` path) put out. */
  synced = '';
  raw: boolean[] = [];
  listeners: (() => void)[] = [];
  errors: ((error: Error) => void)[] = [];
  private cols: number;
  private rowCount: number;
  private rawScreenRows: string[] = [];
  frameCount = 0;
  constructor(cols = 100, rowCount = 30) {
    this.cols = cols;
    this.rowCount = rowCount;
  }
  write(data: string): void {
    this.out += data;
    if (data.startsWith('\x1b[?2026h') && data.endsWith('\x1b[?2026l')) {
      this.frameCount += 1;
      let body = data.slice('\x1b[?2026h'.length, -'\x1b[?2026l'.length);
      if (body.startsWith('\x1b[2J')) {
        this.rawScreenRows = Array.from({ length: this.rowCount }, () => '');
        body = body.slice('\x1b[2J'.length);
      }
      const pattern = /\x1b\[(\d+);1H\x1b\[2K/g;
      const matches = [...body.matchAll(pattern)];
      for (let i = 0; i < matches.length; i += 1) {
        const rowIndex = Number(matches[i]![1]) - 1;
        const start = matches[i]!.index! + matches[i]![0].length;
        const end = i + 1 < matches.length ? matches[i + 1]!.index! : body.length;
        while (this.rawScreenRows.length <= rowIndex) this.rawScreenRows.push('');
        this.rawScreenRows[rowIndex] = body.slice(start, end);
      }
    }
  }
  writeSync(data: string): void {
    this.synced += data;
  }
  /** Latest rendered frame as plain text (SGR stripped). */
  plainRows(): string[] {
    return this.rawScreenRows.map(stripSgr);
  }
  /** Latest rendered frame with ANSI SGR sequences preserved. */
  ansiRows(): string[] {
    return [...this.rawScreenRows];
  }
  resize(cols: number, rowCount: number): void {
    this.cols = cols;
    this.rowCount = rowCount;
    for (const listener of [...this.listeners]) listener();
  }
  onError(listener: (error: Error) => void): () => void {
    this.errors.push(listener);
    return () => {
      this.errors = this.errors.filter((entry) => entry !== listener);
    };
  }
  columns(): number {
    return this.cols;
  }
  rows(): number {
    return this.rowCount;
  }
  setRawMode(on: boolean): void {
    this.raw.push(on);
  }
  onResize(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }
}
const check = (id: string, status: CheckStatus, extra: Partial<Check> = {}): Check => ({
  id,
  section: 'Environment',
  title: id,
  status,
  detail: `${id} detail`,
  remedy: null,
  fix: null,
  ...extra,
});
const view = (checks: readonly Check[]): DoctorView => ({
  checks,
  counts: { ok: 0, warn: 0, fail: 0, unknown: 0, info: 0 },
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
async function until(condition: () => boolean, what: string, attempts = 400): Promise<void> {
  for (let tries = 0; tries < attempts; tries += 1) {
    if (condition()) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${what}`);
}
interface Hooks extends ProcessHooks {
  listeners: Map<string, (error?: unknown) => void>;
  exits: number[];
  /** What the terminal had received synchronously when each exit was called. */
  syncedAtExit: string[];
}
const fakeHooks = (terminal: FakeTerminal): Hooks => {
  const listeners = new Map<string, (error?: unknown) => void>();
  const exits: number[] = [];
  const syncedAtExit: string[] = [];
  return {
    listeners,
    exits,
    syncedAtExit,
    on: (event, listener) => listeners.set(event, listener),
    off: (event) => listeners.delete(event),
    exit: (code) => {
      exits.push(code);
      syncedAtExit.push(terminal.synced);
    },
  };
};
function launch(
  extra: {
    collect?: (request: DoctorRequest) => DoctorView;
    collectAsync?: (request: DoctorRequest) => Promise<DoctorView>;
    committed?: (packageRoot: string) => boolean;
    committedAsync?: (packageRoot: string) => Promise<boolean>;
    extensions?: readonly Extension[];
    env?: Env;
    columns?: number;
    rows?: number;
    spawn?: RunIO['spawn'];
    spawnDoctor?: SpawnDoctor;
    prepare?: (root: string) => void;
    cacheHome?: string | null;
  } = {},
) {
  const root = scratch('console-app');
  mkdirSync(join(root, '.ia/src'), { recursive: true });
  extra.prepare?.(root);
  const terminal = new FakeTerminal(extra.columns ?? 100, extra.rows ?? 30);
  const stdin = new PassThrough();
  const timers: (() => void)[] = [];
  const hooks = fakeHooks(terminal);
  const spawned: string[][] = [];
  const useDefaultCollect = extra.collect === undefined && extra.collectAsync === undefined;
  const exit = runConsole({
    io: terminal,
    input: stdin,
    env: {
      IA_HOME: join(root, 'home'),
      NO_COLOR: '1',
      IA_ALLOW_HANDOFF: extra.spawnDoctor || extra.committedAsync ? '1' : undefined,
      ...extra.env,
    },
    cwd: root,
    packageRoot: RUNNING,
    version: '3.5.1',
    ...(useDefaultCollect
      ? { collect: () => view([check('node', 'ok'), check('kits', 'info'), check('root', 'ok')]) }
      : extra.collect !== undefined
        ? { collect: extra.collect }
        : {}),
    ...(extra.collectAsync === undefined ? {} : { collectAsync: extra.collectAsync }),
    ...(extra.committed === undefined ? {} : { committed: extra.committed }),
    ...(extra.committedAsync === undefined ? {} : { committedAsync: extra.committedAsync }),
    ...(extra.extensions === undefined ? {} : { extensions: extra.extensions }),
    ...(extra.cacheHome === undefined ? {} : { cacheHome: extra.cacheHome }),
    spawn:
      extra.spawn ??
      (async (_file, args) => {
        spawned.push([...args]);
        return 0;
      }),
    setTimer: ((callback: () => void) => {
      timers.push(callback);
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimer: (() => {}) as typeof clearTimeout,
    hooks,
    ...(extra.spawnDoctor === undefined ? {} : { spawnDoctor: extra.spawnDoctor }),
  });
  // Restored by an ordinary write, or synchronously on the paths that exit right after.
  const restored = (): boolean =>
    (terminal.out + terminal.synced).includes('\x1b[?25h\x1b[?1049l') && terminal.raw.at(-1) === false;
  return {
    root,
    terminal,
    stdin,
    timers,
    hooks,
    spawned,
    exit,
    restored,
    entered: () => terminal.out.includes('\x1b[?1049h'),
  };
}

describe('runConsole', () => {
  it('q restores the terminal and exits 0', async () => {
    const run = launch();
    await until(run.entered, 'the console');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
    expect(run.hooks.listeners.size).toBe(0);
  });
  it('q during a reload aborts the reload’s doctor run, so the process does not wait it out', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const run = launch({
      // The workspace's own copy, so each load runs its doctor.
      prepare: (root) => {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.6.0' } }));
        const copy = join(root, 'node_modules/@inventarch/cli');
        mkdirSync(join(copy, 'dist'), { recursive: true });
        writeFileSync(
          join(copy, 'package.json'),
          JSON.stringify({ name: '@inventarch/cli', version: '3.6.0', bin: { ia: './dist/main.js' } }),
        );
        writeFileSync(join(copy, 'dist/main.js'), '');
      },
      spawnDoctor: (_entry, _root, signal) => {
        signals.push(signal);
        const answer = { status: 0, stdout: JSON.stringify({ version: 1, checks: [], counts: {} }) };
        // The first load answers at once; the reload's doctor ends only when it is aborted.
        if (signals.length === 1) return Promise.resolve(answer);
        return new Promise((settle) => signal?.addEventListener('abort', () => settle({ status: null, stdout: '' })));
      },
    });
    await until(
      () => signals.length === 1 && run.terminal.plainRows().some((line) => line.includes('· Diagnostics')),
      'the initial load',
    );
    run.stdin.write('r');
    await until(() => signals.length === 2, 'the reload');
    expect(signals[1]?.aborted).toBe(false);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(signals[1]?.aborted).toBe(true);
    expect(run.restored()).toBe(true);
  });
  /** A workspace pinning the CLI with its own copy installed, so each load asks whether that copy is committed. */
  const withCopy = (root: string): void => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.6.0' } }));
    const copy = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(copy, 'dist'), { recursive: true });
    writeFileSync(
      join(copy, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.6.0', bin: { ia: './dist/main.js' } }),
    );
    writeFileSync(join(copy, 'dist/main.js'), '');
  };
  it.skipIf(process.platform === 'win32')(
    'asks git whether the workspace copy is committed once for the console’s life, not at each load or doctor row',
    async () => {
      // A git that logs each call's arguments and tracks nothing, first on the PATH of the process the console asks from.
      const bin = scratch('console-git-shim');
      const log = join(bin, 'calls.log');
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`);
      chmodSync(join(bin, 'git'), 0o755);
      const path = process.env['PATH'];
      process.env['PATH'] = `${bin}${delimiter}${path ?? ''}`;
      try {
        let loads = 0;
        // The copy's rows hold one fix, so a step runs on the copy (`repoOf`).
        const report = {
          status: 0,
          stdout: JSON.stringify({
            version: 1,
            checks: [check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'ia validate' })],
            counts: {},
          }),
        };
        const run = launch({
          // Tracked too, so the all-workspaces table (`loadAll`) reads the same copy.
          prepare: (root) => {
            withCopy(root);
            mkdirSync(join(root, 'home'), { recursive: true });
            trackWorkspaces(join(root, 'home'), [root]);
          },
          // The real collector: its `cli-version` row asks about the same copy, so it must use the same memo.
          collect: collectDoctor,
          spawnDoctor: () => {
            loads += 1;
            return Promise.resolve(report);
          },
        });
        await until(() => loads === 1, 'the initial load');
        for (const wanted of [2, 3]) {
          run.stdin.write('r');
          await until(() => loads === wanted, `load ${wanted}`);
        }
        await until(() => run.terminal.out.includes('Fix record errors'), 'the offer');
        run.stdin.write('\r');
        await until(() => run.terminal.out.includes('Press any key to return to the console.'), 'the step to finish');
        expect(run.spawned).toHaveLength(1);
        run.stdin.write('x');
        await until(() => loads >= 4, 'the reload after the step');
        const before = loads;
        run.stdin.write('\t');
        await until(() => loads > before, 'the table row');
        await until(() => run.terminal.out.includes('Attention 1'), 'the table row to land');
        run.stdin.write('q');
        expect(await run.exit).toBe(0);
        // Only the question about the copy; the lockfile question (`ls-files -- <lockfiles>`) is another one.
        const asked = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line.endsWith('/node_modules/@inventarch/cli ls-files -- .'));
        expect(asked).toHaveLength(1);
      } finally {
        if (path === undefined) delete process.env['PATH'];
        else process.env['PATH'] = path;
      }
    },
  );
  it('a quit during the first load enters immediately, aborts the load, restores the terminal, and exits 0', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const run = launch({
      prepare: withCopy,
      // The first load's doctor ends only when it is aborted.
      spawnDoctor: (_entry, _root, signal) => {
        signals.push(signal);
        return new Promise((settle) => signal?.addEventListener('abort', () => settle({ status: null, stdout: '' })));
      },
    });
    // Stage A: immediate alternate-screen entry renders loading state before the first load settles.
    await until(run.entered, 'the immediate screen');
    expect(run.terminal.out).toContain('refreshing…');
    await until(() => signals.length === 1, 'the first load');
    expect(signals[0]?.aborted).toBe(false);
    // Quitting directly via `q` while the initial load is blocked aborts it and restores the terminal.
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(signals[0]?.aborted).toBe(true);
    expect(run.restored()).toBe(true);
    expect(run.hooks.listeners.size).toBe(0);
  });
  it('a throw inside the loop restores the terminal and exits 1', async () => {
    let loads = 0;
    const run = launch({
      collect: () => {
        loads += 1;
        if (loads > 1) throw new Error('doctor broke');
        return view([check('node', 'ok')]);
      },
    });
    await until(() => loads === 1, 'the first load');
    run.stdin.write('r');
    expect(await run.exit).toBe(1);
    expect(run.restored()).toBe(true);
    expect(run.terminal.out).toContain('doctor broke');
  });
  it('an uncaught exception or a signal restores the terminal', async () => {
    const crashed = launch();
    await until(crashed.entered, 'the console');
    crashed.hooks.listeners.get('uncaughtException')!(new Error('boom'));
    expect(await crashed.exit).toBe(1);
    expect(crashed.hooks.exits).toEqual([1]);
    expect(crashed.restored()).toBe(true);
    const signalled = launch();
    await until(signalled.entered, 'the console');
    signalled.hooks.listeners.get('SIGTERM')!();
    expect(await signalled.exit).toBe(143);
    expect(signalled.hooks.exits).toEqual([143]);
    expect(signalled.restored()).toBe(true);
  });
  it('exit and every console signal are handled while the console runs, and removed when it ends', async () => {
    const run = launch();
    await until(run.entered, 'the console');
    expect([...run.hooks.listeners.keys()].sort()).toEqual(
      ['exit', 'uncaughtException', 'unhandledRejection', ...consoleSignals(process.platform)].sort(),
    );
    expect(consoleSignals('win32')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);
    expect(consoleSignals('linux')).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(run.hooks.listeners.size).toBe(0);
  });
  it('SIGHUP restores the terminal and exits 129; a process exit restores it synchronously', async () => {
    const hung = launch();
    await until(hung.entered, 'the console');
    hung.hooks.listeners.get('SIGHUP')!();
    expect(await hung.exit).toBe(129);
    expect(hung.hooks.exits).toEqual([129]);
    expect(hung.restored()).toBe(true);
    // Written synchronously, before the exit: an ordinary write could still be queued when the process ends.
    expect(hung.hooks.syncedAtExit[0]).toContain('\x1b[?25h\x1b[?1049l');
    expect(hung.hooks.syncedAtExit[0]).toContain('\x1b[?2004l');
    const broken = launch();
    await until(broken.entered, 'the console');
    broken.hooks.listeners.get('uncaughtException')!(new Error('boom'));
    expect(await broken.exit).toBe(1);
    expect(broken.hooks.syncedAtExit[0]).toContain('\x1b[?1049l');
    const exiting = launch();
    await until(exiting.entered, 'the console');
    exiting.hooks.listeners.get('exit')!(0);
    expect(exiting.terminal.synced).toContain('\x1b[?2004l');
    expect(exiting.terminal.synced).toContain('\x1b[?25h\x1b[?1049l');
    expect(exiting.terminal.raw.at(-1)).toBe(false);
    expect(await exiting.exit).toBe(0);
    expect(exiting.hooks.listeners.size).toBe(0);
  });
  it('a failing stdout ends the console through its teardown', async () => {
    const run = launch();
    await until(run.entered, 'the console');
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    for (const listener of run.terminal.errors) listener(error);
    expect(await run.exit).toBe(1);
    // The failed stream is not trusted with the restoration: it goes out synchronously, through what survives.
    expect(run.terminal.synced).toContain('\x1b[?25h\x1b[?1049l');
    expect(run.terminal.raw.at(-1)).toBe(false);
    expect(run.stdin.listenerCount('data')).toBe(0);
    expect(run.stdin.destroyed).toBe(false);
    expect(run.hooks.listeners.size).toBe(0);
    expect(run.terminal.errors).toHaveLength(0);
  });
  it('Ctrl-C at a confirmation declines it and returns to the console; while a child runs it is the child’s', async () => {
    let release: (code: number) => void = () => {};
    let children = 0;
    const run = launch({
      collect: () =>
        view([
          check('root', 'ok'),
          check('install-lock', 'warn', { fix: iaFix(['recover'], 'repo', '/srv/ws').fix, remedy: 'ia recover' }),
          check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'ia validate' }),
        ]),
      spawn: () => {
        children += 1;
        return new Promise((settle) => {
          release = settle;
        });
      },
    });
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    // The second offer confirms before it runs.
    run.stdin.write('j');
    await until(() => run.terminal.out.includes('› ▲ Resume interrupted install'), 'the selection');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('[y/N]'), 'the confirmation');
    run.hooks.listeners.get('SIGINT')!();
    await until(() => run.terminal.out.includes('Press any key'), 'the declined run');
    expect(children).toBe(0);
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('x');
    await until(() => run.terminal.raw.at(-1) === true && run.terminal.out.endsWith('quit\x1b[?2026l'), 'the console');
    // An immediate step: SIGINT while its child runs does not end the console.
    run.stdin.write('k');
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the selection back');
    run.stdin.write('\r');
    await until(() => children === 1, 'the child');
    run.hooks.listeners.get('SIGINT')!();
    run.hooks.listeners.get('SIGTERM')!();
    expect(run.hooks.exits).toEqual([]);
    release(0);
    await until(() => run.terminal.out.includes('Press any key'), 'the step to finish');
    run.stdin.write('x');
    await until(() => run.terminal.raw.at(-1) === true, 'the console again');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('the parent lets go of stdin before a child starts', async () => {
    const seen: { listeners: number; paused: boolean; raw: boolean | undefined }[] = [];
    const run = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
      spawn: async () => {
        seen.push({ listeners: stdin().listenerCount('data'), paused: stdin().isPaused(), raw: terminal().raw.at(-1) });
        return 0;
      },
    });
    const stdin = () => run.stdin;
    const terminal = () => run.terminal;
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('Press any key'), 'the step');
    expect(seen).toEqual([{ listeners: 0, paused: true, raw: false }]);
    const mark = run.terminal.out.length;
    run.stdin.write('x');
    await until(() => run.terminal.out.slice(mark).includes('\x1b[?1049h'), 'the console');
    expect(run.stdin.listenerCount('data')).toBe(1);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('a resize while the normal screen shows draws nothing; the return repaints', async () => {
    let release: (code: number) => void = () => {};
    const run = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
      spawn: () =>
        new Promise((settle) => {
          release = settle;
        }),
    });
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('$ ia validate'), 'the child');
    const mark = run.terminal.out.length;
    for (const listener of run.terminal.listeners) listener();
    await settle();
    expect(run.terminal.out.slice(mark)).not.toContain('\x1b[?2026h');
    release(0);
    await until(() => run.terminal.out.includes('Press any key'), 'the step to finish');
    run.stdin.write('x');
    await until(() => run.terminal.out.slice(mark).includes('\x1b[2J'), 'the repaint');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('keys decoded in one read never start two runs, and a quit in the same read ends it', async () => {
    const twice = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
    });
    await until(() => twice.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    twice.stdin.write('\r\r');
    await until(() => twice.terminal.out.includes('Press any key'), 'the step');
    await settle();
    expect(twice.spawned).toHaveLength(1);
    twice.stdin.write('x');
    await until(() => twice.terminal.raw.at(-1) === true, 'the console');
    await settle();
    expect(twice.spawned).toHaveLength(1);
    twice.stdin.write('q');
    expect(await twice.exit).toBe(0);
    const quit = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
    });
    await until(() => quit.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    quit.stdin.write('q\r');
    expect(await quit.exit).toBe(0);
    await settle();
    expect(quit.spawned).toEqual([]);
    expect(quit.restored()).toBe(true);
  });
  it('a bracketed paste of q and enter is ignored outside text entry', async () => {
    const run = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
    });
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    expect(run.terminal.out).toContain('\x1b[?2004h');
    run.stdin.write('\x1b[200~q\r\x1b[201~');
    await settle();
    await settle();
    expect(run.spawned).toEqual([]);
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(run.terminal.out).toContain('\x1b[?2004l');
  });
  it('an escape key split across chunks does not quit, and a lone Escape does after the timer', async () => {
    const run = launch();
    await until(run.entered, 'the console');
    await until(() => run.terminal.out.includes('› ○ Add a kit'), 'the first frame');
    run.stdin.write('\x1b');
    await until(() => run.timers.length === 1, 'the escape timer');
    run.stdin.write('[B');
    await until(() => run.terminal.out.includes('› ○ Track this workspace'), 'the selection to move');
    run.stdin.write('\x1b');
    await until(() => run.timers.length === 2, 'the second escape timer');
    run.timers[1]!();
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
  });
  it('add a kit: the prompt runs in text mode, j and q are typed, an invalid value is refused on the line, Esc cancels with nothing spawned', async () => {
    let loads = 0;
    const run = launch({
      collect: () => {
        loads += 1;
        return view([check('node', 'ok'), check('kits', 'info'), check('root', 'ok')]);
      },
    });
    await until(() => run.terminal.out.includes('› ○ Add a kit'), 'the first frame');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('Kit id: ▌'), 'the prompt');
    run.stdin.write('jq');
    await until(() => run.terminal.out.includes('Kit id: jq▌'), 'the typed text');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('Enter a kit id as scope/name'), 'the refusal');
    run.stdin.write('\x7f\x7f-x\r');
    await until(() => run.terminal.out.includes('A kit id cannot start with a dash.'), 'the dash refusal');
    run.stdin.write('\x1b');
    await until(() => run.timers.length > 0, 'the escape timer');
    run.timers.at(-1)!();
    // The cancelled run ends with a reload; keys typed before it ends are not navigation.
    await until(() => loads === 2, 'the reload after the cancelled run');
    await settle();
    expect(run.spawned).toEqual([]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('after a step the console re-enters raw mode and repaints fully, whatever the child did to the terminal', async () => {
    const run = launch({
      collect: () =>
        view([
          check('root', 'ok'),
          check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'ia validate' }),
        ]),
    });
    await until(() => run.terminal.out.includes('› ✖ Fix record errors'), 'the first frame');
    run.stdin.write('\r');
    await until(() => run.terminal.out.includes('Press any key to return to the console.'), 'the step to finish');
    // The step ran in the normal screen: raw mode off and the alternate screen left before it.
    const before = run.terminal.out.lastIndexOf('$ ia validate');
    expect(run.terminal.out.lastIndexOf('\x1b[?1049l', before)).toBeGreaterThan(-1);
    expect(run.terminal.raw.at(-1)).toBe(true);
    const mark = run.terminal.out.length;
    run.stdin.write('x');
    await until(() => run.terminal.out.slice(mark).includes('Fix record errors'), 'the repaint');
    const after = run.terminal.out.slice(mark);
    expect(after.startsWith('\x1b[?1049h\x1b[?25l')).toBe(true);
    expect(after).toContain('\x1b[2J');
    expect(run.terminal.raw.at(-1)).toBe(true);
    expect(run.spawned).toEqual([[runningEntry(RUNNING), 'validate']]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
});

const unprivileged = process.platform === 'win32' || process.getuid?.() === 0;
/** The end of a long value, which the folder line always shows. */
const tail = (text: string): string => text.slice(-12);
/** The console started outside any workspace, with `tracked` workspaces in its IA home's tracked list. */
async function launchAll(
  tracked = 0,
  extra: {
    copies?: boolean;
    spawnDoctor?: SpawnDoctor;
    inside?: boolean;
    collect?: () => DoctorView;
    runner?: Runner;
    before?: (roots: string[]) => void;
  } = {},
) {
  const base = scratch('console-all');
  const cwd = join(base, 'outside'),
    home = join(base, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const roots = Array.from({ length: tracked }, (_, index) => join(base, `ws${index}`));
  for (const root of roots) {
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    // Its own installed copy, so its rows come from that copy's doctor (the injected `spawnDoctor`).
    if (extra.copies !== true) continue;
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.5.0' } }));
    const installed = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(installed, 'dist'), { recursive: true });
    writeFileSync(
      join(installed, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.5.0', bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(installed, 'dist/bin.js'), '');
  }
  if (roots.length > 0) await trackWorkspaces(home, roots);
  extra.before?.(roots);
  // `inside`: the console starts in the first tracked workspace, whose own view is then the home one.
  const start = extra.inside === true && roots[0] !== undefined ? roots[0] : cwd;
  const terminal = new FakeTerminal();
  const stdin = new PassThrough();
  const timers: (() => void)[] = [];
  const hooks = fakeHooks(terminal);
  const exit = runConsole({
    io: terminal,
    input: stdin,
    env: { IA_HOME: home, NO_COLOR: '1', IA_ALLOW_HANDOFF: extra.spawnDoctor ? '1' : undefined },
    cwd: start,
    packageRoot: RUNNING,
    version: '3.5.1',
    collect: extra.collect ?? (() => view([check('node', 'ok'), check('records', 'ok'), check('root', 'ok')])),
    spawn: async () => 0,
    setTimer: ((callback: () => void) => {
      timers.push(callback);
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimer: (() => {}) as typeof clearTimeout,
    hooks,
    ...(extra.spawnDoctor === undefined ? {} : { spawnDoctor: extra.spawnDoctor }),
    ...(extra.runner === undefined ? {} : { runner: extra.runner }),
  });
  const shows = (text: string) => () => terminal.out.includes(text);
  return { base, cwd, home, roots, terminal, stdin, timers, hooks, exit, shows };
}

// The flow creates and reads a real Git repository. Each screen transition still has its own bounded wait.
describe('opening a failed repository after a batch', { timeout: 15_000 }, () => {
  /** A batch whose repository is refused once its worktree exists, stopped at "Press any key", the reload held. */
  async function failedBatch() {
    let release: (run: { status: number; stdout: string }) => void = () => {};
    const reading = new Promise<{ status: number; stdout: string }>((settle) => {
      release = settle;
    });
    // git and the worktree are faked; the copy in it is what makes opening it run a doctor.
    const runner: Runner = async (_file, args) => {
      const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
      if (args.includes('add')) {
        const tree = args[args.indexOf('-b') + 2]!;
        const installed = join(tree, 'node_modules/@inventarch/cli');
        mkdirSync(join(tree, '.ia/src'), { recursive: true });
        mkdirSync(join(installed, 'dist'), { recursive: true });
        writeFileSync(join(tree, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.5.0' } }));
        writeFileSync(
          join(installed, 'package.json'),
          JSON.stringify({ name: '@inventarch/cli', version: '3.5.0', bin: { ia: './dist/bin.js' } }),
        );
        writeFileSync(join(installed, 'dist/bin.js'), '');
        return ok();
      }
      if (args.some((arg) => arg.startsWith('refs/heads/'))) return { status: 1, stdout: '', stderr: '' };
      if (args.includes('symbolic-ref')) return ok('refs/remotes/origin/main\n');
      return ok('abc123\n');
    };
    const fix = iaFix(['restore', '--apply'], 'repo').fix!;
    const run = await launchAll(1, {
      runner,
      collect: () => view([check('records', 'fail', { fix }), check('root', 'ok')]),
      spawnDoctor: () => reading,
      before: (roots) => {
        spawnSync('git', ['init', '--quiet'], { cwd: roots[0]! });
      },
    });
    // A loading row already displays its name. Wait for its actionable doctor result before sending keys.
    await until(run.shows('Attention 1'), 'the failed row to finish loading');
    run.stdin.write(' ');
    await until(run.shows('[x]'), 'the failed row to be selected');
    run.stdin.write('b');
    await until(run.shows('BATCH'), 'the batch list');
    run.stdin.write('\r');
    await until(run.shows('WOULD'), 'the preview');
    run.stdin.write('\r');
    await until(run.shows('Run this batch?'), 'the confirmation');
    run.stdin.write('y\n');
    await until(run.shows('Open a failed repo'), 'the next list');
    run.stdin.write('1\n');
    await until(run.shows('Press any key'), 'the wait');
    const mark = run.terminal.out.length;
    run.stdin.write('x');
    await until(() => run.terminal.out.slice(mark).includes('Reading'), 'the note that it is being read');
    return { run, mark, release };
  }
  it.skipIf(process.platform === 'win32')(
    'no key reaches another workspace’s offers while it reads; its own view follows',
    async () => {
      const { run, mark, release } = await failedBatch();
      // Help, then enter: on the console's own state these would draw its view and run its first offer.
      run.stdin.write('?');
      run.stdin.write('\r');
      await settle();
      expect(run.terminal.out.slice(mark)).not.toContain('KEYBOARD SHORTCUTS');
      release({ status: 0, stdout: JSON.stringify({ version: 1, checks: [], counts: {} }) });
      await until(() => run.terminal.out.slice(mark).includes('esc back'), 'the opened workspace');
      run.stdin.write('\x03');
      expect(await run.exit).toBe(0);
    },
  );
  it.skipIf(process.platform === 'win32')('q still quits while it reads', async () => {
    const { run } = await failedBatch();
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
});

describe('the all-workspaces view', () => {
  it('outside a workspace lands on all workspaces', async () => {
    const run = await launchAll();
    await until(run.shows('Tracked 0'), 'the all-workspaces view');
    expect(run.terminal.out).toContain('› Find workspaces in a folder…');
    expect(run.terminal.out).toContain('No workspaces are tracked yet.');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('enter on a row opens its repo view and esc returns', async () => {
    const run = await launchAll(1);
    await until(run.shows('Healthy 1'), 'the row to load');
    run.stdin.write('\r');
    await until(run.shows('esc back'), 'the repo view');
    expect(run.terminal.out).toContain('Diagnostics');
    const mark = run.terminal.out.length;
    run.stdin.write('\x1b');
    await until(() => run.timers.length > 0, 'the escape timer');
    run.timers.at(-1)!();
    await until(() => run.terminal.out.slice(mark).includes('space select'), 'the table again');
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  // A real chmod: discovery walks up from a root it cannot read, so such a row must never open as another place.
  it.skipIf(unprivileged)('an unreadable row reads unreadable and does not open', async () => {
    const denied: string[] = [];
    try {
      const run = await launchAll(1, {
        before: (roots) => {
          chmodSync(roots[0]!, 0o000);
          denied.push(roots[0]!);
        },
      });
      await until(run.shows('Unreadable 1'), 'the row to be set aside');
      expect(run.terminal.out).toContain('Healthy 0');
      run.stdin.write('\r');
      await until(run.shows('ws0 is unreadable.'), 'the refusal to open it');
      expect(run.terminal.out).not.toContain('esc back');
      run.stdin.write('q');
      expect(await run.exit).toBe(0);
    } finally {
      for (const path of denied) chmodSync(path, 0o755);
    }
  });
  it.skipIf(unprivileged)(
    'an opened workspace whose root turns unreadable goes back to the table on refresh',
    async () => {
      const denied: string[] = [];
      try {
        const run = await launchAll(1);
        await until(run.shows('Healthy 1'), 'the row to load');
        run.stdin.write('\r');
        await until(run.shows('esc back'), 'the repo view');
        chmodSync(run.roots[0]!, 0o000);
        denied.push(run.roots[0]!);
        const mark = run.terminal.out.length;
        run.stdin.write('r');
        await until(() => run.terminal.out.slice(mark).includes('ws0 is unreadable.'), 'the table');
        expect(run.terminal.out.slice(mark)).toContain('space select');
        expect(run.terminal.out.slice(mark)).toContain('Unreadable 1');
        run.stdin.write('q');
        expect(await run.exit).toBe(0);
      } finally {
        for (const path of denied) chmodSync(path, 0o755);
      }
    },
  );
  it('f opens the folder line in text mode: b, q and j are typed, not commands', async () => {
    const run = await launchAll(1);
    await until(run.shows('Healthy 1'), 'the row to load');
    run.stdin.write('f');
    await until(run.shows(`${tail(run.base)}▌`), 'the folder line');
    run.stdin.write('bqj');
    await until(run.shows(`${tail(run.base)}bqj▌`), 'the typed text');
    expect(run.hooks.exits).toEqual([]);
    // Nothing was selected, and the cursor did not move to the batch list.
    expect(run.terminal.out).not.toContain('[x]');
    run.stdin.write('\x03');
    await until(run.shows('space select'), 'the key bar');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('an arrow key split across chunks inside the folder line is not Escape', async () => {
    const run = await launchAll();
    await until(run.shows('Tracked 0'), 'the view');
    run.stdin.write('f');
    await until(run.shows('Folder: '), 'the folder line');
    run.stdin.write('\x1b');
    await until(() => run.timers.length > 0, 'the escape timer');
    run.stdin.write('[A');
    await settle();
    run.stdin.write('x');
    await until(run.shows(`${tail(run.base)}x▌`), 'the line still open');
    run.stdin.write('\x03');
    await until(run.shows('space select'), 'the key bar');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('a lone Esc cancels the folder line after the timer', async () => {
    const run = await launchAll();
    await until(run.shows('Tracked 0'), 'the view');
    run.stdin.write('f');
    await until(run.shows('Folder: '), 'the folder line');
    run.stdin.write('x');
    await until(run.shows(`${tail(run.base)}x▌`), 'the typed text');
    const mark = run.terminal.out.length;
    run.stdin.write('\x1b');
    await until(() => run.timers.length > 0, 'the escape timer');
    run.timers.at(-1)!();
    await until(() => run.terminal.out.slice(mark).includes('space select'), 'the key bar');
    expect(readTracked(run.home)).toEqual([]);
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('paste and backspace edit the line; enter submits', async () => {
    const run = await launchAll(1);
    mkdirSync(join(run.base, 'fresh', '.ia/src'), { recursive: true });
    await until(run.shows('Healthy 1'), 'the row to load');
    run.stdin.write('f');
    await until(run.shows('Folder: '), 'the folder line');
    run.stdin.write('\x1b[200~zz\x1b[201~');
    await until(run.shows(`${tail(run.base)}zz▌`), 'the pasted text');
    run.stdin.write('\x7f\x7f');
    await until(
      () => run.terminal.out.lastIndexOf(`${tail(run.base)}▌`) > run.terminal.out.lastIndexOf('zz▌'),
      'the backspaces',
    );
    run.stdin.write('\r');
    await until(run.shows('FOUND IN'), 'the found list');
    expect(run.terminal.out).toContain('[=]');
    expect(run.terminal.out).toContain('[x]');
    run.stdin.write('\r');
    await until(run.shows('Tracked 1 workspace.'), 'the tracking');
    expect(
      readTracked(run.home)
        .map((row) => row.root)
        .sort(),
    ).toEqual([join(run.base, 'fresh'), run.roots[0]!].map((root) => realpathSync(root)).sort());
    await until(run.shows('Tracked 2'), 'the reloaded list');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it("a tracking that waits on a live owner's lock drops other keys, and q ends the wait, leaving that lock as it was", async () => {
    const run = await launchAll(1);
    mkdirSync(join(run.base, 'fresh', '.ia/src'), { recursive: true });
    await until(run.shows('Healthy 1'), 'the row to load');
    // Another owner on this host, still running (this process), holds the store lock for as long as the test needs.
    const lock = join(run.home, TRACKED_LOCK_FILE);
    writeFileSync(
      lock,
      JSON.stringify({
        token: 'planted',
        start: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        host: hostname(),
        pid: process.pid,
      }),
    );
    const before = readFileSync(lock),
      tracked = readTracked(run.home);
    run.stdin.write('f');
    await until(run.shows('Folder: '), 'the folder line');
    run.stdin.write('\r');
    await until(run.shows('FOUND IN'), 'the found list');
    const mark = run.terminal.out.length;
    // Enter starts the tracking, which waits on the lock; the `f` after it would open the folder line again.
    run.stdin.write('\r');
    run.stdin.write('f');
    await new Promise((settled) => setTimeout(settled, 150));
    expect(run.terminal.out.slice(mark)).not.toContain('Folder: ');
    expect(run.hooks.exits).toEqual([]);
    const quit = Date.now();
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(Date.now() - quit).toBeLessThan(2_000);
    expect(readFileSync(lock)).toEqual(before);
    // The wait was stopped, not left running: once the lock goes, nothing takes it and the list is unchanged.
    rmSync(lock);
    await new Promise((settled) => setTimeout(settled, 200));
    expect(existsSync(lock)).toBe(false);
    expect(readTracked(run.home)).toEqual(tracked);
  });
  it('b focuses the batch list only in keys mode', async () => {
    const run = await launchAll(1);
    await until(run.shows('Healthy 1'), 'the row to load');
    expect(run.terminal.out).toContain('› [ ]');
    run.stdin.write('b');
    await until(run.shows('FIND WORKSPACES'), 'the batch list');
    expect(run.terminal.out).toContain('› Find workspaces in a folder…');
    run.stdin.write('f');
    await until(run.shows('Folder: '), 'the folder line');
    run.stdin.write('b');
    await until(run.shows(`${tail(run.base)}b▌`), 'b typed');
    run.stdin.write('\x03');
    await until(run.shows('space select'), 'the key bar');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
});

/** A copy's doctor report whose `records` row says `marker`, which the repo view shows in its Records area. */
const markedReport = (marker: string) => ({
  status: 0,
  stdout: JSON.stringify({
    version: 1,
    checks: [
      { id: 'cli-version', title: 'cli', status: 'ok', detail: 'copy', remedy: null, fix: null },
      { id: 'records', title: 'records', status: 'warn', detail: marker, remedy: null, fix: null },
    ],
    counts: {},
  }),
});
const escapeKey = async (run: Awaited<ReturnType<typeof launchAll>>): Promise<void> => {
  const timers = run.timers.length;
  run.stdin.write('\x1b');
  await until(() => run.timers.length > timers, 'the escape timer');
  run.timers.at(-1)!();
};

describe('refreshing a workspace opened from the table', () => {
  /** Doctor runs answer at once until `hold` is set; then each waits for its `settle`. */
  function held() {
    const pending: { root: string; settle: (run: ReturnType<typeof markedReport>) => void }[] = [];
    const state = { hold: false };
    const spawnDoctor: SpawnDoctor = (_entry, root) =>
      state.hold
        ? new Promise((settle) => pending.push({ root, settle }))
        : Promise.resolve(markedReport(`fresh ${root.slice(-3)}`));
    return { pending, state, spawnDoctor };
  }
  it("a refresh of an opened root that went missing runs no copy, not even the surrounding workspace's", async () => {
    const spawned: string[] = [];
    const spawnDoctor: SpawnDoctor = (_entry, root) => {
      spawned.push(root);
      return Promise.resolve(markedReport(`fresh ${root.slice(-3)}`));
    };
    const run = await launchAll(1, { copies: true, spawnDoctor });
    await until(run.shows('Attention 1'), 'the row');
    run.stdin.write('\r');
    await until(run.shows('esc back'), 'the repo view');
    // The folder around the root becomes a workspace with its own copy, which discovery would reach by walking up.
    mkdirSync(join(run.base, '.ia/src'), { recursive: true });
    writeFileSync(join(run.base, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.5.0' } }));
    const around = join(run.base, 'node_modules/@inventarch/cli');
    mkdirSync(join(around, 'dist'), { recursive: true });
    writeFileSync(
      join(around, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: '3.5.0', bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(around, 'dist/bin.js'), '');
    rmSync(join(run.roots[0]!, '.ia'), { recursive: true });
    spawned.length = 0;
    const mark = run.terminal.out.length;
    run.stdin.write('r');
    await until(() => run.terminal.out.slice(mark).includes('ws0 is missing.'), 'the table');
    await settle();
    expect(spawned).toEqual([]);
    expect(run.terminal.out.slice(mark)).toContain('Missing 1');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('a refresh that finishes after Escape or q is discarded, and the console keeps running', async () => {
    const doctor = held();
    const run = await launchAll(2, { copies: true, spawnDoctor: doctor.spawnDoctor });
    await until(run.shows('Attention 2'), 'both rows');
    for (const leave of ['escape', 'q'] as const) {
      run.stdin.write('\r');
      await until(run.shows('esc back'), 'the repo view');
      doctor.state.hold = true;
      run.stdin.write('r');
      await until(() => doctor.pending.length === 1, 'the refresh');
      const mark = run.terminal.out.length;
      if (leave === 'escape') await escapeKey(run);
      else run.stdin.write('q');
      await until(() => run.terminal.out.slice(mark).includes('space select'), 'the table');
      doctor.pending.shift()!.settle(markedReport('STALE'));
      await settle();
      await settle();
      expect(run.hooks.exits).toEqual([]);
      expect(run.terminal.out.slice(mark)).not.toContain('STALE');
      doctor.state.hold = false;
    }
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('a refresh of one repo that finishes after another is opened never shows in it', async () => {
    const doctor = held();
    const run = await launchAll(2, { copies: true, spawnDoctor: doctor.spawnDoctor });
    await until(run.shows('Attention 2'), 'both rows');
    run.stdin.write('\r');
    await until(run.shows('esc back'), 'the first repo');
    doctor.state.hold = true;
    run.stdin.write('r');
    await until(() => doctor.pending.length === 1, 'the refresh');
    await escapeKey(run);
    await until(run.shows('space select'), 'the table');
    run.stdin.write('j');
    await settle();
    const mark = run.terminal.out.length;
    run.stdin.write('\r');
    await until(() => run.terminal.out.slice(mark).includes('esc back'), 'the second repo');
    expect(run.terminal.out.slice(mark)).toContain('fresh ws1');
    doctor.pending.shift()!.settle(markedReport('STALE ws0'));
    await settle();
    await settle();
    run.stdin.write('k');
    await settle();
    expect(run.terminal.out.slice(mark)).not.toContain('STALE ws0');
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('q');
    await until(() => run.terminal.out.slice(mark).includes('space select'), 'the table again');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('a home refresh that finishes after a workspace is opened from the table never shows in it', async () => {
    const doctor = held();
    const run = await launchAll(2, { copies: true, spawnDoctor: doctor.spawnDoctor, inside: true });
    await until(run.shows('fresh ws0'), 'the home view');
    run.stdin.write('\t');
    await until(run.shows('Attention 2'), 'both rows');
    run.stdin.write('\t');
    await settle();
    doctor.state.hold = true;
    run.stdin.write('r');
    await until(() => doctor.pending.length === 1, 'the home refresh');
    run.stdin.write('\t');
    await settle();
    run.stdin.write('j');
    await settle();
    const mark = run.terminal.out.length;
    run.stdin.write('\r');
    await until(() => run.terminal.out.slice(mark).includes('esc back'), 'the second repo');
    expect(run.terminal.out.slice(mark)).toContain('fresh ws1');
    doctor.pending.shift()!.settle(markedReport('STALE home'));
    await settle();
    await settle();
    run.stdin.write('j');
    await settle();
    expect(run.terminal.out.slice(mark)).not.toContain('STALE home');
    expect(run.hooks.exits).toEqual([]);
    run.stdin.write('q');
    await until(() => run.terminal.out.slice(mark).includes('space select'), 'the table again');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });
  it('refreshes share the four doctor slots with the background loads, and quit aborts every run', async () => {
    let active = 0,
      most = 0;
    const calls: { root: string; signal: AbortSignal | undefined }[] = [];
    const spawnDoctor: SpawnDoctor = (_entry, root, signal) => {
      calls.push({ root, signal });
      active += 1;
      most = Math.max(most, active);
      const done = (): void => {
        active -= 1;
      };
      // The first row answers soon; every other run holds its slot until it is aborted.
      if (root.endsWith('ws0'))
        return new Promise((answer) =>
          setTimeout(() => {
            done();
            answer(markedReport('first'));
          }, 20),
        );
      return new Promise((answer) => {
        signal?.addEventListener('abort', () => {
          done();
          answer({ status: null, stdout: '' });
        });
      });
    };
    const run = await launchAll(5, { copies: true, spawnDoctor });
    await until(() => calls.length === 5 && run.terminal.out.includes('first'), 'four held runs and the first row');
    run.stdin.write('\r');
    await until(run.shows('esc back'), 'the first repo');
    for (let times = 0; times < 3; times += 1) {
      run.stdin.write('r');
      await settle();
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(most).toBeLessThanOrEqual(4);
    const mark = run.terminal.out.length;
    run.stdin.write('q');
    await until(() => run.terminal.out.slice(mark).includes('space select'), 'the table');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    await settle();
    // Every run still holding a slot was aborted by the quit, and no queued refresh started after it.
    expect(calls.filter((call) => !call.root.endsWith('ws0')).every((call) => call.signal?.aborted === true)).toBe(
      true,
    );
    expect(active).toBe(0);
    const after = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls.length).toBe(after);
    expect(most).toBeLessThanOrEqual(4);
  });
});

/** A doctor report whose one failing check carries a repo-writing fix, so its row offers a batchable fix. */
const batchableReport = {
  status: 0,
  stdout: JSON.stringify({
    version: 1,
    checks: [
      { id: 'cli-version', title: 'cli', status: 'ok', detail: 'copy', remedy: null, fix: null },
      {
        id: 'records',
        title: 'records',
        status: 'warn',
        detail: 'stale',
        remedy: null,
        fix: { program: 'ia', argv: ['restore', '--apply'], flow: 'preview-apply', writesTo: 'repo' },
      },
    ],
    counts: {},
  }),
};
/**
 * The console outside any workspace, with one tracked workspace in a real git repository (a bare origin, git on its PATH)
 * whose doctor offers a batchable fix, and a runner that holds its first call until `release()` and then runs every call
 * for real. `settleHook` runs, synchronously, the moment the runner's `finally` has cleared the console's wait on the
 * first call: no wait is open then, so only the batch's own controller can stop it.
 */
function launchBatch(extra: { settleHook?: () => void } = {}) {
  const fx = fixture('console-app-batch');
  const top = repo(fx, 'ws').top;
  const home = join(fx.dir, 'home');
  const cwd = join(fx.dir, 'outside');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(top, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.5.0' } }));
  const installed = join(top, 'node_modules/@inventarch/cli');
  mkdirSync(join(installed, 'dist'), { recursive: true });
  writeFileSync(
    join(installed, 'package.json'),
    JSON.stringify({ name: '@inventarch/cli', version: '3.5.0', bin: { ia: './dist/bin.js' } }),
  );
  writeFileSync(join(installed, 'dist/bin.js'), '');
  trackWorkspaces(home, [top]);
  const env = { ...fx.env, IA_HOME: home, NO_COLOR: '1', IA_ALLOW_HANDOFF: '1', IA_NO_HANDOFF: undefined };
  const real = defaultRunner(env);
  const calls: { file: string; args: readonly string[] }[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((open) => {
    release = open;
  });
  const runner: Runner = (file, args, options) => {
    calls.push({ file, args: [...args] });
    const result = calls.length === 1 ? gate.then(() => real(file, args, options)) : real(file, args, options);
    const hook = extra.settleHook;
    if (calls.length !== 1 || hook === undefined) return result;
    const finallyOf = result.finally.bind(result);
    // The console clears its wait in `.finally`; the hook runs right after that callback.
    return Object.assign(result, {
      finally: (callback?: (() => void) | null) =>
        finallyOf(() => {
          callback?.();
          hook();
        }),
    });
  };
  const terminal = new FakeTerminal();
  const stdin = new PassThrough();
  const hooks = fakeHooks(terminal);
  const exit = runConsole({
    io: terminal,
    input: stdin,
    env,
    cwd,
    packageRoot: RUNNING,
    version: '3.5.1',
    collect: () => view([check('node', 'ok'), check('records', 'ok'), check('root', 'ok')]),
    spawn: async () => 0,
    runner,
    setTimer: (() => 1 as unknown as ReturnType<typeof setTimeout>) as unknown as typeof setTimeout,
    clearTimer: (() => {}) as typeof clearTimeout,
    hooks,
    spawnDoctor: () => Promise.resolve(batchableReport),
  });
  const shows = (text: string) => () => terminal.out.includes(text);
  const worktreeAdds = () => calls.filter((call) => call.args.includes('worktree') && call.args.includes('add'));
  return { terminal, stdin, hooks, exit, calls, release: () => release(), shows, worktreeAdds };
}
/** Selects the one row, picks the batch offer, confirms its preview and answers the confirmation until the runner is in. */
async function startBatch(run: ReturnType<typeof launchBatch>): Promise<void> {
  await until(run.shows('Attention 1'), 'the row to load', LONG);
  run.stdin.write(' ');
  await until(run.shows('[x]'), 'the row selected');
  run.stdin.write('b');
  await settle();
  run.stdin.write('\r');
  await until(run.shows(' WOULD'), 'the batch preview');
  run.stdin.write('\r');
  await until(run.shows('Run this batch? [y/N]'), 'the confirmation');
  run.stdin.write('y\r');
  await until(() => run.calls.length >= 1, 'the runner to be in the first command', LONG);
}

/** Real git repositories are made and queried here, which a loaded Windows machine does slowly. */
const BATCH_TIMEOUT = 120_000;
const LONG = 8000;
describe('the batch the console runs', () => {
  it(
    'Ctrl-C reaches the running batch: nothing further starts, and the console comes back',
    async () => {
      const run = launchBatch();
      await startBatch(run);
      // The terminal's signal, while a batch command runs: it stops the batch, not the console.
      run.hooks.listeners.get('SIGINT')!();
      run.release();
      await until(run.shows('Press any key to return to the console.'), 'the batch to end', LONG);
      expect(run.terminal.out).toContain('stopped: the batch was stopped');
      expect(run.worktreeAdds()).toEqual([]);
      expect(run.hooks.exits).toEqual([]);
      const mark = run.terminal.out.length;
      run.stdin.write(' ');
      await until(() => run.terminal.out.slice(mark).includes('space select'), 'the console to repaint', LONG);
      run.stdin.write('q');
      expect(await run.exit).toBe(0);
    },
    BATCH_TIMEOUT,
  );
  it(
    'quit aborts a batch that is running between two commands',
    async () => {
      const holder: { run?: ReturnType<typeof launchBatch> } = {};
      holder.run = launchBatch({ settleHook: () => holder.run!.hooks.listeners.get('SIGTERM')!() });
      const run = holder.run;
      await startBatch(run);
      run.release();
      expect(await run.exit).toBe(143);
      await until(run.shows('stopped: the batch was stopped'), 'the batch to see its signal', LONG);
      expect(run.worktreeAdds()).toEqual([]);
    },
    BATCH_TIMEOUT,
  );
});

describe('quit with a workspace refresh pending', () => {
  it('Ctrl-C in an opened workspace aborts its refresh in flight', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const spawnDoctor: SpawnDoctor = (_entry, _root, signal) => {
      signals.push(signal);
      // The table's read answers; the refresh holds its slot until it is aborted.
      if (signals.length === 1) return Promise.resolve(markedReport('first'));
      return new Promise((answer) => {
        signal?.addEventListener('abort', () => answer({ status: null, stdout: '' }));
      });
    };
    const run = await launchAll(1, { copies: true, spawnDoctor });
    await until(run.shows('first'), 'the row to load');
    run.stdin.write('\r');
    await until(run.shows('esc back'), 'the opened workspace');
    run.stdin.write('r');
    await until(() => signals.length === 2, 'the refresh to start');
    expect(signals[1]?.aborted).toBe(false);
    run.stdin.write('\x03');
    expect(await run.exit).toBe(0);
    expect(signals[1]?.aborted).toBe(true);
  });
});

/** Extracts the right-pane column text from rendered rows at `split` (side-by-side layout). */
function paneSlice(rows: readonly string[]): string[] {
  const splitRow = rows.findIndex((line) => line.includes('┬'));
  if (splitRow === -1) return [];
  const splitCol = rows[splitRow]!.indexOf('┬');
  const bottomRow = rows.findIndex((line, index) => index > splitRow && line.includes('┴'));
  return rows
    .slice(splitRow + 1, bottomRow === -1 ? rows.length - 2 : bottomRow)
    .map((line) => line.slice(splitCol + 1));
}

describe('Stage A: clamped scroll, focus, editing, paste isolation, responsive shell, and refresh races', () => {
  it('overflowing scrollable pane: Down repeatedly at bottom stays at maxOffset and single Up immediately scrolls up by 1; repeats after resize', async () => {
    const longDetail = Array.from(
      { length: 30 },
      (_, index) => `diag-${String(index).padStart(2, '0')}-${'x'.repeat(35)}`,
    ).join(' ');
    const run = launch({
      columns: 100,
      rows: 20,
      collect: () => view([check('root', 'ok', { detail: longDetail })]),
    });
    await until(() => run.terminal.plainRows().some((line) => line.includes('· Diagnostics')), 'initial load');
    // Move to Diagnostics offer and open Tab 5, then focus its detail pane (`→`).
    while (!run.terminal.plainRows().some((line) => line.includes('› · Diagnostics'))) {
      run.stdin.write('\x1b[B');
      await settle();
    }
    run.stdin.write('\r');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ CHECKS [ACTIVE]')), 'diagnostics tab');
    run.stdin.write('\x1b[C');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')), 'details focused');

    // Press Down 45 times (far past bottom) — must clamp at exact maxOffset without accumulating overshoot.
    for (let i = 0; i < 45; i += 1) run.stdin.write('\x1b[B');
    await until(
      () => paneSlice(run.terminal.plainRows()).some((line) => line.includes('diag-29')),
      'scrolled to bottom',
    );
    const atBottom = paneSlice(run.terminal.plainRows());
    expect(atBottom.at(-1)).toContain('diag-29');

    // The VERY NEXT single Up press MUST immediately move up by 1 row (diag-29 leaves bottom, diag-28 becomes bottom).
    const beforeUp = run.terminal.frameCount;
    run.stdin.write('\x1b[A');
    await until(() => run.terminal.frameCount > beforeUp, 'single Up repaint');
    const afterOneUp = paneSlice(run.terminal.plainRows());
    expect(afterOneUp.at(-1)).toContain('diag-28');
    expect(afterOneUp.some((line) => line.includes('diag-29'))).toBe(false);

    // Resize taller (still overflowing, rows=25): re-clamps immediately; press Down past new bottom, then 1 Up moves by 1.
    run.terminal.resize(100, 25);
    await settle();
    for (let i = 0; i < 30; i += 1) run.stdin.write('\x1b[B');
    await until(() => paneSlice(run.terminal.plainRows()).at(-1)?.includes('diag-29') === true, 'bottom after grow');
    const beforeUpAfterGrow = run.terminal.frameCount;
    run.stdin.write('\x1b[A');
    await until(() => run.terminal.frameCount > beforeUpAfterGrow, 'single Up after grow');
    expect(paneSlice(run.terminal.plainRows()).at(-1)).toContain('diag-28');

    // Resize shorter (rows=20) again and verify re-clamp + single Up works cleanly.
    run.terminal.resize(100, 20);
    await settle();
    for (let i = 0; i < 30; i += 1) run.stdin.write('\x1b[B');
    await until(() => paneSlice(run.terminal.plainRows()).at(-1)?.includes('diag-29') === true, 'bottom after shrink');
    const beforeUpAfterShrink = run.terminal.frameCount;
    run.stdin.write('\x1b[A');
    await until(() => run.terminal.frameCount > beforeUpAfterShrink, 'single Up after shrink');
    expect(paneSlice(run.terminal.plainRows()).at(-1)).toContain('diag-28');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('non-overflowing pane: Down repeatedly keeps offset at 0, and stays 0 after resize', async () => {
    const fewChecks: Check[] = [check('root', 'ok'), check('node', 'ok'), check('kits', 'info')];
    const run = launch({
      columns: 100,
      rows: 24,
      collect: () => view(fewChecks),
    });
    await until(() => run.terminal.plainRows().some((line) => line.includes('· Diagnostics')), 'initial load');
    while (!run.terminal.plainRows().some((line) => line.includes('› · Diagnostics'))) {
      run.stdin.write('\x1b[B');
      await settle();
    }
    run.stdin.write('\r');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ CHECKS [ACTIVE]')), 'diagnostics tab');
    run.stdin.write('\x1b[C');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')), 'details focused');
    const firstHeader = paneSlice(run.terminal.plainRows())[0]!;
    expect(firstHeader.trim().length).toBeGreaterThan(0);

    for (let i = 0; i < 15; i += 1) run.stdin.write('\x1b[B');
    run.stdin.write('\x1b[6~');
    await settle();
    expect(paneSlice(run.terminal.plainRows())[0]).toBe(firstHeader);

    // Resize smaller (still non-overflowing at 20 rows) and press Down repeatedly: still stays at offset 0.
    run.terminal.resize(100, 20);
    await settle();
    for (let i = 0; i < 15; i += 1) run.stdin.write('\x1b[B');
    await settle();
    expect(paneSlice(run.terminal.plainRows())[0]).toBe(firstHeader);

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('independent list selection and detail scroll: PgUp/PgDn and pane focus scroll detail without moving list cursor', async () => {
    const longExplain = Array.from({ length: 24 }, (_, i) => `clause-${String(i).padStart(2, '0')}`).join(' ');
    const run = launch({
      columns: 80,
      rows: 20,
      collect: () =>
        view([
          check('root', 'ok'),
          check('records', 'fail', { detail: longExplain, fix: iaFix(['validate'], 'none').fix }),
          check('kits', 'info'),
        ]),
    });
    await until(() => run.terminal.plainRows().some((line) => line.includes('› ✖ Fix record errors')), 'initial load');
    const selectedLine = () => run.terminal.plainRows().find((line) => line.includes('› '));
    expect(selectedLine()).toContain('Fix record errors');

    // PgDn scrolls the detail pane while list cursor stays on offer 0.
    run.stdin.write('\x1b[6~');
    await until(() => run.terminal.plainRows().some((line) => line.includes('CHANGES')), 'detail scrolled via PgDn');
    expect(selectedLine()).toContain('Fix record errors');

    // PgUp scrolls back to top while list cursor STILL stays on offer 0.
    run.stdin.write('\x1b[5~');
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('WHAT THIS DOES')),
      'detail scrolled via PgUp',
    );
    expect(selectedLine()).toContain('Fix record errors');

    // Right arrow focuses detail pane; Down scrolls detail pane without moving list selection.
    run.stdin.write('\x1b[C');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')), 'pane focused');
    for (let i = 0; i < 12; i += 1) run.stdin.write('\x1b[B');
    await until(() => run.terminal.plainRows().some((line) => line.includes('CHANGES')), 'pane scrolled via arrows');
    expect(selectedLine()).toContain('Fix record errors');

    // Left arrow returns focus to list; Down now moves list cursor to offer 1.
    run.stdin.write('\x1b[D');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'list refocused');
    run.stdin.write('\x1b[B');
    await until(() => selectedLine()?.includes('Add a kit') === true, 'list cursor moved');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('focus indicators render in color, NO_COLOR, and --ascii, and overlays restore prior focus on close', async () => {
    // 1) Color truecolor mode + overlay restore stack
    const colorRun = launch({
      env: { NO_COLOR: undefined, COLORTERM: 'truecolor' },
    });
    await until(() => colorRun.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'color offers');
    expect(colorRun.terminal.ansiRows().some((line) => line.includes('\x1b[') && line.includes('38;2;'))).toBe(true);

    // Move focus to detail pane (`→`), then open Help (`?`), then close with `Esc` -> must restore `'pane'` focus!
    colorRun.stdin.write('\x1b[C');
    await until(
      () => colorRun.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')),
      'pane focused',
    );
    colorRun.stdin.write('?');
    await until(() => colorRun.terminal.plainRows().some((line) => line.includes('KEYBOARD SHORTCUTS')), 'help opened');
    const t0 = colorRun.timers.length;
    colorRun.stdin.write('\x1b');
    await until(() => colorRun.timers.length > t0, 'esc timer');
    colorRun.timers.at(-1)!();
    await until(
      () => colorRun.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')),
      'prior pane restored',
    );

    // Return to list (`←`), open Diagnostics tab via offer, press `Tab` -> returns to Overview with `'list'` focus!
    colorRun.stdin.write('\x1b[D');
    await until(() => colorRun.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'list focused');
    while (!colorRun.terminal.plainRows().some((line) => line.includes('› · Diagnostics'))) {
      colorRun.stdin.write('\x1b[B');
      await settle();
    }
    colorRun.stdin.write('\r');
    await until(() => colorRun.terminal.plainRows().some((line) => line.includes('◆ CHECKS [ACTIVE]')), 'diag opened');
    colorRun.stdin.write('\t');
    await until(
      () => colorRun.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')),
      'diag returned to list',
    );
    colorRun.stdin.write('q');
    expect(await colorRun.exit).toBe(0);

    // 2) NO_COLOR mode (zero ANSI SGR sequences, unmistakable text focus cues)
    const noColorRun = launch({ env: { NO_COLOR: '1' } });
    await until(
      () => noColorRun.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')),
      'no-color list',
    );
    expect(noColorRun.terminal.ansiRows().every((line) => !/\x1b\[[0-9;]*m/.test(line))).toBe(true);
    noColorRun.stdin.write('\x1b[C');
    await until(
      () => noColorRun.terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')),
      'no-color pane',
    );
    noColorRun.stdin.write('q');
    expect(await noColorRun.exit).toBe(0);

    // 3) --ascii (TERM=dumb-like ASCII via IA_ASCII=1 or LANG=C)
    const asciiRun = launch({ env: { NO_COLOR: '1', LANG: 'C', LC_ALL: 'C' } });
    await until(() => asciiRun.terminal.plainRows().some((line) => line.includes('* OFFERS [ACTIVE]')), 'ascii list');
    for (const line of asciiRun.terminal.plainRows()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    asciiRun.stdin.write('\x1b[C');
    await until(() => asciiRun.terminal.plainRows().some((line) => line.includes('* DETAILS [ACTIVE]')), 'ascii pane');
    for (const line of asciiRun.terminal.plainRows()) expect(line).toMatch(/^[\x20-\x7e]*$/);
    asciiRun.stdin.write('q');
    expect(await asciiRun.exit).toBe(0);
  });

  it('text input editing: shortcuts edit the buffer, cursor keys edit in place, and leaving restores navigation', async () => {
    const run = launch();
    await until(() => run.terminal.plainRows().some((line) => line.includes('› ○ Add a kit')), 'first frame');
    run.stdin.write('\r');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Kit id: ▌') === true, 'kit prompt');

    // Typing every console shortcut key edits the buffer and fires zero console commands.
    run.stdin.write('qjk?rabf');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Kit id: qjk?rabf▌') === true, 'shortcuts typed');
    expect(run.hooks.exits).toEqual([]);
    expect(run.terminal.plainRows().some((line) => line.includes('KEYBOARD SHORTCUTS'))).toBe(false);

    // Clear line (`Ctrl-U`), type `ac/kt`, edit in place with Home, Right, Left, Delete, Backspace, End -> `acme/kit`.
    run.stdin.write('\x15');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Kit id: ▌') === true, 'cleared via Ctrl-U');
    run.stdin.write('acx/kt');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Kit id: acx/kt▌') === true, 'base typed');
    // Home -> move Right 2 -> Delete `x` -> type `me` -> End -> Left 1 -> type `i` => `acme/kit`.
    run.stdin.write('\x1b[H\x1b[C\x1b[C\x1b[3~me\x1b[F\x1b[Di');
    await until(
      () => run.terminal.plainRows().at(-1)?.includes('Kit id: acme/ki▏t') === true,
      'cursor edited in place',
    );
    // Backspace removes `i`, retype `i`, End, then Enter to submit and verify spawned command receives `acme/kit`!
    run.stdin.write('\x7fi\x1b[F\r');
    await until(() => run.terminal.out.includes('$ ia install acme/kit'), 'submitted edited kit id');
    expect(run.spawned[0]).toContain('acme/kit');
    // Decline apply at normal-screen confirmation so nothing writes, then return to console and verify navigation works.
    await until(() => run.terminal.out.includes('[y/N]'), 'confirmation');
    run.stdin.write('n\n');
    await until(() => run.terminal.out.includes('Press any key'), 'wait key');
    run.stdin.write('x');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'back in console');
    // Navigation restored: `j` moves cursor, `q` exits 0.
    run.stdin.write('j');
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('› ○ Track this workspace')),
      'navigation restored',
    );
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 1 paste isolation end-to-end: paste survives overlay close and timeout, blocks delayed y/Enter until split PASTE_END, and Ctrl-C still exits without marker', async () => {
    const run = launch({
      collect: () =>
        view([
          check('root', 'ok'),
          check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'ia validate' }),
          check('kits', 'info'),
        ]),
    });
    await until(() => run.terminal.plainRows().some((line) => line.includes('› ✖ Fix record errors')), 'initial frame');
    // Move to Add a kit and open prompt overlay.
    run.stdin.write('j');
    await until(() => run.terminal.plainRows().some((line) => line.includes('› ○ Add a kit')), 'selected Add a kit');
    run.stdin.write('\r');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Kit id: ▌') === true, 'prompt opened');

    // Start an unterminated bracketed paste, then flush past ESCAPE_TIMEOUT_MS -> paste becomes abandoned.
    const t0 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t0, 'paste escape timer armed');
    expect(run.terminal.plainRows().at(-1)).toContain(PASTE_SUPPRESSED_UNICODE);
    run.timers.at(-1)!();
    await settle();

    // Close the prompt overlay with Ctrl-C (`\x03`): Decision 1 MUST keep paste suppression active after overlay close!
    run.stdin.write('\x03');
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'prompt closed');
    expect(run.terminal.plainRows().at(-1)).toContain(PASTE_SUPPRESSED_UNICODE);

    // Send delayed `y`, Enter, `q`, and a split PASTE_END (`\x1b[20` then `1~`) -> ZERO actions run, console stays alive.
    run.stdin.write('y\rq\x1b[20');
    await settle();
    expect(run.spawned).toEqual([]);
    expect(run.hooks.exits).toEqual([]);
    expect(run.terminal.plainRows().at(-1)).toContain(PASTE_SUPPRESSED_UNICODE);

    // Complete split PASTE_END: paste suppression clears and genuine input works immediately!
    run.stdin.write('1~');
    await until(() => !run.terminal.plainRows().at(-1)!.includes(PASTE_SUPPRESSED_UNICODE), 'paste hint cleared');
    expect(run.spawned).toEqual([]);
    run.stdin.write('?');
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('KEYBOARD SHORTCUTS')),
      'input works after marker',
    );
    run.stdin.write('q');
    expect(await run.exit).toBe(0);

    // Second case: abandoned paste with NO PASTE_END marker ever arriving -> Ctrl-C exits cleanly without running anything.
    const stuck = launch({
      collect: () =>
        view([check('root', 'ok'), check('records', 'fail', { fix: iaFix(['validate'], 'none').fix, remedy: 'x' })]),
    });
    await until(() => stuck.terminal.plainRows().some((line) => line.includes('› ✖ Fix record errors')), 'stuck frame');
    const t1 = stuck.timers.length;
    stuck.stdin.write('\x1b[200~unterminated');
    await until(() => stuck.timers.length > t1, 'stuck paste timer');
    stuck.timers.at(-1)!();
    stuck.stdin.write('y\rq');
    await settle();
    expect(stuck.spawned).toEqual([]);
    expect(stuck.terminal.plainRows().at(-1)).toContain(PASTE_SUPPRESSED_UNICODE);
    stuck.stdin.write('\x03');
    expect(await stuck.exit).toBe(0);
    expect(stuck.spawned).toEqual([]);
    expect(stuck.restored()).toBe(true);
  });

  it('responsive shell during delayed diagnostics and delayed Git check: immediate cached display, interactive keys work, and Enter executes zero actions while cached/loading', async () => {
    let resolveGit: (tracked: boolean) => void = () => {};
    let resolveCollect: (result: DoctorView) => void = () => {};
    let gitCalls = 0;
    let collectCalls = 0;
    const extensionWithMore: Extension = {
      token: 'acme',
      summary: 'Acme extension',
      console: {
        areas: [],
        state: 'acme/state.json',
        offers: [
          {
            id: 'acme-always',
            answers: [],
            title: 'Acme unconditional offer',
            explain: 'Must never appear while cached/loading.',
            steps: [{ argv: ['acme', 'ping'], flow: 'immediate', writesTo: 'none' }],
          },
        ],
      },
      run: async () => ({ exitCode: 0, stdout: '' }),
    };

    const run = launch({
      prepare: (root) => {
        // Install a repo copy so committedAsync is invoked during initial load.
        writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@inventarch/cli': '3.6.0' } }));
        const copy = join(root, 'node_modules/@inventarch/cli');
        mkdirSync(join(copy, 'dist'), { recursive: true });
        writeFileSync(
          join(copy, 'package.json'),
          JSON.stringify({ name: '@inventarch/cli', version: '3.6.0', bin: { ia: './dist/main.js' } }),
        );
        writeFileSync(join(copy, 'dist/main.js'), '');
        // Pre-populate display-only cache for this workspace.
        const home = join(root, 'home');
        writeConsoleCache(home, [
          {
            root,
            updatedAt: '2026-11-03T00:00:00.000Z',
            repoVersion: '3.6.0',
            areas: [{ id: 'records', title: 'Records', status: 'fail', summary: 'cached 9 errors' }],
            summaryClass: 'failing',
            counts: { ok: 0, warn: 0, fail: 1, unknown: 0, info: 0 },
          },
        ]);
      },
      extensions: [extensionWithMore],
      committedAsync: () => {
        gitCalls += 1;
        return new Promise<boolean>((resolve) => {
          resolveGit = resolve;
        });
      },
      collectAsync: () => {
        collectCalls += 1;
        return new Promise<DoctorView>((resolve) => {
          resolveCollect = resolve;
        });
      },
      spawnDoctor: () =>
        Promise.resolve({
          status: 0,
          stdout: JSON.stringify({
            version: 1,
            checks: [
              check('cli-version', 'ok', { detail: '3.6.0' }),
              check('records', 'fail', { detail: '2 errors', fix: iaFix(['validate'], 'none').fix }),
            ],
            counts: {},
          }),
        }),
    });

    // Screen enters IMMEDIATELY before committedAsync or collectAsync settles!
    await until(run.entered, 'immediate alternate screen entry');
    await until(() => gitCalls === 1, 'delayed git check started');
    expect(collectCalls).toBe(0);
    const initialScreen = run.terminal.plainRows().join('\n');
    expect(initialScreen).toContain('cached 9 errors');
    expect(initialScreen).toContain('refreshing…');
    // Guard #10: neither cached areas nor unconditional extension offers may appear while loading/cached!
    expect(initialScreen).not.toContain('Acme unconditional offer');
    expect(initialScreen).not.toContain('Fix record errors');

    // Pressing Enter while cached/loading MUST do nothing (zero spawns, zero prompts).
    run.stdin.write('\r');
    await settle();
    expect(run.spawned).toEqual([]);

    // Keys (`?`, `Esc`) and resize are immediately responsive while BOTH git and diagnostics are blocked!
    run.stdin.write('?');
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('KEYBOARD SHORTCUTS')),
      'help while blocked',
    );
    run.terminal.resize(110, 26);
    await settle();
    expect(run.terminal.plainRows().some((line) => line.includes('KEYBOARD SHORTCUTS'))).toBe(true);
    const t0 = run.timers.length;
    run.stdin.write('\x1b');
    await until(() => run.timers.length > t0, 'esc timer while blocked');
    run.timers.at(-1)!();
    await until(() => run.terminal.plainRows().some((line) => line.includes('◆ OFFERS [ACTIVE]')), 'back from help');
    expect(run.spawned).toEqual([]);

    // Unblock delayed Git check, then delayed diagnostics -> live offers unlock and cache updates!
    resolveGit(false);
    await until(() => collectCalls === 1, 'delayed collect started');
    resolveCollect(view([check('node', 'ok'), check('root', 'ok')]));
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('Fix record errors')),
      'live offers landed',
    );
    expect(run.terminal.plainRows().join('\n')).toContain('Acme unconditional offer');
    expect(run.terminal.plainRows().join('\n')).not.toContain('cached 9 errors');

    // Verify display-only cache was updated on disk.
    const saved = readConsoleCache(join(run.root, 'home'));
    expect(Object.values(saved.workspaces).length).toBe(1);

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('out-of-order refresh race: older refresh finishing last cannot overwrite newer results or enable an action', async () => {
    const resolvers: ((result: DoctorView) => void)[] = [];
    const run = launch({
      prepare: (root) => {
        mkdirSync(join(root, 'home'), { recursive: true });
        trackWorkspaces(join(root, 'home'), [root]);
      },
      collectAsync: () =>
        new Promise<DoctorView>((resolve) => {
          resolvers.push(resolve);
        }),
    });

    // Wait for initial load #1 to start (still pending), then trigger refresh #2 immediately (`r`).
    await until(() => resolvers.length === 1, 'load #1 started');
    run.stdin.write('r');
    await until(() => resolvers.length === 2, 'load #2 started');

    // Resolve NEWER load #2 FIRST (healthy — no Fix record errors offer).
    resolvers[1]!(
      view([
        check('node', 'ok'),
        check('root', 'ok'),
        check('records', 'ok', { detail: '10 records, 0 errors, 0 warnings' }),
      ]),
    );
    await until(() => run.terminal.plainRows().some((line) => line.includes('10 records')), 'newer load #2 rendered');
    expect(run.terminal.plainRows().join('\n')).not.toContain('Fix record errors');

    // Now resolve OLDER stale load #1 SECOND (carrying an actionable fix) -> MUST be discarded completely!
    resolvers[0]!(
      view([
        check('node', 'ok'),
        check('root', 'ok'),
        check('records', 'fail', { detail: 'STALE 99 errors', fix: iaFix(['validate'], 'none').fix }),
      ]),
    );
    await settle();
    await settle();
    const afterStale = run.terminal.plainRows().join('\n');
    expect(afterStale).toContain('10 records');
    expect(afterStale).not.toContain('STALE 99 errors');
    expect(afterStale).not.toContain('Fix record errors');

    // Pressing Enter opens Diagnostics tab (offer 0), NEVER executing the discarded stale offer's `ia validate`.
    run.stdin.write('\r');
    await until(
      () => run.terminal.plainRows().some((line) => line.includes('◆ CHECKS [ACTIVE]')),
      'diagnostics opened instead of stale fix',
    );
    expect(run.spawned).toEqual([]);

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('all-workspaces view: overflowing detail pane clamps scroll (bottom then single Up = -1), re-clamps on resize, and scrolls independently of cursor', async () => {
    const manyChecks: Check[] = [
      check('root', 'ok'),
      ...Array.from({ length: 28 }, (_, i) =>
        check(`all-check-${String(i).padStart(2, '0')}`, 'warn', { detail: `warn ${i}` }),
      ),
    ];
    const base = scratch('console-all-scroll');
    const cwd = join(base, 'outside');
    const home = join(base, 'home');
    const ws0 = join(base, 'ws0');
    const ws1 = join(base, 'ws1');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(ws0, '.ia/src'), { recursive: true });
    mkdirSync(join(ws1, '.ia/src'), { recursive: true });
    await trackWorkspaces(home, [ws0, ws1]);
    const terminal = new FakeTerminal(100, 20);
    const stdin = new PassThrough();
    const hooks = fakeHooks(terminal);
    const exit = runConsole({
      io: terminal,
      input: stdin,
      env: { IA_HOME: home, NO_COLOR: '1' },
      cwd,
      packageRoot: RUNNING,
      version: '3.5.1',
      collect: (request) =>
        realpathSync(request.cwd) === realpathSync(ws0)
          ? view(manyChecks)
          : view([check('root', 'ok'), check('node', 'ok')]),
      spawn: async () => 0,
      hooks,
    });

    await until(
      () => terminal.plainRows().some((line) => line.includes('Attention 1') && line.includes('Healthy 1')),
      'both rows loaded',
    );
    // PgDn scrolls ws0 detail pane while list cursor stays on ws0.
    stdin.write('\x1b[6~');
    await until(
      () => paneSlice(terminal.plainRows()).some((line) => line.includes('all-check-15')),
      'PgDn scrolled all pane',
    );
    expect(terminal.plainRows().some((line) => line.includes('› [ ] ▲ ws0'))).toBe(true);

    // Focus detail pane (`→`), press Down past bottom, then single Up immediately scrolls up by 1!
    stdin.write('\x1b[C');
    await until(() => terminal.plainRows().some((line) => line.includes('◆ DETAILS [ACTIVE]')), 'all detail focused');
    for (let i = 0; i < 40; i += 1) stdin.write('\x1b[B');
    await until(() => paneSlice(terminal.plainRows()).at(-1)?.includes('all-check-27') === true, 'all pane at bottom');
    const beforeUp = terminal.frameCount;
    stdin.write('\x1b[A');
    await until(() => terminal.frameCount > beforeUp, 'single Up in all pane');
    expect(paneSlice(terminal.plainRows()).at(-1)).toContain('all-check-26');
    expect(terminal.plainRows().some((line) => line.includes('› [ ] ▲ ws0'))).toBe(true);

    // Resize taller -> re-clamps cleanly; press `←` to return to list and `↓` to move cursor to ws1 (resets pane scroll).
    terminal.resize(100, 26);
    await settle();
    stdin.write('\x1b[D');
    await until(() => terminal.plainRows().some((line) => line.includes('◆ WORKSPACES [ACTIVE]')), 'list refocused');
    stdin.write('\x1b[B');
    await until(() => terminal.plainRows().some((line) => line.includes('› [ ] ✔ ws1')), 'cursor moved to ws1');

    stdin.write('q');
    expect(await exit).toBe(0);
  });

  it('outside-workspace startup transitions cleanly to all-workspaces with cachedRepoRow displayed while live checks stream in', async () => {
    const base = scratch('console-all-cached');
    const cwd = join(base, 'outside');
    const home = join(base, 'home');
    const ws = join(base, 'ws0');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(ws, '.ia/src'), { recursive: true });
    await trackWorkspaces(home, [ws]);
    writeConsoleCache(home, [
      {
        root: ws,
        updatedAt: '2026-11-03T00:00:00.000Z',
        repoVersion: '3.5.0',
        areas: [{ id: 'records', title: 'Records', status: 'ok', summary: 'cached-summary' }],
        summaryClass: 'healthy',
        counts: { ok: 1, warn: 0, fail: 0, unknown: 0, info: 0 },
      },
    ]);

    let releaseRow: ((result: DoctorView) => void) | null = null;
    const terminal = new FakeTerminal(100, 24);
    const stdin = new PassThrough();
    const hooks = fakeHooks(terminal);
    const exit = runConsole({
      io: terminal,
      input: stdin,
      env: { IA_HOME: home, NO_COLOR: '1' },
      cwd,
      packageRoot: RUNNING,
      version: '3.5.1',
      collectAsync: (request) => {
        // Outside-workspace initial load resolves immediately; tracked row load stays delayed.
        if (realpathSync(request.cwd) === realpathSync(cwd)) {
          return Promise.resolve(view([check('node', 'ok')]));
        }
        return new Promise<DoctorView>((resolve) => {
          releaseRow = resolve;
        });
      },
      spawn: async () => 0,
      hooks,
    });

    // Transitions cleanly to all-workspaces and immediately displays the cachedRepoRow while live check is in flight.
    await until(
      () => terminal.plainRows().some((line) => line.includes('Tracked 1')),
      'transitioned to all workspaces',
    );
    await until(() => releaseRow !== null, 'tracked row load in flight');
    const cachedFrame = terminal.plainRows().join('\n');
    expect(cachedFrame).toContain('Loading 1');
    expect(cachedFrame).toContain('refreshing… (cached display summary)');
    expect(cachedFrame).toContain('3.5.0');

    // Pressing Enter on the cached/loading row MUST NOT open it or enable any actions.
    stdin.write('\r');
    await until(
      () => terminal.plainRows().some((line) => line.includes('Still reading this workspace.')),
      'enter refused while loading',
    );
    expect(terminal.plainRows().join('\n')).not.toContain('esc back');

    // Release live check -> row transitions to Healthy 1 and can now be opened.
    releaseRow!(
      view([
        check('node', 'ok'),
        check('records', 'ok', { detail: '5 records, 0 errors, 0 warnings' }),
        check('root', 'ok'),
      ]),
    );
    await until(() => terminal.plainRows().some((line) => line.includes('Healthy 1')), 'live row landed');
    stdin.write('q');
    expect(await exit).toBe(0);
  });

  it('default off-thread DoctorWorkerPool path enters immediately, loads live state, and closes workers cleanly on quit', async () => {
    const root = scratch('console-worker-e2e');
    const home = join(root, 'home');
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    mkdirSync(home, { recursive: true });
    const terminal = new FakeTerminal(100, 24);
    const stdin = new PassThrough();
    const hooks = fakeHooks(terminal);
    const exit = runConsole({
      io: terminal,
      input: stdin,
      env: { IA_HOME: home, NO_COLOR: '1', IA_NO_UPDATE_CHECK: '1' },
      cwd: root,
      packageRoot: RUNNING,
      version: '3.5.1',
      spawn: async () => 0,
      hooks,
    });
    await until(() => terminal.out.includes('\x1b[?1049h'), 'immediate screen entry');
    expect(terminal.out).toContain('refreshing…');
    await until(
      () => terminal.plainRows().some((line) => line.includes('· Diagnostics')),
      'off-thread live checks landed',
      LONG,
    );
    stdin.write('q');
    expect(await exit).toBe(0);
    expect((terminal.out + terminal.synced).includes('\x1b[?25h\x1b[?1049l')).toBe(true);
  }, 15_000);
});

interface StreamedCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: StreamingSpawnOptions;
}

/** Launches `runConsole` on the default M2 inline runner path (`spawnStreaming` or real child processes). */
function launchInline(
  extra: {
    collect?: (request: DoctorRequest) => DoctorView;
    collectAsync?: (request: DoctorRequest) => Promise<DoctorView>;
    collectHosts?: (root: string | null) => HostMatrix | null;
    collectVersions?: (root: string | null) => VersionsView | null;
    collectKits?: (root: string | null) => KitsView | null;
    extensions?: readonly Extension[];
    env?: Env;
    columns?: number;
    rows?: number;
    spawnStreaming?: StreamingSpawner;
    /** When true, omits both `spawn` and `spawnStreaming` to exercise the real default `spawnStreaming` child path. */
    realChild?: boolean;
    prepare?: (root: string) => void;
    cwd?: string;
    cacheHome?: string | null;
  } = {},
) {
  const root = scratch('console-m2');
  mkdirSync(join(root, '.ia/src'), { recursive: true });
  extra.prepare?.(root);
  const terminal = new FakeTerminal(extra.columns ?? 100, extra.rows ?? 30);
  const stdin = new PassThrough();
  const timers: (() => void)[] = [];
  const hooks = fakeHooks(terminal);
  const streamed: StreamedCall[] = [];
  const useDefaultCollect = extra.collect === undefined && extra.collectAsync === undefined;
  const defaultStreaming: StreamingSpawner = async (file, args, options) => {
    streamed.push({ file, args: [...args], options });
    options.onLine?.(`ok: ${args.slice(1).join(' ')}`, 'stdout');
    return { exitCode: 0, aborted: false };
  };
  const exit = runConsole({
    io: terminal,
    input: stdin,
    env: {
      IA_HOME: join(root, 'home'),
      NO_COLOR: '1',
      ...extra.env,
    },
    cwd: extra.cwd ?? root,
    packageRoot: RUNNING,
    version: '3.5.1',
    ...(useDefaultCollect
      ? { collect: () => view([check('node', 'ok'), check('kits', 'info'), check('root', 'ok')]) }
      : extra.collect !== undefined
        ? { collect: extra.collect }
        : {}),
    ...(extra.collectAsync === undefined ? {} : { collectAsync: extra.collectAsync }),
    ...(extra.collectHosts === undefined ? {} : { collectHosts: extra.collectHosts }),
    ...(extra.collectVersions === undefined ? {} : { collectVersions: extra.collectVersions }),
    ...(extra.collectKits === undefined ? {} : { collectKits: extra.collectKits }),
    ...(extra.extensions === undefined ? {} : { extensions: extra.extensions }),
    ...(extra.cacheHome === undefined ? {} : { cacheHome: extra.cacheHome }),
    ...(extra.realChild === true ? {} : { spawnStreaming: extra.spawnStreaming ?? defaultStreaming }),
    setTimer: ((callback: () => void) => {
      timers.push(callback);
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimer: (() => {}) as typeof clearTimeout,
    hooks,
  });
  const restored = (): boolean =>
    (terminal.out + terminal.synced).includes('\x1b[?25h\x1b[?1049l') && terminal.raw.at(-1) === false;
  const sendEscape = async (): Promise<void> => {
    const before = timers.length;
    stdin.write('\x1b');
    await until(() => timers.length > before, 'escape timer');
    timers.at(-1)!();
  };
  return {
    root,
    terminal,
    stdin,
    timers,
    hooks,
    streamed,
    exit,
    restored,
    sendEscape,
    entered: () => terminal.out.includes('\x1b[?1049h'),
    screenText: () => terminal.plainRows().join('\n'),
  };
}

describe('M2: 6-tab shell, command palette, help modal, Decision 2 inline execution, and Decision 1 modal paste isolation', () => {
  it('6-tab navigation (1-6, [/]), default Workspaces outside a workspace, and Diagnostics scope filter + check fix trigger', async () => {
    const run = launchInline({
      collect: () =>
        view([
          check('root', 'ok', { detail: 'workspace ok' }),
          check('node', 'ok', { detail: 'node ok' }),
          check('host', 'info', { detail: 'no host registered' }),
          check('kits', 'info', { detail: 'no kits installed' }),
          check('records', 'fail', { detail: '2 record errors', fix: iaFix(['validate'], 'none').fix }),
        ]),
    });
    await until(() => run.screenText().includes('› ✖ Fix record errors'), 'overview loaded');
    expect(run.screenText()).toContain('[1 Overview');

    // Direct 1..6 tab jumps
    run.stdin.write('2');
    await until(
      () => run.screenText().includes('[2 Hosts]') && run.screenText().includes('◆ HOSTS [ACTIVE]'),
      'hosts tab',
    );
    run.stdin.write('3');
    await until(
      () => run.screenText().includes('[3 Kits') && run.screenText().includes('◆ INSTALLED KITS [ACTIVE]'),
      'kits tab',
    );
    run.stdin.write('4');
    await until(
      () => run.screenText().includes('[4 Versions') && run.screenText().includes('◆ VERSIONS [ACTIVE]'),
      'versions tab',
    );
    run.stdin.write('5');
    await until(
      () => run.screenText().includes('[5 Diagnostics') && run.screenText().includes('◆ CHECKS [ACTIVE]'),
      'diagnostics tab',
    );
    run.stdin.write('6');
    await until(
      () => run.screenText().includes('[6 Workspaces]') && run.screenText().includes('◆ WORKSPACES [ACTIVE]'),
      'workspaces tab',
    );
    run.stdin.write('1');
    await until(
      () => run.screenText().includes('[1 Overview') && run.screenText().includes('◆ OFFERS [ACTIVE]'),
      'overview tab',
    );

    // ] and [ cycling
    run.stdin.write(']');
    await until(() => run.screenText().includes('[2 Hosts]'), 'next tab to hosts');
    run.stdin.write('[');
    await until(() => run.screenText().includes('[1 Overview'), 'prev tab back to overview');
    run.stdin.write('[');
    await until(() => run.screenText().includes('[6 Workspaces]'), 'wrap prev tab to workspaces');
    run.stdin.write('[');
    await until(() => run.screenText().includes('[5 Diagnostics'), 'prev tab to diagnostics');

    // Diagnostics scope cycling (`f`: All -> Issues -> Running -> Repo -> All) and triggering a check fix (`Enter`)
    expect(run.screenText()).toContain('[All ');
    run.stdin.write('f');
    await until(() => run.screenText().includes('[Issues '), 'issues scope');
    expect(run.screenText()).toContain('records');
    expect(run.screenText()).not.toContain('workspace ok');
    run.stdin.write('f');
    await until(() => run.screenText().includes('[Running '), 'running scope');
    run.stdin.write('f');
    await until(() => run.screenText().includes('[Repo '), 'repo scope');
    run.stdin.write('f');
    await until(() => run.screenText().includes('[All '), 'back to all scope');

    // Filter to Issues so `records` is selected, then press Enter -> launches `ia validate` inline!
    run.stdin.write('f');
    await until(() => run.screenText().includes('[Issues '), 'issues scope again');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DONE'), 'diagnostic check fix completed');
    expect(run.streamed).toHaveLength(1);
    expect(run.streamed[0]!.args.slice(1)).toEqual(['validate']);

    // Close execution modal, quit cleanly
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DONE'), 'execution modal closed');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);

    // Outside any workspace -> lands cleanly on [6 Workspaces]
    const outsideBase = scratch('console-m2-outside');
    const outsideCwd = join(outsideBase, 'empty');
    mkdirSync(outsideCwd, { recursive: true });
    const outside = launchInline({
      cwd: outsideCwd,
      collect: () => view([check('node', 'ok')]),
    });
    await until(() => outside.screenText().includes('[6 Workspaces]'), 'outside defaults to Workspaces tab');
    outside.stdin.write('q');
    expect(await outside.exit).toBe(0);
  });

  it('/ Command Palette: fuzzy search, arrow selection, tab jump, offer launch, blocked offers while loading/cached, and Esc restores focus', async () => {
    let resolveDelayed: ((value: DoctorView) => void) | null = null;
    const loadingRun = launchInline({
      prepare: (root) => {
        writeConsoleCache(join(root, 'home'), [
          {
            root,
            updatedAt: '2026-11-03T00:00:00.000Z',
            repoVersion: '3.5.1',
            areas: [{ id: 'records', title: 'Records', status: 'fail', summary: 'cached 4 errors' }],
            summaryClass: 'failing',
            counts: { ok: 0, warn: 0, fail: 1, unknown: 0, info: 0 },
          },
        ]);
      },
      collectAsync: () =>
        new Promise<DoctorView>((resolve) => {
          resolveDelayed = resolve;
        }),
    });
    await until(loadingRun.entered, 'immediate cached shell');
    await until(() => resolveDelayed !== null, 'collect pending');

    // Focus detail pane first, then open `/` while loading/cached -> ZERO runnable `[ACT]` offers appear!
    loadingRun.stdin.write('\x1b[C');
    await until(() => loadingRun.screenText().includes('◆ DETAILS [ACTIVE]'), 'detail focused');
    loadingRun.stdin.write('/');
    await until(() => loadingRun.screenText().includes('COMMAND PALETTE'), 'palette opened while loading');
    expect(loadingRun.screenText()).not.toContain('[ACT]');
    loadingRun.stdin.write('Fix record');
    await until(() => loadingRun.screenText().includes('No matches'), 'no action matches while loading');
    loadingRun.stdin.write('\r');
    await settle();
    expect(loadingRun.streamed).toEqual([]);
    // Esc closes palette and restores exact prior `'pane'` focus!
    await loadingRun.sendEscape();
    await until(
      () =>
        !loadingRun.screenText().includes('COMMAND PALETTE') && loadingRun.screenText().includes('◆ DETAILS [ACTIVE]'),
      'palette closed and restored pane focus',
    );

    // Resolve live checks -> offers unlock in palette!
    resolveDelayed!(
      view([
        check('root', 'ok'),
        check('node', 'ok'),
        check('kits', 'info'),
        check('records', 'fail', { detail: '1 error', fix: iaFix(['validate'], 'none').fix }),
      ]),
    );
    await until(() => loadingRun.screenText().includes('Fix record errors'), 'live checks landed');

    // Open `/`, fuzzy search `ver` -> jump to `[4 Versions]` tab
    loadingRun.stdin.write('/');
    await until(() => loadingRun.screenText().includes('COMMAND PALETTE'), 'palette opened live');
    loadingRun.stdin.write('ver');
    await until(
      () => loadingRun.screenText().includes('[TAB]') && loadingRun.screenText().includes('Versions'),
      'filtered to Versions',
    );
    loadingRun.stdin.write('\r');
    await until(() => loadingRun.screenText().includes('[4 Versions'), 'jumped to Versions tab');

    // Open `/`, use ↓/↑ arrow navigation in text mode and fuzzy-search `fix rec` to launch offer inline!
    loadingRun.stdin.write('/');
    await until(() => loadingRun.screenText().includes('COMMAND PALETTE'), 'palette reopened');
    loadingRun.stdin.write('\x1b[B');
    await until(() => loadingRun.screenText().includes('› [TAB] Hosts'), 'down arrow moved palette selection');
    loadingRun.stdin.write('\x1b[A');
    await until(() => loadingRun.screenText().includes('› [TAB] Overview'), 'up arrow moved palette selection back');
    loadingRun.stdin.write('fix rec');
    await until(() => loadingRun.screenText().includes('› [ACT] Fix record errors'), 'fuzzy matched offer');
    loadingRun.stdin.write('\r');
    await until(() => loadingRun.screenText().includes('DONE'), 'launched offer from palette');
    expect(loadingRun.streamed).toHaveLength(1);
    expect(loadingRun.streamed[0]!.args.slice(1)).toEqual(['validate']);

    loadingRun.stdin.write('\r');
    await until(() => !loadingRun.screenText().includes('DONE'), 'closed modal');
    loadingRun.stdin.write('q');
    expect(await loadingRun.exit).toBe(0);
  });

  it('? Help modal: centered overlay restores prior focus on ? and Esc, scrolls, and quits on q', async () => {
    const run = launchInline();
    await until(() => run.screenText().includes('· Diagnostics'), 'loaded');
    run.stdin.write('\x1b[C');
    await until(() => run.screenText().includes('◆ DETAILS [ACTIVE]'), 'pane focused');

    // Open help, verify centered modal, close with `?` -> restores exact `'pane'` focus
    run.stdin.write('?');
    await until(
      () => run.screenText().includes('KEYBOARD SHORTCUTS') && run.screenText().includes('HELP'),
      'help modal opened',
    );
    run.stdin.write('\x1b[B');
    await settle();
    run.stdin.write('?');
    await until(
      () => !run.screenText().includes('KEYBOARD SHORTCUTS') && run.screenText().includes('◆ DETAILS [ACTIVE]'),
      '? closed help and restored pane focus',
    );

    // Open help again, close with `Esc` -> restores `'pane'` focus
    run.stdin.write('?');
    await until(() => run.screenText().includes('KEYBOARD SHORTCUTS'), 'help reopened');
    await run.sendEscape();
    await until(
      () => !run.screenText().includes('KEYBOARD SHORTCUTS') && run.screenText().includes('◆ DETAILS [ACTIVE]'),
      'Esc closed help and restored pane focus',
    );

    // Open help a third time, press `q` -> quits cleanly with 0
    run.stdin.write('?');
    await until(() => run.screenText().includes('KEYBOARD SHORTCUTS'), 'help opened before quit');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
  });

  it('Decision 2 E2E (preview-apply): queued Enter/y during slow preview are discarded by epoch barrier, bare Enter declines with 0 apply spawns; fresh y/yes + Enter applies, streams, reloads, and s prints scrollback', async () => {
    let releasePreview: ((res: { exitCode: number | null; aborted: boolean }) => void) | null = null;
    let previewOnLine: ((line: string, stream: 'stdout' | 'stderr') => void) | undefined;
    let collectCalls = 0;
    const calls: string[][] = [];

    const run = launchInline({
      collect: () => {
        collectCalls += 1;
        return view([
          check('root', 'ok'),
          check('plugin-claude', 'warn', {
            detail: 'plugin outdated',
            fix: iaFix(['host', 'claude', '--user', '--apply'], 'user').fix,
          }),
        ]);
      },
      spawnStreaming: (_file, args, options) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          previewOnLine = options.onLine;
          return new Promise((resolve) => {
            releasePreview = resolve;
          });
        }
        options.onLine?.('APPLIED_OK_LINE_1', 'stdout');
        options.onLine?.('APPLIED_OK_LINE_2', 'stdout');
        return Promise.resolve({ exitCode: 0, aborted: false });
      },
    });

    await until(() => run.screenText().includes('› ▲ Refresh Claude plugin'), 'offer ready');
    expect(collectCalls).toBe(1);

    // 1) Launch preview-apply; queue `\r` and `y` while preview is still running -> MUST be discarded!
    run.stdin.write('\r');
    await until(() => releasePreview !== null && run.screenText().includes('PREVIEWING'), 'preview running');
    expect(calls).toEqual([['host', 'claude', '--user']]);

    // Queue dangerous confirmation keys while preview is still in flight!
    run.stdin.write('\ry\r');
    await settle();
    for (let i = 0; i < 20; i += 1) previewOnLine?.(`preview-row-${String(i).padStart(2, '0')}`, 'stdout');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;

    await until(() => run.screenText().includes('CONFIRM WRITE'), 'entered confirming');
    // Confirm input MUST be empty (queued y/Enter discarded!) and zero apply calls spawned!
    expect(run.screenText()).toContain('Confirm: ▌');
    expect(run.screenText()).toContain('Type y or yes + Enter to apply');
    expect(calls).toHaveLength(1);

    // Scroll preview inside confirming modal via ↓ / PgDn while in text mode!
    run.stdin.write('\x1b[6~');
    await until(() => run.screenText().includes('preview-row-19'), 'scrolled preview during confirming');
    run.stdin.write('\x1b[5~');
    await until(() => run.screenText().includes('preview-row-00'), 'scrolled preview back up');

    // Bare Enter MUST decline with 0 apply spawns and 0 writes!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DECLINED'), 'bare Enter declined');
    expect(calls).toHaveLength(1);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined modal');

    // 2) Re-launch, let preview succeed, then type fresh `y` + Enter -> permits ONLY reviewed apply argv!
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'second preview running');
    previewOnLine?.('preview-for-apply', 'stdout');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'second confirm ready');
    run.stdin.write('y\r');
    await until(
      () => run.screenText().includes('DONE') && run.screenText().includes('APPLIED_OK_LINE_2'),
      'apply done',
    );
    expect(calls).toEqual([
      ['host', 'claude', '--user'],
      ['host', 'claude', '--user'],
      ['host', 'claude', '--user', '--apply', '--yes'],
    ]);
    // Non-blocking background reload triggered automatically once!
    await until(() => collectCalls === 2, 'background reload after apply');

    // Press `s` to print scrollback cleanly to normal screen, then any key returns to console!
    const beforeScrollback = run.terminal.out.length;
    run.stdin.write('s');
    await until(
      () => run.terminal.out.slice(beforeScrollback).includes('Press any key to return to the console.'),
      'scrollback printed',
    );
    const dumped = run.terminal.out.slice(beforeScrollback);
    expect(dumped).toContain('--- Preview ---');
    expect(dumped).toContain('preview-for-apply');
    expect(dumped).toContain('--- Output ---');
    expect(dumped).toContain('APPLIED_OK_LINE_1');
    run.stdin.write(' ');
    await until(() => run.terminal.out.slice(beforeScrollback).includes('\x1b[?1049h'), 'returned from scrollback');
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DONE'), 'closed execution modal');

    // 3) Re-launch and confirm with `yes` + Enter -> also approves ONLY reviewed apply argv!
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'third preview running');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'third confirm ready');
    run.stdin.write('yes\r');
    await until(() => run.screenText().includes('DONE'), 'yes approved and completed');
    expect(calls.at(-1)).toEqual(['host', 'claude', '--user', '--apply', '--yes']);
    await until(() => collectCalls === 3, 'reload after yes apply');

    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DONE'), 'closed modal');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 2 E2E (failed preview): confirmation never enables and y + Enter spawns nothing (0 writes)', async () => {
    const calls: string[][] = [];
    const run = launchInline({
      collect: () =>
        view([
          check('root', 'ok'),
          check('plugin-claude', 'warn', {
            detail: 'plugin outdated',
            fix: iaFix(['host', 'claude', '--user', '--apply'], 'user').fix,
          }),
        ]),
      spawnStreaming: async (_file, args, options) => {
        const argv = args.slice(1);
        calls.push(argv);
        options.onLine?.('preview error detail', 'stderr');
        return { exitCode: 1, aborted: false };
      },
    });
    await until(() => run.screenText().includes('› ▲ Refresh Claude plugin'), 'offer ready');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('PREVIEW FAILED'), 'preview failed shown');
    expect(run.screenText()).toContain('Preview failed. Confirmation is disabled and no writes were performed.');
    expect(run.screenText()).not.toContain('Confirm:');
    // Sending `y\r` must NEVER spawn apply; `y` is ignored and `\r` simply closes the modal!
    run.stdin.write('y\r');
    await until(() => !run.screenText().includes('PREVIEW FAILED'), 'modal closed cleanly');
    expect(calls).toEqual([['host', 'claude', '--user']]);
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 2 E2E (confirm-only): restore --apply and external program show exact operation/scope with 0 launches before consent, 0 on decline, 1 on fresh y + Enter', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const externalStep = externalFix([process.execPath, '-e', 'console.log("ext")'], 'repo').fix;
    const run = launchInline({
      collect: () =>
        view([
          check('root', 'ok'),
          check('generation', 'warn', { detail: 'lock drifted', fix: iaFix(['restore', '--apply'], 'repo').fix }),
          check('cli-version', 'warn', { detail: 'needs pin', fix: externalStep }),
        ]),
      spawnStreaming: async (file, args, options) => {
        calls.push({ file, args: [...args] });
        options.onLine?.('ran-confirmed', 'stdout');
        return { exitCode: 0, aborted: false };
      },
    });
    await until(() => run.screenText().includes('› ▲ Install dependencies'), 'offers loaded');

    // Offer 0: external confirm-only (`Install dependencies` / externalStep) -> 0 spawns before consent, 0 on Esc/n/bare Enter, 1 on y + Enter
    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'external confirm modal');
    expect(run.screenText()).toContain('Copy: external command');
    expect(run.screenText()).toContain('Writes: repo');
    expect(calls).toEqual([]);
    await run.sendEscape();
    await until(() => run.screenText().includes('DECLINED'), 'Esc declined external');
    expect(calls).toEqual([]);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed external declined');

    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'external confirm again');
    run.stdin.write('y\r');
    await until(() => run.screenText().includes('DONE'), 'external ran once');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(process.execPath);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DONE'), 'closed external done');

    // Offer 1: `ia restore --apply` confirm-only (`Re-lock`) -> 0 spawns on bare Enter & `n` + Enter, 1 on `y` + Enter with `--yes`
    run.stdin.write('j');
    await until(() => run.screenText().includes('› ▲ Re-lock'), 'selected Re-lock');
    calls.length = 0;

    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'restore confirm modal');
    expect(run.screenText()).toContain('ia restore --apply --yes');
    expect(run.screenText()).toContain('Writes: repo');
    expect(calls).toEqual([]);
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DECLINED'), 'bare Enter declined restore');
    expect(calls).toEqual([]);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed restore bare Enter');

    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'restore confirm for n');
    run.stdin.write('n\r');
    await until(() => run.screenText().includes('DECLINED'), 'n declined restore');
    expect(calls).toEqual([]);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed restore n');

    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'restore confirm for y');
    run.stdin.write('y\r');
    await until(() => run.screenText().includes('DONE'), 'restore ran once');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.slice(1)).toEqual(['restore', '--apply', '--yes']);

    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DONE'), 'closed restore done');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 2 E2E (immediate + real sleeping child Ctrl-C): immediate runs without prompt, and Ctrl-C terminates real child tree, sets cancelled, and restores terminal cleanly', async () => {
    const sleeper: Fix = {
      program: 'external',
      argv: [process.execPath, '-e', 'console.log("REAL_CHILD_ALIVE"); setTimeout(() => {}, 30000);'],
      flow: 'immediate',
      writesTo: 'none',
    };
    const run = launchInline({
      realChild: true,
      collect: () => view([check('root', 'ok'), check('records', 'fail', { detail: 'sleep test', fix: sleeper })]),
    });
    await until(() => run.screenText().includes('› ✖ Fix record errors'), 'offer ready');
    run.stdin.write('\r');
    // Immediate runs directly in RUNNING (never CONFIRM WRITE) and streams real child stdout!
    await until(
      () => run.screenText().includes('RUNNING') && run.screenText().includes('REAL_CHILD_ALIVE'),
      'real child streaming live',
      LONG,
    );
    expect(run.screenText()).not.toContain('CONFIRM WRITE');

    const startedCancel = Date.now();
    run.stdin.write('\x03');
    await until(() => run.screenText().includes('CANCELLED'), 'child cancelled cleanly', LONG);
    expect(Date.now() - startedCancel).toBeLessThan(8_000);

    run.stdin.write('\r');
    await until(() => !run.screenText().includes('CANCELLED'), 'closed cancelled modal');
    run.stdin.write('q');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
  }, 20_000);

  it('Decision 1 paste isolation across / palette, ? help, and inline confirming modal: delayed y\\r + split PASTE_END causes 0 writes/confirms, genuine input resumes after PASTE_END, and Ctrl-C cancels/exits without marker', async () => {
    let releasePreview: ((res: { exitCode: number | null; aborted: boolean }) => void) | null = null;
    const calls: string[][] = [];
    const run = launchInline({
      collect: () =>
        view([
          check('root', 'ok'),
          check('plugin-claude', 'warn', {
            detail: 'plugin outdated',
            fix: iaFix(['host', 'claude', '--user', '--apply'], 'user').fix,
          }),
        ]),
      spawnStreaming: (_file, args) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          return new Promise((resolve) => {
            releasePreview = resolve;
          });
        }
        return Promise.resolve({ exitCode: 0, aborted: false });
      },
    });
    await until(() => run.screenText().includes('› ▲ Refresh Claude plugin'), 'ready');

    // 1) `/` palette: start paste -> flush past timeout -> Ctrl-C closes palette keeping paste suppressed -> delayed `y\r` + split PASTE_END -> 0 spawns!
    run.stdin.write('/');
    await until(() => run.screenText().includes('COMMAND PALETTE'), 'palette opened');
    const t0 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t0, 'palette paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('\x03');
    await until(() => !run.screenText().includes('COMMAND PALETTE'), 'palette closed via Ctrl-C');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([]);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'palette paste cleared');
    expect(calls).toEqual([]);

    // 2) `?` help: start paste -> flush past timeout -> Ctrl-C closes help keeping paste suppressed -> delayed `y\r` + split PASTE_END -> 0 spawns!
    run.stdin.write('?');
    await until(() => run.screenText().includes('KEYBOARD SHORTCUTS'), 'help opened');
    const t1 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t1, 'help paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('\x03');
    await until(() => !run.screenText().includes('KEYBOARD SHORTCUTS'), 'help closed via Ctrl-C');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([]);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'help paste cleared');
    expect(calls).toEqual([]);

    // 3) Inline `'confirming'` modal: start paste during preview -> transition to confirming (decoder.mode='text') -> flush -> delayed `y\r` + split PASTE_END -> 0 writes, 0 confirms!
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'preview started');
    const t2 = run.timers.length;
    run.stdin.write('\x1b[200~y\r');
    await until(() => run.timers.length > t2, 'preview paste timer');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'entered confirming with active paste');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    // Flush past timeout -> abandoned; send delayed `y\r` and split PASTE_END (`\x1b[20` + `1~`) -> ZERO applies!
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([['host', 'claude', '--user']]);
    expect(run.screenText()).toContain('CONFIRM WRITE');
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'confirm paste cleared');
    expect(calls).toEqual([['host', 'claude', '--user']]);
    // Genuine input resumes immediately after PASTE_END: `n\r` declines cleanly!
    run.stdin.write('n\r');
    await until(() => run.screenText().includes('DECLINED'), 'genuine n declined after PASTE_END');
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined');

    // 4) Unterminated paste in `'confirming'` with NO PASTE_END ever arriving -> Ctrl-C declines, next Ctrl-C exits cleanly!
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'second preview started');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'second confirm ready');
    const t3 = run.timers.length;
    run.stdin.write('\x1b[200~stuck');
    await until(() => run.timers.length > t3, 'stuck confirm paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r');
    await settle();
    expect(calls).toEqual([
      ['host', 'claude', '--user'],
      ['host', 'claude', '--user'],
    ]);
    // First Ctrl-C cancels confirmation (0 writes); second Ctrl-C quits cleanly!
    run.stdin.write('\x03');
    await until(() => run.screenText().includes('DECLINED'), 'Ctrl-C declined stuck confirm');
    expect(calls).toHaveLength(2);
    run.stdin.write('\x03');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
  });

  it('scrollable Workspaces batch preview pane: PgUp/PgDn and pane-focused Up/Down clamp cleanly and re-clamp on resize', async () => {
    const base = scratch('console-m2-batch-preview-scroll');
    const cwd = join(base, 'outside');
    const home = join(base, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    const roots = Array.from({ length: 6 }, (_, index) => join(base, `ws${index}`));
    for (const root of roots) {
      mkdirSync(join(root, '.ia/src'), { recursive: true });
      spawnSync('git', ['init', '--quiet'], { cwd: root });
    }
    await trackWorkspaces(home, roots);

    const terminal = new FakeTerminal(100, 20);
    const stdin = new PassThrough();
    const hooks = fakeHooks(terminal);
    const exit = runConsole({
      io: terminal,
      input: stdin,
      env: { IA_HOME: home, NO_COLOR: '1' },
      cwd,
      packageRoot: RUNNING,
      version: '3.5.1',
      collect: () =>
        view([
          check('root', 'ok'),
          check('generation', 'warn', { detail: 'lock drifted', fix: iaFix(['restore', '--apply'], 'repo').fix }),
        ]),
      hooks,
    });

    await until(() => terminal.plainRows().some((line) => line.includes('Attention 6')), 'all 6 repos loaded', LONG);
    // Select all needing (`a`), jump to batch list (`b`), press Enter to open scrollable batch preview!
    stdin.write('a');
    await until(() => terminal.plainRows().some((line) => line.includes('BATCH ON 6 SELECTED')), 'selected all 6');
    stdin.write('b');
    await settle();
    stdin.write('\r');
    await until(
      () => terminal.plainRows().some((line) => line.includes('BATCH Re-lock WOULD')),
      'batch preview opened',
    );

    // Bottom line (`nothing is pushed; enter opens confirm`) is initially off-screen; PgDn scrolls preview without moving cursor!
    expect(paneSlice(terminal.plainRows()).some((line) => line.includes('nothing is pushed'))).toBe(false);
    for (let i = 0; i < 4; i += 1) {
      stdin.write('\x1b[6~');
      await settle();
    }
    await until(
      () => paneSlice(terminal.plainRows()).some((line) => line.includes('nothing is pushed')),
      'PgDn scrolled batch preview to bottom',
    );
    expect(terminal.plainRows().some((line) => line.includes('› Re-lock'))).toBe(true);

    // PgUp returns to top of preview
    for (let i = 0; i < 4; i += 1) {
      stdin.write('\x1b[5~');
      await settle();
    }
    await until(
      () => paneSlice(terminal.plainRows())[0]?.includes('BATCH Re-lock WOULD') === true,
      'PgUp scrolled batch preview to top',
    );

    // Focus preview pane (`→`), press Down past bottom -> clamps cleanly so single Up moves up by 1 row!
    stdin.write('\x1b[C');
    await until(() => terminal.plainRows().some((line) => line.includes('◆ PREVIEW [ACTIVE]')), 'preview pane focused');
    for (let i = 0; i < 60; i += 1) stdin.write('\x1b[B');
    await until(
      () => paneSlice(terminal.plainRows()).at(-1)?.includes('nothing is pushed') === true,
      'preview scrolled to exact bottom',
    );
    const beforeUp = terminal.frameCount;
    stdin.write('\x1b[A');
    await until(() => terminal.frameCount > beforeUp, 'single Up in preview pane');
    expect(paneSlice(terminal.plainRows()).at(-1)).not.toContain('nothing is pushed');

    // Resize taller (still overflowing at rows=24) -> re-clamps cleanly and bottom-then-single-Up moves up by 1!
    terminal.resize(100, 24);
    await settle();
    for (let i = 0; i < 40; i += 1) stdin.write('\x1b[B');
    await until(
      () => paneSlice(terminal.plainRows()).at(-1)?.includes('nothing is pushed') === true,
      'preview bottom after grow',
    );
    const beforeGrowUp = terminal.frameCount;
    stdin.write('\x1b[A');
    await until(() => terminal.frameCount > beforeGrowUp, 'single Up after grow');
    expect(paneSlice(terminal.plainRows()).at(-1)).not.toContain('nothing is pushed');

    // Resize tall enough to fit everything (rows=45) -> re-clamps offset to 0 so heading returns to row 0!
    terminal.resize(100, 45);
    await until(
      () => paneSlice(terminal.plainRows())[0]?.includes('BATCH Re-lock WOULD') === true,
      'preview re-clamped to 0 when non-overflowing',
    );

    terminal.resize(100, 20);
    await settle();
    stdin.write('\x1b[D');
    await until(() => terminal.plainRows().some((line) => line.includes('◆ WORKSPACES [ACTIVE]')), 'list refocused');

    stdin.write('q');
    expect(await exit).toBe(0);
  }, 25_000);
});

describe('M3: off-thread hostMatrix, Hosts tab, HostActionModal, Decision 2 execution, cached guard, and Decision 1 paste isolation', () => {
  it('loadState computes hostMatrix off-thread in DoctorWorkerPool and tolerates host-matrix errors cleanly', async () => {
    const ws = scratch('console-m3-worker-hosts');
    const home = join(ws, 'home');
    mkdirSync(join(ws, '.ia/src'), { recursive: true });
    mkdirSync(home, { recursive: true });
    const pool = createDoctorWorkerPool({ limit: 1 });
    try {
      const loaded = await loadState({
        cwd: ws,
        env: { IA_HOME: home, IA_NO_UPDATE_CHECK: '1' },
        packageRoot: RUNNING,
        version: '3.5.1',
        workerPool: pool,
      });
      expect(loaded.hostMatrix).not.toBeNull();
      expect(loaded.hostMatrix?.hosts.map((h) => h.id)).toEqual([
        'claude',
        'codex',
        'gemini',
        'antigravity',
        'copilot',
        'cursor',
      ]);
      expect(loaded.hostMatrix?.hosts.find((h) => h.id === 'cursor')?.status).toBe('planned');
      expect(loaded.hostMatrix?.hosts.find((h) => h.id === 'copilot')?.local.supported).toBe(false);
    } finally {
      await pool.close();
    }

    // Error tolerance: a failing host-matrix collector yields `hostMatrix: null` without failing `loadState`.
    const tolerant = await loadState({
      cwd: ws,
      env: { IA_HOME: home },
      packageRoot: RUNNING,
      version: '3.5.1',
      collect: () => view([check('root', 'ok')]),
      collectHosts: () => {
        throw new Error('simulated host read failure');
      },
    });
    expect(tolerant.root).toBe(realpathSync(ws));
    expect(tolerant.hostMatrix).toBeNull();
  }, 15_000);

  it('Tab 2 Hosts displays all 5 active hosts + Cursor (planned), scrolls detail inspector, and enforces capability scoping in HostActionModal', async () => {
    const run = launchInline({ columns: 140, rows: 24 });
    await until(() => run.screenText().includes('· Diagnostics'), 'overview loaded');

    // Jump to Tab 2 Hosts
    run.stdin.write('2');
    await until(
      () => run.screenText().includes('[2 Hosts]') && run.screenText().includes('◆ HOSTS [ACTIVE]'),
      'hosts tab active',
    );
    const initialHosts = run.screenText();
    for (const label of ['Claude Code', 'Codex', 'Gemini CLI', 'Google Antigravity', 'GitHub Copilot', 'Cursor']) {
      expect(initialHosts).toContain(label);
    }
    expect(initialHosts).toContain('planned');

    // Scroll right inspector pane via PgDn / PgUp and `→` + `↓`/`↑`, then re-clamp cleanly on resize
    run.stdin.write('\x1b[6~');
    await until(() => run.screenText().includes('AVAILABLE ACTIONS'), 'PgDn scrolled host detail inspector');
    run.stdin.write('\x1b[5~');
    await until(() => run.screenText().includes('COMMITTED BOOTSTRAP (recommended)'), 'PgUp returned inspector top');

    run.stdin.write('\x1b[C');
    await until(() => run.screenText().includes('◆ HOST DETAILS [ACTIVE]'), 'inspector pane focused');
    for (let i = 0; i < 30; i += 1) run.stdin.write('\x1b[B');
    await until(() => run.screenText().includes('Press Enter to choose an action'), 'scrolled inspector to bottom');
    run.terminal.resize(80, 20);
    await settle();
    run.terminal.resize(140, 24);
    await settle();
    run.stdin.write('\x1b[D');
    await until(() => run.screenText().includes('◆ HOSTS [ACTIVE]'), 'returned focus to hosts list');

    // 1. Claude Code (index 0): Committed Bootstrap (recommended) + Local + User Plugin (`--user`)
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Claude Code — Choose Action'), 'Claude HostActionModal opened');
    expect(run.screenText()).toContain('(Recommended)');
    expect(run.screenText()).toContain('ia host claude --commit');
    expect(run.screenText()).toContain('Register local workspace host');
    expect(run.screenText()).toContain('Install Claude user plugin');
    expect(run.screenText()).toContain('enter preview');
    // Move to Local action
    run.stdin.write('j');
    await until(() => run.screenText().includes('Command: ia host claude'), 'Claude local action selected');
    // Move to User Plugin action (`End`)
    run.stdin.write('\x1b[F');
    await until(
      () => run.screenText().includes('Command: ia host claude --user --apply'),
      'Claude user plugin action selected',
    );
    // `Esc` closes HostActionModal and restores exact `◆ HOSTS [ACTIVE]` focus
    await run.sendEscape();
    await until(
      () => !run.screenText().includes('Choose Action') && run.screenText().includes('◆ HOSTS [ACTIVE]'),
      'Esc closed Claude modal and restored focus',
    );

    // 2. Gemini CLI (index 2): Committed Bootstrap + Local, NEVER `--user`
    run.stdin.write('jj');
    await until(() => run.screenText().includes('Gemini CLI  [supported]'), 'selected Gemini CLI');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Gemini CLI — Choose Action'), 'Gemini HostActionModal opened');
    expect(run.screenText()).toContain('Set up committed bootstrap');
    expect(run.screenText()).toContain('Register local workspace host');
    expect(run.screenText()).not.toContain('--user');
    expect(run.screenText()).not.toContain('user plugin');
    // `q` closes modal cleanly (without exiting console) and restores focus
    run.stdin.write('q');
    await until(
      () => !run.screenText().includes('Choose Action') && run.screenText().includes('◆ HOSTS [ACTIVE]'),
      'q closed Gemini modal cleanly',
    );

    // 3. Google Antigravity (index 3): Committed Bootstrap + Local, NEVER `--user`
    run.stdin.write('j');
    await until(() => run.screenText().includes('Google Antigravity  [supported]'), 'selected Antigravity');
    run.stdin.write('\r');
    await until(
      () => run.screenText().includes('Google Antigravity — Choose Action'),
      'Antigravity HostActionModal opened',
    );
    expect(run.screenText()).toContain('Set up committed bootstrap');
    expect(run.screenText()).toContain('Register local workspace host');
    expect(run.screenText()).not.toContain('--user');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed Antigravity modal');

    // 4. GitHub Copilot (index 4): ONLY committed bootstrap actions (zero local/user actions)
    run.stdin.write('j');
    await until(() => run.screenText().includes('GitHub Copilot  [partial]'), 'selected Copilot');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('GitHub Copilot — Choose Action'), 'Copilot HostActionModal opened');
    expect(run.screenText()).toContain('1 action');
    expect(run.screenText()).toContain('ia host copilot --commit');
    expect(run.screenText()).not.toContain('Register local workspace host');
    expect(run.screenText()).not.toContain('--user');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed Copilot modal');

    // 5. Cursor (index 5): `planned` -> shows non-blocking status message, opens NO modal
    run.stdin.write('j');
    await until(() => run.screenText().includes('Cursor  [planned]'), 'selected Cursor');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Cursor: planned — no actions available'), 'Cursor planned message');
    expect(run.screenText()).not.toContain('Choose Action');
    expect(run.streamed).toEqual([]);

    run.stdin.write('q');
    expect(await run.exit).toBe(0);

    // 6. Outside any workspace: non-Claude hosts show `no workspace open for repo actions` (no modal); Claude still offers `--user`!
    const outsideBase = scratch('console-m3-outside');
    const outsideCwd = join(outsideBase, 'empty');
    mkdirSync(outsideCwd, { recursive: true });
    const outside = launchInline({
      cwd: outsideCwd,
      columns: 140,
      rows: 24,
      collect: () => view([check('node', 'ok')]),
    });
    await until(() => outside.screenText().includes('[6 Workspaces]'), 'outside started on Workspaces');
    outside.stdin.write('2');
    await until(() => outside.screenText().includes('◆ HOSTS [ACTIVE]'), 'outside switched to Hosts');
    // Move to Codex (index 1): outside workspace -> 0 actions -> clean message, no modal
    outside.stdin.write('j');
    await until(() => outside.screenText().includes('Codex  [partial]'), 'outside selected Codex');
    outside.stdin.write('\r');
    await until(
      () => outside.screenText().includes('Codex: no workspace open for repo actions'),
      'outside non-Claude message',
    );
    expect(outside.screenText()).not.toContain('Choose Action');
    // Back to Claude (index 0): still opens HostActionModal with user-plugin action!
    outside.stdin.write('k');
    await until(() => outside.screenText().includes('Claude Code  [supported]'), 'outside selected Claude');
    outside.stdin.write('\r');
    await until(() => outside.screenText().includes('Claude Code — Choose Action'), 'outside Claude modal opened');
    expect(outside.screenText()).toContain('ia host claude --user --apply');
    expect(outside.screenText()).not.toContain('--commit');
    await outside.sendEscape();
    await until(() => !outside.screenText().includes('Choose Action'), 'outside closed Claude modal');
    outside.stdin.write('q');
    expect(await outside.exit).toBe(0);
  });

  it('selecting a host action in HostActionModal launches Decision 2 inline preview -> bare Enter declines (0 writes) -> fresh y + Enter applies, streams, and reloads fresh hostMatrix', async () => {
    let copilotApplied = false;
    let hostCollectCalls = 0;
    const calls: string[][] = [];

    const run = launchInline({
      columns: 140,
      rows: 24,
      collectHosts: (root) => {
        hostCollectCalls += 1;
        const base = collectHostMatrix({
          root,
          env: { IA_HOME: root === null ? undefined : join(root, 'home') },
          version: '3.5.1',
          packageRoot: RUNNING,
        });
        if (!copilotApplied) return base;
        return {
          ...base,
          hosts: base.hosts.map((row) =>
            row.id !== 'copilot'
              ? row
              : {
                  ...row,
                  bootstrap: {
                    ...row.bootstrap,
                    state: 'current',
                    summary: 'current (@inventarch/mcp-door@3.5.1)',
                    pinnedDoorVersion: '3.5.1',
                  },
                },
          ),
        };
      },
      spawnStreaming: async (_file, args, options) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          options.onLine?.(`PREVIEW: write ${COPILOT_FOLDER}/copilot-instructions.md and .vscode/mcp.json`, 'stdout');
          return { exitCode: 0, aborted: false };
        }
        copilotApplied = true;
        options.onLine?.('APPLIED_COPILOT_BOOTSTRAP', 'stdout');
        return { exitCode: 0, aborted: false };
      },
    });

    await until(() => run.screenText().includes('· Diagnostics'), 'initial load ready');
    expect(hostCollectCalls).toBe(1);

    // Switch to Tab 2 Hosts, select GitHub Copilot (index 4), open HostActionModal
    run.stdin.write('2');
    await until(() => run.screenText().includes('◆ HOSTS [ACTIVE]'), 'hosts tab ready');
    run.stdin.write('jjjj');
    await until(() => run.screenText().includes('GitHub Copilot  [partial]'), 'selected Copilot');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('GitHub Copilot — Choose Action'), 'Copilot modal opened');

    // 1. Launch committed bootstrap -> preview -> bare Enter MUST decline with 0 apply spawns!
    run.stdin.write('\r');
    await until(
      () =>
        run.screenText().includes('CONFIRM WRITE') &&
        run.screenText().includes(`PREVIEW: write ${COPILOT_FOLDER}/copilot-instructions.md`),
      'Decision 2 inline preview completed and entered confirming',
    );
    expect(calls).toEqual([['host', 'copilot', '--commit']]);
    expect(copilotApplied).toBe(false);
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DECLINED'), 'bare Enter declined host action');
    expect(calls).toEqual([['host', 'copilot', '--commit']]);
    expect(copilotApplied).toBe(false);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined modal');

    // 2. Re-open HostActionModal -> launch committed bootstrap -> fresh `y` + Enter applies, streams, and reloads!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('GitHub Copilot — Choose Action'), 'reopened Copilot modal');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'second preview entered confirming');
    run.stdin.write('y\r');
    await until(
      () => run.screenText().includes('DONE') && run.screenText().includes('APPLIED_COPILOT_BOOTSTRAP'),
      'Copilot bootstrap applied and streamed',
    );
    expect(calls).toEqual([
      ['host', 'copilot', '--commit'],
      ['host', 'copilot', '--commit'],
      ['host', 'copilot', '--commit', '--apply', '--yes'],
    ]);
    await until(() => hostCollectCalls === 2, 'background reload refreshed hostMatrix');

    // Close execution modal -> updated `current` bootstrap status is rendered live!
    run.stdin.write('\r');
    await until(
      () =>
        !run.screenText().includes('DONE') &&
        run.screenText().includes('✔ current') &&
        run.screenText().includes('Pinned door: @inventarch/mcp-door@3.5.1'),
      'Hosts tab reflects reloaded current status',
    );

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('cached/loading state in Tab 2 Hosts shows loading placeholder and blocks HostActionModal and all host actions', async () => {
    let releaseDoctor: ((value: DoctorView) => void) | null = null;
    const run = launchInline({
      columns: 120,
      rows: 24,
      prepare: (root) => {
        writeConsoleCache(join(root, 'home'), [
          {
            root,
            updatedAt: '2026-11-03T00:00:00.000Z',
            repoVersion: '3.5.1',
            areas: [{ id: 'host', title: 'Host', status: 'warn', summary: 'cached drift' }],
            summaryClass: 'warning',
            counts: { ok: 1, warn: 1, fail: 0, unknown: 0, info: 0 },
          },
        ]);
      },
      collectAsync: () =>
        new Promise<DoctorView>((resolve) => {
          releaseDoctor = resolve;
        }),
    });

    await until(run.entered, 'immediate cached shell entered');
    await until(() => releaseDoctor !== null, 'live load pending');

    // Switch to Tab 2 Hosts while cached/loading
    run.stdin.write('2');
    await until(
      () => run.screenText().includes('[2 Hosts]') && run.screenText().includes('Inspecting hosts…'),
      'Hosts tab loading placeholder displayed',
    );
    expect(run.screenText()).toContain('Actions unlock when live inspection finishes.');
    expect(run.screenText()).not.toContain('2 Hosts !');

    // Pressing Enter (and moving + Enter) while cached/loading MUST NOT open HostActionModal or run any action
    run.stdin.write('\r');
    await settle();
    run.stdin.write('j\r');
    await settle();
    expect(run.screenText()).not.toContain('Choose Action');
    expect(run.screenText()).not.toContain('PREVIEWING');
    expect(run.screenText()).not.toContain('CONFIRM WRITE');
    expect(run.streamed).toEqual([]);

    // Release live checks -> Hosts matrix loads and Enter now opens HostActionModal cleanly
    releaseDoctor!(view([check('root', 'ok'), check('node', 'ok')]));
    await until(() => run.screenText().includes('Claude Code') && run.screenText().includes('Cursor'), 'hosts loaded');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Claude Code — Choose Action'), 'modal unlocked after live load');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed modal');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 1 paste isolation across HostActionModal: delayed y\\r + split PASTE_END causes 0 actions/writes, input resumes after marker, and Ctrl-C exits cleanly without marker', async () => {
    let releasePreview: ((res: { exitCode: number | null; aborted: boolean }) => void) | null = null;
    const calls: string[][] = [];
    const run = launchInline({
      columns: 120,
      rows: 24,
      spawnStreaming: (_file, args) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          return new Promise((resolve) => {
            releasePreview = resolve;
          });
        }
        return Promise.resolve({ exitCode: 0, aborted: false });
      },
    });
    await until(() => run.screenText().includes('· Diagnostics'), 'ready');

    run.stdin.write('2');
    await until(() => run.screenText().includes('◆ HOSTS [ACTIVE]'), 'hosts tab ready');

    // 1. Open HostActionModal -> complete paste containing `y\r` in keys mode is ignored (0 launches)
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Claude Code — Choose Action'), 'modal opened');
    run.stdin.write('\x1b[200~y\r\x1b[201~');
    await settle();
    expect(run.screenText()).toContain('Claude Code — Choose Action');
    expect(calls).toEqual([]);

    // 2. Start unterminated paste inside HostActionModal -> flush past timeout -> abandoned -> delayed `y\r` + split PASTE_END -> 0 actions/writes -> genuine input resumes!
    const t0 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t0, 'modal paste timer');
    run.timers.at(-1)!();
    await until(() => run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'paste suppressed shown in HostActionModal');
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([]);
    expect(run.screenText()).toContain('Claude Code — Choose Action');
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'modal paste suppression cleared');
    expect(calls).toEqual([]);

    // Genuine input resumes immediately after PASTE_END: move selection and close with Esc, then reopen and launch preview!
    run.stdin.write('j');
    await until(() => run.screenText().includes('Command: ia host claude'), 'genuine navigation resumed after marker');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'Esc closed modal after marker');

    // 3. Open HostActionModal -> Enter launches preview -> start paste during preview -> enters confirming with paste intact -> flush -> delayed `y\r` + split PASTE_END -> 0 applies!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Claude Code — Choose Action'), 'reopened modal');
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'preview started from HostActionModal');
    const t1 = run.timers.length;
    run.stdin.write('\x1b[200~y\r');
    await until(() => run.timers.length > t1, 'preview paste timer');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'entered confirming with active paste');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([['host', 'claude', '--commit']]);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'confirm paste cleared');
    expect(calls).toEqual([['host', 'claude', '--commit']]);
    run.stdin.write('n\r');
    await until(() => run.screenText().includes('DECLINED'), 'genuine n declined');
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined');

    // 4. Open HostActionModal -> unterminated paste with NO PASTE_END ever arriving -> Ctrl-C exits cleanly with 0 writes!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Claude Code — Choose Action'), 'opened modal for Ctrl-C exit');
    const t2 = run.timers.length;
    run.stdin.write('\x1b[200~never-ends');
    await until(() => run.timers.length > t2, 'stuck modal paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r');
    await settle();
    expect(calls).toEqual([['host', 'claude', '--commit']]);
    run.stdin.write('\x03');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
    expect(calls).toEqual([['host', 'claude', '--commit']]);
  });
});

describe('M4: off-thread versionsView, Versions tab, VersionActionModal, Decision 2 execution, cached guard, and Decision 1 paste isolation', () => {
  const preparePinnedWorkspace = (root: string, installedVersion = '3.12.0'): LocalCli => {
    mkdirSync(join(root, '.ia/src'), { recursive: true });
    mkdirSync(join(root, 'home'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@inventarch/cli': `^${installedVersion}` } }),
    );
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    const installed = join(root, 'node_modules/@inventarch/cli');
    mkdirSync(join(installed, 'dist'), { recursive: true });
    writeFileSync(
      join(installed, 'package.json'),
      JSON.stringify({ name: '@inventarch/cli', version: installedVersion, bin: { ia: './dist/bin.js' } }),
    );
    writeFileSync(join(installed, 'dist/bin.js'), '');
    return {
      packageRoot: realpathSync(installed),
      version: installedVersion,
      entry: realpathSync(join(installed, 'dist/bin.js')),
    };
  };

  it('loadState computes versionsView off-thread in DoctorWorkerPool and tolerates versions-view errors cleanly', async () => {
    const ws = scratch('console-m4-worker-versions');
    const home = join(ws, 'home');
    preparePinnedWorkspace(ws, '3.5.0');
    writeFileSync(
      join(ws, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          ia: { command: 'npx', args: ['-y', '@inventarch/mcp-door@3.5.0'] },
        },
      }),
    );
    const pool = createDoctorWorkerPool({ limit: 1 });
    try {
      const loaded = await loadState({
        cwd: ws,
        env: { IA_HOME: home, IA_NO_UPDATE_CHECK: '1' },
        packageRoot: RUNNING,
        version: '3.5.1',
        workerPool: pool,
      });
      expect(loaded.versionsView).not.toBeNull();
      expect(loaded.versionsView?.cliVersion).toBe('3.5.1');
      expect(loaded.versionsView?.layers.workspaceCli.declaredRange).toBe('^3.5.0');
      expect(loaded.versionsView?.layers.workspaceCli.installedVersion).toBe('3.5.0');
      expect(loaded.versionsView?.layers.workspaceCli.trustState).toBe('untrusted');
      expect(loaded.versionsView?.layers.mcpDoor.driftedCount).toBe(1);
      expect(loaded.versionsView?.actions.some((a) => a.id === 'workspace-cli-trust')).toBe(true);
      expect(loaded.versionsView?.actions.some((a) => a.id === 'mcp-door-sync:claude')).toBe(true);
    } finally {
      await pool.close();
    }

    // Error tolerance: a failing versions collector yields `versionsView: null` without failing `loadState`.
    const tolerant = await loadState({
      cwd: ws,
      env: { IA_HOME: home },
      packageRoot: RUNNING,
      version: '3.5.1',
      collect: () => view([check('root', 'ok')]),
      collectVersions: () => {
        throw new Error('simulated versions read failure');
      },
    });
    expect(tolerant.root).toBe(realpathSync(ws));
    expect(tolerant.versionsView).toBeNull();
  }, 15_000);

  it('Tab 4 Versions renders all 5 layers, scrolls detail inspector, and opens VersionActionModal showing explicit [repo]/[user]/[machine] scopes', async () => {
    const customVersions = (root: string | null): VersionsView => ({
      root,
      home: root === null ? null : join(root, 'home'),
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
          manifestPath: root === null ? null : join(root, 'package.json'),
          declaredRange: '^3.5.0',
          installedVersion: '3.5.0',
          installedPackageRoot: root === null ? null : join(root, 'node_modules/@inventarch/cli'),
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
          summary: '1 drifted (expected 3.5.1)',
        },
        pluginsNode: {
          status: 'warn',
          claudePluginState: 'outdated',
          claudePluginDetail: 'Materialized by ia 3.5.0; running 3.5.1.',
          nodeVersion: 'v22.23.4',
          platform: 'linux',
          arch: 'x64',
          targetSupported: true,
          summary: 'plugin outdated · Node v22.23.4',
        },
      },
      actions: [
        {
          id: 'global-cli-update',
          layer: 'global-cli',
          kind: 'global-cli-update',
          title: 'Update global CLI to 3.6.0',
          explain: 'Updates global @inventarch/cli on this machine.',
          recommended: true,
          steps: [externalFix(['npm', 'install', '--global', '@inventarch/cli@3.6.0'], 'machine').fix],
          writesTo: ['machine'],
          changes: ['this machine (global npm package)'],
        },
        {
          id: 'check-updates',
          layer: 'global-cli',
          kind: 'check-updates',
          title: 'Check for updates now',
          explain: 'Refreshes the IA home update cache.',
          recommended: false,
          steps: [{ program: 'external', argv: ['node', 'refresh-updates.js'], flow: 'immediate', writesTo: 'user' }],
          writesTo: ['user'],
          changes: ['your IA home (update cache)'],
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
          steps: [{ ...iaFix(['restore', '--apply'], 'repo').fix!, requires: 'repo-copy' }],
          writesTo: ['repo'],
          changes: ['this repo (.ia/)'],
        },
        {
          id: 'mcp-door-sync:claude',
          layer: 'mcp-door',
          kind: 'mcp-door-sync',
          title: 'Sync Claude Code MCP door to 3.5.1',
          explain: 'Updates .mcp.json to pin @inventarch/mcp-door@3.5.1.',
          recommended: true,
          steps: [iaFix(['host', 'claude', '--commit'], 'repo').fix!],
          writesTo: ['repo'],
          changes: ['CLAUDE.md', '.mcp.json'],
        },
        {
          id: 'user-plugin-refresh',
          layer: 'plugins-node',
          kind: 'user-plugin-refresh',
          title: 'Refresh Claude plugin',
          explain: 'Refreshes the Claude Code user plugin to match ia 3.5.1.',
          recommended: true,
          steps: [iaFix(['host', 'claude', '--user', '--apply'], 'user').fix!],
          writesTo: ['user'],
          changes: ['~/.claude plugin', 'your IA home'],
        },
      ],
    });

    const run = launchInline({ columns: 140, rows: 24, collectVersions: customVersions });
    await until(() => run.screenText().includes('· Diagnostics'), 'overview loaded');

    // Jump to Tab 4 Versions
    run.stdin.write('4');
    await until(
      () => run.screenText().includes('[4 Versions !4]') && run.screenText().includes('◆ VERSIONS [ACTIVE]'),
      'versions tab active',
    );
    const initialVersions = run.screenText();
    for (const label of ['Global CLI', 'Workspace CLI', 'Language Base', 'MCP Door Pins', 'Plugins & Node']) {
      expect(initialVersions).toContain(label);
    }
    expect(initialVersions).toContain('enter actions');

    // 1. Global CLI (index 0): modal displays explicit [machine] and [user] write scopes
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Global CLI — Choose Action'), 'Global CLI modal opened');
    expect(run.screenText()).toContain('[machine]');
    expect(run.screenText()).toContain('[user]');
    expect(run.screenText()).toContain('Writes: [machine]');
    expect(run.screenText()).toContain('npm install --global @inventarch/cli@3.6.0');
    expect(run.screenText()).toContain('enter preview');
    // Navigate via `j`, `PgDn`/`PgUp`, `Home`, and resize cleanly inside modal
    run.stdin.write('j');
    await until(() => run.screenText().includes('Writes: [user]'), 'moved to check-updates action');
    run.stdin.write('\x1b[5~');
    await until(() => run.screenText().includes('Writes: [machine]'), 'PgUp returned to first action');
    run.stdin.write('\x1b[6~');
    await until(() => run.screenText().includes('Writes: [user]'), 'PgDn moved to last action');
    run.terminal.resize(80, 20);
    await settle();
    run.terminal.resize(140, 24);
    await settle();
    run.stdin.write('\x1b[H');
    await until(() => run.screenText().includes('Writes: [machine]'), 'Home returned to first action');
    // Esc closes modal and restores `◆ VERSIONS [ACTIVE]` focus
    await run.sendEscape();
    await until(
      () => !run.screenText().includes('Choose Action') && run.screenText().includes('◆ VERSIONS [ACTIVE]'),
      'Esc closed Global CLI modal and restored focus',
    );

    // 2. Workspace CLI (index 1): scroll right inspector via PgDn/PgUp and `→` + arrows + resize, then open modal
    run.stdin.write('j');
    await until(() => run.screenText().includes('Workspace CLI  [warn]'), 'selected Workspace CLI');
    run.stdin.write('\x1b[6~');
    await until(() => run.screenText().includes('AVAILABLE ACTIONS'), 'PgDn scrolled versions detail inspector');
    run.stdin.write('\x1b[5~');
    await until(() => run.screenText().includes('WORKSPACE CLI PIN'), 'PgUp returned inspector top');

    run.stdin.write('\x1b[C');
    await until(() => run.screenText().includes('◆ VERSION DETAILS [ACTIVE]'), 'inspector focused');
    for (let i = 0; i < 30; i += 1) run.stdin.write('\x1b[B');
    await until(() => run.screenText().includes('Press Enter to choose an action'), 'scrolled inspector to bottom');
    run.terminal.resize(80, 20);
    await settle();
    run.terminal.resize(140, 24);
    await settle();
    run.stdin.write('\x1b[D');
    await until(() => run.screenText().includes('◆ VERSIONS [ACTIVE]'), 'returned focus to versions list');

    run.stdin.write('\r');
    await until(() => run.screenText().includes('Workspace CLI — Choose Action'), 'Workspace CLI modal opened');
    expect(run.screenText()).toContain('[user]');
    expect(run.screenText()).toContain('[repo]');
    expect(run.screenText()).toContain('ia versions trust --apply');
    run.stdin.write('\x1b[F');
    await until(() => run.screenText().includes('ia restore --apply'), 'End selected repo restore action');
    // `q` closes modal cleanly without quitting console
    run.stdin.write('q');
    await until(
      () => !run.screenText().includes('Choose Action') && run.screenText().includes('◆ VERSIONS [ACTIVE]'),
      'q closed Workspace CLI modal',
    );

    // 3. Language Base (index 2): 0 actions -> non-blocking status message, opens NO modal
    run.stdin.write('j');
    await until(() => run.screenText().includes('Language Base  [ok]'), 'selected Language Base');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Language Base: no actions available'), 'empty-action status message');
    expect(run.screenText()).not.toContain('Choose Action');
    expect(run.streamed).toEqual([]);

    // 4. MCP Door Pins (index 3): `[repo]` action
    run.stdin.write('j');
    await until(() => run.screenText().includes('MCP Door Pins  [warn]'), 'selected MCP Door Pins');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('MCP Door Pins — Choose Action'), 'MCP Door modal opened');
    expect(run.screenText()).toContain('Writes: [repo]');
    expect(run.screenText()).toContain('ia host claude --commit');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed MCP Door modal');

    // 5. Plugins & Node (index 4): `[user]` action
    run.stdin.write('j');
    await until(() => run.screenText().includes('Plugins & Node  [warn]'), 'selected Plugins & Node');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Plugins & Node — Choose Action'), 'Plugins & Node modal opened');
    expect(run.screenText()).toContain('Writes: [user]');
    expect(run.screenText()).toContain('ia host claude --user --apply');
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed Plugins & Node modal');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('launching Trust workspace CLI (ia versions trust --apply) from VersionActionModal runs Decision 2 preview -> bare Enter declines (0 writes) -> fresh y + Enter applies, streams, and reloads', async () => {
    let localCopy: LocalCli | null = null;
    let versionsCollectCalls = 0;
    const calls: string[][] = [];

    const run = launchInline({
      columns: 140,
      rows: 24,
      prepare: (root) => {
        localCopy = preparePinnedWorkspace(root, '3.5.0');
      },
      collectVersions: (root) => {
        versionsCollectCalls += 1;
        return collectVersionsView({
          root,
          env: { IA_HOME: root === null ? undefined : join(root, 'home'), IA_NO_UPDATE_CHECK: '1' },
          home: root === null ? null : join(root, 'home'),
          packageRoot: RUNNING,
          version: '3.5.1',
          committed: () => false,
          refreshNow: null,
        });
      },
      spawnStreaming: async (_file, args, options) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          options.onLine?.('PREVIEW: grant workspace CLI handoff trust for @inventarch/cli 3.5.0', 'stdout');
          return { exitCode: 0, aborted: false };
        }
        grantWorkspaceTrust(join(run.root, 'home'), run.root, localCopy!);
        options.onLine?.('TRUSTED_WORKSPACE_CLI_3_5_0', 'stdout');
        return { exitCode: 0, aborted: false };
      },
    });

    await until(() => run.screenText().includes('· Diagnostics'), 'initial load ready');
    expect(versionsCollectCalls).toBe(1);

    // Switch to Tab 4 Versions, select Workspace CLI (index 1), open VersionActionModal
    run.stdin.write('4');
    await until(() => run.screenText().includes('◆ VERSIONS [ACTIVE]'), 'versions tab ready');
    run.stdin.write('j');
    await until(() => run.screenText().includes('Untrusted [untrusted]'), 'Workspace CLI untrusted shown');
    run.stdin.write('\r');
    await until(
      () =>
        run.screenText().includes('Workspace CLI — Choose Action') &&
        run.screenText().includes('Trust workspace CLI (3.5.0)') &&
        run.screenText().includes('ia versions trust --apply'),
      'VersionActionModal opened with Trust workspace CLI selected',
    );

    // 1. Launch Trust workspace CLI -> real read-only preview (`versions trust`) -> bare Enter declines with 0 writes!
    run.stdin.write('\r');
    await until(
      () =>
        run.screenText().includes('CONFIRM WRITE') &&
        run.screenText().includes('PREVIEW: grant workspace CLI handoff trust for @inventarch/cli 3.5.0'),
      'Decision 2 inline preview completed and entered confirming',
    );
    expect(calls).toEqual([['versions', 'trust']]);
    expect(existsSync(join(run.root, 'home', 'config.json'))).toBe(false);
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DECLINED'), 'bare Enter declined trust apply');
    expect(calls).toEqual([['versions', 'trust']]);
    expect(existsSync(join(run.root, 'home', 'config.json'))).toBe(false);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined modal');

    // 2. Re-open VersionActionModal -> launch Trust workspace CLI -> fresh `y` + Enter applies, streams, and reloads!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Workspace CLI — Choose Action'), 'reopened Workspace CLI modal');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'second preview entered confirming');
    run.stdin.write('y\r');
    await until(
      () => run.screenText().includes('DONE') && run.screenText().includes('TRUSTED_WORKSPACE_CLI_3_5_0'),
      'trust applied and streamed',
    );
    expect(calls).toEqual([
      ['versions', 'trust'],
      ['versions', 'trust'],
      ['versions', 'trust', '--apply', '--yes'],
    ]);
    expect(existsSync(join(run.root, 'home', 'config.json'))).toBe(true);
    await until(() => versionsCollectCalls === 2, 'background reload refreshed versionsView');

    // Close execution modal -> updated `Trusted in IA home [trusted-in-home]` state is rendered live!
    run.stdin.write('\r');
    await until(
      () => !run.screenText().includes('DONE') && run.screenText().includes('Trusted in IA home [trusted-in-home]'),
      'Versions tab reflects reloaded trusted-in-home state',
    );

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('cached/loading state in Tab 4 Versions shows loading placeholder and blocks VersionActionModal and all version actions', async () => {
    let releaseDoctor: ((value: DoctorView) => void) | null = null;
    const run = launchInline({
      columns: 120,
      rows: 24,
      prepare: (root) => {
        preparePinnedWorkspace(root, '3.5.0');
        writeConsoleCache(join(root, 'home'), [
          {
            root,
            updatedAt: '2026-11-03T00:00:00.000Z',
            repoVersion: '3.5.0',
            areas: [{ id: 'cli', title: 'CLI', status: 'warn', summary: 'cached pin warning' }],
            summaryClass: 'warning',
            counts: { ok: 1, warn: 1, fail: 0, unknown: 0, info: 0 },
          },
        ]);
      },
      collectAsync: () =>
        new Promise<DoctorView>((resolve) => {
          releaseDoctor = resolve;
        }),
    });

    await until(run.entered, 'immediate cached shell entered');
    await until(() => releaseDoctor !== null, 'live load pending');

    // Switch to Tab 4 Versions while cached/loading
    run.stdin.write('4');
    await until(
      () => run.screenText().includes('[4 Versions]') && run.screenText().includes('Inspecting versions…'),
      'Versions tab loading placeholder displayed',
    );
    expect(run.screenText()).toContain('Actions unlock when live inspection finishes.');
    expect(run.screenText()).not.toContain('4 Versions !');

    // Pressing Enter (and moving + Enter) while cached/loading MUST NOT open VersionActionModal or run any action
    run.stdin.write('\r');
    await settle();
    run.stdin.write('j\r');
    await settle();
    expect(run.screenText()).not.toContain('Choose Action');
    expect(run.screenText()).not.toContain('PREVIEWING');
    expect(run.screenText()).not.toContain('CONFIRM WRITE');
    expect(run.streamed).toEqual([]);

    // Release live checks -> Versions layers load and Enter on Workspace CLI now opens VersionActionModal cleanly
    releaseDoctor!(view([check('root', 'ok'), check('node', 'ok')]));
    await until(
      () => run.screenText().includes('Global CLI') && run.screenText().includes('Workspace CLI'),
      'versions loaded',
    );
    run.stdin.write('j');
    await until(() => run.screenText().includes('Workspace CLI  [warn]'), 'selected Workspace CLI after load');
    run.stdin.write('\r');
    await until(
      () => run.screenText().includes('Workspace CLI — Choose Action'),
      'VersionActionModal unlocked after live load',
    );
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed modal');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 1 paste isolation across VersionActionModal: open/close preserves paste state, delayed y\\r + split PASTE_END causes 0 writes, input resumes after marker, and Ctrl-C exits cleanly without marker', async () => {
    let releasePreview: ((res: { exitCode: number | null; aborted: boolean }) => void) | null = null;
    const calls: string[][] = [];
    const run = launchInline({
      columns: 120,
      rows: 24,
      prepare: (root) => {
        preparePinnedWorkspace(root, '3.5.0');
      },
      spawnStreaming: (_file, args) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          return new Promise((resolve) => {
            releasePreview = resolve;
          });
        }
        return Promise.resolve({ exitCode: 0, aborted: false });
      },
    });
    await until(() => run.screenText().includes('· Diagnostics'), 'ready');

    run.stdin.write('4');
    await until(() => run.screenText().includes('◆ VERSIONS [ACTIVE]'), 'versions tab ready');
    run.stdin.write('j');
    await until(() => run.screenText().includes('Workspace CLI  [warn]'), 'selected Workspace CLI');

    // 1. Open VersionActionModal -> complete paste containing `y\r` in keys mode is ignored (0 launches)
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Workspace CLI — Choose Action'), 'modal opened');
    run.stdin.write('\x1b[200~y\r\x1b[201~');
    await settle();
    expect(run.screenText()).toContain('Workspace CLI — Choose Action');
    expect(calls).toEqual([]);

    // 2. Start unterminated paste inside VersionActionModal -> flush past timeout -> delayed `y\r` + split PASTE_END -> 0 writes, genuine input resumes!
    const t0 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t0, 'modal paste timer');
    run.timers.at(-1)!();
    await until(
      () => run.screenText().includes(PASTE_SUPPRESSED_UNICODE),
      'paste suppressed shown in VersionActionModal',
    );
    // Delayed `y\r`, `q`, and split PASTE_END must neither launch nor close modal while paste is suppressed!
    run.stdin.write('y\rq\x1b[20');
    await settle();
    expect(calls).toEqual([]);
    expect(run.screenText()).toContain('Workspace CLI — Choose Action');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    // Complete split PASTE_END -> suppression clears with 0 writes and genuine input resumes immediately!
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'modal paste suppression cleared');
    expect(calls).toEqual([]);
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'Esc closed modal after PASTE_END');

    // 3. Open VersionActionModal -> Enter launches preview -> start paste during preview -> enters confirming with paste intact -> flush -> delayed `y\r` + split PASTE_END -> 0 applies!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Workspace CLI — Choose Action'), 'reopened modal');
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'preview started from VersionActionModal');
    const t1 = run.timers.length;
    run.stdin.write('\x1b[200~y\r');
    await until(() => run.timers.length > t1, 'preview paste timer');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'entered confirming with active paste');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([['versions', 'trust']]);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'confirm paste cleared');
    expect(calls).toEqual([['versions', 'trust']]);
    run.stdin.write('n\r');
    await until(() => run.screenText().includes('DECLINED'), 'genuine n declined');
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined');

    // 4. Unterminated paste inside VersionActionModal with NO PASTE_END ever arriving -> Ctrl-C exits cleanly with 0 writes!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Workspace CLI — Choose Action'), 'opened modal for Ctrl-C exit');
    const t2 = run.timers.length;
    run.stdin.write('\x1b[200~never-ends');
    await until(() => run.timers.length > t2, 'stuck modal paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r');
    await settle();
    expect(calls).toEqual([['versions', 'trust']]);
    run.stdin.write('\x03');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
    expect(calls).toEqual([['versions', 'trust']]);
  });
});

describe('M5: off-thread kitsView, Kits tab, Installed/Catalog + filter, KitActionModal, Decision 2 execution, cached guard, and Decision 1 paste isolation', () => {
  const makeM5KitsFixture = (
    root: string | null,
    options: { readonly designInstalled?: boolean; readonly includeEmptyActionUnit?: boolean } = {},
  ): KitsView => {
    const designInstalled = options.designInstalled === true;
    const bindAction: KitAction = {
      id: 'bind:inventarch/ia-method',
      kind: 'bind',
      targetId: 'inventarch/ia-method',
      title: 'Bind recommendations',
      explain: 'Binds available recommended keys while preserving occupied conflicts.',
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
    const installAndBindDesign: KitAction = {
      id: 'install-and-bind:local/design-helper',
      kind: 'install-and-bind',
      targetId: 'local/design-helper',
      title: 'Install & Bind (two-phase)',
      explain: 'Installs local/design-helper and binds verified recommendations without overwriting occupied keys.',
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
    const installOnlyDesign: KitAction = {
      id: 'install:local/design-helper',
      kind: 'install',
      targetId: 'local/design-helper',
      title: 'Install only',
      explain: 'Installs local/design-helper into this workspace without modifying .ia/bindings.json.',
      recommended: false,
      steps: [
        {
          program: 'ia',
          argv: ['kit', 'install', 'local/design-helper@0.4.2'],
          flow: 'preview-apply',
          writesTo: 'repo',
        },
      ],
      writesTo: ['repo'],
      changes: ['this repo (.ia/distributions.lock.json)'],
    };

    return {
      root,
      home: root === null ? '/srv/ia-home' : join(root, 'home'),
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
          sourceDetail: 'npm package @inventarch/public-kits@1.2.0 (2 kits)',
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
          actions: options.includeEmptyActionUnit
            ? []
            : [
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
        ...(designInstalled
          ? [
              {
                id: 'local/design-helper',
                version: '0.4.2',
                kind: 'release' as const,
                status: 'ok' as const,
                summary: 'direct release, 1 bound',
                members: [
                  {
                    id: 'local/design-helper',
                    version: '0.4.2',
                    hosted: false,
                    boundKeys: ['work.design'],
                    recommendedKeys: ['work.design'],
                    conflictKeys: [],
                    warning: null,
                  },
                ],
                sourceDetail: 'direct release lock pin',
                updateAvailable: null,
                actions: [
                  {
                    id: 'remove:local/design-helper',
                    kind: 'remove' as const,
                    targetId: 'local/design-helper',
                    title: 'Remove',
                    explain: 'Removes local/design-helper.',
                    recommended: false,
                    steps: [
                      {
                        program: 'ia' as const,
                        argv: ['kit', 'remove', 'local/design-helper'],
                        flow: 'preview-apply' as const,
                        writesTo: 'repo' as const,
                      },
                    ],
                    writesTo: ['repo' as const],
                    changes: ['this repo (.ia/distributions.lock.json)'],
                  },
                ],
              },
            ]
          : []),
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
          summary: 'Official InventArch public kits npm package',
          recommendedKeys: ['work.plan'],
          actions: [updateAction],
        },
        {
          id: 'local/design-helper',
          title: 'Design Helper Kit',
          version: '0.4.2',
          origin: 'home',
          installed: designInstalled,
          installSpec: 'local/design-helper@0.4.2',
          kind: 'release',
          summary: 'Local design system kit in IA home',
          recommendedKeys: ['work.review'],
          actions: designInstalled ? [] : [installAndBindDesign, installOnlyDesign],
        },
        {
          id: 'cached/audit-kit',
          title: 'Cached Audit Kit',
          version: '1.1.0',
          origin: 'cache',
          installed: false,
          installSpec: 'cached/audit-kit@1.1.0',
          kind: 'release',
          summary: 'Cached verification archive in workspace cache',
          recommendedKeys: ['knowledge.audit'],
          actions: [],
        },
      ],
      unknownCollections: [],
      bindings: {
        exists: root !== null,
        path: root === null ? null : join(root, '.ia', 'bindings.json'),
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
      attentionCount: 2,
    };
  };

  it('loadState computes kitsView off-thread in DoctorWorkerPool and tolerates kits-view errors cleanly', async () => {
    const ws = scratch('console-m5-worker-kits');
    const home = join(ws, 'home');
    mkdirSync(join(ws, '.ia/src'), { recursive: true });
    mkdirSync(join(home, 'kits', 'acme-helper', '0.2.0', '.ia'), { recursive: true });
    writeFileSync(
      join(home, 'kits', 'acme-helper', '0.2.0', '.ia', 'release.json'),
      JSON.stringify({ id: 'acme/helper', version: '0.2.0', title: 'Acme Helper', description: 'Local home kit' }),
    );
    writeFileSync(
      join(ws, '.ia', 'bindings.json'),
      JSON.stringify({
        format: 1,
        bindings: {
          'work.plan': { kit: 'missing/kit', capability: 'plan' },
        },
      }),
    );

    const pool = createDoctorWorkerPool({ limit: 1 });
    try {
      const loaded = await loadState({
        cwd: ws,
        env: { IA_HOME: home, IA_NO_UPDATE_CHECK: '1' },
        packageRoot: RUNNING,
        version: '3.5.1',
        workerPool: pool,
      });
      expect(loaded.kitsView).not.toBeNull();
      expect(loaded.kitsView?.root).toBe(realpathSync(ws));
      expect(loaded.kitsView?.bindings.exists).toBe(true);
      expect(loaded.kitsView?.bindings.conflictCount).toBe(1);
      expect(loaded.kitsView?.catalog.some((c) => c.id === '@inventarch/public-kits')).toBe(true);
      expect(loaded.kitsView?.catalog.some((c) => c.id === 'acme/helper' && c.origin === 'home')).toBe(true);
    } finally {
      await pool.close();
    }

    // Error tolerance: a failing kits collector yields `kitsView: null` without failing `loadState`.
    const tolerant = await loadState({
      cwd: ws,
      env: { IA_HOME: home },
      packageRoot: RUNNING,
      version: '3.5.1',
      collect: () => view([check('root', 'ok')]),
      collectKits: () => {
        throw new Error('simulated kits read failure');
      },
    });
    expect(tolerant.root).toBe(realpathSync(ws));
    expect(tolerant.kitsView).toBeNull();
  }, 15_000);

  it('Tab 3 Kits supports Installed/Catalog switching, inline filter editing (q/j/k/? edit text and leave restores nav), and inspector scrolling', async () => {
    const run = launchInline({
      columns: 140,
      rows: 22,
      collectKits: (root) => makeM5KitsFixture(root, { includeEmptyActionUnit: true }),
    });
    await until(() => run.screenText().includes('· Diagnostics'), 'overview loaded');

    // Jump to Tab 3 Kits -> shows `!2` badge and Installed section active
    run.stdin.write('3');
    await until(
      () =>
        run.screenText().includes('[3 Kits !2]') &&
        run.screenText().includes('◆ INSTALLED KITS [ACTIVE]') &&
        run.screenText().includes('[Installed (2)]  Catalog (3)'),
      'kits tab installed view active',
    );
    expect(run.screenText()).toContain('s view');
    expect(run.screenText()).toContain('f filter');
    expect(run.screenText()).toContain('enter actions');

    // Scroll right inspector pane via PgDn/PgUp and `→` + arrows + resize, then return focus to list
    run.stdin.write('\x1b[6~');
    await until(() => run.screenText().includes('AVAILABLE ACTIONS'), 'PgDn scrolled kit detail inspector');
    run.stdin.write('\x1b[5~');
    await until(() => run.screenText().includes('MEMBERS (2)'), 'PgUp returned inspector top');

    run.stdin.write('\x1b[C');
    await until(() => run.screenText().includes('◆ KIT DETAILS [ACTIVE]'), 'inspector focused');
    for (let i = 0; i < 30; i += 1) run.stdin.write('\x1b[B');
    await until(() => run.screenText().includes('Press Enter to choose an action'), 'scrolled inspector to bottom');
    run.terminal.resize(80, 20);
    await settle();
    run.terminal.resize(140, 22);
    await settle();
    run.stdin.write('\x1b[D');
    await until(() => run.screenText().includes('◆ INSTALLED KITS [ACTIVE]'), 'returned focus to installed list');

    // Move to hosted row (index 1, configured with 0 actions) -> Enter shows clear status message, no modal
    run.stdin.write('j');
    await until(() => run.screenText().includes('HOSTED KIT NOTICE'), 'selected hosted unit');
    run.stdin.write('\r');
    await until(
      () => run.screenText().includes('cloud/hosted-review@2.0.0: no actions available'),
      '0-action status message shown',
    );
    expect(run.screenText()).not.toContain('Choose Action');

    // Switch Installed -> Catalog via `s`
    run.stdin.write('s');
    await until(
      () =>
        run.screenText().includes('Installed (2)  [Catalog (3)]') &&
        run.screenText().includes('◆ KIT CATALOG [ACTIVE]') &&
        run.screenText().includes('Design Helper Kit'),
      'switched to catalog view',
    );

    // Open inline Kits filter (`f`): typing `q`, `j`, `k`, `?` edits the filter text instead of quitting/moving/opening help!
    run.stdin.write('f');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Filter kits: ▌') === true, 'filter prompt opened');
    run.stdin.write('qjk?');
    await until(
      () =>
        run.terminal.plainRows().at(-1)?.includes('Filter kits: qjk?▌') === true &&
        run.screenText().includes('NO MATCHES'),
      'shortcut keys typed into filter buffer',
    );
    expect(run.hooks.exits).toEqual([]);
    expect(run.screenText()).not.toContain('KEYBOARD SHORTCUTS');

    // Clear with Ctrl-U, type `design`, press Enter -> commits filter and restores navigation!
    run.stdin.write('\x15design');
    await until(
      () =>
        run.terminal.plainRows().at(-1)?.includes('Filter kits: design▌') === true &&
        run.screenText().includes('Design Helper Kit') &&
        !run.screenText().includes('Cached Audit Kit'),
      'live filter matched Design Helper Kit',
    );
    run.stdin.write('\r');
    await until(
      () =>
        !run.terminal.plainRows().at(-1)!.includes('Filter kits:') &&
        run.screenText().includes('filter: "design"') &&
        run.screenText().includes('Design Helper Kit'),
      'committed filter and closed prompt',
    );

    // Reopen filter, type junk, press Esc -> cancels edits back to `"design"`
    run.stdin.write('f');
    await until(() => run.terminal.plainRows().at(-1)?.includes('Filter kits: design▌') === true, 'filter reopened');
    run.stdin.write('zzz');
    await until(() => run.screenText().includes('NO MATCHES'), 'temp edit showed no matches');
    await run.sendEscape();
    await until(
      () =>
        !run.terminal.plainRows().at(-1)!.includes('Filter kits:') &&
        run.screenText().includes('filter: "design"') &&
        run.screenText().includes('Design Helper Kit'),
      'Esc restored previous committed filter',
    );

    // Esc in Kits list clears active filter; then normal `j` navigation and `s` toggle work cleanly!
    await run.sendEscape();
    await until(
      () => !run.screenText().includes('filter: "design"') && run.screenText().includes('Cached Audit Kit'),
      'Esc cleared active filter in Kits list',
    );
    run.stdin.write('j');
    await until(() => run.screenText().includes('Design Helper Kit  [home]'), 'navigation restored after filter');
    run.stdin.write('s');
    await until(() => run.screenText().includes('[Installed (2)]  Catalog (3)'), 'toggled back to Installed');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('KitActionModal routes chosen KitAction through Decision 2 inline preview -> bare Enter declines (0 writes) -> fresh y + Enter applies, streams, and reloads fresh kitsView', async () => {
    let designInstalled = false;
    let kitsCollectCalls = 0;
    const calls: string[][] = [];

    const run = launchInline({
      columns: 140,
      rows: 24,
      collectKits: (root) => {
        kitsCollectCalls += 1;
        return makeM5KitsFixture(root, { designInstalled });
      },
      spawnStreaming: async (_file, args, options) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          options.onLine?.('PREVIEW: install local/design-helper@0.4.2 and bind unconflicted keys', 'stdout');
          return { exitCode: 0, aborted: false };
        }
        designInstalled = true;
        options.onLine?.('APPLIED_KIT_INSTALL_BIND', 'stdout');
        return { exitCode: 0, aborted: false };
      },
    });

    await until(() => run.screenText().includes('· Diagnostics'), 'initial load ready');
    expect(kitsCollectCalls).toBe(1);

    // Switch to Tab 3 Kits -> Catalog (`s`) -> select Design Helper Kit (`j`) -> open KitActionModal (`Enter`)
    run.stdin.write('3');
    await until(() => run.screenText().includes('◆ INSTALLED KITS [ACTIVE]'), 'kits tab ready');
    run.stdin.write('s');
    await until(() => run.screenText().includes('◆ KIT CATALOG [ACTIVE]'), 'catalog view ready');
    run.stdin.write('j');
    await until(() => run.screenText().includes('Design Helper Kit  [home]'), 'selected Design Helper Kit');
    run.stdin.write('\r');
    await until(
      () =>
        run.screenText().includes('Design Helper Kit — Choose Action') &&
        run.screenText().includes('[1 conflict]') &&
        run.screenText().includes('Occupied: work.review') &&
        run.screenText().includes('Install & Bind (two-phase)') &&
        run.screenText().includes('ia kit install local/design-helper@0.4.2 --bind'),
      'KitActionModal opened with conflict banner and two-phase action',
    );

    // Navigate actions inside KitActionModal (`j`, `k`, `End`, `Home`, `PgDn`, `PgUp`, resize)
    run.stdin.write('j');
    await until(
      () =>
        run.screenText().includes('Command: ia kit install local/design-helper@0.4.2') &&
        !run.screenText().includes('Command: ia kit install local/design-helper@0.4.2 --bind'),
      'moved to Install only action',
    );
    run.stdin.write('\x1b[H');
    await until(
      () => run.screenText().includes('Command: ia kit install local/design-helper@0.4.2 --bind'),
      'Home returned to Install & Bind action',
    );

    // 1. Launch Install & Bind -> preview -> bare Enter declines with 0 apply writes!
    run.stdin.write('\r');
    await until(
      () =>
        run.screenText().includes('CONFIRM WRITE') &&
        run.screenText().includes('PREVIEW: install local/design-helper@0.4.2 and bind unconflicted keys'),
      'Decision 2 inline preview completed and entered confirming',
    );
    expect(calls).toEqual([['kit', 'install', 'local/design-helper@0.4.2', '--bind']]);
    expect(designInstalled).toBe(false);
    run.stdin.write('\r');
    await until(() => run.screenText().includes('DECLINED'), 'bare Enter declined kit action');
    expect(calls).toEqual([['kit', 'install', 'local/design-helper@0.4.2', '--bind']]);
    expect(designInstalled).toBe(false);
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined modal');

    // 2. Re-open KitActionModal -> launch Install & Bind -> fresh `y` + Enter applies, streams, and reloads!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('Design Helper Kit — Choose Action'), 'reopened KitActionModal');
    run.stdin.write('\r');
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'second preview entered confirming');
    run.stdin.write('y\r');
    await until(
      () => run.screenText().includes('DONE') && run.screenText().includes('APPLIED_KIT_INSTALL_BIND'),
      'kit install & bind applied and streamed',
    );
    expect(calls).toEqual([
      ['kit', 'install', 'local/design-helper@0.4.2', '--bind'],
      ['kit', 'install', 'local/design-helper@0.4.2', '--bind'],
      ['kit', 'install', 'local/design-helper@0.4.2', '--bind', '--apply', '--yes'],
    ]);
    await until(() => kitsCollectCalls === 2, 'background reload refreshed kitsView');

    // Close execution modal -> updated `[Installed (3)]` count and `[installed]` catalog state are rendered live!
    run.stdin.write('\r');
    await until(
      () =>
        !run.screenText().includes('DONE') &&
        run.screenText().includes('Installed (3)  [Catalog (3)]') &&
        run.screenText().includes('Design Helper Kit  [installed]'),
      'Kits tab reflects reloaded installed kit state',
    );

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('cached/loading state in Tab 3 Kits shows loading placeholder and blocks KitActionModal and all kit actions', async () => {
    let releaseDoctor: ((value: DoctorView) => void) | null = null;
    const run = launchInline({
      columns: 120,
      rows: 24,
      prepare: (root) => {
        writeConsoleCache(join(root, 'home'), [
          {
            root,
            updatedAt: '2026-11-03T00:00:00.000Z',
            repoVersion: '3.5.1',
            areas: [{ id: 'kits', title: 'Kits', status: 'warn', summary: 'cached kit update' }],
            summaryClass: 'warning',
            counts: { ok: 1, warn: 1, fail: 0, unknown: 0, info: 0 },
          },
        ]);
      },
      collectAsync: () =>
        new Promise<DoctorView>((resolve) => {
          releaseDoctor = resolve;
        }),
      collectKits: (root) => makeM5KitsFixture(root),
    });

    await until(run.entered, 'immediate cached shell entered');
    await until(() => releaseDoctor !== null, 'live load pending');

    // Switch to Tab 3 Kits while cached/loading
    run.stdin.write('3');
    await until(
      () => run.screenText().includes('[3 Kits]') && run.screenText().includes('Inspecting kits…'),
      'Kits tab loading placeholder displayed',
    );
    expect(run.screenText()).toContain('Actions unlock when inspection finishes.');
    expect(run.screenText()).not.toContain('3 Kits !');

    // Pressing Enter (and toggling / moving + Enter) while cached/loading MUST NOT open KitActionModal or run any action
    run.stdin.write('\r');
    await settle();
    run.stdin.write('s\r');
    await settle();
    expect(run.screenText()).not.toContain('Choose Action');
    expect(run.screenText()).not.toContain('PREVIEWING');
    expect(run.screenText()).not.toContain('CONFIRM WRITE');
    expect(run.streamed).toEqual([]);

    // Release live checks -> Kits load and Enter now opens KitActionModal cleanly
    releaseDoctor!(view([check('root', 'ok'), check('node', 'ok')]));
    await until(
      () => run.screenText().includes('InventArch Public Kits') && run.screenText().includes('[3 Kits !2]'),
      'kits loaded',
    );
    run.stdin.write('\r');
    await until(
      () => run.screenText().includes('InventArch Public Kits — Choose Action'),
      'KitActionModal unlocked after live load',
    );
    await run.sendEscape();
    await until(() => !run.screenText().includes('Choose Action'), 'closed modal');

    run.stdin.write('q');
    expect(await run.exit).toBe(0);
  });

  it('Decision 1 paste isolation across KitActionModal: delayed y\\r/q + split PASTE_END causes 0 writes, input resumes after marker, and Ctrl-C exits cleanly without marker', async () => {
    let releasePreview: ((res: { exitCode: number | null; aborted: boolean }) => void) | null = null;
    const calls: string[][] = [];
    const run = launchInline({
      columns: 120,
      rows: 24,
      collectKits: (root) => makeM5KitsFixture(root),
      spawnStreaming: (_file, args) => {
        const argv = args.slice(1);
        calls.push(argv);
        if (!argv.includes('--apply')) {
          return new Promise((resolve) => {
            releasePreview = resolve;
          });
        }
        return Promise.resolve({ exitCode: 0, aborted: false });
      },
    });
    await until(() => run.screenText().includes('· Diagnostics'), 'ready');

    run.stdin.write('3');
    await until(() => run.screenText().includes('◆ INSTALLED KITS [ACTIVE]'), 'kits tab ready');

    // 1. Open KitActionModal -> complete paste containing `y\r` in keys mode is ignored (0 launches)
    run.stdin.write('\r');
    await until(() => run.screenText().includes('@inventarch/public-kits@1.2.0 — Choose Action'), 'modal opened');
    run.stdin.write('\x1b[200~y\r\x1b[201~');
    await settle();
    expect(run.screenText()).toContain('@inventarch/public-kits@1.2.0 — Choose Action');
    expect(calls).toEqual([]);

    // 2. Start unterminated paste inside KitActionModal -> flush past timeout -> delayed `y\rq` + split PASTE_END -> 0 writes & modal stays open -> genuine input resumes!
    const t0 = run.timers.length;
    run.stdin.write('\x1b[200~dangerous');
    await until(() => run.timers.length > t0, 'modal paste timer');
    run.timers.at(-1)!();
    await until(() => run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'paste suppressed shown in KitActionModal');
    run.stdin.write('y\rq\x1b[20');
    await settle();
    expect(calls).toEqual([]);
    expect(run.screenText()).toContain('@inventarch/public-kits@1.2.0 — Choose Action');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'modal paste suppression cleared');
    expect(calls).toEqual([]);
    // Genuine input resumes immediately after PASTE_END: `q` closes KitActionModal (not console)!
    run.stdin.write('q');
    await until(
      () => !run.screenText().includes('Choose Action') && run.screenText().includes('◆ INSTALLED KITS [ACTIVE]'),
      'genuine q closed modal after PASTE_END',
    );

    // 3. Re-open KitActionModal -> Enter launches preview -> start paste during preview -> enters confirming with paste intact -> flush -> delayed `y\r` + split PASTE_END -> 0 applies!
    run.stdin.write('\r');
    await until(() => run.screenText().includes('@inventarch/public-kits@1.2.0 — Choose Action'), 'reopened modal');
    run.stdin.write('\r');
    await until(() => releasePreview !== null, 'preview started from KitActionModal');
    const t1 = run.timers.length;
    run.stdin.write('\x1b[200~y\r');
    await until(() => run.timers.length > t1, 'preview paste timer');
    releasePreview!({ exitCode: 0, aborted: false });
    releasePreview = null;
    await until(() => run.screenText().includes('CONFIRM WRITE'), 'entered confirming with active paste');
    expect(run.screenText()).toContain(PASTE_SUPPRESSED_UNICODE);
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\r\x1b[20');
    await settle();
    expect(calls).toEqual([['kit', 'bind', 'inventarch/ia-method']]);
    run.stdin.write('1~');
    await until(() => !run.screenText().includes(PASTE_SUPPRESSED_UNICODE), 'confirm paste cleared');
    expect(calls).toEqual([['kit', 'bind', 'inventarch/ia-method']]);
    run.stdin.write('n\r');
    await until(() => run.screenText().includes('DECLINED'), 'genuine n declined');
    run.stdin.write('\r');
    await until(() => !run.screenText().includes('DECLINED'), 'closed declined');

    // 4. Unterminated paste inside KitActionModal with NO PASTE_END ever arriving -> Ctrl-C exits cleanly with 0 writes!
    run.stdin.write('\r');
    await until(
      () => run.screenText().includes('@inventarch/public-kits@1.2.0 — Choose Action'),
      'opened modal for Ctrl-C exit',
    );
    const t2 = run.timers.length;
    run.stdin.write('\x1b[200~never-ends');
    await until(() => run.timers.length > t2, 'stuck modal paste timer');
    run.timers.at(-1)!();
    await settle();
    run.stdin.write('y\rq');
    await settle();
    expect(calls).toEqual([['kit', 'bind', 'inventarch/ia-method']]);
    run.stdin.write('\x03');
    expect(await run.exit).toBe(0);
    expect(run.restored()).toBe(true);
    expect(calls).toEqual([['kit', 'bind', 'inventarch/ia-method']]);
  });
});
