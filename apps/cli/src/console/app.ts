/**
 * The console's event loop: bare `ia` on an interactive terminal (consumer CLI contract §1.2). It enters the alternate
 * screen immediately with display-only cached state (or a clean loading shell) while discovery, git checks, and doctor
 * collection run off the UI thread (`doctor-worker.ts`), then draws one of two views: inside a workspace, that
 * workspace's own view; outside any, the all-workspaces view over the tracked list, with Find highlighted when the list
 * is empty. Tab switches between them. It feeds stdin through one key decoder, arming a short timer while a lone ESC
 * could still start a sequence, while preserving Decision 1 bracketed-paste suppression across overlay and mode
 * transitions.
 *
 * In a workspace's view, `←`/`→` switch keyboard focus between the offer list and the detail pane (`PgUp`/`PgDn` always
 * scroll the detail pane without moving the list cursor, and every pane scroll is strictly clamped via `scrollBy` /
 * `clampScroll`, re-clamping on resize). Enter runs the selected offer in the normal screen (run.ts) and reloads (never
 * enabled while loading or displaying cached state); `r` reloads; `?` shows the keys; `q`, Ctrl-C, or Escape in the
 * offers view quits with 0 (Escape elsewhere returns to the offers view / list focus, restoring prior focus). In the
 * all-workspaces view space selects a row, `a` selects every row a batchable offer fires on, enter opens a row's own
 * view (Escape returns), `b` moves to the batch list, where enter shows a batch's preview and enter again runs it in
 * the normal screen (batch-screen.ts), and `f` opens a cursor-editable folder line (`TextBuffer`) to find workspaces
 * in. The tracked rows show display-only cached rows when available while live checks stream in off-thread; quitting
 * aborts the loads still running and closes the worker pool.
 *
 * One offer or batch runs at a time. Once a run starts or the console begins to finish, the rest of an already-decoded
 * read is discarded, and no key navigates while a run goes on. stdin has one owner at a time: the console's decoder, a
 * confirmation line or a one-key wait; before a child starts the console pauses stdin and lets go of it, and takes it
 * back only for its own input.
 *
 * One teardown restores the terminal (console/terminal.ts) on quit, on a throw anywhere in the loop (exit 1, the error
 * printed in the normal screen), on an output failure such as a closed pipe (exit 1), on `uncaughtException` and
 * `unhandledRejection` (exit 1), and on `SIGINT`, `SIGTERM`, `SIGHUP` and, on Windows, `SIGBREAK` (exit 128 plus the
 * signal's number: 130, 143, 129, 149). A process `exit` restores it synchronously. These handlers exist only while the
 * console runs.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { sameFile } from '@inventarch/db/internal/paths';
import { readIaConfig } from '@inventarch/distribution/updates';
import type { Extension } from '../consumer.js';
import { consents } from '../consumer.js';
import { iaHomeOf } from '../discovery.js';
import type { DoctorRequest, DoctorView } from '../doctor.js';
import { ALLOW_HANDOFF, NO_HANDOFF, rememberCommitted, runnableCopy } from '../handoff.js';
import type { LocalCli } from '../local-cli.js';
import type { Env } from '../program.js';
import type { Capabilities } from '../render.js';
import { resolveCapabilities } from '../render.js';
import type { TrackedState, TrackedWorkspace } from '../tracked.js';
import { findWorkspaces, readTracked, trackedRow, trackedState, trackWorkspaces } from '../tracked.js';
import { batchChoices, planBatch, selectNeeding } from './batch-plan.js';
import type { Runner } from './batch-run.js';
import { defaultRunner, enclosingTop, gitTop } from './batch-run.js';
import { batchScreen } from './batch-screen.js';
import type { DoctorWorkerPool } from './doctor-worker.js';
import { createDoctorWorkerPool } from './doctor-worker.js';
import { applyTextEdit, clampScroll, createTextBuffer, FocusManager, scrollBy } from './focus.js';
import { sanitize } from './grid.js';
import type { Input } from './keys.js';
import { KeyDecoder } from './keys.js';
import type { BatchPreview, FoundList } from './layout-all.js';
import { allPaneMetrics, itemAt, itemCount, layoutAll } from './layout-all.js';
import type { FocusPane, PaneMetrics, Prompt, View } from './layout-repo.js';
import { geometry, layoutRepo, listScroll, repoPaneMetrics } from './layout-repo.js';
import type { OffThreadLoader, SpawnDoctor } from './load.js';
import { createRefreshCoordinator, loadState, shouldUseWorker } from './load.js';
import type { Offer } from './offers.js';
import { offersFor } from './offers.js';
import type { Spawner } from './run.js';
import { runOffer, spawnInherited } from './run.js';
import type { ConsoleState } from './state.js';
import type { CachedWorkspaceEntry, ConsoleCache } from './state-cache.js';
import {
  cachedRepoRow,
  cachedStateShell,
  canonicalRoot,
  lookupCachedWorkspace,
  readConsoleCache,
  updateConsoleCache,
} from './state-cache.js';
import type { TerminalIO } from './terminal.js';
import { Screen } from './terminal.js';
import { detectColorTier } from './theme.js';
import type { RepoRow } from './workspaces-state.js';
import {
  doctorPool,
  loadAll,
  loadingRow,
  NOT_ITSELF,
  ownRoot,
  setAside,
  summarize,
  WORKSPACE_DOCTOR_TIMEOUT_MS,
} from './workspaces-state.js';

export const ESCAPE_TIMEOUT_MS = 50;
const SPINNER_INTERVAL_MS = 80;

export type ConsoleSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGBREAK';
export type HookEvent = 'exit' | 'uncaughtException' | 'unhandledRejection' | ConsoleSignal;
/** The signals the console tears down on: Ctrl-Break (`SIGBREAK`) exists on Windows only. */
export const consoleSignals = (platform: NodeJS.Platform): readonly ConsoleSignal[] =>
  platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** 128 plus the signal's number, as a shell reports a process a signal ended. */
export const SIGNAL_EXIT: Readonly<Record<ConsoleSignal, number>> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
  SIGBREAK: 149,
};

/** The process events the console listens to while it runs; injected by tests. */
export interface ProcessHooks {
  on(event: HookEvent, listener: (value?: unknown) => void): void;
  off(event: HookEvent, listener: (value?: unknown) => void): void;
  exit(code: number): void;
  readonly platform?: NodeJS.Platform;
}
const PROCESS: ProcessHooks = {
  on: (event, listener) => process.on(event as NodeJS.Signals, listener),
  off: (event, listener) => process.off(event as NodeJS.Signals, listener),
  exit: (code) => process.exit(code),
  platform: process.platform,
};

/**
 * The workspace's own copy as the disk has it now, by the rule hand-off applies (handoff.ts `runnableCopy`): found up to
 * the workspaces root that hoists it, and runnable only with `IA_ALLOW_HANDOFF=1`, unless the repository commits it or
 * the user set `IA_NO_HANDOFF=1`. Otherwise every `ia` step runs on the running copy (`running`), as when no copy is
 * installed.
 */
