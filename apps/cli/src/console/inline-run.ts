/**
 * Inline preview/confirm gate and streaming execution engine for the console (Stage B / M2, Decision 2).
 *
 * Strictly preserves `consumer.ts` (`consents()`) and consumer CLI contract §2.0 inside the TUI while keeping
 * `run.ts` untouched for normal-screen fallback:
 *
 * - **`preview-apply` / `preview-flag`**: runs the real read-only preview command (`previewArgv(step)`) with live
 *   sanitized streaming output. A non-zero exit, spawn error, or abort stops in `'preview-failed'` (or `'cancelled'`),
 *   never enabling confirmation and never writing. Only on preview exit `0` does it fire `onConfirmReady()` (the
 *   input-epoch barrier that discards any keystrokes queued during the preview), transition to `'confirming'`, and
 *   require fresh explicit `y`/`yes` consent (`evaluateConsent`) to run the exact reviewed `final` argv.
 * - **`confirm`-only** (`restore --apply`, `recover`, `workspaces add`, external package managers): transitions
 *   directly to `'confirming'` with zero launches before consent, invokes `onConfirmReady()`, displays the exact
 *   operation, target copy/cwd, write scope and changes, and runs `confirmedArgv(step)` only on fresh `y`/`yes`
 *   approval (0 launches on decline, 1 launch on approval).
 * - **`immediate`** (`ia validate`, `refresh-updates`): preserves direct execution in `'running'` without prompting.
 *
 * Child processes spawn with `stdio: ['ignore', 'pipe', 'pipe']`, `windowsHide: true`, and `detached: OWN_GROUP`
 * (`process-tree.ts`), so `AbortSignal` / `Ctrl-C` terminates the child process group/tree cleanly on POSIX and
 * Windows. Every streamed line is sanitized through `sanitize()` from `grid.ts` and retained in a bounded circular
 * log (`DEFAULT_MAX_LOG_LINES`) so unbounded output cannot OOM or inject raw escape sequences into the TUI grid.
 */
import { spawn as spawnChild } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { consents } from '../consumer.js';
import type { Fix, WritesTo } from '../fix.js';
import { confirmedArgv, previewArgv } from '../fix.js';
import { NO_HANDOFF } from '../handoff.js';
import type { LocalCli } from '../local-cli.js';
import { OWN_GROUP, signalGroup, stopTree } from '../process-tree.js';
import type { Env, ProgramSystem } from '../program.js';
import { cmdArgument, findProgram, programEnv, windowsShell, windowsShellArgs } from '../program.js';
import { sanitize } from './grid.js';
import type { Offer, Step } from './offers.js';
import { runsOn } from './offers.js';
import { runningEntry, shownArgument, unrunnableRepoMessage } from './run.js';
import type { ConsoleState } from './state.js';

/** Default maximum sanitized lines retained per log buffer (preview or execution output). */
export const DEFAULT_MAX_LOG_LINES = 5000;
/** Maximum characters buffered for a single unbroken line before splitting, preventing OOM on newline-free bursts. */
export const MAX_LINE_LENGTH = 8192;
/** Default POSIX grace window (ms) between SIGINT to the process group and `stopTree` (SIGKILL). */
const DEFAULT_KILL_GRACE_MS = 500;

export type InlineRunPhase =
  | 'previewing'
  | 'preview-failed'
  | 'confirming'
  | 'running'
  | 'done'
  | 'failed'
  | 'declined'
  | 'cancelled';

export type StepCopy = 'running' | 'repo' | 'external';
export type ConsentDecision = 'approve' | 'decline';
export type OutputStream = 'stdout' | 'stderr';

export interface StreamingSpawnOptions {
  readonly cwd: string;
  readonly env: Env;
  readonly windowsVerbatimArguments?: boolean;
  readonly signal?: AbortSignal;
  readonly onLine?: (line: string, stream: OutputStream) => void;
  /** Replace control characters with `?` instead of U+FFFD when true (matching `--ascii`). */
  readonly ascii?: boolean;
  /** POSIX grace window (ms) between SIGINT and `stopTree` on abort; defaults to 500 ms. */
  readonly killGraceMs?: number;
}

