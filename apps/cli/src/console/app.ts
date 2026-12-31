/**
 * The console's event loop: bare `ia` on an interactive terminal (consumer CLI contract §1.2). It enters the alternate
 * screen immediately with display-only cached state (or a clean loading shell) while discovery, git checks, and doctor
 * collection run off the UI thread (`doctor-worker.ts`), then draws the 6-tab shell (`layout-shell.ts`, `tabs.ts`):
 * `1 Overview`, `2 Hosts`, `3 Kits`, `4 Versions`, `5 Diagnostics`, and `6 Workspaces` (opening on `Workspaces`
 * outside any workspace when the user has not switched tabs). It feeds stdin through one key decoder, arming a short
 * timer while a lone ESC could still start a sequence, while preserving Decision 1 bracketed-paste suppression across
 * overlay and mode transitions.
 *
 * Navigation: `1`–`6` jump directly to tabs, `[` / `]` cycle tabs, `Tab` toggles between workspace tabs and Workspaces
 * (or returns from Diagnostics to Overview), `←`/`→` switch focus between `'list'` and `'pane'` in every tab, `PgUp` /
 * `PgDn` always scroll the detail/preview pane without moving selection, and `↑`/`↓` (`j`/`k`) move or scroll the
 * focused pane strictly clamped via `scrollBy` + `shellPaneMetrics` (re-clamped immediately on resize). `?` opens the
 * centered help modal, `/` opens the centered fuzzy command palette (`TextBuffer`, zero runnable offers while loading
 * or displaying cached state), and `Enter` launches the selected offer through the inline Decision 2 preview/confirm
 * modal & live streaming execution drawer (`inline-run.ts` + `modal.ts`: real read-only preview first, input-epoch
 * barrier on entering `'confirming'`, fresh explicit `y`/`yes` consent rejecting bare Enter, separate `confirm`-only
 * and `immediate` paths, `Ctrl-C` process-tree cancellation, and `s` scrollback export). Batch flows continue to run
 * on the normal screen (`batch-screen.ts`), and callers injecting legacy `spawn` without `spawnStreaming` use the
 * normal-screen fallback (`run.ts`).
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
import { NO_HANDOFF, rememberCommitted, runnableCopy } from '../handoff.js';
import type { HostMatrix, HostMatrixRow } from '../host-status.js';
import type { KitAction, KitCatalogRow, KitsView, KitUnitRow } from '../kit-catalog.js';
import type { LocalCli } from '../local-cli.js';
import type { Env } from '../program.js';
import type { Capabilities } from '../render.js';
import { resolveCapabilities } from '../render.js';
import type { TrackedState, TrackedWorkspace } from '../tracked.js';
import { findWorkspaces, readTracked, trackedRow, trackedState, trackWorkspaces } from '../tracked.js';
import type { VersionAction, VersionLayerId, VersionsView } from '../versions.js';
import { batchChoices, planBatch, selectNeeding } from './batch-plan.js';
import type { Runner } from './batch-run.js';
import { defaultRunner, enclosingTop, gitTop } from './batch-run.js';
import { batchScreen } from './batch-screen.js';
import type { DoctorWorkerPool } from './doctor-worker.js';
import { createDoctorWorkerPool } from './doctor-worker.js';
import type { TextBuffer } from './focus.js';
import { applyTextEdit, clampScroll, createTextBuffer, FocusManager, scrollBy } from './focus.js';
import { sanitize } from './grid.js';
import type { InlineRunResult, InlineRunSnapshot, StreamingSpawner } from './inline-run.js';
import { formatScrollback, runOfferInline, spawnStreaming } from './inline-run.js';
import type { Input } from './keys.js';
import { KeyDecoder } from './keys.js';
import type { BatchPreview, FoundList } from './layout-all.js';
import { itemAt, itemCount, summaryLines } from './layout-all.js';
import type { FocusPane, PaneMetrics, Prompt } from './layout-repo.js';
import { listScroll } from './layout-repo.js';
import type { ShellLayoutInput, ShellOverlay } from './layout-shell.js';
import { layoutShell, shellGeometry, shellPaneMetrics } from './layout-shell.js';
import type { OffThreadLoader, SpawnDoctor } from './load.js';
import { createRefreshCoordinator, loadState, shouldUseWorker } from './load.js';
import type { ExecutionModalOptions } from './modal.js';
import { executionModalMetrics, helpModalMetrics, paletteModalMetrics } from './modal.js';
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
import type { DiagnosticsScope, PaletteItem, TabDigit, TabId, TabViewModel } from './tabs.js';
import {
  buildPaletteItems,
  diagnosticsTabModel,
  filterPaletteItems,
  hostsTabModel,
  kitsTabModel,
  nextDiagnosticsScope,
  nextTab,
  offerForCheck,
  prevTab,
  tabForDigit,
  versionsTabModel,
} from './tabs.js';
import type { TerminalIO } from './terminal.js';
import { Screen } from './terminal.js';
import { detectColorTier } from './theme.js';
import { hostActionModalMetrics, hostActionToOffer } from './view-hosts.js';
import type { KitsSection } from './view-kits.js';
import { filteredKitRows, kitActionModalMetrics, kitActionToOffer } from './view-kits.js';
import { actionsForLayer, VERSION_LAYERS, versionActionModalMetrics, versionActionToOffer } from './view-versions.js';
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
 * the workspaces root that hoists it, and runnable only with `IA_ALLOW_HANDOFF=1` or pin-scoped trust in
 * `<IA home>/config.json`, unless the repository commits it or the user set `IA_NO_HANDOFF=1`. Otherwise every `ia`
 * step runs on the running copy (`running`), as when no copy is installed.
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
  ('loading' in value && (value as { readonly loading?: boolean }).loading === true) ||
  ('cached' in value && (value as { readonly cached?: boolean }).cached === true);

type OverlayId =
  | 'help'
  | 'prompt'
  | 'found'
  | 'palette'
  | 'execution'
  | 'host-action'
  | 'version-action'
  | 'kit-action';

interface HostActionModalState {
  readonly row: HostMatrixRow;
  selected: number;
  scroll: number;
}

interface VersionActionModalState {
  readonly layerId: VersionLayerId;
  readonly layerTitle: string;
  readonly actions: readonly VersionAction[];
  selected: number;
  scroll: number;
}

interface KitActionModalState {
  readonly targetTitle: string;
  readonly targetSummary?: string | undefined;
  readonly conflicts?: readonly string[] | undefined;
  readonly actions: readonly KitAction[];
  selected: number;
  scroll: number;
}

interface MutableTabState {
  selected: number;
  scroll: { list: number; pane: number };
}

interface PaletteState {
  query: TextBuffer;
  selected: number;
  scroll: number;
}

interface ExecutionState {
  snapshot: InlineRunSnapshot;
  controller: AbortController;
  scroll: number;
  followTail: boolean;
  consent: TextBuffer;
  consentError: string | null;
  consentResolver: ((answer: string | null) => void) | null;
  settled: boolean;
  result: InlineRunResult | null;
  ranStep: boolean;
  reloaded: boolean;
}

const TAB_DIGITS: Readonly<Record<string, TabDigit>> = {
  'tab-1': 1,
  'tab-2': 2,
  'tab-3': 3,
  'tab-4': 4,
  'tab-5': 5,
  'tab-6': 6,
};

function updateSimpleListScroll(tabState: MutableTabState, total: number, height: number): void {
  if (height <= 0 || total <= height) {
    tabState.scroll.list = 0;
    return;
  }
  const selected = Math.max(0, Math.min(total - 1, tabState.selected));
  let first = clampScroll(tabState.scroll.list, total, height);
  if (selected < first) first = selected;
  if (selected >= first + height) first = selected - height + 1;
  tabState.scroll.list = clampScroll(first, total, height);
}

export async function runConsole(input: {
  readonly io: TerminalIO;
  readonly input: NodeJS.ReadableStream;
  readonly env: Env;
  readonly cwd: string;
  readonly packageRoot: string;
  readonly version: string;
  /** Legacy normal-screen spawner (used when explicitly provided without `spawnStreaming`). */
  readonly spawn?: Spawner;
  /** Injectable streaming spawner for the default inline Decision 2 execution modal (`inline-run.ts`). */
  readonly spawnStreaming?: StreamingSpawner;
  readonly setTimer?: typeof setTimeout;
  readonly clearTimer?: typeof clearTimeout;
  readonly extensions?: readonly Extension[];
  readonly collect?: (request: DoctorRequest) => DoctorView;
  /** Optional async doctor collector (allows tests to simulate delayed diagnostics cleanly). */
  readonly collectAsync?: (request: DoctorRequest) => Promise<DoctorView>;
  /** Optional injectable host-matrix collector (primarily for fast deterministic unit tests). */
  readonly collectHosts?: (root: string | null) => HostMatrix | null;
  /** Optional injectable versions-view collector (primarily for fast deterministic unit tests). */
  readonly collectVersions?: (root: string | null) => VersionsView | null;
  /** Optional injectable kits-view collector (primarily for fast deterministic unit tests). */
  readonly collectKits?: (root: string | null) => KitsView | null;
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
  // Production `runConsole` (no legacy `spawn`) and callers passing `spawnStreaming` ALWAYS run inline (`runOfferInline`).
  // Callers explicitly injecting legacy `spawn` without `spawnStreaming` exercise the normal-screen fallback (`runOffer`).
  const useInlineRunner = input.spawnStreaming !== undefined || input.spawn === undefined;
  const streamingSpawner = input.spawnStreaming ?? spawnStreaming;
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
    if (env[NO_HANDOFF] === '1') return;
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
      ...(input.collectHosts === undefined ? {} : { collectHosts: input.collectHosts }),
      ...(input.collectVersions === undefined ? {} : { collectVersions: input.collectVersions }),
      ...(input.collectKits === undefined ? {} : { collectKits: input.collectKits }),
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
  let home: ConsoleState = {
    ...cachedStateShell({
      root: initialCachedEntry?.root ?? null,
      packageRoot: input.packageRoot,
      version: input.version,
      home: initialHomeDir,
      entry: initialCachedEntry,
    }),
    hostMatrix: null,
    versionsView: null,
    kitsView: null,
  };
  let homeLoaded = false;
  /** The workspace view's state: `home`, or a workspace opened from the table. */
  let state: ConsoleState = home;
  let offers: readonly Offer[] = [];
  let repoLoading = true;

  const focus = new FocusManager<FocusPane, OverlayId>(['list', 'pane'], 'list');
  let activeTab: TabId = 'overview';
  let userSwitchedTab = false;

  const tabs: {
    overview: MutableTabState;
    hosts: MutableTabState;
    kits: MutableTabState & { section: KitsSection; filter: string };
    versions: MutableTabState;
    diagnostics: MutableTabState & { filter: { scope: DiagnosticsScope; query: string } };
  } = {
    overview: { selected: 0, scroll: { list: 0, pane: 0 } },
    hosts: { selected: 0, scroll: { list: 0, pane: 0 } },
    kits: { selected: 0, scroll: { list: 0, pane: 0 }, section: 'installed', filter: '' },
    versions: { selected: 0, scroll: { list: 0, pane: 0 } },
    diagnostics: { selected: 0, scroll: { list: 0, pane: 0 }, filter: { scope: 'all', query: '' } },
  };

  const ui: {
    /** The workspace opened from the table, and its row (null for a worktree opened after a batch). */
    drilled: { readonly root: string; readonly row: number | null } | null;
    message: string | null;
    prompt: Prompt | null;
  } = {
    drilled: null,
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

  let helpState: { scroll: number } | null = null;
  let paletteState: PaletteState | null = null;
  let executionState: ExecutionState | null = null;
  let hostActionModal: HostActionModalState | null = null;
  let versionActionModal: VersionActionModalState | null = null;
  let kitActionModal: KitActionModalState | null = null;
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
  // stdin's one owner, or null. `epoch` changes whenever ownership changes, a run starts, or an inline confirmation
  // enters `'confirming'`, which ends dispatch of any keys already decoded from one read.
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
    const isExecutionSpinning = (): boolean =>
      executionState !== null &&
      (executionState.snapshot.phase === 'previewing' || executionState.snapshot.phase === 'running');
    const isAnyLoading = (): boolean =>
      isExecutionSpinning() || (activeTab === 'workspaces' ? isAllLoading() : isRepoLoading());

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
      if (executionState !== null) {
        executionState.controller.abort();
        executionState.consentResolver?.(null);
      }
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
      // A running normal-screen child receives the terminal's signals itself and decides; the console waits for it.
      if (child) return;
      if (name === 'SIGINT' && executionState !== null && !executionState.settled) {
        if (executionState.snapshot.phase === 'confirming' && executionState.consentResolver !== null) {
          executionState.consentResolver(null);
        } else {
          executionState.controller.abort();
        }
        return;
      }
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
    const hasRepo = (): boolean => home.root !== null || ui.drilled !== null;

    const currentPaletteItems = (): readonly PaletteItem[] => {
      const safeOffers = isRepoLoading() ? [] : offers;
      const items = buildPaletteItems({
        state,
        offers: safeOffers,
        repos: all.rows,
        activeTab,
        hasRepo: hasRepo(),
        loading: isRepoLoading(),
      });
      return paletteState === null ? items : filterPaletteItems(items, paletteState.query.value);
    };

    const currentExecutionOptions = (): ExecutionModalOptions | null => {
      if (executionState === null) return null;
      const snap = executionState.snapshot;
      const liveElapsed =
        snap.phase === 'previewing' || snap.phase === 'running'
          ? Math.max(snap.elapsedMs, Date.now() - snap.startedAt)
          : snap.elapsedMs;
      return {
        ...snap,
        elapsedMs: liveElapsed,
        scroll: executionState.scroll,
        followTail: executionState.followTail,
        consent: executionState.consent,
        consentError: executionState.consentError,
        spinnerTick,
        pasteSuppressed: decoder.isPasteSuppressed(),
        ascii: caps.ascii,
        color: caps.color,
      };
    };

    const activeOverlay = (): ShellOverlay | null => {
      if (executionState !== null) {
        const execOpts = currentExecutionOptions();
        if (execOpts !== null) return { kind: 'execution', execution: execOpts };
      }
      if (hostActionModal !== null) {
        return {
          kind: 'host-action',
          row: hostActionModal.row,
          selected: hostActionModal.selected,
          scroll: hostActionModal.scroll,
        };
      }
      if (versionActionModal !== null) {
        return {
          kind: 'version-action',
          layerId: versionActionModal.layerId,
          layerTitle: versionActionModal.layerTitle,
          actions: versionActionModal.actions,
          selected: versionActionModal.selected,
          scroll: versionActionModal.scroll,
        };
      }
      if (kitActionModal !== null) {
        return {
          kind: 'kit-action',
          targetTitle: kitActionModal.targetTitle,
          ...(kitActionModal.targetSummary === undefined ? {} : { targetSummary: kitActionModal.targetSummary }),
          ...(kitActionModal.conflicts === undefined || kitActionModal.conflicts.length === 0
            ? {}
            : { conflicts: kitActionModal.conflicts }),
          actions: kitActionModal.actions,
          selected: kitActionModal.selected,
          scroll: kitActionModal.scroll,
        };
      }
      if (paletteState !== null) {
        const items = currentPaletteItems();
        return {
          kind: 'palette',
          query: paletteState.query,
          items,
          selected: Math.min(paletteState.selected, Math.max(0, items.length - 1)),
          scroll: paletteState.scroll,
        };
      }
      if (helpState !== null) {
        return { kind: 'help', scroll: helpState.scroll };
      }
      return null;
    };

    const liveKitsView = (): KitsView | null =>
      state.kitsView !== undefined && !isCachedShell(state) ? state.kitsView : null;
    const currentKitRows = (): readonly (KitUnitRow | KitCatalogRow)[] =>
      filteredKitRows(liveKitsView(), tabs.kits.section, tabs.kits.filter);

    const buildShellInput = (columns: number, rows: number): ShellLayoutInput => {
      const summary = summarize(all.rows, { latest: home.facts.latest }, input.version);
      const loading = activeTab === 'workspaces' ? isAllLoading() : isRepoLoading();
      return {
        activeTab,
        state,
        offers: isRepoLoading() ? [] : offers,
        hasRepo: hasRepo(),
        focusedPane: activeTab === 'workspaces' && all.found !== null ? 'list' : focus.pane,
        overview: tabs.overview,
        hosts: tabs.hosts,
        kits: tabs.kits,
        kitsSection: tabs.kits.section,
        kitsFilter: tabs.kits.filter,
        versions: tabs.versions,
        diagnostics: tabs.diagnostics,
        workspaces: {
          repos: all.rows,
          summary,
          selected: all.selected,
          cursor: all.cursor,
          choices: choices(),
          preview: all.preview,
          found: all.found,
          paneScroll: all.paneScroll,
        },
        message: activeTab === 'workspaces' ? all.message : ui.message,
        prompt: ui.prompt,
        caps,
        columns,
        rows,
        drilled: ui.drilled !== null,
        loading,
        spinnerTick,
        pasteSuppressed: decoder.isPasteSuppressed(),
        overlay: activeOverlay(),
      };
    };

    const activeModelFor = (tab: TabId): TabViewModel | null => {
      const safeOffers = isRepoLoading() ? [] : offers;
      switch (tab) {
        case 'hosts':
          return hostsTabModel(state, safeOffers);
        case 'kits':
          return kitsTabModel(state, safeOffers);
        case 'versions':
          return versionsTabModel(state, safeOffers);
        case 'diagnostics':
          return diagnosticsTabModel(state, safeOffers, tabs.diagnostics.filter);
        default:
          return null;
      }
    };

    const currentPaneMetrics = (): PaneMetrics => shellPaneMetrics(buildShellInput(io.columns(), io.rows()));

    const getActivePaneScroll = (): number => {
      switch (activeTab) {
        case 'overview':
          return tabs.overview.scroll.pane;
        case 'hosts':
          return tabs.hosts.scroll.pane;
        case 'kits':
          return tabs.kits.scroll.pane;
        case 'versions':
          return tabs.versions.scroll.pane;
        case 'diagnostics':
          return tabs.diagnostics.scroll.pane;
        case 'workspaces':
          return all.paneScroll;
      }
    };

    const setActivePaneScroll = (next: number): void => {
      switch (activeTab) {
        case 'overview':
          tabs.overview.scroll.pane = next;
          break;
        case 'hosts':
          tabs.hosts.scroll.pane = next;
          break;
        case 'kits':
          tabs.kits.scroll.pane = next;
          break;
        case 'versions':
          tabs.versions.scroll.pane = next;
          break;
        case 'diagnostics':
          tabs.diagnostics.scroll.pane = next;
          break;
        case 'workspaces':
          all.paneScroll = next;
          break;
      }
    };

    const scrollActivePane = (delta: number): void => {
      const { contentHeight, viewportHeight } = currentPaneMetrics();
      setActivePaneScroll(scrollBy(getActivePaneScroll(), delta, contentHeight, viewportHeight));
    };

    const scrollExecutionModal = (delta: number, edge?: 'home' | 'end'): void => {
      if (executionState === null) return;
      const opts = currentExecutionOptions();
      if (opts === null) return;
      const metrics = executionModalMetrics(io.columns(), io.rows(), opts);
      const livePhase = executionState.snapshot.phase === 'previewing' || executionState.snapshot.phase === 'running';
      if (edge === 'home') {
        executionState.scroll = 0;
        executionState.followTail = false;
        return;
      }
      if (edge === 'end') {
        executionState.scroll = metrics.maxOffset;
        executionState.followTail = livePhase;
        return;
      }
      const next = scrollBy(metrics.clampedOffset, delta, metrics.contentHeight, metrics.viewportHeight);
      executionState.scroll = next;
      if (delta < 0) {
        executionState.followTail = false;
      } else if (livePhase && next >= metrics.maxOffset) {
        executionState.followTail = true;
      }
    };

    const reclampScroll = (): void => {
      const columns = io.columns(),
        rows = io.rows();
      const { contentHeight, viewportHeight } = shellPaneMetrics(buildShellInput(columns, rows));
      setActivePaneScroll(clampScroll(getActivePaneScroll(), contentHeight, viewportHeight));
      if (helpState !== null) {
        helpState.scroll = helpModalMetrics(columns, rows, {
          drilled: ui.drilled !== null,
          ascii: caps.ascii,
          scroll: helpState.scroll,
        }).clampedOffset;
      }
      if (paletteState !== null) {
        const items = currentPaletteItems();
        paletteState.selected = Math.min(paletteState.selected, Math.max(0, items.length - 1));
        paletteState.scroll = paletteModalMetrics(
          columns,
          rows,
          items.length,
          paletteState.selected,
          paletteState.scroll,
        ).clampedOffset;
      }
      if (executionState !== null) {
        const opts = currentExecutionOptions();
        if (opts !== null) {
          executionState.scroll = executionModalMetrics(columns, rows, opts).clampedOffset;
        }
      }
      if (hostActionModal !== null) {
        const total = hostActionModal.row.actions.length;
        hostActionModal.selected = Math.min(hostActionModal.selected, Math.max(0, total - 1));
        hostActionModal.scroll = hostActionModalMetrics(
          columns,
          rows,
          total,
          hostActionModal.selected,
          hostActionModal.scroll,
        ).clampedOffset;
      }
      if (versionActionModal !== null) {
        const total = versionActionModal.actions.length;
        versionActionModal.selected = Math.min(versionActionModal.selected, Math.max(0, total - 1));
        versionActionModal.scroll = versionActionModalMetrics(
          columns,
          rows,
          total,
          versionActionModal.selected,
          versionActionModal.scroll,
        ).clampedOffset;
      }
      if (kitActionModal !== null) {
        const total = kitActionModal.actions.length;
        kitActionModal.selected = Math.min(kitActionModal.selected, Math.max(0, total - 1));
        kitActionModal.scroll = kitActionModalMetrics(columns, rows, {
          targetTitle: kitActionModal.targetTitle,
          targetSummary: kitActionModal.targetSummary,
          conflicts: kitActionModal.conflicts,
          actions: kitActionModal.actions,
          selected: kitActionModal.selected,
          scroll: kitActionModal.scroll,
          ascii: caps.ascii,
          color: caps.color,
        }).clampedOffset;
      }
    };

    const clampTabSelections = (): void => {
      const safeOffers = isRepoLoading() ? [] : offers;
      tabs.overview.selected = Math.min(tabs.overview.selected, Math.max(0, safeOffers.length - 1));
      if (state.hostMatrix !== undefined) {
        const hostCount = state.hostMatrix !== null && !isCachedShell(state) ? state.hostMatrix.hosts.length : 0;
        tabs.hosts.selected = Math.min(tabs.hosts.selected, Math.max(0, hostCount - 1));
      } else {
        tabs.hosts.selected = Math.min(
          tabs.hosts.selected,
          Math.max(0, hostsTabModel(state, safeOffers).items.length - 1),
        );
      }
      if (state.kitsView !== undefined) {
        const kitCount = currentKitRows().length;
        tabs.kits.selected = Math.min(tabs.kits.selected, Math.max(0, kitCount - 1));
      } else {
        tabs.kits.selected = Math.min(
          tabs.kits.selected,
          Math.max(0, kitsTabModel(state, safeOffers).items.length - 1),
        );
      }
      if (state.versionsView !== undefined) {
        const layerCount = state.versionsView !== null && !isCachedShell(state) ? VERSION_LAYERS.length : 0;
        tabs.versions.selected = Math.min(tabs.versions.selected, Math.max(0, layerCount - 1));
      } else {
        tabs.versions.selected = Math.min(
          tabs.versions.selected,
          Math.max(0, versionsTabModel(state, safeOffers).items.length - 1),
        );
      }
      tabs.diagnostics.selected = Math.min(
        tabs.diagnostics.selected,
        Math.max(0, diagnosticsTabModel(state, safeOffers, tabs.diagnostics.filter).items.length - 1),
      );
      all.cursor = Math.min(all.cursor, Math.max(0, itemCount(all.rows.length, choices().length) - 1));
    };

    const resetWorkspaceTabSelections = (): void => {
      tabs.overview.selected = 0;
      tabs.overview.scroll = { list: 0, pane: 0 };
      tabs.hosts.selected = 0;
      tabs.hosts.scroll = { list: 0, pane: 0 };
      tabs.kits.selected = 0;
      tabs.kits.scroll = { list: 0, pane: 0 };
      tabs.kits.section = 'installed';
      tabs.kits.filter = '';
      tabs.versions.selected = 0;
      tabs.versions.scroll = { list: 0, pane: 0 };
      tabs.diagnostics.selected = 0;
      tabs.diagnostics.scroll = { list: 0, pane: 0 };
      tabs.diagnostics.filter = { scope: 'all', query: '' };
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
      const shellInput = buildShellInput(columns, rows);
      const summaryCount =
        activeTab === 'overview'
          ? Math.max(1, Math.min(3, Math.ceil(state.areas.length / 3)))
          : activeTab === 'workspaces'
            ? Math.max(
                1,
                Math.min(2, summaryLines(shellInput.workspaces.summary, caps.ascii, Math.max(1, columns - 2)).length),
              )
            : 1;
      const at = shellGeometry(summaryCount, columns, rows, activeTab === 'workspaces' ? 0.56 : 0.44);
      if (at !== null) {
        if (activeTab === 'overview') {
          tabs.overview.scroll.list = listScroll(
            shellInput.offers,
            tabs.overview.selected,
            at.list.height,
            tabs.overview.scroll.list,
          );
        } else if (activeTab === 'hosts' && state.hostMatrix !== undefined) {
          const hostCount = state.hostMatrix !== null && !isCachedShell(state) ? state.hostMatrix.hosts.length : 0;
          updateSimpleListScroll(tabs.hosts, hostCount, Math.max(0, at.list.height - 1));
        } else if (activeTab === 'kits' && state.kitsView !== undefined) {
          const kitCount = currentKitRows().length;
          updateSimpleListScroll(tabs.kits, kitCount, Math.max(0, at.list.height - 1));
        } else if (activeTab === 'versions' && state.versionsView !== undefined) {
          const layerCount = state.versionsView !== null && !isCachedShell(state) ? VERSION_LAYERS.length : 0;
          updateSimpleListScroll(tabs.versions, layerCount, Math.max(0, at.list.height - 1));
        } else if (activeTab !== 'workspaces') {
          const model = activeModelFor(activeTab);
          if (model !== null) {
            const tabState =
              activeTab === 'hosts'
                ? tabs.hosts
                : activeTab === 'kits'
                  ? tabs.kits
                  : activeTab === 'versions'
                    ? tabs.versions
                    : tabs.diagnostics;
            updateSimpleListScroll(tabState, model.items.length, at.list.height);
          }
        }
      }
      const metrics = shellPaneMetrics(shellInput);
      setActivePaneScroll(clampScroll(getActivePaneScroll(), metrics.contentHeight, metrics.viewportHeight));
      screen.frame(layoutShell(buildShellInput(columns, rows)));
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
          switchTab('workspaces', false);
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
      clampTabSelections();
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
      all.cursor = Math.min(all.cursor, Math.max(0, itemCount(all.rows.length, choices().length) - 1));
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
          if (focus.isOverlayActive('prompt')) focus.popOverlay();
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

    const closeExecutionModal = (): void => {
      if (executionState === null) return;
      // Decision 1: closing execution overlay NEVER clears paste/abandoned state.
      decoder.mode = 'keys';
      executionState = null;
      if (focus.isOverlayActive('execution')) focus.popOverlay();
      epoch += 1;
      reclampScroll();
      syncSpinner();
      render();
    };

    const printExecutionScrollback = async (): Promise<void> => {
      if (executionState === null || !executionState.settled) return;
      const text = formatScrollback(executionState.snapshot);
      running = true;
      epoch += 1;
      try {
        stopSpinner();
        release();
        screen.leave();
        for (const line of text.split('\n')) print(sanitize(line, caps.ascii));
        print('Press any key to return to the console.');
        await waitKey();
      } finally {
        running = false;
      }
      if (finished) return;
      backToConsole();
      render();
    };

    const runInline = async (offer: Offer, on: ConsoleState = state): Promise<void> => {
      if (executionState !== null || running) return;
      // Keys already decoded from the read that started this run are dropped immediately.
      epoch += 1;
      const controller = new AbortController();
      let promptCancelled = false;
      const holder: { current: ExecutionState | null } = { current: null };

      const ensureModal = (snap: InlineRunSnapshot): void => {
        if (finished || (promptCancelled && holder.current === null)) return;
        if (holder.current === null) {
          holder.current = {
            snapshot: snap,
            controller,
            scroll: 0,
            followTail: snap.phase === 'previewing' || snap.phase === 'running',
            consent: createTextBuffer(),
            consentError: null,
            consentResolver: null,
            settled: false,
            result: null,
            ranStep: snap.phase === 'running',
            reloaded: false,
          };
          executionState = holder.current;
          focus.pushOverlay('execution');
        } else {
          const prevPhase = holder.current.snapshot.phase;
          holder.current.snapshot = snap;
          if (snap.phase === 'running') holder.current.ranStep = true;
          if (snap.phase !== prevPhase) {
            if (snap.phase === 'confirming' || snap.phase === 'preview-failed') {
              holder.current.scroll = 0;
              holder.current.followTail = false;
            } else if (snap.phase === 'previewing' || snap.phase === 'running') {
              holder.current.scroll = 0;
              holder.current.followTail = true;
            }
          }
        }
        syncSpinner();
        render();
      };

      const result = await runOfferInline(offer, on, {
        spawn: streamingSpawner,
        onConfirmReady: () => {
          // Decision 2 input-epoch barrier: discard all keystrokes queued while preview was running.
          epoch += 1;
          if (holder.current !== null) {
            holder.current.consent = createTextBuffer();
            holder.current.consentError = null;
            holder.current.scroll = 0;
            holder.current.followTail = false;
          }
          // Decision 1: switching to text mode NEVER clears paste/abandoned state.
          decoder.mode = 'text';
        },
        requestConsent: () =>
          new Promise<string | null>((settle) => {
            if (finished || controller.signal.aborted || holder.current === null) {
              decoder.mode = 'keys';
              settle(null);
              return;
            }
            const current = holder.current;
            const finishConsent = (answer: string | null): void => {
              if (current.consentResolver === finishConsent) {
                current.consentResolver = null;
              }
              // Decision 1: returning to keys mode NEVER clears paste/abandoned state.
              decoder.mode = 'keys';
              epoch += 1;
              settle(answer);
            };
            current.consentResolver = finishConsent;
            controller.signal.addEventListener('abort', () => finishConsent(null), { once: true });
          }),
        prompt: async (label, accept) => {
          const value = await prompt(label, accept);
          if (value === null) promptCancelled = true;
          return value;
        },
        resolveRepo: repoOf,
        env,
        cwd: input.cwd,
        signal: controller.signal,
        ascii: caps.ascii,
        onUpdate: ensureModal,
      });

      if (finished) return;
      if (promptCancelled && holder.current === null) {
        syncSpinner();
        render();
        return;
      }

      const active = holder.current;
      if (active !== null && Object.is(executionState, active)) {
        active.snapshot = result.snapshot;
        active.settled = true;
        active.result = result;
        decoder.mode = 'keys';
        ui.message =
          result.exitCode !== null && result.exitCode !== 0
            ? `${offer.title}: stopped with exit ${result.exitCode}`
            : null;
        const shouldReload =
          !active.reloaded &&
          (result.completed > 0 || active.ranStep || (result.phase === 'failed' && result.exitCode !== null));
        if (shouldReload) {
          active.reloaded = true;
          guard(async () => {
            await reload();
            if (!finished) render();
          });
        }
      }
      syncSpinner();
      render();
    };

    const runLegacy = async (offer: Offer, on: ConsoleState = state): Promise<void> => {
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

    const run = (offer: Offer, on: ConsoleState = state): Promise<void> =>
      useInlineRunner ? runInline(offer, on) : runLegacy(offer, on);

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
        resetWorkspaceTabSelections();
        hostActionModal = null;
        versionActionModal = null;
        kitActionModal = null;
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
        activeTab = 'overview';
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

    const openDrilledWorkspace = (row: RepoRow, rowIndex: number): void => {
      if (row.console === null) return;
      dropRefresh();
      repoLoading = false;
      ui.drilled = { root: row.tracked.root, row: rowIndex };
      activeTab = 'overview';
      resetWorkspaceTabSelections();
      hostActionModal = null;
      versionActionModal = null;
      kitActionModal = null;
      focus.clearOverlays();
      focus.focus('list');
      state = row.console;
      offers = row.offers;
      clampTabSelections();
      reclampScroll();
      syncSpinner();
    };

    const switchTab = (next: TabId, byUser: boolean): void => {
      if (byUser) userSwitchedTab = true;
      if (next === activeTab) return;
      if (next === 'workspaces') {
        if (ui.drilled !== null) {
          dropRefresh();
          repoLoading = !homeLoaded;
          ui.drilled = null;
          state = home;
          offers = computeOffers(home);
          resetWorkspaceTabSelections();
        }
        activeTab = 'workspaces';
        hostActionModal = null;
        versionActionModal = null;
        kitActionModal = null;
        focus.clearOverlays();
        focus.focus('list');
        all.paneScroll = 0;
        if (!all.loaded) loadRows();
      } else {
        activeTab = next;
        hostActionModal = null;
        versionActionModal = null;
        kitActionModal = null;
        focus.clearOverlays();
        focus.focus('list');
      }
      clampTabSelections();
      reclampScroll();
      syncSpinner();
    };

    const openHelp = (): void => {
      helpState = { scroll: 0 };
      focus.pushOverlay('help');
    };

    const closeHelp = (): void => {
      helpState = null;
      if (focus.isOverlayActive('help')) focus.popOverlay();
      reclampScroll();
    };

    const openHostActionModal = (row: HostMatrixRow): void => {
      // Decision 1: opening HostActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      hostActionModal = { row, selected: 0, scroll: 0 };
      focus.pushOverlay('host-action');
    };

    const closeHostActionModal = (): void => {
      // Decision 1: closing HostActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      hostActionModal = null;
      if (focus.isOverlayActive('host-action')) focus.popOverlay();
      reclampScroll();
    };

    const openVersionActionModal = (
      layerId: VersionLayerId,
      layerTitle: string,
      actions: readonly VersionAction[],
    ): void => {
      // Decision 1: opening VersionActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      versionActionModal = { layerId, layerTitle, actions, selected: 0, scroll: 0 };
      focus.pushOverlay('version-action');
    };

    const closeVersionActionModal = (): void => {
      // Decision 1: closing VersionActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      versionActionModal = null;
      if (focus.isOverlayActive('version-action')) focus.popOverlay();
      reclampScroll();
    };

    const openKitActionModal = (modal: Omit<KitActionModalState, 'selected' | 'scroll'>): void => {
      // Decision 1: opening KitActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      kitActionModal = { ...modal, selected: 0, scroll: 0 };
      focus.pushOverlay('kit-action');
    };

    const closeKitActionModal = (): void => {
      // Decision 1: closing KitActionModal NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      kitActionModal = null;
      if (focus.isOverlayActive('kit-action')) focus.popOverlay();
      reclampScroll();
    };

    const openKitsFilter = (): void => {
      if (ui.prompt !== null || running || executionState !== null) return;
      const previousFilter = tabs.kits.filter;
      focus.pushOverlay('prompt');
      // Decision 1: switching to text mode NEVER clears paste/overflow/abandoned or partial PASTE_END state.
      decoder.mode = 'text';
      let buffer = createTextBuffer(tabs.kits.filter);
      ui.prompt = { label: 'Filter kits', value: buffer.value, cursor: buffer.cursor, error: null };
      const back = keyHandler;
      const done = (committed: boolean): void => {
        // Decision 1: leaving the filter prompt NEVER clears paste/overflow/abandoned or partial PASTE_END state.
        decoder.mode = 'keys';
        ui.prompt = null;
        keyHandler = back;
        if (focus.isOverlayActive('prompt')) focus.popOverlay();
        if (!committed) {
          tabs.kits.filter = previousFilter;
          tabs.kits.selected = 0;
          tabs.kits.scroll = { list: 0, pane: 0 };
        }
        clampTabSelections();
        reclampScroll();
        epoch += 1;
        render();
      };
      keyHandler = (entry) => {
        const edited = applyTextEdit(buffer, entry);
        if (edited !== null) {
          buffer = edited;
          tabs.kits.filter = buffer.value;
          tabs.kits.selected = 0;
          tabs.kits.scroll = { list: 0, pane: 0 };
          ui.prompt = { label: 'Filter kits', value: buffer.value, cursor: buffer.cursor, error: null };
          reclampScroll();
          render();
          return;
        }
        if (entry.kind === 'key') {
          if (entry.key === 'escape' || entry.key === 'interrupt') return done(false);
          if (entry.key === 'enter') return done(true);
        }
      };
      render();
    };

    const openPalette = (): void => {
      focus.pushOverlay('palette');
      paletteState = { query: createTextBuffer(), selected: 0, scroll: 0 };
      // Decision 1: switching to text mode NEVER clears paste/abandoned state.
      decoder.mode = 'text';
    };

    const closePalette = (): void => {
      // Decision 1: leaving palette NEVER clears paste/abandoned state.
      decoder.mode = 'keys';
      paletteState = null;
      if (focus.isOverlayActive('palette')) focus.popOverlay();
      epoch += 1;
      reclampScroll();
    };

    const launchOffer = (offer: Offer): void => {
      if (isRepoLoading() || isCachedShell(state) || running || executionState !== null) return;
      ui.message = null;
      if (offer.disabled !== undefined) {
        ui.message = `${offer.title}: ${offer.disabled}`;
        render();
        return;
      }
      if (offer.view === 'diagnostics') {
        switchTab('diagnostics', true);
        render();
        return;
      }
      guard(() => run(offer));
    };

    const handleExecutionKey = (entry: Input): void => {
      if (executionState === null) return;
      const phase = executionState.snapshot.phase;

      if (phase === 'confirming') {
        const edited = applyTextEdit(executionState.consent, entry);
        if (edited !== null) {
          executionState.consent = edited;
          executionState.consentError = null;
          render();
          return;
        }
        if (entry.kind !== 'key') return;
        if (entry.key === 'enter') {
          executionState.consentResolver?.(executionState.consent.value);
          return;
        }
        if (entry.key === 'escape' || entry.key === 'interrupt') {
          executionState.consentResolver?.(null);
          return;
        }
        if (entry.key === 'up' || entry.key === 'down') {
          scrollExecutionModal(entry.key === 'up' ? -1 : 1);
          render();
          return;
        }
        if (entry.key === 'page-up' || entry.key === 'page-down') {
          scrollExecutionModal(entry.key === 'page-up' ? -10 : 10);
          render();
          return;
        }
        return;
      }

      if (entry.kind !== 'key') return;
      const key = entry.key;

      if (phase === 'previewing' || phase === 'running') {
        if (key === 'interrupt') {
          executionState.controller.abort();
          return;
        }
        if (key === 'up' || key === 'down') {
          scrollExecutionModal(key === 'up' ? -1 : 1);
          render();
        } else if (key === 'page-up' || key === 'page-down') {
          scrollExecutionModal(key === 'page-up' ? -10 : 10);
          render();
        } else if (key === 'home' || key === 'end') {
          scrollExecutionModal(0, key);
          render();
        }
        return;
      }

      // Terminal phases: done | failed | preview-failed | declined | cancelled
      if (key === 'enter' || key === 'escape') {
        closeExecutionModal();
        return;
      }
      if (key === 'interrupt') {
        finish(0);
        return;
      }
      if (key === 'scrollback') {
        guard(() => printExecutionScrollback());
        return;
      }
      if (key === 'up' || key === 'down') {
        scrollExecutionModal(key === 'up' ? -1 : 1);
        render();
      } else if (key === 'page-up' || key === 'page-down') {
        scrollExecutionModal(key === 'page-up' ? -10 : 10);
        render();
      } else if (key === 'home' || key === 'end') {
        scrollExecutionModal(0, key);
        render();
      }
    };

    const handlePaletteKey = (entry: Input): void => {
      if (paletteState === null) return;
      const edited = applyTextEdit(paletteState.query, entry);
      if (edited !== null) {
        paletteState.query = edited;
        paletteState.selected = 0;
        paletteState.scroll = 0;
        render();
        return;
      }
      if (entry.kind !== 'key') return;
      const key = entry.key;
      if (key === 'escape' || key === 'interrupt') {
        closePalette();
        render();
        return;
      }
      const items = currentPaletteItems();
      if (key === 'up' || key === 'down') {
        if (items.length > 0) {
          paletteState.selected = Math.max(
            0,
            Math.min(items.length - 1, paletteState.selected + (key === 'up' ? -1 : 1)),
          );
          paletteState.scroll = paletteModalMetrics(
            io.columns(),
            io.rows(),
            items.length,
            paletteState.selected,
            paletteState.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'page-up' || key === 'page-down') {
        if (items.length > 0) {
          const metrics = paletteModalMetrics(
            io.columns(),
            io.rows(),
            items.length,
            paletteState.selected,
            paletteState.scroll,
          );
          const step = Math.max(1, metrics.viewportHeight);
          paletteState.selected = Math.max(
            0,
            Math.min(items.length - 1, paletteState.selected + (key === 'page-up' ? -step : step)),
          );
          paletteState.scroll = paletteModalMetrics(
            io.columns(),
            io.rows(),
            items.length,
            paletteState.selected,
            paletteState.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'enter') {
        const chosen = items[paletteState.selected];
        if (chosen === undefined) return;
        const action = chosen.action;
        closePalette();
        switch (action.kind) {
          case 'tab':
            switchTab(action.tab, true);
            render();
            return;
          case 'offer': {
            if (isRepoLoading() || isCachedShell(state)) {
              render();
              return;
            }
            const target = offers.find((entryOffer) => entryOffer.id === action.offerId);
            if (target !== undefined) launchOffer(target);
            else render();
            return;
          }
          case 'diagnostic': {
            switchTab('diagnostics', true);
            tabs.diagnostics.filter = { scope: 'all', query: '' };
            const model = diagnosticsTabModel(state, isRepoLoading() ? [] : offers, tabs.diagnostics.filter);
            const idx = model.items.findIndex((item) => item.check?.id === action.checkId);
            tabs.diagnostics.selected = idx === -1 ? 0 : idx;
            tabs.diagnostics.scroll.pane = 0;
            focus.focus('list');
            reclampScroll();
            render();
            return;
          }
          case 'workspace': {
            const row = all.rows[action.index];
            if (row !== undefined && row.tracked.root === action.root && row.console !== null) {
              openDrilledWorkspace(row, action.index);
            } else {
              switchTab('workspaces', true);
              if (action.index >= 0 && action.index < all.rows.length) {
                all.cursor = action.index;
                all.preview = null;
                all.paneScroll = 0;
                if (row !== undefined && row.console === null) {
                  all.message =
                    row.state === 'missing' || row.state === 'unreadable'
                      ? `${row.tracked.id} is ${row.state}.`
                      : 'Still reading this workspace.';
                }
              }
            }
            render();
            return;
          }
        }
      }
    };

    /**
     * Key handler while `HostActionModal` is active:
     * - `↑`/`↓` (`j`/`k`), `Home`/`End`, `PgUp`/`PgDn`: navigate `row.actions` with exact scroll clamping.
     * - `Esc` / `q`: close modal and restore exact prior focus (`focus.popOverlay()`).
     * - `Ctrl-C`: exit console cleanly.
     * - `Enter`: close modal, convert action via `hostActionToOffer`, and launch through unified Decision 2 `runOffer`.
     */
    const handleHostActionKey = (entry: Input): void => {
      if (hostActionModal === null || entry.kind !== 'key') return;
      const key = entry.key;
      if (key === 'interrupt') return finish(0);
      if (key === 'escape' || key === 'quit') {
        closeHostActionModal();
        render();
        return;
      }
      const { row } = hostActionModal;
      const total = row.actions.length;
      if (key === 'up' || key === 'down') {
        if (total > 0) {
          hostActionModal.selected = Math.max(
            0,
            Math.min(total - 1, hostActionModal.selected + (key === 'up' ? -1 : 1)),
          );
          hostActionModal.scroll = hostActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            hostActionModal.selected,
            hostActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'home' || key === 'end') {
        if (total > 0) {
          hostActionModal.selected = key === 'home' ? 0 : total - 1;
          hostActionModal.scroll = hostActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            hostActionModal.selected,
            hostActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'page-up' || key === 'page-down') {
        if (total > 0) {
          const metrics = hostActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            hostActionModal.selected,
            hostActionModal.scroll,
          );
          const step = Math.max(1, metrics.viewportHeight);
          hostActionModal.selected = Math.max(
            0,
            Math.min(total - 1, hostActionModal.selected + (key === 'page-up' ? -step : step)),
          );
          hostActionModal.scroll = hostActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            hostActionModal.selected,
            hostActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'enter') {
        if (isRepoLoading() || isCachedShell(state) || running || executionState !== null) return;
        const chosen = row.actions[hostActionModal.selected];
        closeHostActionModal();
        if (chosen === undefined) {
          render();
          return;
        }
        launchOffer(hostActionToOffer(row, chosen));
      }
    };

    /**
     * Key handler while `VersionActionModal` is active:
     * - `↑`/`↓` (`j`/`k`), `Home`/`End`, `PgUp`/`PgDn`: navigate `actions` with exact scroll clamping.
     * - `Esc` / `q`: close modal and restore exact prior focus (`focus.popOverlay()`).
     * - `Ctrl-C`: exit console cleanly.
     * - `Enter`: close modal, convert action via `versionActionToOffer`, and launch through unified Decision 2 `runOffer`.
     */
    const handleVersionActionKey = (entry: Input): void => {
      if (versionActionModal === null || entry.kind !== 'key') return;
      const key = entry.key;
      if (key === 'interrupt') return finish(0);
      if (key === 'escape' || key === 'quit') {
        closeVersionActionModal();
        render();
        return;
      }
      const { actions } = versionActionModal;
      const total = actions.length;
      if (key === 'up' || key === 'down') {
        if (total > 0) {
          versionActionModal.selected = Math.max(
            0,
            Math.min(total - 1, versionActionModal.selected + (key === 'up' ? -1 : 1)),
          );
          versionActionModal.scroll = versionActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            versionActionModal.selected,
            versionActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'home' || key === 'end') {
        if (total > 0) {
          versionActionModal.selected = key === 'home' ? 0 : total - 1;
          versionActionModal.scroll = versionActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            versionActionModal.selected,
            versionActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'page-up' || key === 'page-down') {
        if (total > 0) {
          const metrics = versionActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            versionActionModal.selected,
            versionActionModal.scroll,
          );
          const step = Math.max(1, metrics.viewportHeight);
          versionActionModal.selected = Math.max(
            0,
            Math.min(total - 1, versionActionModal.selected + (key === 'page-up' ? -step : step)),
          );
          versionActionModal.scroll = versionActionModalMetrics(
            io.columns(),
            io.rows(),
            total,
            versionActionModal.selected,
            versionActionModal.scroll,
          ).clampedOffset;
        }
        render();
        return;
      }
      if (key === 'enter') {
        if (isRepoLoading() || isCachedShell(state) || running || executionState !== null) return;
        const chosen = actions[versionActionModal.selected];
        closeVersionActionModal();
        if (chosen === undefined) {
          render();
          return;
        }
        launchOffer(versionActionToOffer(chosen));
      }
    };

    /**
     * Key handler while `KitActionModal` is active:
     * - `↑`/`↓` (`j`/`k`), `Home`/`End`, `PgUp`/`PgDn`: navigate `actions` with exact scroll clamping.
     * - `Esc` / `q`: close modal and restore exact prior focus (`focus.popOverlay()`).
     * - `Ctrl-C`: exit console cleanly.
     * - `Enter`: close modal, convert action via `kitActionToOffer`, and launch through unified Decision 2 `runOffer`.
     */
    const handleKitActionKey = (entry: Input): void => {
      if (kitActionModal === null || entry.kind !== 'key') return;
      const key = entry.key;
      if (key === 'interrupt') return finish(0);
      if (key === 'escape' || key === 'quit') {
        closeKitActionModal();
        render();
        return;
      }
      const { actions } = kitActionModal;
      const total = actions.length;
      const modalMetrics = () =>
        kitActionModalMetrics(io.columns(), io.rows(), {
          targetTitle: kitActionModal!.targetTitle,
          targetSummary: kitActionModal!.targetSummary,
          conflicts: kitActionModal!.conflicts,
          actions,
          selected: kitActionModal!.selected,
          scroll: kitActionModal!.scroll,
          ascii: caps.ascii,
          color: caps.color,
        });
      if (key === 'up' || key === 'down') {
        if (total > 0) {
          kitActionModal.selected = Math.max(0, Math.min(total - 1, kitActionModal.selected + (key === 'up' ? -1 : 1)));
          kitActionModal.scroll = modalMetrics().clampedOffset;
        }
        render();
        return;
      }
      if (key === 'home' || key === 'end') {
        if (total > 0) {
          kitActionModal.selected = key === 'home' ? 0 : total - 1;
          kitActionModal.scroll = modalMetrics().clampedOffset;
        }
        render();
        return;
      }
      if (key === 'page-up' || key === 'page-down') {
        if (total > 0) {
          const step = Math.max(1, modalMetrics().viewportHeight);
          kitActionModal.selected = Math.max(
            0,
            Math.min(total - 1, kitActionModal.selected + (key === 'page-up' ? -step : step)),
          );
          kitActionModal.scroll = modalMetrics().clampedOffset;
        }
        render();
        return;
      }
      if (key === 'enter') {
        if (isRepoLoading() || isCachedShell(state) || running || executionState !== null) return;
        const chosen = actions[kitActionModal.selected];
        closeKitActionModal();
        if (chosen === undefined) {
          render();
          return;
        }
        launchOffer(kitActionToOffer(chosen));
      }
    };

    const handleHelpKey = (entry: Input): void => {
      if (helpState === null || entry.kind !== 'key') return;
      const key = entry.key;
      if (key === 'quit') return finish(0);
      if (key === 'escape' || key === 'help' || key === 'interrupt') {
        closeHelp();
        render();
        return;
      }
      const metrics = helpModalMetrics(io.columns(), io.rows(), {
        drilled: ui.drilled !== null,
        ascii: caps.ascii,
        scroll: helpState.scroll,
      });
      if (key === 'up' || key === 'down') {
        helpState.scroll = scrollBy(
          helpState.scroll,
          key === 'up' ? -1 : 1,
          metrics.contentHeight,
          metrics.viewportHeight,
        );
      } else if (key === 'page-up' || key === 'page-down') {
        helpState.scroll = scrollBy(
          helpState.scroll,
          key === 'page-up' ? -10 : 10,
          metrics.contentHeight,
          metrics.viewportHeight,
        );
      } else if (key === 'home' || key === 'end') {
        helpState.scroll = key === 'home' ? 0 : metrics.maxOffset;
      }
      render();
    };

    const navigateWorkspaces = (key: Input & { kind: 'key' }): void => {
      const found = all.found;
      const count = itemCount(all.rows.length, choices().length);
      const name = key.key;
      if (name === 'quit' || name === 'interrupt') return finish(0);
      if (tracking) return;
      if (name === 'escape') {
        if (found !== null) {
          all.found = null;
          if (focus.isOverlayActive('found')) focus.popOverlay();
        } else if (focus.pane === 'pane') {
          focus.focus('list');
        } else if (all.preview !== null) {
          all.preview = null;
          all.paneScroll = 0;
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
      } else if (TAB_DIGITS[name] !== undefined) {
        switchTab(tabForDigit(TAB_DIGITS[name]!), true);
      } else if (name === 'prev-tab') {
        switchTab(prevTab(activeTab), true);
      } else if (name === 'next-tab') {
        switchTab(nextTab(activeTab), true);
      } else if (name === 'palette') {
        openPalette();
      } else if (name === 'help') {
        openHelp();
      } else if (name === 'page-up' || name === 'page-down') {
        // Independent detail/preview scroll: never moves `all.cursor`.
        scrollActivePane(name === 'page-up' ? -10 : 10);
      } else if (name === 'right') {
        focus.focus('pane');
      } else if (name === 'left') {
        focus.focus('list');
      } else if (name === 'shift-tab') {
        focus.prevPane();
      } else if (name === 'tab') {
        if (home.root !== null) {
          switchTab('overview', true);
        }
      } else if (name === 'up' || name === 'down') {
        const step = name === 'up' ? -1 : 1;
        if (focus.pane === 'pane') {
          scrollActivePane(step);
        } else {
          all.cursor = Math.max(0, Math.min(count - 1, all.cursor + step));
          all.preview = null;
          all.paneScroll = 0;
        }
      } else if (name === 'home' || name === 'end') {
        if (focus.pane === 'pane') {
          const { contentHeight } = currentPaneMetrics();
          scrollActivePane(name === 'home' ? -contentHeight : contentHeight);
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
            openDrilledWorkspace(row, item.index);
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

    const navigate = (entry: Input): void => {
      if (finished) return;
      if (executionState !== null) return handleExecutionKey(entry);
      if (hostActionModal !== null) return handleHostActionKey(entry);
      if (versionActionModal !== null) return handleVersionActionKey(entry);
      if (kitActionModal !== null) return handleKitActionKey(entry);
      if (paletteState !== null) return handlePaletteKey(entry);
      if (helpState !== null) return handleHelpKey(entry);
      if (entry.kind !== 'key' || running) return;
      if (opening) {
        if (entry.key === 'quit' || entry.key === 'interrupt') finish(0);
        return;
      }
      if (activeTab === 'workspaces') return navigateWorkspaces(entry);

      const key = entry.key;

      // Drilled workspace opened from Workspaces table: `q` or `Esc` from Overview list returns to Workspaces.
      if (
        ui.drilled !== null &&
        activeTab === 'overview' &&
        (key === 'quit' || (key === 'escape' && focus.pane === 'list'))
      ) {
        switchTab('workspaces', true);
        render();
        return;
      }
      if (key === 'quit' || key === 'interrupt') return finish(0);
      if (key === 'escape') {
        if (focus.pane === 'pane') {
          focus.focus('list');
          render();
          return;
        }
        if (activeTab === 'kits' && state.kitsView !== undefined && tabs.kits.filter !== '') {
          tabs.kits.filter = '';
          tabs.kits.selected = 0;
          tabs.kits.scroll = { list: 0, pane: 0 };
          reclampScroll();
          render();
          return;
        }
        if (activeTab === 'overview') return finish(0);
        switchTab('overview', true);
        render();
        return;
      }

      // Global tab switching & overlays
      if (TAB_DIGITS[key] !== undefined) {
        switchTab(tabForDigit(TAB_DIGITS[key]!), true);
        render();
        return;
      }
      if (key === 'prev-tab') {
        switchTab(prevTab(activeTab), true);
        render();
        return;
      }
      if (key === 'next-tab') {
        switchTab(nextTab(activeTab), true);
        render();
        return;
      }
      if (key === 'tab') {
        if (activeTab === 'diagnostics') switchTab('overview', true);
        else switchTab('workspaces', true);
        render();
        return;
      }
      if (key === 'palette') {
        openPalette();
        render();
        return;
      }
      if (key === 'help') {
        openHelp();
        render();
        return;
      }

      // Focus & pane scrolling across all workspace tabs
      if (key === 'right') {
        focus.focus('pane');
      } else if (key === 'left') {
        focus.focus('list');
      } else if (key === 'shift-tab') {
        focus.prevPane();
      } else if (key === 'page-up' || key === 'page-down') {
        // Independent detail scroll: never moves list selection.
        scrollActivePane(key === 'page-up' ? -10 : 10);
      } else if (key === 'refresh') {
        ui.message = null;
        return guard(async () => {
          await reload();
          render();
        });
      } else if ((key === 'scrollback' || key === 'space') && activeTab === 'kits' && state.kitsView !== undefined) {
        tabs.kits.section = tabs.kits.section === 'installed' ? 'catalog' : 'installed';
        tabs.kits.selected = 0;
        tabs.kits.scroll = { list: 0, pane: 0 };
        ui.message = null;
        reclampScroll();
      } else if (key === 'find' && activeTab === 'kits' && state.kitsView !== undefined) {
        openKitsFilter();
        return;
      } else if (key === 'find' && activeTab === 'diagnostics') {
        tabs.diagnostics.filter = {
          ...tabs.diagnostics.filter,
          scope: nextDiagnosticsScope(tabs.diagnostics.filter.scope),
        };
        tabs.diagnostics.selected = 0;
        tabs.diagnostics.scroll = { list: 0, pane: 0 };
        reclampScroll();
      } else if (key === 'up' || key === 'down' || key === 'home' || key === 'end') {
        if (focus.pane === 'pane') {
          if (key === 'up' || key === 'down') {
            scrollActivePane(key === 'up' ? -1 : 1);
          } else {
            const { contentHeight } = currentPaneMetrics();
            scrollActivePane(key === 'home' ? -contentHeight : contentHeight);
          }
        } else if (activeTab === 'overview') {
          if (offers.length > 0) {
            tabs.overview.selected =
              key === 'home'
                ? 0
                : key === 'end'
                  ? offers.length - 1
                  : Math.max(0, Math.min(offers.length - 1, tabs.overview.selected + (key === 'up' ? -1 : 1)));
            tabs.overview.scroll.pane = 0;
          }
        } else if (activeTab === 'hosts' && state.hostMatrix !== undefined) {
          const hosts = state.hostMatrix !== null && !isCachedShell(state) ? state.hostMatrix.hosts : [];
          if (hosts.length > 0) {
            tabs.hosts.selected =
              key === 'home'
                ? 0
                : key === 'end'
                  ? hosts.length - 1
                  : Math.max(0, Math.min(hosts.length - 1, tabs.hosts.selected + (key === 'up' ? -1 : 1)));
            tabs.hosts.scroll.pane = 0;
          }
        } else if (activeTab === 'kits' && state.kitsView !== undefined) {
          const rows = currentKitRows();
          if (rows.length > 0) {
            tabs.kits.selected =
              key === 'home'
                ? 0
                : key === 'end'
                  ? rows.length - 1
                  : Math.max(0, Math.min(rows.length - 1, tabs.kits.selected + (key === 'up' ? -1 : 1)));
            tabs.kits.scroll.pane = 0;
          }
        } else if (activeTab === 'versions' && state.versionsView !== undefined) {
          const layerCount = state.versionsView !== null && !isCachedShell(state) ? VERSION_LAYERS.length : 0;
          if (layerCount > 0) {
            tabs.versions.selected =
              key === 'home'
                ? 0
                : key === 'end'
                  ? layerCount - 1
                  : Math.max(0, Math.min(layerCount - 1, tabs.versions.selected + (key === 'up' ? -1 : 1)));
            tabs.versions.scroll.pane = 0;
          }
        } else {
          const model = activeModelFor(activeTab);
          const tabState =
            activeTab === 'hosts'
              ? tabs.hosts
              : activeTab === 'kits'
                ? tabs.kits
                : activeTab === 'versions'
                  ? tabs.versions
                  : tabs.diagnostics;
          if (model !== null && model.items.length > 0) {
            tabState.selected =
              key === 'home'
                ? 0
                : key === 'end'
                  ? model.items.length - 1
                  : Math.max(0, Math.min(model.items.length - 1, tabState.selected + (key === 'up' ? -1 : 1)));
            tabState.scroll.pane = 0;
          }
        }
      } else if (key === 'enter' && focus.pane === 'list') {
        // Display-only cached/loading state MUST NEVER launch or enable any action.
        if (isRepoLoading() || isCachedShell(state)) return;
        if (activeTab === 'overview') {
          const offer = offers[tabs.overview.selected];
          if (offer !== undefined) launchOffer(offer);
          return;
        }
        if (activeTab === 'hosts' && state.hostMatrix !== undefined) {
          if (state.hostMatrix === null) return;
          const row = state.hostMatrix.hosts[tabs.hosts.selected];
          if (row === undefined) return;
          if (row.actions.length === 0) {
            const dash = caps.ascii ? ' - ' : ' — ';
            ui.message = `${row.label}: ${
              row.status === 'planned' ? `planned${dash}no actions available` : 'no workspace open for repo actions'
            }`;
            render();
            return;
          }
          ui.message = null;
          openHostActionModal(row);
          render();
          return;
        }
        if (activeTab === 'versions' && state.versionsView !== undefined) {
          if (state.versionsView === null) return;
          const layer = VERSION_LAYERS[tabs.versions.selected];
          if (layer === undefined) return;
          const actions = actionsForLayer(state.versionsView, layer.id);
          if (actions.length === 0) {
            ui.message = `${layer.title}: no actions available`;
            render();
            return;
          }
          ui.message = null;
          openVersionActionModal(layer.id, layer.title, actions);
          render();
          return;
        }
        if (activeTab === 'kits' && state.kitsView !== undefined) {
          const kitsView = liveKitsView();
          if (kitsView === null) return;
          const rows = currentKitRows();
          const selectedRow = rows[tabs.kits.selected];
          if (selectedRow === undefined) return;
          if ('members' in selectedRow) {
            const targetTitle =
              selectedRow.version !== '' ? `${selectedRow.id}@${selectedRow.version}` : selectedRow.id;
            const actions = selectedRow.actions;
            if (actions.length === 0) {
              ui.message = `${targetTitle}: no actions available`;
              render();
              return;
            }
            const conflicts = [...new Set(selectedRow.members.flatMap((member) => member.conflictKeys))];
            ui.message = null;
            openKitActionModal({
              targetTitle,
              targetSummary: selectedRow.summary !== '' ? selectedRow.summary : selectedRow.sourceDetail,
              ...(conflicts.length > 0 ? { conflicts } : {}),
              actions,
            });
            render();
            return;
          }
          const targetTitle = selectedRow.title !== '' ? selectedRow.title : selectedRow.id;
          const actions = selectedRow.actions;
          if (actions.length === 0) {
            ui.message = `${targetTitle}: ${
              kitsView.root === null ? 'no workspace open for repo actions' : 'no actions available'
            }`;
            render();
            return;
          }
          const bindingByKey = new Map(kitsView.bindings.rows.map((row) => [row.key, row]));
          const conflicts = selectedRow.recommendedKeys.filter((bindingKey) => {
            const existing = bindingByKey.get(bindingKey);
            return existing !== undefined && existing.entries.length > 0;
          });
          ui.message = null;
          openKitActionModal({
            targetTitle,
            targetSummary: selectedRow.summary !== '' ? selectedRow.summary : selectedRow.installSpec,
            ...(conflicts.length > 0 ? { conflicts } : {}),
            actions,
          });
          render();
          return;
        }
        const model = activeModelFor(activeTab);
        const tabState =
          activeTab === 'hosts'
            ? tabs.hosts
            : activeTab === 'kits'
              ? tabs.kits
              : activeTab === 'versions'
                ? tabs.versions
                : tabs.diagnostics;
        const item = model?.items[tabState.selected];
        if (item === undefined) return;
        const runnable = item.offer ?? (item.check !== undefined ? offerForCheck(item.check, offers) : undefined);
        if (runnable !== undefined) {
          launchOffer(runnable);
          return;
        }
      }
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
      // Outside any workspace the console opens on Workspaces (preserving outside-workspace startup behavior and
      // hydrating cachedRepoRow) when the user has not already switched tabs while the initial load was in flight.
      if (
        homeLoaded &&
        home.root === null &&
        !userSwitchedTab &&
        activeTab === 'overview' &&
        ui.drilled === null &&
        ui.prompt === null &&
        !focus.hasOverlay
      ) {
        switchTab('workspaces', false);
      }
      syncSpinner();
      render();
    });
  });
}