export function resolveRepo(
  root: string,
  env: Env,
  running: string,
  committed?: (packageRoot: string) => boolean,
): LocalCli | null {
  return runnableCopy(root, { env, running, ...(committed === undefined ? {} : { committed }) });
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const GIT_LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'];

const fileIdentity = (path: string): string => {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return '-';
  }
};

function gitIndexOf(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    const dotGit = join(at, '.git');
    let text: string | null = null;
    try {
      text = readFileSync(dotGit, 'utf8');
    } catch {
      // Directory, absent, or unreadable.
    }
    if (text !== null) {
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
      if (gitdir !== undefined) return join(resolvePath(at, gitdir), 'index');
    } else if (existsSync(join(dotGit, 'HEAD'))) {
      return join(dotGit, 'index');
    }
    if (dirname(at) === at) return null;
  }
}

/** Disk stamp matching `handoff.ts` (`copyState`) so worker-verified uncommitted copies need not re-spawn git. */
function copyDiskStamp(packageRoot: string): string | null {
  if (GIT_LOCATION.some((name) => process.env[name] !== undefined)) return null;
  const at = real(packageRoot);
  const index = gitIndexOf(at);
  return [at, fileIdentity(join(at, 'package.json')), index ?? '-', index === null ? '-' : fileIdentity(index)].join(
    '\0',
  );
}