export interface StreamingSpawnResult {
  readonly exitCode: number | null;
  readonly aborted: boolean;
}

/** Spawns a child with piped, line-buffered, sanitized output and abort-driven process-tree termination. */
export interface StreamingSpawner {
  (file: string, args: readonly string[], options: StreamingSpawnOptions): Promise<StreamingSpawnResult>;
}

export interface StepTarget {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Env;
  readonly windowsVerbatimArguments?: boolean;
  readonly copy: StepCopy;
}

export interface ConsentRequest {
  readonly offerTitle: string;
  readonly stepIndex: number;
  readonly stepCount: number;
  /** Exact displayed command that will execute on approval (`shownCommand(step, argv)`). */
  readonly command: string;
  /** Exact argv that will execute on approval. */
  readonly argv: readonly string[];
  readonly program: Step['program'];
  readonly copy: StepCopy;
  readonly cwd: string;
  readonly writesTo: WritesTo;
  readonly changes: readonly string[];
  readonly hasPreview: boolean;
  readonly previewLines: readonly string[];
  readonly question: string;
}

/** Immutable snapshot emitted via `onUpdate` so modal/drawer UIs render without coupling execution to `Grid`. */
export interface InlineRunSnapshot {
  readonly phase: InlineRunPhase;
  readonly offerTitle: string;
  readonly stepIndex: number;
  readonly stepCount: number;
  readonly command: string;
  readonly copy: StepCopy | null;
  readonly cwd: string;
  readonly writesTo: WritesTo | null;
  readonly changes: readonly string[];
  readonly previewLines: readonly string[];
  readonly outputLines: readonly string[];
  readonly exitCode: number | null;
  readonly outcome: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
}

export interface InlineRunIO {
  readonly spawn?: StreamingSpawner;
  /**
   * Decision 2 input-epoch barrier: called immediately when entering `'confirming'` (after a passing preview or before
   * a `confirm`-only step) and before `requestConsent`. Callers bump stdin `epoch` and clear any queued input here.
   */
  readonly onConfirmReady?: (request: ConsentRequest) => void;
  /**
   * Reads a fresh confirmation answer from the user (e.g. from the inline modal input), or `null` on Esc / Ctrl-C.
   * Evaluated strictly via `evaluateConsent` (`consents()`): bare `''`, `'n'`, `'no'`, or `null` ALWAYS declines.
   */
  readonly requestConsent: (request: ConsentRequest) => Promise<string | null>;
  /** Optional single-line prompt for offers carrying `offer.input` (e.g. `add-kit`). Returns `null` on cancel. */
  readonly prompt?: (label: string, accept: (value: string) => string | null) => Promise<string | null>;
  /** Re-resolves the workspace's own CLI copy from disk immediately before each step (matching `run.ts`). */
  readonly resolveRepo: (root: string) => LocalCli | null;
  readonly env: Env;
  /** Fallback working directory when `state.root` is null. */
  readonly cwd: string;
  /** AbortSignal wired to Ctrl-C to terminate an active child process tree cleanly. */
  readonly signal?: AbortSignal;
  /** Emitted on every phase transition, streamed line, and terminal outcome with a fresh immutable snapshot. */
  readonly onUpdate?: (snapshot: InlineRunSnapshot) => void;
  /** Maximum sanitized lines retained per log buffer (preview / output); defaults to `DEFAULT_MAX_LOG_LINES`. */
  readonly maxLogLines?: number;
  /** Replace control characters with `?` instead of U+FFFD when true (matching `--ascii`). */
  readonly ascii?: boolean;
  /** Injectable clock (epoch ms) for deterministic tests; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Injectable platform/fs lookup system for cross-platform tests of external program and `.cmd` resolution. */
  readonly programSystem?: ProgramSystem;
}

