/**
 * Inline preview/confirm gate & streaming execution engine (console/inline-run.ts, Stage B / M2, Decision 2):
 * - Fresh explicit consent (`evaluateConsent` / `consents()`): bare Enter (`''`), `'n'`, `'no'`, `null` always decline;
 *   only fresh `'y'` / `'yes'` (case-insensitive, trimmed) approves.
 * - Input-epoch barrier (`onConfirmReady`) discards keystrokes queued during a slow preview before confirmation opens.
 * - Strict separation of `preview-apply` / `preview-flag`, `confirm`-only (0 launches before consent), and `immediate`.
 * - Failed preview (`preview-failed`) never enables confirmation and never writes.
 * - Real child process streaming + `AbortController.abort()` clean process-tree termination via `process-tree.ts`.
 * - Sanitization of control/escape sequences + bounded O(1) log cap with truncation notice.
 * - Per-step `resolveRepo`, `requires: 'repo-copy'`, `IA_NO_HANDOFF=1`, Windows `.cmd` quoting, and exit-2 usage message.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Fix } from '../src/fix.js';
import { externalFix, iaFix } from '../src/fix.js';
import type { LocalCli } from '../src/local-cli.js';
import type { ProgramSystem } from '../src/program.js';
import {
  BoundedLog,
  DEFAULT_MAX_LOG_LINES,
  evaluateConsent,
  formatScrollback,
  LineBuffer,
  resolveStepTarget,
  runOfferInline,
  shownCommand,
  spawnStreaming,
} from '../src/console/inline-run.js';
import type {
  ConsentRequest,
  InlineRunIO,
  InlineRunSnapshot,
  StreamingSpawnOptions,
  StreamingSpawnResult,
} from '../src/console/inline-run.js';
import type { Offer, Step } from '../src/console/offers.js';
import { runningEntry } from '../src/console/run.js';
import type { ConsoleState } from '../src/console/state.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

const ROOT = '/srv/ws';
const RUNNING = '/srv/global/cli';
const COPY_A: LocalCli = {
  packageRoot: `${ROOT}/node_modules/@inventarch/cli`,
  version: '3.12.0',
  entry: '/srv/a/bin.js',
};
const COPY_B: LocalCli = {
  packageRoot: `${ROOT}/node_modules/@inventarch/cli`,
  version: '3.13.1',
  entry: '/srv/b/bin.js',
};

const makeState = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  root: ROOT,
  running: { packageRoot: RUNNING, version: '3.13.1' },
  repo: COPY_A,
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

const makeOffer = (steps: readonly Step[], extra: Partial<Offer> = {}): Offer => ({
  id: 'test-offer',
  answers: [],
  title: 'Test offer',
  explain: 'Runs a test offer.',
  steps,
  changes: ['this repo (.ia/)'],
  group: 'attention',
  area: 'kits',
  writesTo: [...new Set(steps.map((step) => step.writesTo))],
  batchable: false,
  ...extra,
});

interface RecordedSpawn {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: StreamingSpawnOptions;
}

const iaArgvOf = (call: RecordedSpawn): readonly string[] => call.args.slice(1);

function createFakeHarness(
  script: {
    readonly answers?: readonly (string | null)[];
    readonly spawns?: readonly ((call: RecordedSpawn) => Promise<StreamingSpawnResult> | StreamingSpawnResult)[];
    readonly repo?: () => LocalCli | null;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly cwd?: string;
    readonly signal?: AbortSignal;
    readonly onConfirmReady?: (request: ConsentRequest) => void;
    readonly prompt?: (label: string, accept: (value: string) => string | null) => Promise<string | null>;
    readonly maxLogLines?: number;
    readonly ascii?: boolean;
    readonly programSystem?: ProgramSystem;
  } = {},
) {
  const answers = [...(script.answers ?? [])];
  const handlers = [...(script.spawns ?? [])];
  const spawned: RecordedSpawn[] = [];
  const snapshots: InlineRunSnapshot[] = [];
  const consentRequests: ConsentRequest[] = [];
  const confirmReadyCount = { value: 0 };
  let tick = 1000;

  const io: InlineRunIO = {
    spawn: async (file, args, options) => {
      const call: RecordedSpawn = { file, args, options };
      spawned.push(call);
      const handler = handlers.shift();
      if (handler !== undefined) return await handler(call);
      return { exitCode: 0, aborted: false };
    },
    onConfirmReady: (request) => {
      confirmReadyCount.value += 1;
      script.onConfirmReady?.(request);
    },
    requestConsent: async (request) => {
      consentRequests.push(request);
      return answers.length > 0 ? answers.shift()! : null;
    },
    ...(script.prompt === undefined ? {} : { prompt: script.prompt }),
    resolveRepo: () => (script.repo ?? (() => COPY_A))(),
    env: script.env ?? { PATH: '' },
    cwd: script.cwd ?? ROOT,
    ...(script.signal === undefined ? {} : { signal: script.signal }),
    onUpdate: (snapshot) => {
      snapshots.push(snapshot);
    },
    ...(script.maxLogLines === undefined ? {} : { maxLogLines: script.maxLogLines }),
    ...(script.ascii === undefined ? {} : { ascii: script.ascii }),
    ...(script.programSystem === undefined ? {} : { programSystem: script.programSystem }),
    now: () => {
      tick += 10;
      return tick;
    },
  };

  return { io, spawned, snapshots, consentRequests, confirmReadyCount };
}

describe('evaluateConsent (Decision 2)', () => {
  it.each(['y', 'Y', 'yes', 'YES', 'Yes', '  y  ', '\tYES\r\n'])('approves fresh explicit affirmative %j', (answer) => {
    expect(evaluateConsent(answer)).toBe('approve');
  });

  it.each(['', '   ', '\n', 'n', 'N', 'no', 'NO', 'ye', 'y!', 'yep', 'true', '1', null])(
    'declines bare Enter, negative, ambiguous, or null input %j',
    (answer) => {
      expect(evaluateConsent(answer)).toBe('decline');
    },
  );
});

describe('BoundedLog and LineBuffer', () => {
  it('retains all lines up to cap and caps with a plain-ASCII truncation notice when overflowing', () => {
    expect(DEFAULT_MAX_LOG_LINES).toBe(5000);
    const log = new BoundedLog(4);
    log.push('line-1');
    log.push('line-2');
    log.push('line-3');
    const before = log.snapshot();
    log.push('line-4');
    expect(before).toEqual(['line-1', 'line-2', 'line-3']);
    expect(log.truncated).toBe(false);
    expect(log.snapshot()).toEqual(['line-1', 'line-2', 'line-3', 'line-4']);

    log.push('line-5');
    expect(log.truncated).toBe(true);
    expect(log.totalLines).toBe(5);
    expect(log.snapshot()).toEqual(['[... 2 earlier lines truncated (limit 4) ...]', 'line-3', 'line-4', 'line-5']);

    log.push('line-6');
    expect(log.snapshot()).toEqual(['[... 3 earlier lines truncated (limit 4) ...]', 'line-4', 'line-5', 'line-6']);
    expect(log.snapshot()).toHaveLength(4);
  });

  it('splits mixed line endings across chunks, sanitizes control/escape sequences, and bounds unbroken lines', () => {
    const lines: string[] = [];
    const buf = new LineBuffer((line) => lines.push(line), { maxLineLength: 24 });
    buf.push('hel');
    buf.push('lo\r');
    buf.push('\n\x1b[31mred\x1b[0m\x07\x9b\tworld\rprogress\n');
    buf.push('abcdefghijklmnopqrstuvwxyz');
    buf.flush();
    expect(lines).toEqual([
      'hello',
      '\uFFFD[31mred\uFFFD[0m\uFFFD\uFFFD world',
      'progress',
      'abcdefghijklmnopqrstuvwx',
      'yz',
    ]);
    for (const line of lines) {
      expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    }

    const asciiLines: string[] = [];
    const asciiBuf = new LineBuffer((line) => asciiLines.push(line), { ascii: true });
    asciiBuf.push('\x1b[2Jclear\x07\n');
    asciiBuf.flush();
    expect(asciiLines).toEqual(['?[2Jclear?']);
  });
});

describe('Decision 2: preview-apply and preview-flag paths', () => {
  it('slow preview-apply discards queued Enter + y at onConfirmReady epoch barrier and bare Enter declines with 0 apply launches', async () => {
    let resolvePreview!: (result: StreamingSpawnResult) => void;
    const previewDone = new Promise<StreamingSpawnResult>((resolve) => {
      resolvePreview = resolve;
    });
    const events: string[] = [];
    let epoch = 0;
    const queuedKeys: string[] = [];

    const writeMarker = join(scratch('inline-queued-decline'), 'written.txt');
    const step = iaFix(['install', 'acme/kit', '--apply'], 'repo').fix!;
    expect(step.flow).toBe('preview-apply');

    const h = createFakeHarness({
      spawns: [
        async (call) => {
          events.push(`spawn:${iaArgvOf(call).join(' ')}`);
          call.options.onLine?.('Planned: add acme/kit@1.0.0', 'stdout');
          return await previewDone;
        },
        async () => {
          // Must NEVER run: if it did, it would write a file and fail the test.
          writeFileSync(writeMarker, 'should-not-write');
          return { exitCode: 0, aborted: false };
        },
      ],
      onConfirmReady: () => {
        epoch += 1;
        // Epoch barrier discards any keystrokes queued while the slow preview ran.
        queuedKeys.length = 0;
        events.push(`confirm-ready:epoch=${epoch}`);
      },
      // Fresh input after the barrier is bare Enter (''), which MUST decline.
      answers: [''],
    });

    const running = runOfferInline(makeOffer([step]), makeState(), h.io);

    // Wait a microtask so preview spawn is actively in flight, then queue Enter + y while previewing.
    await Promise.resolve();
    expect(h.spawned).toHaveLength(1);
    expect(h.snapshots.at(-1)?.phase).toBe('previewing');
    queuedKeys.push('enter', 'y');
    expect(queuedKeys).toEqual(['enter', 'y']);

    resolvePreview({ exitCode: 0, aborted: false });
    const result = await running;

    expect(epoch).toBe(1);
    expect(queuedKeys).toEqual([]);
    expect(events).toEqual(['spawn:install acme/kit', 'confirm-ready:epoch=1']);
    expect(h.spawned).toHaveLength(1);
    expect(iaArgvOf(h.spawned[0]!)).toEqual(['install', 'acme/kit']);
    expect(h.consentRequests).toHaveLength(1);
    expect(h.consentRequests[0]).toMatchObject({
      command: 'ia install acme/kit --apply --yes',
      argv: ['install', 'acme/kit', '--apply', '--yes'],
      copy: 'repo',
      cwd: ROOT,
      writesTo: 'repo',
      hasPreview: true,
    });
    expect(result.phase).toBe('declined');
    expect(result.completed).toBe(0);
    expect(result.exitCode).toBeNull();
    expect(existsSync(writeMarker)).toBe(false);
  });

  it.each(['y', 'yes', ' YES '])(
    'fresh %j after preview-apply succeeds runs ONLY the reviewed --apply --yes command',
    async (answer) => {
      const step = iaFix(['install', 'acme/kit'], 'repo').fix!;
      expect(step.flow).toBe('preview-apply');
      const h = createFakeHarness({
        answers: [answer],
        spawns: [
          (call) => {
            call.options.onLine?.('preview output line', 'stdout');
            return { exitCode: 0, aborted: false };
          },
          (call) => {
            call.options.onLine?.('applied successfully', 'stdout');
            return { exitCode: 0, aborted: false };
          },
        ],
      });

      const result = await runOfferInline(makeOffer([step]), makeState(), h.io);

      expect(result.phase).toBe('done');
      expect(result.completed).toBe(1);
      expect(result.exitCode).toBe(0);
      expect(h.confirmReadyCount.value).toBe(1);
      expect(h.spawned.map(iaArgvOf)).toEqual([
        ['install', 'acme/kit'],
        ['install', 'acme/kit', '--apply', '--yes'],
      ]);
      expect(h.snapshots.map((snap) => snap.phase)).toEqual([
        'previewing',
        'previewing',
        'confirming',
        'running',
        'running',
        'done',
      ]);
      const confirmingSnap = h.snapshots.find((snap) => snap.phase === 'confirming')!;
      expect(confirmingSnap.command).toBe('ia install acme/kit --apply --yes');
      expect(confirmingSnap.previewLines).toEqual(['$ ia install acme/kit', 'preview output line']);
      expect(result.snapshot.outputLines).toEqual(['$ ia install acme/kit --apply --yes', 'applied successfully']);
    },
  );

  it('preview-flag previews with --preview and after fresh consent runs ONLY the original argv', async () => {
    const step: Step = {
      program: 'ia',
      argv: ['custom-plan', '--target', 'ws'],
      flow: 'preview-flag',
      writesTo: 'repo',
    };
    const h = createFakeHarness({
      answers: ['yes'],
      spawns: [
        (call) => {
          call.options.onLine?.('dry-run summary', 'stdout');
          return { exitCode: 0, aborted: false };
        },
        (call) => {
          call.options.onLine?.('real run done', 'stdout');
          return { exitCode: 0, aborted: false };
        },
      ],
    });

    const result = await runOfferInline(makeOffer([step]), makeState(), h.io);

    expect(result.phase).toBe('done');
    expect(result.completed).toBe(1);
    expect(h.spawned.map(iaArgvOf)).toEqual([
      ['custom-plan', '--target', 'ws', '--preview'],
      ['custom-plan', '--target', 'ws'],
    ]);
    expect(h.consentRequests[0]!.command).toBe('ia custom-plan --target ws');
  });

  it('failed preview (exit 1) transitions to preview-failed, never enables confirm, and executes 0 apply launches', async () => {
    const step = iaFix(['install', 'acme/kit'], 'repo').fix!;
    const h = createFakeHarness({
      answers: ['y'],
      spawns: [
        (call) => {
          call.options.onLine?.('IA-DIST-NOT-FOUND: missing kit', 'stderr');
          return { exitCode: 1, aborted: false };
        },
      ],
    });

    const result = await runOfferInline(makeOffer([step, iaFix(['validate'], 'none').fix!]), makeState(), h.io);

    expect(result.phase).toBe('preview-failed');
    expect(result.exitCode).toBe(1);
    expect(result.completed).toBe(0);
    expect(h.confirmReadyCount.value).toBe(0);
    expect(h.consentRequests).toEqual([]);
    expect(h.spawned).toHaveLength(1);
    expect(iaArgvOf(h.spawned[0]!)).toEqual(['install', 'acme/kit']);
    expect(result.snapshot.previewLines).toContain('IA-DIST-NOT-FOUND: missing kit');
    expect(result.outcome).toContain('exited 1');
  });

  it('failed preview (spawn error) transitions to preview-failed with 0 confirm prompts and 0 apply launches', async () => {
    const step = iaFix(['install', 'acme/kit'], 'repo').fix!;
    const h = createFakeHarness({
      answers: ['y'],
      spawns: [
        async () => {
          throw new Error('spawn ENOENT');
        },
      ],
    });

    const result = await runOfferInline(makeOffer([step]), makeState(), h.io);

    expect(result.phase).toBe('preview-failed');
    expect(result.exitCode).toBeNull();
    expect(h.confirmReadyCount.value).toBe(0);
    expect(h.consentRequests).toEqual([]);
    expect(h.spawned).toHaveLength(1);
    expect(result.outcome).toContain('could not start');
  });

  it('preview exit 2 from repo copy reports older-copy usage refusal and never asks confirm', async () => {
    const step = iaFix(['install', 'acme/kit'], 'repo').fix!;
    const h = createFakeHarness({
      answers: ['y'],
      spawns: [() => ({ exitCode: 2, aborted: false })],
    });

    const result = await runOfferInline(makeOffer([step]), makeState(), h.io);

    expect(result.phase).toBe('preview-failed');
    expect(result.exitCode).toBe(2);
    expect(h.consentRequests).toEqual([]);
    expect(result.outcome).toContain("this workspace's ia 3.12.0 refused the command as usage (exit 2)");
  });
});

describe('Decision 2: confirm-only steps (0 launches before consent)', () => {
  it('restore --apply displays exact command/target/scope with 0 launches before consent; 0 on decline, 1 on approval', async () => {
    const step = iaFix(['restore', '--apply'], 'repo').fix!;
    expect(step.flow).toBe('confirm');

    for (const answer of ['', 'n', 'no', null] as const) {
      const declined = createFakeHarness({ answers: [answer] });
      const res = await runOfferInline(makeOffer([step], { changes: ['this repo (.ia/)'] }), makeState(), declined.io);
      expect(res.phase).toBe('declined');
      expect(res.completed).toBe(0);
      expect(declined.spawned).toEqual([]);
      expect(declined.confirmReadyCount.value).toBe(1);
      expect(declined.consentRequests[0]).toMatchObject({
        command: 'ia restore --apply --yes',
        copy: 'repo',
        cwd: ROOT,
        writesTo: 'repo',
        changes: ['this repo (.ia/)'],
        hasPreview: false,
        previewLines: [],
      });
    }

    const approved = createFakeHarness({ answers: ['y'] });
    const res = await runOfferInline(makeOffer([step]), makeState(), approved.io);
    expect(res.phase).toBe('done');
    expect(res.completed).toBe(1);
    expect(approved.spawned).toHaveLength(1);
    expect(iaArgvOf(approved.spawned[0]!)).toEqual(['restore', '--apply', '--yes']);
    expect(approved.spawned[0]!.options.env['IA_NO_HANDOFF']).toBe('1');
  });

  it('external npm command shows exact command/scope with 0 launches before consent; 0 on decline, 1 on approval', async () => {
    const step = externalFix(['npm', 'install'], 'repo').fix;
    expect(step.flow).toBe('confirm');

    const fakeWinSystem: ProgramSystem = {
      platform: 'win32',
      fs: {
        statSync: (p) => ({
          isDirectory: () => p === 'C:\\tools',
          isFile: () => p === 'C:\\tools\\npm.cmd',
        }),
        accessSync: () => {},
      },
    };
    const env = { PATH: 'C:\\tools', SystemRoot: 'C:\\Windows' };

    const declined = createFakeHarness({
      answers: [''],
      env,
      programSystem: fakeWinSystem,
    });
    const declinedRes = await runOfferInline(
      makeOffer([step], { changes: ['this repo (package.json, lockfile)'] }),
      makeState(),
      declined.io,
    );
    expect(declinedRes.phase).toBe('declined');
    expect(declined.spawned).toEqual([]);
    expect(declined.consentRequests[0]).toMatchObject({
      command: 'npm install',
      copy: 'external',
      cwd: ROOT,
      writesTo: 'repo',
      changes: ['this repo (package.json, lockfile)'],
      hasPreview: false,
    });

    const approved = createFakeHarness({
      answers: ['y'],
      env,
      programSystem: fakeWinSystem,
    });
    const approvedRes = await runOfferInline(makeOffer([step]), makeState(), approved.io);
    expect(approvedRes.phase).toBe('done');
    expect(approvedRes.completed).toBe(1);
    expect(approved.spawned).toHaveLength(1);
    expect(approved.spawned[0]!.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(approved.spawned[0]!.args).toEqual(['/d', '/v:off', '/s', '/c', '""C:\\tools\\npm.cmd" install"']);
    expect(approved.spawned[0]!.options.windowsVerbatimArguments).toBe(true);
    expect(approved.spawned[0]!.options.env['NoDefaultCurrentDirectoryInExePath']).toBe('1');
  });

  it('resolveStepTarget refuses unsafe cmd.exe arguments and quotes special characters safely', () => {
    const fakeWinSystem: ProgramSystem = {
      platform: 'win32',
      fs: {
        statSync: (p) => ({
          isDirectory: () => p === 'C:\\tools',
          isFile: () => p === 'C:\\tools\\pnpm.cmd',
        }),
        accessSync: () => {},
      },
    };
    const env = { PATH: 'C:\\tools', SystemRoot: 'C:\\Windows' };
    const safe = resolveStepTarget(
      externalFix(['pnpm', 'add', '-D', 'C:\\my dir\\pkg'], 'repo').fix,
      ['pnpm', 'add', '-D', 'C:\\my dir\\pkg'],
      makeState(),
      COPY_A,
      env,
      ROOT,
      fakeWinSystem,
    );
    expect(typeof safe).toBe('object');
    if (typeof safe !== 'string') {
      expect(safe.windowsVerbatimArguments).toBe(true);
      expect(safe.args[4]).toBe('""C:\\tools\\pnpm.cmd" add -D "C:\\my dir\\pkg""');
    }

    const unsafe = resolveStepTarget(
      externalFix(['pnpm', 'add', '%PATH%'], 'repo').fix,
      ['pnpm', 'add', '%PATH%'],
      makeState(),
      COPY_A,
      env,
      ROOT,
      fakeWinSystem,
    );
    expect(typeof unsafe).toBe('string');
    expect(unsafe).toContain('cmd.exe cannot pass');
  });
});

describe('Decision 2: immediate steps', () => {
  it('ia validate runs directly without asking consent and sets IA_NO_HANDOFF=1', async () => {
    const step = iaFix(['validate'], 'none').fix!;
    expect(step.flow).toBe('immediate');

    const h = createFakeHarness({
      spawns: [
        (call) => {
          call.options.onLine?.('OK: 12 records valid', 'stdout');
          return { exitCode: 0, aborted: false };
        },
      ],
    });

    const result = await runOfferInline(makeOffer([step]), makeState(), h.io);

    expect(result.phase).toBe('done');
    expect(result.completed).toBe(1);
    expect(result.exitCode).toBe(0);
    expect(h.confirmReadyCount.value).toBe(0);
    expect(h.consentRequests).toEqual([]);
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]!.file).toBe(process.execPath);
    expect(h.spawned[0]!.args).toEqual([COPY_A.entry, 'validate']);
    expect(h.spawned[0]!.options.env['IA_NO_HANDOFF']).toBe('1');
    expect(result.snapshot.outputLines).toEqual(['$ ia validate', 'OK: 12 records valid']);
  });
});

describe('Per-step repo resolution, recipe safety, and sanitization', () => {
  const externalPin: Fix = {
    program: 'external',
    argv: [process.execPath, '-e', ''],
    flow: 'confirm',
    writesTo: 'repo',
  };
  const recipe = (): Step[] => [
    externalPin,
    { ...iaFix(['validate'], 'none').fix!, requires: 'repo-copy' },
    iaFix(['host', 'claude', '--user', '--apply'], 'user').fix!,
  ];

  it('re-resolves repo copy immediately before each step and keeps user-writing steps on running copy', async () => {
    let disk: LocalCli | null = null;
    const h = createFakeHarness({
      answers: ['y', 'y'],
      repo: () => disk,
      spawns: [
        () => {
          disk = COPY_B;
          return { exitCode: 0, aborted: false };
        },
        () => ({ exitCode: 0, aborted: false }),
        () => ({ exitCode: 0, aborted: false }),
        () => ({ exitCode: 0, aborted: false }),
      ],
    });

    const result = await runOfferInline(makeOffer(recipe()), makeState({ repo: null }), h.io);

    expect(result.phase).toBe('done');
    expect(result.completed).toBe(3);
    expect(h.spawned.map((call) => call.args[0])).toEqual([
      '-e',
      COPY_B.entry,
      runningEntry(RUNNING),
      runningEntry(RUNNING),
    ]);
  });

  it('stops cleanly when a step with requires: repo-copy sees no repo copy on disk', async () => {
    let disk: LocalCli | null = COPY_A;
    const h = createFakeHarness({
      answers: ['y'],
      repo: () => disk,
      spawns: [
        () => {
          disk = null;
          return { exitCode: 0, aborted: false };
        },
      ],
    });

    const result = await runOfferInline(makeOffer(recipe()), makeState(), h.io);

    expect(result.phase).toBe('failed');
    expect(result.completed).toBe(1);
    expect(h.spawned).toHaveLength(1);
    expect(result.outcome).toContain('the repo copy is not installed');
  });

  it('reports repo-copy exit 2 usage refusal during execution and stops subsequent steps', async () => {
    const h = createFakeHarness({
      spawns: [() => ({ exitCode: 2, aborted: false })],
    });

    const result = await runOfferInline(
      makeOffer([iaFix(['validate'], 'none').fix!, iaFix(['validate'], 'none').fix!]),
      makeState(),
      h.io,
    );

    expect(result.phase).toBe('failed');
    expect(result.exitCode).toBe(2);
    expect(h.spawned).toHaveLength(1);
    expect(result.outcome).toContain("this workspace's ia 3.12.0 refused the command as usage (exit 2)");
  });

  it('sanitizes control characters in offer title, argv display, and streamed lines while keeping real argv intact', async () => {
    const dirtyRoot = '/srv/ws\x1b[?1000h\x9b2J';
    const step = iaFix(['workspaces', 'add', dirtyRoot], 'user').fix!;
    const h = createFakeHarness({
      answers: ['y'],
      spawns: [
        (call) => {
          call.options.onLine?.('\x1b[31mdanger\x1b]0;forged\x07\x9b', 'stderr');
          return { exitCode: 0, aborted: false };
        },
      ],
    });

    const result = await runOfferInline(
      makeOffer([step], { title: 'Track\x1b]0;title\x07 workspace' }),
      makeState({ root: dirtyRoot }),
      h.io,
    );

    expect(result.phase).toBe('done');
    // Real argv is untouched when passed to spawn.
    expect(iaArgvOf(h.spawned[0]!)).toEqual(['workspaces', 'add', dirtyRoot]);
    // Every displayed string in every snapshot is sanitized.
    for (const snap of h.snapshots) {
      for (const field of [
        snap.offerTitle,
        snap.command,
        snap.cwd,
        snap.outcome,
        ...snap.changes,
        ...snap.previewLines,
        ...snap.outputLines,
      ]) {
        expect(field).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
        expect(field).not.toContain('\x1b');
      }
    }
    expect(shownCommand(step, step.argv)).toContain('"/srv/ws\\u001b[?1000h\\u009b2J"');
  });

  it('handles disabled offers and offer.input prompt cancellation safely with 0 spawns', async () => {
    const disabled = createFakeHarness();
    const disabledRes = await runOfferInline(
      makeOffer([iaFix(['validate'], 'none').fix!], { disabled: 'Unavailable offline' }),
      makeState(),
      disabled.io,
    );
    expect(disabledRes.phase).toBe('failed');
    expect(disabled.spawned).toEqual([]);

    const cancelledInput = createFakeHarness({ prompt: async () => null });
    const inputOffer = makeOffer([iaFix(['install', '<kit>'], 'repo').fix!], {
      input: {
        label: 'Kit id',
        accept: () => null,
        build: (value) => [iaFix(['install', value], 'repo').fix!],
      },
    });
    const cancelledRes = await runOfferInline(inputOffer, makeState(), cancelledInput.io);
    expect(cancelledRes.phase).toBe('declined');
    expect(cancelledInput.spawned).toEqual([]);
  });

  it('formatScrollback renders a clean summary of preview, output, and outcome', async () => {
    const step = iaFix(['install', 'acme/kit'], 'repo').fix!;
    const h = createFakeHarness({
      answers: ['y'],
      spawns: [
        (call) => {
          call.options.onLine?.('plan ok', 'stdout');
          return { exitCode: 0, aborted: false };
        },
        (call) => {
          call.options.onLine?.('installed ok', 'stdout');
          return { exitCode: 0, aborted: false };
        },
      ],
    });
    const result = await runOfferInline(makeOffer([step], { title: 'Install acme/kit' }), makeState(), h.io);
    const dump = formatScrollback(result.snapshot);
    expect(dump).toContain('Install acme/kit [done]');
    expect(dump).toContain('--- Preview ---');
    expect(dump).toContain('plan ok');
    expect(dump).toContain('--- Output ---');
    expect(dump).toContain('installed ok');
    expect(dump).toContain('Done.');
  });
});

describe('Real child process streaming & AbortController cancellation (spawnStreaming)', () => {
  it('streams and sanitizes stdout and stderr lines from a real child process', async () => {
    const dir = scratch('inline-stream-real');
    const lines: { line: string; stream: 'stdout' | 'stderr' }[] = [];
    const script = [
      'process.stdout.write("alpha\\n\\x1b[32mbeta\\x1b[0m\\r\\npartial");',
      'process.stderr.write("\\x1b]0;bad\\x07err\\x9b2J\\tline\\n");',
    ].join('');

    const result = await spawnStreaming(process.execPath, ['-e', script], {
      cwd: dir,
      env: process.env,
      onLine: (line, stream) => lines.push({ line, stream }),
    });

    expect(result).toEqual({ exitCode: 0, aborted: false });
    const stdoutLines = lines.filter((entry) => entry.stream === 'stdout').map((entry) => entry.line);
    const stderrLines = lines.filter((entry) => entry.stream === 'stderr').map((entry) => entry.line);
    expect(stdoutLines).toEqual(['alpha', '\uFFFD[32mbeta\uFFFD[0m', 'partial']);
    expect(stderrLines).toEqual(['\uFFFD]0;bad\uFFFDerr\uFFFD2J line']);
    for (const entry of lines) {
      expect(entry.line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      expect(entry.line).not.toContain('\x1b');
    }
  });

  it('aborts a real sleeping child cleanly via AbortController, sets cancelled, and runs 0 subsequent steps', async () => {
    const dir = scratch('inline-abort-real');
    const pidFile = join(dir, 'child.pid');
    const secondMarker = join(dir, 'second-ran.txt');
    const controller = new AbortController();

    const sleeperStep: Step = {
      program: 'external',
      argv: [
        process.execPath,
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('READY'); setTimeout(() => {}, 30000);`,
      ],
      flow: 'immediate',
      writesTo: 'none',
    };
    const secondStep: Step = {
      program: 'external',
      argv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(secondMarker)}, 'ran');`],
      flow: 'immediate',
      writesTo: 'none',
    };

    const snapshots: InlineRunSnapshot[] = [];
    const started = Date.now();
    const result = await runOfferInline(makeOffer([sleeperStep, secondStep]), makeState({ root: dir }), {
      spawn: spawnStreaming,
      requestConsent: async () => null,
      resolveRepo: () => null,
      env: process.env,
      cwd: dir,
      signal: controller.signal,
      onUpdate: (snap) => {
        snapshots.push(snap);
        if (snap.outputLines.includes('READY') && !controller.signal.aborted) {
          controller.abort();
        }
      },
    });
    const durationMs = Date.now() - started;

    expect(result.phase).toBe('cancelled');
    expect(result.exitCode).toBeNull();
    expect(result.completed).toBe(0);
    expect(durationMs).toBeLessThan(10_000);
    expect(existsSync(secondMarker)).toBe(false);
    expect(snapshots.some((snap) => snap.outputLines.includes('READY'))).toBe(true);

    // Verify the spawned child process actually exited and is no longer alive.
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  }, 15_000);

  it('pre-aborted AbortSignal spawns 0 processes and settles cancelled immediately', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = createFakeHarness({ signal: controller.signal });

    const result = await runOfferInline(makeOffer([iaFix(['validate'], 'none').fix!]), makeState(), h.io);

    expect(result.phase).toBe('cancelled');
    expect(result.exitCode).toBeNull();
    expect(h.spawned).toEqual([]);
  });

  it('aborting a real sleeping preview-apply child cancels without ever asking for confirmation', async () => {
    const dir = scratch('inline-abort-preview');
    const sleeperEntry = join(dir, 'fake-ia-sleeper.cjs');
    writeFileSync(sleeperEntry, "console.log('PREVIEW_READY'); setTimeout(() => {}, 30000);\n");
    const controller = new AbortController();
    let confirmReadyCalls = 0;
    let consentCalls = 0;
    const step = iaFix(['install', 'acme/kit'], 'repo').fix!;

    const result = await runOfferInline(
      makeOffer([step]),
      makeState({
        root: dir,
        repo: { packageRoot: dir, version: '3.13.1', entry: sleeperEntry },
      }),
      {
        spawn: spawnStreaming,
        onConfirmReady: () => {
          confirmReadyCalls += 1;
        },
        requestConsent: async () => {
          consentCalls += 1;
          return 'y';
        },
        resolveRepo: () => ({ packageRoot: dir, version: '3.13.1', entry: sleeperEntry }),
        env: process.env,
        cwd: dir,
        signal: controller.signal,
        onUpdate: (snap) => {
          if (
            snap.phase === 'previewing' &&
            snap.previewLines.includes('PREVIEW_READY') &&
            !controller.signal.aborted
          ) {
            controller.abort();
          }
        },
      },
    );

    expect(result.phase).toBe('cancelled');
    expect(result.exitCode).toBeNull();
    expect(result.completed).toBe(0);
    expect(confirmReadyCalls).toBe(0);
    expect(consentCalls).toBe(0);
  }, 15_000);
});