/** Looks up a cached display summary for `cwd` or any enclosing cached workspace root without walking `.ia/src`. */
function lookupCachedForCwd(cache: ConsoleCache, cwd: string): CachedWorkspaceEntry | null {
  if (Object.keys(cache.workspaces).length === 0) return null;
  let current = canonicalRoot(cwd);
  for (;;) {
    const hit = lookupCachedWorkspace(cache, current);
    if (hit !== null) return hit;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** True when `state` is a display-only cached/loading shell (`state-cache.ts`). */
const isCachedShell = (value: ConsoleState): boolean =>
  'loading' in value && (value as { readonly loading?: boolean }).loading === true;

type OverlayId = 'help' | 'prompt' | 'found';

export async function runConsole(input: {
  readonly io: TerminalIO;
  readonly input: NodeJS.ReadableStream;
  readonly env: Env;
  readonly cwd: string;
  readonly packageRoot: string;
  readonly version: string;
  readonly spawn?: Spawner;
  readonly setTimer?: typeof setTimeout;
  readonly clearTimer?: typeof clearTimeout;
  readonly extensions?: readonly Extension[];
  readonly collect?: (request: DoctorRequest) => DoctorView;
  /** Optional async doctor collector (allows tests to simulate delayed diagnostics cleanly). */
  readonly collectAsync?: (request: DoctorRequest) => Promise<DoctorView>;
  /** Optional git tracked-copy check override. */
  readonly committed?: (packageRoot: string) => boolean;
  /** Optional async git tracked-copy check (allows tests to simulate delayed Git checks cleanly). */
  readonly committedAsync?: (packageRoot: string) => Promise<boolean>;
  /** Optional off-thread snapshot loader override for tests. */
  readonly loadOffThread?: OffThreadLoader;
  /** Optional shared off-thread worker pool override. */
  readonly workerPool?: DoctorWorkerPool;
  /** Explicitly force or disable worker-thread execution. */
  readonly offThread?: boolean;
  /** Optional override for the IA home directory used by the display-only console cache. */
  readonly cacheHome?: string | null;
  readonly spawnDoctor?: SpawnDoctor;
  readonly resolveRepo?: (root: string) => LocalCli | null;
  readonly hooks?: ProcessHooks;
  /** The runner a batch's git, package-manager and `ia` commands go through; the real one by default. */
  readonly runner?: Runner;
}): Promise<number> {
  const { io, env } = input;
  const hooks = input.hooks ?? PROCESS;
  const setTimer = input.setTimer ?? setTimeout,
    clearTimer = input.clearTimer ?? clearTimeout;
  const spawner = input.spawn ?? spawnInherited;
  const extensions = input.extensions ?? [];
  const consoles = extensions.flatMap((extension) => (extension.console === undefined ? [] : [extension.console]));

  // Bare `ia` has no flags: colour, tier and ASCII come from the environment and the terminal.
  const caps: Capabilities = resolveCapabilities({ env, isTTY: true, columns: io.columns() }, {});
  const colorTier = detectColorTier(env, caps.color);
  const screen = new Screen(io, caps.color, colorTier);
  const print = (text: string): void => io.write(`${text}\n`);

  const useWorker = shouldUseWorker({
    ...(input.collect === undefined ? {} : { collect: input.collect }),
    ...(input.collectAsync === undefined ? {} : { collectAsync: input.collectAsync }),
    ...(input.committed === undefined ? {} : { committed: input.committed }),
    ...(input.committedAsync === undefined ? {} : { committedAsync: input.committedAsync }),
    ...(input.loadOffThread === undefined ? {} : { loadOffThread: input.loadOffThread }),
    ...(input.offThread === undefined ? {} : { offThread: input.offThread }),
  });
  const ownedWorkerPool = useWorker && input.workerPool === undefined ? createDoctorWorkerPool() : null;
  const workerPool = input.workerPool ?? ownedWorkerPool ?? undefined;

  // Main-thread committed memo for step execution (`repoOf`) and non-worker loads.
  // When worker threads verify an uncommitted copy for an unchanged disk stamp, we reuse that exact stamp-checked
  // answer so a single workspace copy is never queried twice across the worker/main boundary.
  const baseCommitted = input.committed ?? rememberCommitted();
  const verifiedUncommitted = new Map<string, string>();
  const committed = (packageRoot: string): boolean => {
    if (input.committed !== undefined) return input.committed(packageRoot);
    const key = real(packageRoot);
    const expected = verifiedUncommitted.get(key);
    if (expected !== undefined) {
      const current = copyDiskStamp(packageRoot);
      if (current !== null && current === expected) return false;
      verifiedUncommitted.delete(key);
    }
    return baseCommitted(packageRoot);
  };
  const repoOf = input.resolveRepo ?? ((root: string) => resolveRepo(root, env, input.packageRoot, committed));

  const recordWorkerUncommitted = (loaded: ConsoleState, priorStamp: { root: string; stamp: string } | null): void => {
    if (!useWorker || loaded.repo === null || priorStamp === null) return;
    if (sameFile(loaded.repo.packageRoot, input.packageRoot)) return;
    if (env[ALLOW_HANDOFF] !== '1' || env[NO_HANDOFF] === '1') return;
    const loadedKey = real(loaded.repo.packageRoot);
    if (loadedKey === priorStamp.root) verifiedUncommitted.set(loadedKey, priorStamp.stamp);
  };

  /** Monotonic coordinators prevent out-of-order refresh completions from overwriting newer results or enabling actions. */
  const refreshCoordinator = createRefreshCoordinator();
  const allCoordinator = createRefreshCoordinator();
  /** Controllers for auxiliary async work (such as `trackWorkspaces` lock waits), aborted on quit. */
  const loads = new Set<AbortController>();

  const loadWorkspace = (cwd: string, signal: AbortSignal, timeoutMs?: number): Promise<ConsoleState> =>
    loadState({
      cwd,
      env,
      packageRoot: input.packageRoot,
      version: input.version,
      extensions,
      signal,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(input.collect === undefined ? {} : { collect: input.collect }),
      ...(input.collectAsync === undefined ? {} : { collectAsync: input.collectAsync }),
      ...(!useWorker && input.committedAsync === undefined ? { committed } : {}),
      ...(input.committed !== undefined ? { committed: input.committed } : {}),
      ...(input.committedAsync === undefined ? {} : { committedAsync: input.committedAsync }),
      ...(input.spawnDoctor === undefined ? {} : { spawnDoctor: input.spawnDoctor }),
      ...(workerPool === undefined ? {} : { workerPool }),
      ...(input.loadOffThread === undefined ? {} : { loadOffThread: input.loadOffThread }),
      ...(input.offThread === undefined ? {} : { offThread: input.offThread }),
    });

  // Never call `offersFor` on a cached/loading shell: cached rows are strictly display-only and must never enable actions.
  const computeOffers = (value: ConsoleState): readonly Offer[] =>
    isCachedShell(value) ? [] : offersFor(value, consoles);

  // Immediately hydrate a display-only cached shell (or clean loading shell) so the screen paints before live checks land.
  const initialHomeDir = input.cacheHome !== undefined ? input.cacheHome : (iaHomeOf(env) ?? null);
  const initialCache = readConsoleCache(initialHomeDir);
  const initialCachedEntry = lookupCachedForCwd(initialCache, input.cwd);

  /** The console's own workspace, or the running copy's view outside one (starts as display-only shell). */
  let home: ConsoleState = cachedStateShell({
    root: initialCachedEntry?.root ?? null,
    packageRoot: input.packageRoot,
    version: input.version,
    home: initialHomeDir,
    entry: initialCachedEntry,
  });
  let homeLoaded = false;
  /** The workspace view's state: `home`, or a workspace opened from the table. */
  let state: ConsoleState = home;
  let offers: readonly Offer[] = [];
  let repoLoading = true;

  const focus = new FocusManager<FocusPane, OverlayId>(['list', 'pane'], 'list');
  let diagnosticsReturnPane: FocusPane = 'list';
  let helpReturnView: View = 'offers';
  let helpReturnScroll = 0;

  const ui: {
    mode: 'repo' | 'all';
    /** The workspace opened from the table, and its row (null for a worktree opened after a batch). */
    drilled: { readonly root: string; readonly row: number | null } | null;
    selected: number;
    scroll: { list: number; pane: number };
    view: View;
    message: string | null;
    prompt: Prompt | null;
  } = {
    mode: 'repo',
    drilled: null,
    selected: 0,
    scroll: { list: 0, pane: 0 },
    view: 'offers',
    message: null,
    prompt: null,
  };
  const all: {
    rows: RepoRow[];
    loaded: boolean;
    selected: Set<number>;
    cursor: number;
    paneScroll: number;
    preview: BatchPreview | null;
    found: FoundList | null;
    message: string | null;
  } = {
    rows: [],
    loaded: false,
    selected: new Set(),
    cursor: 0,
    paneScroll: 0,
    preview: null,
    found: null,
    message: null,
  };
  let batchController: AbortController | null = null;
  // Every workspace doctor the console starts, the table's and an opened workspace's refresh, shares these slots.
  const pool = doctorPool();

  const homeDir = (): string | null => home?.facts.home ?? iaHomeOf(env) ?? null;
  const cacheHomeDir = (): string | null => (input.cacheHome !== undefined ? input.cacheHome : homeDir());
  const persistCache = (states: readonly ConsoleState[]): void => {
    try {
      updateConsoleCache(cacheHomeDir(), states);
    } catch {
      // Cache persistence is strictly best-effort and must never disrupt the console.
    }
  };

  const decoder = new KeyDecoder();
  // stdin's one owner, or null. `epoch` changes whenever ownership changes or a run starts, which ends the dispatch of
  // keys already decoded from one read.
  let consumer: ((chunk: string) => void) | null = null;
  let attached = false,
    epoch = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let spinnerTick = 0;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;

  const onData = (chunk: string | Buffer): void => {
    consumer?.(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  };
  const own = (next: (chunk: string) => void): void => {
    consumer = next;
    epoch += 1;
    if (!attached) {
      input.input.on('data', onData);
      attached = true;
    }
    input.input.resume?.();
  };
  const release = (): void => {
    consumer = null;
    epoch += 1;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (attached) {
      input.input.off('data', onData);
      attached = false;
    }
    input.input.pause?.();
  };

  return new Promise<number>((resolve) => {
    let finished = false,
      running = false,
      opening = false,
      child = false;
    // A confirmation, one-key wait or batch the console itself owns; Ctrl-C cancels it.
    let waiting: { readonly cancel: () => void } | null = null;
    let keyHandler: (key: Input) => void = () => {};
    let unsubscribe: (() => void) | null = null,
      unsubscribeError: (() => void) | null = null;
    const signals = consoleSignals(hooks.platform ?? process.platform);

    const stopSpinner = (): void => {
      if (spinnerTimer !== null) {
        clearInterval(spinnerTimer);
        spinnerTimer = null;
      }
    };
    const isRepoLoading = (): boolean => repoLoading || isCachedShell(state);
    const isAllLoading = (): boolean => all.rows.some((row) => row.state === 'loading');
    const isAnyLoading = (): boolean => (ui.mode === 'repo' ? isRepoLoading() : isAllLoading());

    const removeHooks = (): void => {
      for (const [event, listener] of handlers) hooks.off(event, listener);
      unsubscribe?.();
      unsubscribe = null;
      unsubscribeError?.();
      unsubscribeError = null;
    };

    /** The one teardown: stdin let go, timers/workers stopped, handlers removed, background loads aborted, terminal restored. */
    const finish = (code: number, error?: unknown, sync = false): void => {
      if (finished) return;
      finished = true;
      stopSpinner();
      refreshCoordinator.cancel();
      allCoordinator.cancel();
      for (const controller of loads) controller.abort();
      release();
      removeHooks();
      batchController?.abort();
      screen.leave(sync);
      waiting?.cancel();
      if (error !== undefined) {
        const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
        try {
          const say = sync && io.writeSync !== undefined ? io.writeSync.bind(io) : io.write.bind(io);
          for (const line of `ia: the console stopped: ${text}`.split(/\r?\n/)) say(`${sanitize(line)}\n`);
        } catch {
          // The terminal itself failed; there is nowhere left to say so.
        }
      }
      if (ownedWorkerPool !== null) {
        if (sync) {
          void ownedWorkerPool.close();
          resolve(code);
        } else {
          void ownedWorkerPool.close().finally(() => resolve(code));
        }
      } else {
        resolve(code);
      }
    };
    const crash = (error: unknown): void => {
      // The process ends right after: restore synchronously, since an ordinary write may still be queued then.
      finish(1, error, true);
      hooks.exit(1);
    };
    const onSignal = (name: ConsoleSignal) => (): void => {
      // A running child receives the terminal's signals itself and decides; the console waits for it.
      if (child) return;
      if (name === 'SIGINT' && waiting !== null) {
        waiting.cancel();
        return;
      }
      finish(SIGNAL_EXIT[name], undefined, true);
      hooks.exit(SIGNAL_EXIT[name]);
    };
    const handlers: [HookEvent, (value?: unknown) => void][] = [
      ['exit', () => finish(0, undefined, true)],
      ['uncaughtException', crash],
      ['unhandledRejection', crash],
      ...signals.map((name): [HookEvent, () => void] => [name, onSignal(name)]),
    ];
    for (const [event, listener] of handlers) hooks.on(event, listener);
    // The failed stream is not trusted with the restoration: it is written synchronously, through what survives.
    unsubscribeError = io.onError?.((error) => finish(1, error, true)) ?? null;

    const choices = () => batchChoices(all.rows, all.selected);
    const activeRepoFocus = (): FocusPane => (ui.view === 'help' || ui.view === 'diagnostics' ? 'pane' : focus.pane);
    const activeAllFocus = (): FocusPane => (all.found !== null ? 'list' : focus.pane);

    const currentRepoPaneMetrics = (): PaneMetrics =>
      repoPaneMetrics({
        state,
        offers,
        selected: ui.selected,
        view: ui.view,
        caps,
        columns: io.columns(),
        rows: io.rows(),
        drilled: ui.drilled !== null,
        loading: isRepoLoading(),
        spinnerTick,
      });

    const currentAllPaneMetrics = (): PaneMetrics =>
      allPaneMetrics({
        repos: all.rows,
        summary: summarize(all.rows, { latest: home.facts.latest }, input.version),
        selected: all.selected,
        cursor: all.cursor,
        choices: choices(),
        preview: all.preview,
        found: all.found,
        caps,
        columns: io.columns(),
        rows: io.rows(),
        spinnerTick,
      });

    const scrollRepoPane = (delta: number): void => {
      const { contentHeight, viewportHeight } = currentRepoPaneMetrics();
      ui.scroll.pane = scrollBy(ui.scroll.pane, delta, contentHeight, viewportHeight);
    };

    const scrollAllPane = (delta: number): void => {
      const { contentHeight, viewportHeight } = currentAllPaneMetrics();
      all.paneScroll = scrollBy(all.paneScroll, delta, contentHeight, viewportHeight);
    };

    const reclampScroll = (): void => {
      if (ui.mode === 'repo') {
        const { contentHeight, viewportHeight } = currentRepoPaneMetrics();
        ui.scroll.pane = clampScroll(ui.scroll.pane, contentHeight, viewportHeight);
      } else {
        const { contentHeight, viewportHeight } = currentAllPaneMetrics();
        all.paneScroll = clampScroll(all.paneScroll, contentHeight, viewportHeight);
      }
    };

    const render = (): void => {
      if (finished) return;
      // Only the console's own screen is drawn on; elsewhere a resize only marks the next frame as a full one.
      if (!screen.active) {
        screen.invalidate();
        return;
      }
      const columns = io.columns(),
        rows = io.rows();
      const pasteSuppressed = decoder.isPasteSuppressed();
      if (ui.mode === 'all') {
        const summary = summarize(all.rows, { latest: home.facts.latest }, input.version);
        const metrics = allPaneMetrics({
          repos: all.rows,
          summary,
          selected: all.selected,
          cursor: all.cursor,
          choices: choices(),
          preview: all.preview,
          found: all.found,
          caps,
          columns,
          rows,
          spinnerTick,
        });
        all.paneScroll = clampScroll(all.paneScroll, metrics.contentHeight, metrics.viewportHeight);
        screen.frame(
          layoutAll({
            repos: all.rows,
            summary,
            selected: all.selected,
            cursor: all.cursor,
            choices: choices(),
            preview: all.preview,
            found: all.found,
            message: all.message,
            prompt: ui.prompt,
            repoTab: home.root !== null,
            caps,
            columns,
            rows,
            paneScroll: all.paneScroll,
            focusedPane: activeAllFocus(),
            loading: isAllLoading(),
            spinnerTick,
            pasteSuppressed,
          }),
        );
        return;
      }
      const at = geometry(state.areas.length, columns, rows);
      if (at !== null) ui.scroll.list = listScroll(offers, ui.selected, at.list.height, ui.scroll.list);
      const metrics = repoPaneMetrics({
        state,
        offers,
        selected: ui.selected,
        view: ui.view,
        caps,
        columns,
        rows,
        drilled: ui.drilled !== null,
        loading: isRepoLoading(),
        spinnerTick,
      });
      ui.scroll.pane = clampScroll(ui.scroll.pane, metrics.contentHeight, metrics.viewportHeight);
      screen.frame(
        layoutRepo({
          state,
          offers,
          selected: ui.selected,
          scroll: ui.scroll,
          view: ui.view,
          message: ui.message,
          prompt: ui.prompt,
          caps,
          columns,
          rows,
          drilled: ui.drilled !== null,
          focusedPane: activeRepoFocus(),
          loading: isRepoLoading(),
          spinnerTick,
          pasteSuppressed,
        }),
      );
    };

    const guard = (work: () => void | Promise<void>): void => {
      try {
        const result = work();
        if (result instanceof Promise) result.catch((error: unknown) => finish(1, error));
      } catch (error) {
        finish(1, error);
      }
    };

    const syncSpinner = (): void => {
      const active = !finished && screen.active && isAnyLoading();
      if (active && spinnerTimer === null) {
        spinnerTimer = setInterval(() => {
          if (finished || !screen.active || !isAnyLoading()) {
            stopSpinner();
            return;
          }
          spinnerTick = (spinnerTick + 1) % 1000;
          guard(render);
        }, SPINNER_INTERVAL_MS);
        spinnerTimer.unref?.();
      } else if (!active && spinnerTimer !== null) {
        stopSpinner();
      }
    };

    /** Keys from one read, dispatched until the console finishes, a run starts or stdin changes owner. */
    const dispatch = (keys: readonly Input[]): void => {
      const at = epoch;
      for (const key of keys) {
        if (finished || epoch !== at) return;
        keyHandler(key);
      }
    };
    const consoleInput = (chunk: string): void => {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      const wasSuppressed = decoder.isPasteSuppressed();
      dispatch(decoder.push(chunk));
      if (!finished && consumer === consoleInput && decoder.isPasteSuppressed() !== wasSuppressed) {
        render();
      }
      if (!finished && consumer === consoleInput && decoder.pending())
        timer = setTimer(() => {
          timer = null;
          const beforeSuppressed = decoder.isPasteSuppressed();
          const beforeAbandoned = decoder.isPasteAbandoned();
          dispatch(decoder.flush());
          if (
            !finished &&
            consumer === consoleInput &&
            (decoder.isPasteSuppressed() !== beforeSuppressed || decoder.isPasteAbandoned() !== beforeAbandoned)
          ) {
            render();
          }
        }, ESCAPE_TIMEOUT_MS);
    };
    const takeConsole = (): void => own(consoleInput);

    /** A tracked row rebuilt from a freshly loaded state. */
    const rowFrom = (tracked: TrackedWorkspace, loaded: ConsoleState): RepoRow => ({
      tracked,
      state: loaded.repoFailure === null ? 'ready' : 'failed',
      console: loaded,
      offers: computeOffers(loaded),
      failure: loaded.repoFailure,
    });
    /** Stops any active home or drilled refresh: its result could only be stale now. */
    const dropRefresh = (): void => {
      refreshCoordinator.cancel();
    };

    const reload = async (): Promise<void> => {
      const target = ui.drilled;
      if (target === null) {
        // Guarded by monotonic refresh generation: a newer refresh, or a workspace opened from the table while this
        // one loads, invalidates this token and its result is discarded rather than overwriting newer state.
        const token = refreshCoordinator.next();
        repoLoading = true;
        syncSpinner();
        const priorRepo = !isCachedShell(home) && home.repo !== null ? home.repo : null;
        const priorStamp =
          priorRepo === null
            ? null
            : (() => {
                const stamp = copyDiskStamp(priorRepo.packageRoot);
                return stamp === null ? null : { root: real(priorRepo.packageRoot), stamp };
              })();
        const loaded = await loadWorkspace(input.cwd, token.signal);
        if (finished || !token.isCurrent() || ui.drilled !== target || token.signal.aborted) return;
        recordWorkerUncommitted(loaded, priorStamp);
        home = loaded;
        homeLoaded = true;
        state = home;
        repoLoading = false;
        persistCache([loaded]);
      } else {
        // A workspace opened from the table is read in the shared slots, bounded and cancellable; a newer refresh
        // cancels this one, and a result is kept only while that same opening and generation are still current.
        const rowOf = (): RepoRow | undefined => {
          const row = target.row === null ? undefined : all.rows[target.row];
          return row !== undefined && row.tracked.root === target.root ? row : undefined;
        };
        /** Back to the table, the opened row set aside as its root reads, rather than offer another place's actions. */
        const putAside = (set?: TrackedState): void => {
          repoLoading = false;
          const row = rowOf();
          const aside = row === undefined ? null : setAside(row.tracked, set);
          if (aside !== null) all.rows[target.row!] = aside;
          toAll();
          all.message =
            aside === null
              ? 'The opened workspace can no longer be read.'
              : aside.state === 'failed'
                ? `${aside.tracked.id}: ${NOT_ITSELF}.`
                : `${aside.tracked.id} is ${aside.state}.`;
        };
        const token = refreshCoordinator.next();
        // Checked first, as `loadAll` checks every row: a root gone or unreadable is never loaded, since discovery
        // would walk up from it and run the copy of the workspace around it only for the result to be thrown away.
        const before = trackedState(target);
        if (before !== 'present') return putAside(before);
        repoLoading = true;
        syncSpinner();
        const priorRepo = !isCachedShell(state) && state.repo !== null ? state.repo : null;
        const priorStamp =
          priorRepo === null
            ? null
            : (() => {
                const stamp = copyDiskStamp(priorRepo.packageRoot);
                return stamp === null ? null : { root: real(priorRepo.packageRoot), stamp };
              })();
        const loaded = await pool.run(token.signal, () =>
          loadWorkspace(target.root, token.signal, WORKSPACE_DOCTOR_TIMEOUT_MS),
        );
        if (loaded === null || finished || !token.isCurrent() || ui.drilled !== target || token.signal.aborted) return;
        // The backstop for a race: a root that went missing or unreadable during the load loads as the workspace
        // around it, or as none, with that place's offers; the view goes back to the table rather than offer them.
        if (!ownRoot(target.root, loaded)) return putAside();
        recordWorkerUncommitted(loaded, priorStamp);
        state = loaded;
        repoLoading = false;
        const row = rowOf();
        if (row !== undefined) all.rows[target.row!] = rowFrom(row.tracked, loaded);
        persistCache([loaded]);
      }
      offers = computeOffers(state);
      ui.selected = Math.min(ui.selected, Math.max(0, offers.length - 1));
      reclampScroll();
      syncSpinner();
    };

    /** The tracked list: display-only cached rows (or loading rows) shown immediately, then live checks stream in. */
    const loadRows = (): void => {
      const token = allCoordinator.next();
      all.loaded = true;
      all.preview = null;
      all.paneScroll = 0;
      const dir = homeDir();
      let tracked: readonly TrackedWorkspace[] = [];
      try {
        tracked = dir === null ? [] : readTracked(dir);
        if (dir === null) all.message = 'The IA home cannot be found, so no workspaces are tracked.';
      } catch (error) {
        all.message = error instanceof Error ? error.message : String(error);
      }
      const cache = readConsoleCache(cacheHomeDir());
      const before = all.rows.map((row) => row.tracked.root);
      all.rows = tracked.map((entry) => {
        const cached = lookupCachedWorkspace(cache, entry.root);
        return cached === null ? loadingRow(entry) : cachedRepoRow(entry, cached);
      });
      // A selection survives a reload when the rows are the same.
      if (before.join('\n') !== all.rows.map((row) => row.tracked.root).join('\n')) all.selected = new Set();
      all.cursor = Math.min(all.cursor, itemCount(all.rows.length, choices().length) - 1);
      syncSpinner();
      guard(() =>
        loadAll({
          tracked,
          env,
          packageRoot: input.packageRoot,
          version: input.version,
          signal: token.signal,
          extensions,
          pool,
          ...(input.collect === undefined ? {} : { collect: input.collect }),
          ...(input.collectAsync === undefined ? {} : { collectAsync: input.collectAsync }),
          ...(!useWorker && input.committedAsync === undefined ? { committed } : {}),
          ...(input.committed !== undefined ? { committed: input.committed } : {}),
          ...(input.committedAsync === undefined ? {} : { committedAsync: input.committedAsync }),
          ...(input.spawnDoctor === undefined ? {} : { spawnDoctor: input.spawnDoctor }),
          ...(workerPool === undefined ? {} : { workerPool }),
          ...(input.loadOffThread === undefined ? {} : { loadOffThread: input.loadOffThread }),
          ...(input.offThread === undefined ? {} : { offThread: input.offThread }),
          onRow: (index, row) => {
            if (!token.isCurrent() || finished) return;
            all.rows[index] = row;
            if (row.console !== null) persistCache([row.console]);
            reclampScroll();
            syncSpinner();
            render();
          },
        }),
      );
    };

    const prompt = (label: string, accept: (value: string) => string | null, initial = ''): Promise<string | null> =>
      new Promise((settle) => {
        focus.pushOverlay('prompt');
        // Decision 1: switching to text mode NEVER clears paste/abandoned state.
        decoder.mode = 'text';
        let buffer = createTextBuffer(initial);
        ui.prompt = { label, value: buffer.value, cursor: buffer.cursor, error: null };
        const back = keyHandler;
        const done = (value: string | null): void => {
          // Decision 1: leaving a prompt overlay NEVER clears paste/abandoned state.
          decoder.mode = 'keys';
          ui.prompt = null;
          keyHandler = back;
          focus.popOverlay();
          // The rest of the read that ended the prompt is not navigation.
          epoch += 1;
          render();
          settle(value);
        };
        keyHandler = (entry) => {
          const edited = applyTextEdit(buffer, entry);
          if (edited !== null) {
            buffer = edited;
            ui.prompt = { label, value: buffer.value, cursor: buffer.cursor, error: null };
            render();
            return;
          }
          if (entry.kind === 'key') {
            if (entry.key === 'escape' || entry.key === 'interrupt') return done(null);
            if (entry.key === 'enter') {
              const refusal = accept(buffer.value);
              if (refusal === null) return done(buffer.value);
              ui.prompt = { label, value: buffer.value, cursor: buffer.cursor, error: refusal };
              render();
            }
          }
        };
        render();
      });

    /** A wait on the console's own input in the normal screen, cancelled by Ctrl-C or the console finishing. */
    const wait = <T>(reader: (settle: (value: T) => void) => (chunk: string) => void, cancelled: T): Promise<T> =>
      new Promise((settle) => {
        if (finished) return settle(cancelled);
        const end = (value: T): void => {
          waiting = null;
          release();
          settle(value);
        };
        waiting = { cancel: () => end(cancelled) };
        own(reader(end));
      });
    /** One line typed in the normal screen after `question`; null when cancelled. */
    const readLine = async (question: string): Promise<string | null> => {
      if (finished) return null;
      io.write(question);
      const answer = await wait<string | null>((settle) => {
        let buffer = '';
        return (chunk) => {
          buffer += chunk;
          const end = buffer.search(/\r?\n|\r/);
          if (end !== -1) settle(buffer.slice(0, end));
        };
      }, null);
      if (answer === null) io.write('\n');
      return answer;
    };
    const waitKey = async (): Promise<void> => {
      if (finished) return;
      screen.raw(true);
      await wait<void>((settle) => () => settle(), undefined);
    };
    const backToConsole = (): void => {
      if (finished) return;
      screen.enter();
      // Decision 1: only reset non-paste transient CSI fragments after returning from a normal-screen child
      // where `screen.leave()` turned bracketed paste off and `screen.enter()` turned it back on.
      decoder.resetAfterChild();
      takeConsole();
      screen.invalidate();
      syncSpinner();
    };

    const run = async (offer: Offer, on: ConsoleState = state): Promise<void> => {
      running = true;
      // Keys already decoded from the read that started this run are dropped.
      epoch += 1;
      try {
        const result = await runOffer(offer, on, {
          screen: {
            leave: () => {
              stopSpinner();
              release();
              screen.leave();
            },
            enter: () => {
              if (finished) return;
              screen.enter();
              decoder.resetAfterChild();
              takeConsole();
              syncSpinner();
            },
            invalidate: () => screen.invalidate(),
          },
          spawn: async (file, args, options) => {
            if (finished) return null;
            release();
            child = true;
            try {
              return await spawner(file, args, options);
            } finally {
              child = false;
            }
          },
          ask: async (question) => consents(await readLine(`${question} [y/N] `)),
          prompt,
          waitKey,
          print,
          resolveRepo: repoOf,
          env,
          cwd: input.cwd,
        });
        ui.message = result.exitCode !== null ? `${offer.title}: stopped with exit ${result.exitCode}` : null;
      } finally {
        running = false;
      }
      if (finished) return;
      if (consumer !== consoleInput) takeConsole();
      await reload();
      render();
    };

    /** The preview's batch, in the normal screen; then whatever its "next" choice leads to. */
    const runBatchFlow = async (preview: BatchPreview): Promise<void> => {
      running = true;
      epoch += 1;
      let controller = new AbortController();
      batchController = controller;
      let outcome: Awaited<ReturnType<typeof batchScreen>> = { next: 'return' };
      try {
        stopSpinner();
        release();
        screen.leave();
        outcome = await batchScreen(preview, home.running, {
          print: (text) => print(sanitize(text)),
          line: readLine,
          run: (file, args, options) => {
            // Ctrl-C while a batch command runs stops the batch: that command gets the signal too (the runner sends it
            // to the command's own process group when this run's signal aborts, and on Windows it shares the console),
            // acts on it and usually ends, and nothing further starts.
            waiting = { cancel: () => controller.abort() };
            return (input.runner ?? defaultRunner(env))(file, args, { ...options, signal: controller.signal }).finally(
              () => {
                waiting = null;
              },
            );
          },
          resolveRepo: repoOf,
          env,
          signal: controller.signal,
          // Each choice after the run gets its own controller, so a Ctrl-C during the run leaves them choosable.
          nextSignal: () => {
            controller = new AbortController();
            batchController = controller;
            return controller.signal;
          },
        });
        print('Press any key to return to the console.');
        await waitKey();
      } finally {
        running = false;
        batchController = null;
      }
      backToConsole();
      all.preview = null;
      all.paneScroll = 0;
      if (outcome.next === 'open') {
        dropRefresh();
        ui.drilled = { root: outcome.root, row: null };
        ui.view = 'offers';
        ui.selected = 0;
        ui.scroll.pane = 0;
        focus.clearOverlays();
        focus.focus('list');
        // Its view holds the console's own state and offers until this returns: the table stays up, and no key but quit
        // acts, so nothing can draw or run those under this workspace's name.
        opening = true;
        all.message = `Reading ${outcome.root}…`;
        render();
        try {
          await reload();
        } finally {
          opening = false;
          all.message = null;
        }
        if (finished) return;
        ui.mode = 'repo';
      } else if (outcome.next === 'deferred') {
        const steps = outcome.steps;
        await run(
          {
            id: 'deferred',
            answers: [],
            title: 'Steps left out of the batch',
            explain: '',
            steps,
            changes: [],
            group: 'more',
            area: null,
            writesTo: [...new Set(steps.map((step) => step.writesTo))],
            batchable: false,
          },
          home,
        );
      }
      if (finished) return;
      loadRows();
      render();
    };

    const openFind = (): void =>
      guard(async () => {
        const accept = (value: string): string | null =>
          value.trim() === ''
            ? 'Enter a folder.'
            : isDirectory(resolvePath(input.cwd, value.trim()))
              ? null
              : 'Not a folder.';
        const folder = await prompt('Folder', accept, dirname(input.cwd));
        if (folder === null || finished) return;
        const dir = homeDir();
        const absolute = resolvePath(input.cwd, folder.trim());
        try {
          const roots = findWorkspaces(absolute, { iaHome: dir ?? undefined });
          const tracked = dir === null ? [] : readTracked(dir);
          const known = new Set(
            roots.flatMap((root, index) => (trackedRow(tracked, root) === undefined ? [] : [index])),
          );
          all.found = {
            folder: absolute,
            roots,
            tracked: known,
            selected: new Set(roots.flatMap((_, index) => (known.has(index) ? [] : [index]))),
            cursor: 0,
          };
          focus.pushOverlay('found');
          all.message = roots.length === 0 ? `No workspaces under ${absolute}.` : null;
        } catch (error) {
          all.message = error instanceof Error ? error.message : String(error);
        }
        render();
      });
    /** Set while a tracking waits on the store lock: keys other than quit do nothing until it settles. */
    let tracking = false;
    const trackFound = (found: FoundList): void => {
      const dir = homeDir();
      const roots = found.roots.filter((_, index) => found.selected.has(index));
      all.found = null;
      if (focus.isOverlayActive('found')) focus.popOverlay();
      if (dir === null) {
        all.message = 'The IA home cannot be found.';
        loadRows();
        return;
      }
      // The lock wait is async and yields to the event loop, so a quit during it aborts the wait through `loads`.
      const controller = new AbortController();
      loads.add(controller);
      tracking = true;
      guard(async () => {
        try {
          const added = await trackWorkspaces(dir, roots, new Date(), { signal: controller.signal });
          if (finished) return;
          all.message = `Tracked ${added.length} ${added.length === 1 ? 'workspace' : 'workspaces'}.`;
        } catch (error) {
          if (finished) return;
          all.message = error instanceof Error ? error.message : String(error);
        } finally {
          loads.delete(controller);
          tracking = false;
        }
        loadRows();
        render();
      });
    };

    const toAll = (): void => {
      ui.mode = 'all';
      if (ui.drilled !== null) {
        dropRefresh();
        repoLoading = !homeLoaded;
      }
      ui.drilled = null;
      ui.view = 'offers';
      ui.scroll.pane = 0;
      focus.clearOverlays();
      focus.focus('list');
      all.paneScroll = 0;
      state = home;
      offers = computeOffers(home);
      if (!all.loaded) loadRows();
      syncSpinner();
    };

    const navigateAll = (key: Input & { kind: 'key' }): void => {
      const found = all.found;
      const count = itemCount(all.rows.length, choices().length);
      const name = key.key;
      if (name === 'quit' || name === 'interrupt') return finish(0);
      if (tracking) return;
      if (name === 'escape') {
        if (found !== null) {
          all.found = null;
          if (focus.isOverlayActive('found')) focus.popOverlay();
        } else if (all.preview !== null) {
          all.preview = null;
          all.paneScroll = 0;
          focus.focus('list');
        } else if (focus.pane === 'pane') {
          focus.focus('list');
        } else return finish(0);
      } else if (found !== null) {
        if (name === 'up' || name === 'down')
          all.found = {
            ...found,
            cursor: Math.max(0, Math.min(found.roots.length - 1, found.cursor + (name === 'up' ? -1 : 1))),
          };
        else if (name === 'space' && !found.tracked.has(found.cursor) && found.roots.length > 0) {
          const selected = new Set(found.selected);
          if (selected.has(found.cursor)) selected.delete(found.cursor);
          else selected.add(found.cursor);
          all.found = { ...found, selected };
        } else if (name === 'enter') return trackFound(found);
      } else if (name === 'page-up' || name === 'page-down') {
        // Independent detail scroll: never moves `all.cursor`.
        scrollAllPane(name === 'page-up' ? -10 : 10);
      } else if (name === 'right') {
        focus.focus('pane');
      } else if (name === 'left') {
        focus.focus('list');
      } else if (name === 'tab') {
        if (home.root !== null) {
          ui.mode = 'repo';
          ui.view = 'offers';
          ui.scroll.pane = 0;
          focus.clearOverlays();
          focus.focus('list');
          syncSpinner();
        }
      } else if (name === 'up' || name === 'down') {
        const step = name === 'up' ? -1 : 1;
        if (focus.pane === 'pane') {
          scrollAllPane(step);
        } else {
          all.cursor = Math.max(0, Math.min(count - 1, all.cursor + step));
          all.preview = null;
          all.paneScroll = 0;
        }
      } else if (name === 'home' || name === 'end') {
        if (focus.pane === 'pane') {
          const { contentHeight } = currentAllPaneMetrics();
          scrollAllPane(name === 'home' ? -contentHeight : contentHeight);
        } else {
          all.cursor = name === 'home' ? 0 : Math.max(0, count - 1);
          all.preview = null;
          all.paneScroll = 0;
        }
      } else if (name === 'space') {
        if (focus.pane === 'list') {
          const item = itemAt(all.cursor, all.rows.length, choices().length);
          if (item.kind === 'repo') {
            if (all.selected.has(item.index)) all.selected.delete(item.index);
            else all.selected.add(item.index);
            all.preview = null;
            all.paneScroll = 0;
          }
        }
      } else if (name === 'select-all') {
        all.selected = new Set(selectNeeding(all.rows));
        all.preview = null;
        all.paneScroll = 0;
      } else if (name === 'batch') {
        focus.focus('list');
        all.cursor = all.rows.length;
        all.paneScroll = 0;
      } else if (name === 'find') return openFind();
      else if (name === 'refresh') loadRows();
      else if (name === 'enter' && focus.pane === 'list') {
        const listed = choices();
        const item = itemAt(all.cursor, all.rows.length, listed.length);
        all.message = null;
        if (item.kind === 'find') return openFind();
        if (item.kind === 'repo') {
          const row = all.rows[item.index]!;
          if (row.console === null)
            all.message =
              row.state === 'missing' || row.state === 'unreadable'
                ? `${row.tracked.id} is ${row.state}.`
                : 'Still reading this workspace.';
          else {
            ui.mode = 'repo';
            dropRefresh();
            repoLoading = false;
            ui.drilled = { root: row.tracked.root, row: item.index };
            ui.view = 'offers';
            ui.selected = 0;
            ui.scroll.pane = 0;
            focus.clearOverlays();
            focus.focus('list');
            state = row.console;
            offers = row.offers;
            syncSpinner();
          }
        } else {
          const choice = listed[item.index]!;
          if (all.preview !== null && all.preview.choice.offerId === choice.offerId) {
            const preview = all.preview;
            return guard(() => runBatchFlow(preview));
          }
          const dir = homeDir();
          if (dir === null) all.message = 'The IA home cannot be found.';
          else {
            const root = readIaConfig(dir)?.worktreeRoot;
            const plan = planBatch(
              choice.offerId,
              all.rows,
              all.selected,
              { iaHome: dir, ...(root === undefined ? {} : { worktreeRoot: root }) },
              { top: (path) => gitTop(path, env), enclosing: (path) => enclosingTop(path, env) },
            );
            all.preview = { choice, ...plan };
            all.paneScroll = 0;
          }
        }
      }
      render();
    };

    const closeHelp = (viaTab: boolean): void => {
      if (focus.isOverlayActive('help')) focus.popOverlay();
      if (viaTab) {
        ui.view = 'offers';
        ui.scroll.pane = 0;
        if (helpReturnView === 'diagnostics') focus.focus(diagnosticsReturnPane);
      } else {
        ui.view = helpReturnView;
        ui.scroll.pane = helpReturnScroll;
      }
      reclampScroll();
    };

    const closeDiagnostics = (): void => {
      ui.view = 'offers';
      ui.scroll.pane = 0;
      focus.focus(diagnosticsReturnPane);
    };

    const navigate = (entry: Input): void => {
      if (entry.kind !== 'key' || running || finished) return;
      if (opening) {
        if (entry.key === 'quit' || entry.key === 'interrupt') finish(0);
        return;
      }
      if (ui.mode === 'all') return navigateAll(entry);
      const key = entry.key;
      const top = ui.view === 'offers';
      if (ui.drilled !== null && top && (key === 'quit' || (key === 'escape' && focus.pane === 'list'))) {
        dropRefresh();
        repoLoading = !homeLoaded;
        ui.mode = 'all';
        ui.drilled = null;
        ui.scroll.pane = 0;
        focus.clearOverlays();
        focus.focus('list');
        state = home;
        offers = computeOffers(home);
        syncSpinner();
        render();
        return;
      }
      if (key === 'quit' || key === 'interrupt' || (key === 'escape' && top && focus.pane === 'list')) return finish(0);

      if (ui.view === 'help') {
        if (key === 'escape' || key === 'left' || key === 'tab') {
          closeHelp(key === 'tab');
        } else if (key === 'up' || key === 'down') {
          scrollRepoPane(key === 'up' ? -1 : 1);
        } else if (key === 'page-up' || key === 'page-down') {
          scrollRepoPane(key === 'page-up' ? -10 : 10);
        } else if (key === 'home' || key === 'end') {
          const { contentHeight } = currentRepoPaneMetrics();
          scrollRepoPane(key === 'home' ? -contentHeight : contentHeight);
        }
        render();
        return;
      }

      if (ui.view === 'diagnostics') {
        if (key === 'escape' || key === 'left' || key === 'tab') {
          closeDiagnostics();
        } else if (key === 'help') {
          helpReturnView = 'diagnostics';
          helpReturnScroll = ui.scroll.pane;
          focus.pushOverlay('help');
          ui.view = 'help';
          ui.scroll.pane = 0;
        } else if (key === 'up' || key === 'down') {
          scrollRepoPane(key === 'up' ? -1 : 1);
        } else if (key === 'page-up' || key === 'page-down') {
          scrollRepoPane(key === 'page-up' ? -10 : 10);
        } else if (key === 'home' || key === 'end') {
          const { contentHeight } = currentRepoPaneMetrics();
          scrollRepoPane(key === 'home' ? -contentHeight : contentHeight);
        } else if (key === 'refresh') {
          ui.message = null;
          return guard(async () => {
            await reload();
            render();
          });
        }
        render();
        return;
      }

      // Offers view (`ui.view === 'offers'`)
      if (key === 'escape' && focus.pane === 'pane') {
        focus.focus('list');
      } else if (key === 'tab') {
        toAll();
      } else if (key === 'help') {
        helpReturnView = 'offers';
        helpReturnScroll = ui.scroll.pane;
        focus.pushOverlay('help');
        ui.view = 'help';
        ui.scroll.pane = 0;
      } else if (key === 'right') {
        focus.focus('pane');
      } else if (key === 'left') {
        focus.focus('list');
      } else if (key === 'page-up' || key === 'page-down') {
        // Independent detail scroll: never moves `ui.selected`.
        scrollRepoPane(key === 'page-up' ? -10 : 10);
      } else if (key === 'up' || key === 'down') {
        const step = key === 'up' ? -1 : 1;
        if (focus.pane === 'pane') {
          scrollRepoPane(step);
        } else if (offers.length > 0) {
          ui.selected = Math.max(0, Math.min(offers.length - 1, ui.selected + step));
          ui.scroll.pane = 0;
        }
      } else if (key === 'home' || key === 'end') {
        if (focus.pane === 'pane') {
          const { contentHeight } = currentRepoPaneMetrics();
          scrollRepoPane(key === 'home' ? -contentHeight : contentHeight);
        } else if (offers.length > 0) {
          ui.selected = key === 'home' ? 0 : offers.length - 1;
          ui.scroll.pane = 0;
        }
      } else if (key === 'refresh') {
        ui.message = null;
        return guard(async () => {
          await reload();
          render();
        });
      } else if (key === 'enter' && focus.pane === 'list') {
        // Display-only cached/loading state MUST NEVER launch or enable any action.
        if (isRepoLoading() || isCachedShell(state)) return;
        const offer = offers[ui.selected];
        if (offer === undefined) return;
        ui.message = null;
        if (offer.disabled !== undefined) ui.message = `${offer.title}: ${offer.disabled}`;
        else if (offer.view === 'diagnostics') {
          diagnosticsReturnPane = focus.pane;
          focus.focus('pane');
          ui.view = 'diagnostics';
          ui.scroll.pane = 0;
        } else return guard(() => run(offer));
      }
      // select-all, batch and find belong to the all-workspaces view.
      render();
    };
    keyHandler = navigate;

    // Immediate responsive shell entry: enter alternate screen, wire resize & stdin, and paint the cached/loading
    // frame BEFORE awaiting the initial off-thread diagnostics reload.
    try {
      screen.enter();
      unsubscribe = io.onResize(() =>
        guard(() => {
          reclampScroll();
          render();
        }),
      );
      if (typeof (input.input as NodeJS.ReadStream).setEncoding === 'function')
        (input.input as NodeJS.ReadStream).setEncoding('utf8');
      takeConsole();
      syncSpinner();
      render();
    } catch (error) {
      finish(1, error);
      return;
    }

    guard(async () => {
      await reload();
      if (finished) return;
      // Outside any workspace the console opens on every tracked one (preserving outside-workspace startup behavior)
      // when the user has not already navigated elsewhere while the initial load was in flight.
      if (
        homeLoaded &&
        home.root === null &&
        ui.mode === 'repo' &&
        ui.drilled === null &&
        ui.view === 'offers' &&
        ui.prompt === null &&
        !focus.hasOverlay
      ) {
        toAll();
      }
      syncSpinner();
      render();
    });
  });
}