export interface InlineRunResult {
  readonly completed: number;
  readonly exitCode: number | null;
  readonly phase: InlineRunPhase;
  readonly outcome: string;
  readonly snapshot: InlineRunSnapshot;
}

/**
 * Decision 2 fresh explicit consent evaluation (consumer CLI contract §2.0):
 * delegates strictly to `consents()` (`'y'` or `'yes'`, case-insensitive, trimmed).
 * Bare `''` (empty Enter), `'n'`, `'no'`, any other text, or `null` (Esc / Ctrl-C) MUST return `'decline'`.
 */
export function evaluateConsent(answer: string | null): ConsentDecision {
  return consents(answer) ? 'approve' : 'decline';
}

/** Formats a step's command for confirmation and log headers using `shownArgument` (matching `run.ts`). */
export function shownCommand(step: Pick<Fix, 'program'>, argv: readonly string[]): string {
  const parts = argv.map(shownArgument);
  return (step.program === 'ia' ? ['ia', ...parts] : parts).join(' ');
}

/**
 * Bounded O(1) ring buffer of sanitized log lines. Retains up to `maxLines` entries; once exceeded, keeps the newest
 * `maxLines - 1` lines preceded by a single plain-ASCII truncation notice so total length never exceeds `maxLines`.
 */
export class BoundedLog {
  private readonly cap: number;
  private readonly ascii: boolean;
  private ring: string[] = [];
  private head = 0;
  private total = 0;

  constructor(maxLines: number = DEFAULT_MAX_LOG_LINES, ascii = false) {
    this.cap = Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : DEFAULT_MAX_LOG_LINES;
    this.ascii = ascii;
  }

  /** Total lines pushed since creation or last `clear()`. */
  get totalLines(): number {
    return this.total;
  }

  /** True once more than `maxLines` lines have been pushed and older lines were truncated. */
  get truncated(): boolean {
    return this.total > this.cap;
  }

  /** Sanitizes and appends one line in O(1) time with strictly bounded memory. */
  push(line: string): string {
    const clean = sanitize(line, this.ascii);
    if (this.ring.length < this.cap) {
      this.ring.push(clean);
    } else {
      this.ring[this.head] = clean;
      this.head = (this.head + 1) % this.cap;
    }
    this.total += 1;
    return clean;
  }

  clear(): void {
    this.ring = [];
    this.head = 0;
    this.total = 0;
  }

  /** Returns a fresh immutable copy of the retained lines (including truncation notice when overflowing). */
  snapshot(): readonly string[] {
    if (this.total <= this.cap) return [...this.ring];
    if (this.cap === 1) return [this.ring[0]!];
    const keep = this.cap - 1;
    const dropped = this.total - keep;
    const notice = `[... ${dropped} earlier ${dropped === 1 ? 'line' : 'lines'} truncated (limit ${this.cap}) ...]`;
    const out: string[] = [notice];
    const start = (this.head + 1) % this.cap;
    for (let i = 0; i < keep; i += 1) {
      out.push(this.ring[(start + i) % this.cap]!);
    }
    return out;
  }
}

/**
 * Streaming line splitter for a single output stream (`stdout` or `stderr`). Splits on `\r\n`, `\n`, and standalone
 * `\r` (handling chunk boundaries split between `\r` and `\n`), bounds unbroken line length at `maxLineLength`, and
 * sanitizes every emitted line through `sanitize()` from `grid.ts`.
 */
export class LineBuffer {
  private readonly onLine: (line: string) => void;
  private readonly ascii: boolean;
  private readonly maxLineLength: number;
  private partial = '';
  private pendingCR = false;

  constructor(
    onLine: (line: string) => void,
    options: { readonly ascii?: boolean; readonly maxLineLength?: number } = {},
  ) {
    this.onLine = onLine;
    this.ascii = options.ascii === true;
    this.maxLineLength =
      options.maxLineLength !== undefined && Number.isFinite(options.maxLineLength)
        ? Math.max(1, Math.floor(options.maxLineLength))
        : MAX_LINE_LENGTH;
  }

  push(chunk: string): void {
    if (chunk === '') return;
    let index = 0;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk[0] === '\n') index = 1;
    }
    let segStart = index;
    while (index < chunk.length) {
      const char = chunk[index]!;
      if (char === '\n' || char === '\r') {
        const piece = chunk.slice(segStart, index);
        const line = this.partial === '' ? piece : this.partial + piece;
        this.partial = '';
        this.emitSplit(line);
        if (char === '\r') {
          if (index + 1 < chunk.length) {
            if (chunk[index + 1] === '\n') index += 1;
          } else {
            this.pendingCR = true;
          }
        }
        index += 1;
        segStart = index;
      } else {
        index += 1;
      }
    }
    if (segStart < chunk.length) {
      this.partial += chunk.slice(segStart);
      while (this.partial.length >= this.maxLineLength) {
        this.onLine(sanitize(this.partial.slice(0, this.maxLineLength), this.ascii));
        this.partial = this.partial.slice(this.maxLineLength);
      }
    }
  }

  /** Emits any remaining partial line at stream EOF. */
  flush(): void {
    this.pendingCR = false;
    if (this.partial === '') return;
    const rest = this.partial;
    this.partial = '';
    this.emitSplit(rest);
  }

  private emitSplit(line: string): void {
    if (line.length <= this.maxLineLength) {
      this.onLine(sanitize(line, this.ascii));
      return;
    }
    for (let offset = 0; offset < line.length; offset += this.maxLineLength) {
      this.onLine(sanitize(line.slice(offset, offset + this.maxLineLength), this.ascii));
    }
  }
}

/**
 * Resolves how one form of a step is spawned (matching `run.ts` `target()`):
 * - `ia` steps spawn `process.execPath <entry> ...argv` with `IA_NO_HANDOFF=1` on the resolved repo or running copy.
 * - `external` steps spawn absolute paths directly, or resolve qualified PATH programs/scripts with `programEnv`,
 *   wrapping Windows `.cmd`/`.bat` scripts through `cmd.exe` with `cmdArgument` quoting and `windowsVerbatimArguments`.
 */
export function resolveStepTarget(
  step: Fix,
  argv: readonly string[],
  state: Pick<ConsoleState, 'root' | 'running'>,
  repo: LocalCli | null,
  env: Env,
  fallbackCwd: string,
  system?: ProgramSystem,
): StepTarget | string {
  const cwd = state.root ?? fallbackCwd;
  if (step.program === 'ia') {
    const on = runsOn({ ...step, argv }, { running: state.running, repo });
    const entry = on === 'repo' && repo !== null ? repo.entry : runningEntry(state.running.packageRoot);
    return {
      file: process.execPath,
      args: [entry, ...argv],
      cwd,
      env: { ...env, [NO_HANDOFF]: '1' },
      copy: on === 'repo' ? 'repo' : 'running',
    };
  }
  const [name, ...rest] = argv;
  if (name === undefined) return 'the step names no program';
  const childEnv = system === undefined ? programEnv(env) : programEnv(env, system.platform);
  if (isAbsolute(name)) return { file: name, args: rest, cwd, env: childEnv, copy: 'external' };
  const program = system === undefined ? findProgram(name, env, 'program') : findProgram(name, env, 'program', system);
  if (program !== null) return { file: program, args: rest, cwd, env: childEnv, copy: 'external' };
  const script = system === undefined ? findProgram(name, env, 'script') : findProgram(name, env, 'script', system);
  if (script === null) return `${name} was not found on a qualified PATH entry`;
  const quoted = rest.map(cmdArgument);
  if (quoted.some((value) => value === null)) return `cmd.exe cannot pass an argument of ${name} unchanged`;
  return {
    file: windowsShell(env),
    args: windowsShellArgs(script, quoted as string[]),
    cwd,
    env: childEnv,
    windowsVerbatimArguments: true,
    copy: 'external',
  };
}

/**
 * Streaming spawner using `../process-tree.js` (`OWN_GROUP`, `signalGroup`, `stopTree`):
 * - Spawns with `stdio: ['ignore', 'pipe', 'pipe']`, `windowsHide: true`, and `detached: OWN_GROUP`.
 * - Line-buffers `stdout` and `stderr` independently and sanitizes every line via `sanitize()`.
 * - On `AbortSignal` abort, cleanly terminates the entire child process group (POSIX) or tree (Windows).
 */
export const spawnStreaming: StreamingSpawner = (file, args, options) => {
  if (options.signal?.aborted === true) {
    return Promise.resolve({ exitCode: null, aborted: true });
  }
  return new Promise<StreamingSpawnResult>((resolve, reject) => {
    let child: ReturnType<typeof spawnChild>;
    try {
      child = spawnChild(file, [...args], {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments === true,
        detached: OWN_GROUP,
      });
    } catch (error) {
      reject(error);
      return;
    }

    const ascii = options.ascii === true;
    const stdoutBuf = new LineBuffer((line) => options.onLine?.(line, 'stdout'), { ascii });
    const stderrBuf = new LineBuffer((line) => options.onLine?.(line, 'stderr'), { ascii });

    let settled = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      options.signal?.removeEventListener('abort', onAbort);
      process.off('exit', onProcessExit);
    };

    const flushAll = (): void => {
      stdoutBuf.flush();
      stderrBuf.flush();
    };

    const finish = (result: StreamingSpawnResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      flushAll();
      resolve(result);
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      flushAll();
      reject(error);
    };

    const forceStop = (): void => {
      stopTree(child, options.env);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (settleTimer === null) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          finish({ exitCode: null, aborted: true });
        }, 200);
        settleTimer.unref?.();
      }
    };

    const onProcessExit = (): void => {
      stopTree(child, options.env);
    };

    const onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      if (OWN_GROUP) {
        signalGroup(child, 'SIGINT');
        const graceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        if (graceMs === 0) {
          forceStop();
        } else {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (!settled) forceStop();
          }, graceMs);
          killTimer.unref?.();
        }
      } else {
        forceStop();
      }
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });
    process.on('exit', onProcessExit);

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => stdoutBuf.push(chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => stderrBuf.push(chunk));

    child.once('error', (error) => {
      if (aborted) finish({ exitCode: null, aborted: true });
      else fail(error);
    });
    child.once('close', (code) => {
      finish({ exitCode: aborted ? null : code, aborted });
    });
  });
};

/** Formats a sanitized plain-text scrollback dump of an `InlineRunSnapshot` (e.g. for `s` print-log in the drawer). */
export function formatScrollback(snapshot: InlineRunSnapshot): string {
  const lines: string[] = [];
  const stepSuffix = snapshot.stepCount > 1 ? ` (step ${snapshot.stepIndex + 1}/${snapshot.stepCount})` : '';
  lines.push(`${snapshot.offerTitle}${stepSuffix} [${snapshot.phase}]`);
  if (snapshot.command !== '') lines.push(`Command: ${snapshot.command}`);
  if (snapshot.copy !== null) lines.push(`Target: ${snapshot.copy} (${snapshot.cwd})`);
  if (snapshot.previewLines.length > 0) {
    lines.push('--- Preview ---');
    lines.push(...snapshot.previewLines);
  }
  if (snapshot.outputLines.length > 0) {
    lines.push('--- Output ---');
    lines.push(...snapshot.outputLines);
  }
  if (snapshot.outcome !== '') lines.push(snapshot.outcome);
  return lines.join('\n');
}

/**
 * Executes an `Offer` through the inline Decision 2 state machine, emitting immutable `InlineRunSnapshot` updates
 * for preview, confirmation, live streaming execution, and terminal outcomes.
 */
export async function runOfferInline(offer: Offer, state: ConsoleState, io: InlineRunIO): Promise<InlineRunResult> {
  const now = io.now ?? Date.now;
  const startedAt = now();
  const ascii = io.ascii === true;
  const maxLogLines = io.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const spawner = io.spawn ?? spawnStreaming;
  const offerTitle = sanitize(offer.title, ascii);
  const cwd = sanitize(state.root ?? io.cwd, ascii);
  const changes = offer.changes.map((entry) => sanitize(entry, ascii));

  const previewLog = new BoundedLog(maxLogLines, ascii);
  const outputLog = new BoundedLog(maxLogLines, ascii);

  let phase: InlineRunPhase = 'running';
  let stepIndex = 0;
  let stepCount = offer.steps.length;
  let command = '';
  let copy: StepCopy | null = null;
  let writesTo: WritesTo | null = null;
  let exitCode: number | null = null;
  let outcome = '';

  const isAborted = (): boolean => io.signal?.aborted === true;

  const snapshot = (): InlineRunSnapshot => ({
    phase,
    offerTitle,
    stepIndex,
    stepCount,
    command,
    copy,
    cwd,
    writesTo,
    changes: [...changes],
    previewLines: previewLog.snapshot(),
    outputLines: outputLog.snapshot(),
    exitCode,
    outcome,
    startedAt,
    elapsedMs: Math.max(0, now() - startedAt),
  });

  const emit = (): InlineRunSnapshot => {
    const snap = snapshot();
    io.onUpdate?.(snap);
    return snap;
  };

  if (offer.disabled !== undefined) {
    phase = 'failed';
    outcome = sanitize(offer.disabled, ascii);
    const snap = emit();
    return { completed: 0, exitCode: null, phase, outcome, snapshot: snap };
  }

  let steps: readonly Step[] = offer.steps;
  if (offer.input !== undefined) {
    if (isAborted()) {
      phase = 'cancelled';
      outcome = 'Cancelled; nothing ran.';
      const snap = emit();
      return { completed: 0, exitCode: null, phase, outcome, snapshot: snap };
    }
    if (io.prompt === undefined) {
      phase = 'failed';
      outcome = sanitize('This action requires text input, which is not available here.', ascii);
      const snap = emit();
      return { completed: 0, exitCode: null, phase, outcome, snapshot: snap };
    }
    const value = await io.prompt(offer.input.label, offer.input.accept);
    if (isAborted()) {
      phase = 'cancelled';
      outcome = 'Cancelled; nothing ran.';
      const snap = emit();
      return { completed: 0, exitCode: null, phase, outcome, snapshot: snap };
    }
    if (value === null) {
      phase = 'declined';
      outcome = 'Declined; nothing ran.';
      const snap = emit();
      return { completed: 0, exitCode: null, phase, outcome, snapshot: snap };
    }
    steps = offer.input.build(value);
  }

  stepCount = steps.length;
  if (steps.length === 0) {
    phase = 'done';
    exitCode = 0;
    outcome = 'Done.';
    const snap = emit();
    return { completed: 0, exitCode: 0, phase, outcome, snapshot: snap };
  }

  let completed = 0;
  const completedCommands: string[] = [];

  for (const [index, step] of steps.entries()) {
    stepIndex = index;
    writesTo = step.writesTo;
    exitCode = null;
    outcome = '';

    if (isAborted()) {
      phase = 'cancelled';
      outcome = index === 0 ? 'Cancelled; nothing ran.' : `Cancelled before step ${index + 1}.`;
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    // Re-resolve the workspace copy from disk immediately before each step (matching `run.ts`).
    const repo = state.root === null ? null : io.resolveRepo(state.root);
    if (step.requires === 'repo-copy' && repo === null) {
      phase = 'failed';
      copy = null;
      command = sanitize(shownCommand(step, step.argv), ascii);
      outcome = sanitize(
        unrunnableRepoMessage({
          stepNumber: index + 1,
          step,
          state,
          env: io.env,
          completedCommands,
        }),
        ascii,
      );
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    previewLog.clear();

    let execArgv: readonly string[];

    if (step.flow === 'immediate') {
      // Path 3: immediate — run straight away without prompting for confirmation.
      execArgv = step.argv;
    } else {
      const preview = previewArgv(step);
      if (preview !== null) {
        // Path 1: preview-apply / preview-flag — run read-only preview first; only exit 0 enables confirmation.
        const previewCmd = sanitize(shownCommand(step, preview), ascii);
        command = previewCmd;
        copy = runsOn({ ...step, argv: preview }, { running: state.running, repo });
        phase = 'previewing';

        const previewTarget = resolveStepTarget(step, preview, state, repo, io.env, io.cwd, io.programSystem);
        if (typeof previewTarget === 'string') {
          previewLog.push(previewTarget);
          phase = 'preview-failed';
          outcome = sanitize(`Preview stopped at step ${index + 1}: ${shownArgument(previewTarget)}.`, ascii);
          const snap = emit();
          return { completed, exitCode: null, phase, outcome, snapshot: snap };
        }

        copy = previewTarget.copy;
        previewLog.push(`$ ${previewCmd}`);
        emit();

        let previewResult: StreamingSpawnResult;
        try {
          previewResult = await spawner(previewTarget.file, previewTarget.args, {
            cwd: previewTarget.cwd,
            env: previewTarget.env,
            ...(previewTarget.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
            ...(io.signal !== undefined ? { signal: io.signal } : {}),
            ascii,
            onLine: (line) => {
              previewLog.push(line);
              emit();
            },
          });
        } catch (error) {
          if (isAborted()) {
            phase = 'cancelled';
            outcome = `Cancelled during preview at step ${index + 1}.`;
            const snap = emit();
            return { completed, exitCode: null, phase, outcome, snapshot: snap };
          }
          const detail = `could not start: ${error instanceof Error ? error.message : String(error)}`;
          previewLog.push(detail);
          phase = 'preview-failed';
          outcome = sanitize(`Preview failed at step ${index + 1}: ${shownArgument(detail)}.`, ascii);
          const snap = emit();
          return { completed, exitCode: null, phase, outcome, snapshot: snap };
        }

        if (previewResult.aborted || isAborted()) {
          phase = 'cancelled';
          outcome = `Cancelled during preview at step ${index + 1}.`;
          const snap = emit();
          return { completed, exitCode: null, phase, outcome, snapshot: snap };
        }

        if (previewResult.exitCode !== 0) {
          exitCode = previewResult.exitCode;
          const how = previewResult.exitCode === null ? 'ended by a signal' : `exited ${previewResult.exitCode}`;
          phase = 'preview-failed';
          outcome = sanitize(
            previewResult.exitCode === 2 && previewTarget.copy === 'repo'
              ? `Preview failed at step ${index + 1}: this workspace's ia ${shownArgument(repo?.version ?? '')} refused the command as usage (exit 2); it may be older than the command this console runs.`
              : `Preview failed at step ${index + 1}: ${previewCmd} ${how}.`,
            ascii,
          );
          const snap = emit();
          return { completed, exitCode, phase, outcome, snapshot: snap };
        }
      }

      // Path 1 (after preview exit 0) & Path 2 (confirm-only, 0 launches before consent):
      // Transition to confirming, invoke the epoch-barrier callback, and require fresh explicit y/yes consent.
      const finalArgv = step.flow === 'preview-flag' ? step.argv : confirmedArgv(step);
      const finalCmd = sanitize(shownCommand(step, finalArgv), ascii);
      const finalCopy = runsOn({ ...step, argv: finalArgv }, { running: state.running, repo });
      const request: ConsentRequest = {
        offerTitle,
        stepIndex: index,
        stepCount: steps.length,
        command: finalCmd,
        argv: [...finalArgv],
        program: step.program,
        copy: finalCopy,
        cwd,
        writesTo: step.writesTo,
        changes: [...changes],
        hasPreview: preview !== null,
        previewLines: previewLog.snapshot(),
        question: sanitize(`${preview === null ? 'Run' : 'Apply'}: ${finalCmd}?`, ascii),
      };

      phase = 'confirming';
      command = finalCmd;
      copy = finalCopy;
      // Epoch barrier fires BEFORE rendering/reading confirmation so queued keystrokes cannot auto-confirm.
      io.onConfirmReady?.(request);
      emit();

      const answer = await io.requestConsent(request);
      if (isAborted()) {
        phase = 'cancelled';
        outcome = index === 0 ? 'Cancelled; nothing ran.' : `Cancelled before step ${index + 1}.`;
        const snap = emit();
        return { completed, exitCode: null, phase, outcome, snapshot: snap };
      }

      if (evaluateConsent(answer) !== 'approve') {
        phase = 'declined';
        outcome = `Declined; ${index === 0 ? 'nothing ran' : `stopped before step ${index + 1}`}.`;
        const snap = emit();
        return { completed, exitCode: null, phase, outcome, snapshot: snap };
      }

      // Only the exact reviewed argv may execute after approval.
      execArgv = finalArgv;
    }

    if (isAborted()) {
      phase = 'cancelled';
      outcome = index === 0 ? 'Cancelled; nothing ran.' : `Cancelled before step ${index + 1}.`;
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    const execCmd = sanitize(shownCommand(step, execArgv), ascii);
    command = execCmd;
    copy = runsOn({ ...step, argv: execArgv }, { running: state.running, repo });
    phase = 'running';

    const execTarget = resolveStepTarget(step, execArgv, state, repo, io.env, io.cwd, io.programSystem);
    if (typeof execTarget === 'string') {
      outputLog.push(execTarget);
      phase = 'failed';
      outcome = sanitize(`Stopped at step ${index + 1}: ${shownArgument(execTarget)}.`, ascii);
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    copy = execTarget.copy;
    outputLog.push(`$ ${execCmd}`);
    emit();

    let runResult: StreamingSpawnResult;
    try {
      runResult = await spawner(execTarget.file, execTarget.args, {
        cwd: execTarget.cwd,
        env: execTarget.env,
        ...(execTarget.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
        ...(io.signal !== undefined ? { signal: io.signal } : {}),
        ascii,
        onLine: (line) => {
          outputLog.push(line);
          emit();
        },
      });
    } catch (error) {
      if (isAborted()) {
        phase = 'cancelled';
        outcome = `Cancelled at step ${index + 1}.`;
        const snap = emit();
        return { completed, exitCode: null, phase, outcome, snapshot: snap };
      }
      const detail = `could not start: ${error instanceof Error ? error.message : String(error)}`;
      outputLog.push(detail);
      phase = 'failed';
      outcome = sanitize(`Stopped at step ${index + 1}: ${shownArgument(detail)}.`, ascii);
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    if (runResult.aborted || isAborted()) {
      phase = 'cancelled';
      outcome = `Cancelled at step ${index + 1}.`;
      const snap = emit();
      return { completed, exitCode: null, phase, outcome, snapshot: snap };
    }

    if (runResult.exitCode !== 0) {
      exitCode = runResult.exitCode;
      const how = runResult.exitCode === null ? 'ended by a signal' : `exited ${runResult.exitCode}`;
      phase = 'failed';
      outcome = sanitize(
        runResult.exitCode === 2 && execTarget.copy === 'repo'
          ? `Stopped at step ${index + 1}: this workspace's ia ${shownArgument(repo?.version ?? '')} refused the command as usage (exit 2); it may be older than the command this console runs.`
          : `Stopped at step ${index + 1}: ${shownCommand(step, step.argv)} ${how}.`,
        ascii,
      );
      const snap = emit();
      return { completed, exitCode, phase, outcome, snapshot: snap };
    }

    completed += 1;
    completedCommands.push(shownCommand(step, step.argv));
  }

  phase = 'done';
  exitCode = 0;
  outcome = steps.length > 1 ? `Done: ${completed} steps.` : 'Done.';
  const snap = emit();
  return { completed, exitCode: 0, phase, outcome, snapshot: snap };
}
