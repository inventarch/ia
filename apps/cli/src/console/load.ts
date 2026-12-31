/**
 * Loading the console's state: the only effectful part of the model. Doctor collection, workspace discovery, and git
 * tracked-copy checks read the filesystem and spawn git, so in production they run off the UI input thread through
 * `doctor-worker.ts` (Node `worker_threads`), while tests may inject custom synchronous or async hooks (`collect`,
 * `collectAsync`, `committed`, `committedAsync`, `loadOffThread`, `spawnDoctor`). Everything they feed is state.ts and
 * offers.ts, which are pure.
 */
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sameFile } from '@inventarch/db/internal/paths';
import { INSTALL_PATHS } from '@inventarch/db/distribution';
import type { Extension } from '../consumer.js';
import { discoverRoot, iaHomeOf } from '../discovery.js';
import type { Check, DoctorRequest, DoctorView } from '../doctor.js';
import { collectDoctor, doctorRequest } from '../doctor.js';
import { cliVersionRow } from '../doctor-user.js';
import { committed as defaultCommitted, NO_HANDOFF, runnableCopy } from '../handoff.js';
import type { HostMatrix } from '../host-status.js';
import { collectHostMatrix } from '../host-status.js';
import type { KitsView } from '../kit-catalog.js';
import { collectKitsView } from '../kit-catalog.js';
import { readCliDependency, resolveWorkspaceCli } from '../local-cli.js';
import { readMarketplaceRecord } from '../marketplace-record.js';
import { detectPackageManager } from '../package-manager.js';
import type { Env } from '../program.js';
import { readTracked, trackedRow } from '../tracked.js';
import type { VersionsView } from '../versions.js';
import { collectVersionsView } from '../versions.js';
import type { DoctorWorkerPool, WorkerCollectInput, WorkerCollectResult } from './doctor-worker.js';
import { defaultDoctorWorkerPool, extractKitUpdateHints, toWorkerExtensions } from './doctor-worker.js';
import { setupIds } from './offers.js';
import type { ConsoleFacts, ConsoleState, DoctorReport, DoctorRun } from './state.js';
import { areaOf, areasOf, assembleRows, DOCTOR_TIMEOUT_MS, readDoctorReport, runningOwner } from './state.js';

export type SpawnDoctor = (entry: string, root: string, signal?: AbortSignal) => Promise<DoctorRun>;
/** What decides which `info` rows count as "not set up": the ids a set-up offer answers. */
export type SetupIds = (state: Omit<ConsoleState, 'areas'>) => ReadonlySet<string>;
/** Injectable async off-thread snapshot loader (primarily for tests simulating delayed worker execution). */
export type OffThreadLoader = (input: WorkerCollectInput, signal?: AbortSignal) => Promise<WorkerCollectResult | null>;

/**
 * The five user-state doctor rows whose output depends only on the running CLI, env, and IA home — never on the target
 * workspace directory. Only these five may be shared across workspaces within one refresh cycle.
 *
 * Directory-dependent rows (`workspace-decision`, `cli-version`, `compatibility`, `refreshNow`) and extension rows
 * (`runningOwner(extensions)`) are NEVER in this set and are always evaluated per directory.
 */
export const DIRECTORY_INDEPENDENT_USER_ROWS: ReadonlySet<string> = new Set([
  'install-channel',
  'ia-home',
  'plugin-claude',
  'updates',
  'updates-account',
]);

/** Per-refresh-cycle snapshot of the five directory-independent user rows only. */
export interface SharedUserRowsSnapshot {
  readonly byId: ReadonlyMap<string, Check>;
  readonly accountNotices: readonly Check[] | null;
}

/** Extracts ONLY the five directory-independent user rows from a check list. */
export function extractSharedUserRows(checks: readonly Check[]): SharedUserRowsSnapshot {
  const byId = new Map<string, Check>();
  let hasUpdatesRow = false;
  const notices: Check[] = [];
  for (const row of checks) {
    if (!DIRECTORY_INDEPENDENT_USER_ROWS.has(row.id)) continue;
    if (row.id === 'updates-account') {
      notices.push(row);
    } else {
      if (row.id === 'updates') hasUpdatesRow = true;
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
  }
  return {
    byId,
    accountNotices: hasUpdatesRow || notices.length > 0 ? notices : null,
  };
}

/**
 * Applies a refresh cycle's shared directory-independent user rows onto `checks`, replacing ONLY rows whose id is in
 * `DIRECTORY_INDEPENDENT_USER_ROWS`. Directory-dependent rows (`workspace-decision`, `cli-version`, `compatibility`)
 * and extension rows are guaranteed untouched even if a caller placed them into `shared.byId`.
 */
export function applySharedUserRows(checks: readonly Check[], shared: SharedUserRowsSnapshot): readonly Check[] {
  const out: Check[] = [];
  let emittedAccountNotices = false;
  for (const row of checks) {
    if (!DIRECTORY_INDEPENDENT_USER_ROWS.has(row.id)) {
      out.push(row);
      continue;
    }
    if (row.id === 'updates-account') {
      if (shared.accountNotices === null) out.push(row);
      else if (!emittedAccountNotices) {
        emittedAccountNotices = true;
        out.push(...shared.accountNotices);
      }
      continue;
    }
    out.push(shared.byId.get(row.id) ?? row);
  }
  return out;
}

/** Monotonic generation token guarding against out-of-order refresh completions. */
export interface RefreshToken {
  readonly generation: number;
  readonly signal: AbortSignal;
  /** True only while this token is still the newest issued generation and not aborted. */
  isCurrent(): boolean;
}

export interface RefreshCoordinator {
  /** Aborts any active refresh and returns a new strictly higher generation token. */
  next(): RefreshToken;
  /** Aborts any active refresh and advances the counter so any in-flight completion is ignored. */
  cancel(): void;
  /** Latest issued generation number (0 before the first `next()`). */
  readonly current: number;
}

/** Coordinates monotonic refresh generations so an older load can never overwrite a newer result or enable actions. */
export function createRefreshCoordinator(): RefreshCoordinator {
  let generation = 0;
  let active: AbortController | null = null;
  const abortActive = (): void => {
    active?.abort();
    active = null;
  };
  return {
    get current() {
      return generation;
    },
    next(): RefreshToken {
      abortActive();
      generation += 1;
      const mine = generation;
      const controller = new AbortController();
      active = controller;
      return {
        generation: mine,
        signal: controller.signal,
        isCurrent: () => mine === generation && !controller.signal.aborted,
      };
    },
    cancel(): void {
      abortActive();
      generation += 1;
    },
  };
}

/** How long a doctor gets to end after its SIGTERM, which the consumer route reads as "stop starting work". */
export const DOCTOR_KILL_GRACE_MS = 2_000;
/**
 * `<entry> doctor --json --root <root>` under `IA_NO_HANDOFF=1`, bounded at 20 s unless told otherwise; never throws. At
 * the bound or on an abort it gets a SIGTERM and, still running `DOCTOR_KILL_GRACE_MS` later, a SIGKILL. It settles only
 * once the process has ended, so the pool's slot (workspaces-state.ts) stays held until then, and a run past its bound
 * reads as timed out however it then ended.
 */
export function doctorProcess(env: Env, timeoutMs: number = DOCTOR_TIMEOUT_MS): SpawnDoctor {
  return (entry, root, signal) =>
    new Promise((settle) => {
      let timedOut = false;
      let kill: ReturnType<typeof setTimeout> | undefined;
      let bound: ReturnType<typeof setTimeout> | undefined = undefined;
      const stop = (): void => {
        if (kill !== undefined) return;
        child.kill('SIGTERM');
        kill = setTimeout(() => {
          child.kill('SIGKILL');
          // A process it started could hold the pipes open, and `close` would never come.
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, DOCTOR_KILL_GRACE_MS);
        kill.unref();
      };
      const child = execFile(
        process.execPath,
        [entry, 'doctor', '--json', '--root', root],
        {
          cwd: root,
          env: { ...env, [NO_HANDOFF]: '1' },
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        },
        (error, stdout) => {
          clearTimeout(bound);
          clearTimeout(kill);
          signal?.removeEventListener('abort', stop);
          if (timedOut) settle({ status: null, stdout, timedOut: true });
          else if (error === null) settle({ status: 0, stdout });
          else if (typeof error.code === 'number') settle({ status: error.code, stdout });
          else settle({ status: null, stdout, timedOut: error.killed === true });
        },
      );
      bound = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      bound.unref();
      if (signal?.aborted === true) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    });
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
const yieldMacrotask = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Areas the console shows outside a workspace: the running copy's own. */
const OUTSIDE: ReadonlySet<string> = new Set(['cli', 'updates', 'plugin']);

export interface LoadStateInput {
  readonly cwd: string;
  readonly env: Env;
  readonly packageRoot: string;
  readonly version: string;
  /**
   * Doctor collector. Omit or pass `collectDoctor` (without a custom `committed`) to execute discovery, git checks, and
   * `collectDoctor` off-thread in `doctor-worker.ts`. Passing a custom function runs that function asynchronously.
   */
  readonly collect?: (request: DoctorRequest) => DoctorView;
  /** Optional async doctor collector (allows tests to simulate slow/delayed diagnostics without blocking the event loop). */
  readonly collectAsync?: (request: DoctorRequest) => Promise<DoctorView>;
  /** Optional injectable host-matrix collector (primarily for fast deterministic unit tests). */
  readonly collectHosts?: (root: string | null) => HostMatrix | null;
  /** Optional injectable versions-view collector (primarily for fast deterministic unit tests). */
  readonly collectVersions?: (root: string | null) => VersionsView | null;
  /** Optional injectable kits-view collector (primarily for fast deterministic unit tests). */
  readonly collectKits?: (root: string | null) => KitsView | null;
  readonly spawnDoctor?: SpawnDoctor;
  readonly extensions?: readonly Extension[];
  readonly setupIds?: SetupIds;
  /** Aborts the off-thread worker task and/or the repo copy's doctor run. */
  readonly signal?: AbortSignal;
  /** The bound on the workspace copy's doctor run; 20 s by default. */
  readonly timeoutMs?: number;
  /** Whether git tracks a copy (handoff.ts `committed`); the console passes one that remembers its answers. */
  readonly committed?: (packageRoot: string) => boolean;
  /** Optional async git tracked-copy check (allows tests to simulate slow git checks without blocking the event loop). */
  readonly committedAsync?: (packageRoot: string) => Promise<boolean>;
  /** Optional off-thread worker pool (from `doctor-worker.ts`); defaults to the module's lazy bounded pool. */
  readonly workerPool?: DoctorWorkerPool;
  /** Optional injectable off-thread snapshot loader for tests. */
  readonly loadOffThread?: OffThreadLoader;
  /** Optional refresh-cycle snapshot of the five directory-independent user rows only. */
  readonly sharedUserRows?: SharedUserRowsSnapshot;
  /** Explicitly force or disable worker-thread execution (defaults to true when no custom sync hooks are injected). */
  readonly offThread?: boolean;
}

function abortedState(input: Pick<LoadStateInput, 'packageRoot' | 'version'>): ConsoleState {
  return {
    root: null,
    running: { packageRoot: input.packageRoot, version: input.version },
    repo: null,
    checks: [],
    areas: [],
    repoFailure: 'aborted',
    tracked: true,
    refreshNow: null,
    refreshNowWhy: 'aborted',
    facts: {
      home: null,
      latest: null,
      manifestDir: null,
      manager: null,
      managerConflict: [],
      generation: false,
      marketplace: false,
    },
    hostMatrix: null,
    versionsView: null,
    kitsView: null,
  };
}

/** Whether a `loadState` call has no non-cloneable custom hooks and should execute inside `doctor-worker.ts`. */
export function shouldUseWorker(
  input: Pick<
    LoadStateInput,
    'collect' | 'collectAsync' | 'committed' | 'committedAsync' | 'loadOffThread' | 'offThread'
  >,
): boolean {
  if (input.offThread === false || input.loadOffThread !== undefined) return false;
  if (input.collectAsync !== undefined || input.committedAsync !== undefined || input.committed !== undefined) {
    return false;
  }
  return input.collect === undefined || input.collect === collectDoctor;
}

/** Runs the injected-callback collection path asynchronously (yielding to the event loop and awaiting async hooks). */
async function collectWithCallbacks(
  input: LoadStateInput,
  extensions: readonly Extension[],
): Promise<{ readonly snapshot: WorkerCollectResult; readonly committed?: (packageRoot: string) => boolean } | null> {
  const { env, packageRoot, version } = input;
  await yieldMacrotask();
  if (input.signal?.aborted) return null;

  let resolvedCommitted: ((packageRoot: string) => boolean) | undefined = input.committed;
  let view: DoctorView;
  let root: string | null;

  if (input.committedAsync !== undefined) {
    // Pre-resolve the potentially slow git check asynchronously before synchronous `runnableCopy` / `collectDoctor` runs.
    const foundBefore = discoverRoot(input.cwd, iaHomeOf(env));
    const rootBefore = foundBefore === undefined ? null : real(foundBefore);
    const localBefore = rootBefore === null ? null : resolveWorkspaceCli(rootBefore).local;
    if (localBefore !== null && !sameFile(localBefore.packageRoot, packageRoot) && env[NO_HANDOFF] !== '1') {
      const answer = await input.committedAsync(localBefore.packageRoot);
      if (input.signal?.aborted) return null;
      const fallback = input.committed ?? defaultCommitted;
      const targetRoot = localBefore.packageRoot;
      resolvedCommitted = (candidate: string): boolean =>
        sameFile(candidate, targetRoot) ? answer : fallback(candidate);
    }
    const request = doctorRequest({
      cwd: input.cwd,
      packageRoot,
      env,
      version,
      extensions,
      committed: resolvedCommitted,
    });
    view =
      input.collectAsync !== undefined ? await input.collectAsync(request) : (input.collect ?? collectDoctor)(request);
    if (input.signal?.aborted) return null;
    const found = discoverRoot(input.cwd, iaHomeOf(env));
    root = found === undefined ? null : real(found);
  } else {
    // Preserve exact order (`collect` before `discoverRoot`) for callers/tests mutating permissions inside `collect`.
    const request = doctorRequest({
      cwd: input.cwd,
      packageRoot,
      env,
      version,
      extensions,
      committed: resolvedCommitted,
    });
    view =
      input.collectAsync !== undefined ? await input.collectAsync(request) : (input.collect ?? collectDoctor)(request);
    if (input.signal?.aborted) return null;
    const found = discoverRoot(input.cwd, iaHomeOf(env));
    root = found === undefined ? null : real(found);
  }

  const dependency = root === null ? null : readCliDependency(root);
  const manifestDir = dependency === null ? null : dirname(dependency.manifest);
  // The copy hand-off would run (handoff.ts): found up to the workspaces root that hoists it, runnable only under
  // `IA_ALLOW_HANDOFF=1` or pin-scoped trust in `<IA home>/config.json`, and never when the repository commits it or
  // `IA_NO_HANDOFF=1`. Without one, the rows come from this process and every step runs on the running copy, as when
  // no copy is installed.
  const copy =
    root === null
      ? null
      : runnableCopy(root, {
          env,
          running: packageRoot,
          ...(resolvedCommitted === undefined ? {} : { committed: resolvedCommitted }),
        });
  // The running copy answers for itself; only another copy is run.
  const other = copy !== null && !sameFile(copy.packageRoot, packageRoot) ? copy : null;
  const home = view.facts?.home ?? iaHomeOf(env) ?? null;
  let tracked = true;
  if (root !== null && home !== null) {
    try {
      tracked = trackedRow(readTracked(home), root) !== undefined;
    } catch {
      // A tracked list that cannot be read is not offered a row it would refuse; `ia workspaces` names the problem.
      tracked = true;
    }
  }
  const managed = manifestDir === null ? null : detectPackageManager(manifestDir);
  return {
    snapshot: {
      view,
      root,
      manifestDir,
      copy,
      other,
      otherCliVersion: null,
      home,
      tracked,
      manager: managed?.manager ?? null,
      managerConflict: managed?.conflict ?? [],
      generation: root !== null && existsSync(join(root, INSTALL_PATHS.active)),
      marketplace: home !== null && readMarketplaceRecord(home).state === 'present',
    },
    ...(resolvedCommitted === undefined ? {} : { committed: resolvedCommitted }),
  };
}

export async function loadState(input: LoadStateInput): Promise<ConsoleState> {
  if (input.signal?.aborted) return abortedState(input);
  const { env, packageRoot, version } = input;
  const extensions = input.extensions ?? [];
  const consoles = extensions.flatMap((extension) => (extension.console === undefined ? [] : [extension.console]));
  const owned = runningOwner(extensions);

  let snapshot: WorkerCollectResult | null;
  let resolvedCommitted: ((packageRoot: string) => boolean) | undefined = input.committed;

  if (input.loadOffThread !== undefined) {
    snapshot = await input.loadOffThread(
      {
        cwd: input.cwd,
        env,
        packageRoot,
        version,
        extensions: toWorkerExtensions(extensions),
      },
      input.signal,
    );
  } else if (shouldUseWorker(input)) {
    const pool = input.workerPool ?? defaultDoctorWorkerPool();
    snapshot = await pool.collect(
      {
        cwd: input.cwd,
        env,
        packageRoot,
        version,
        extensions: toWorkerExtensions(extensions),
      },
      input.signal,
    );
  } else {
    const collected = await collectWithCallbacks(input, extensions);
    if (collected === null) return abortedState(input);
    snapshot = collected.snapshot;
    resolvedCommitted = collected.committed;
  }

  if (snapshot === null || input.signal?.aborted) return abortedState(input);

  const { view, root, manifestDir, copy, other, home, tracked, manager, managerConflict, generation, marketplace } =
    snapshot;

  let report: DoctorReport | null = null;
  if (other !== null && root !== null) {
    report = readDoctorReport(
      await (input.spawnDoctor ?? doctorProcess(env, input.timeoutMs))(other.entry, root, input.signal),
      input.timeoutMs,
    );
    if (input.signal?.aborted) return abortedState(input);
  }

  const baseChecks =
    input.sharedUserRows === undefined ? view.checks : applySharedUserRows(view.checks, input.sharedUserRows);
  const running = baseChecks.filter((row) => owned(row.id));
  const inProcess = baseChecks.filter((row) => !owned(row.id));
  const assembled = assembleRows({
    running,
    inProcess,
    repo: report,
    repoCopy: other,
    owned,
    cliVersion: (from) =>
      snapshot.otherCliVersion ??
      cliVersionRow({
        root: root!,
        packageRoot: from.packageRoot,
        version: from.version,
        env,
        host: false,
        ...(resolvedCommitted === undefined ? {} : { committed: resolvedCommitted }),
      }),
  });
  // Outside a workspace the view is the running copy's areas and the root row, which offers `ia init`.
  const checks =
    root === null
      ? assembled.checks.filter(
          (row) => owned(row.id) || row.id === 'root' || OUTSIDE.has(areaOf(row.id, consoles) ?? ''),
        )
      : assembled.checks;

  let hostMatrix: HostMatrix | null;
  if (input.collectHosts !== undefined) {
    try {
      hostMatrix = input.collectHosts(root);
    } catch {
      hostMatrix = null;
    }
  } else if (snapshot.hostMatrix !== undefined) {
    hostMatrix = snapshot.hostMatrix;
  } else {
    try {
      hostMatrix = collectHostMatrix({ root, env, home, version, packageRoot });
    } catch {
      hostMatrix = null;
    }
  }

  let versionsView: VersionsView | null;
  if (input.collectVersions !== undefined) {
    try {
      versionsView = input.collectVersions(root);
    } catch {
      versionsView = null;
    }
  } else if (snapshot.versionsView !== undefined) {
    versionsView = snapshot.versionsView;
  } else {
    try {
      versionsView = collectVersionsView({
        root,
        env,
        home,
        packageRoot,
        version,
        ...(resolvedCommitted === undefined ? {} : { committed: resolvedCommitted }),
        refreshNow: view.facts?.refreshNow ?? null,
      });
    } catch {
      versionsView = null;
    }
  }

  let kitsView: KitsView | null;
  if (input.collectKits !== undefined) {
    try {
      kitsView = input.collectKits(root);
    } catch {
      kitsView = null;
    }
  } else if (snapshot.kitsView !== undefined) {
    kitsView = snapshot.kitsView;
  } else {
    try {
      const updateHints = extractKitUpdateHints(checks);
      kitsView = collectKitsView({
        root,
        env,
        cwd: input.cwd,
        ...(home === null ? {} : { home }),
        ...(updateHints === undefined ? {} : { updateHints }),
      });
    } catch {
      kitsView = null;
    }
  }

  const facts: ConsoleFacts = {
    home,
    latest: view.facts?.cachedLatest ?? null,
    manifestDir,
    manager,
    managerConflict,
    generation,
    marketplace,
  };
  const state: Omit<ConsoleState, 'areas'> = {
    root,
    running: { packageRoot, version },
    repo: copy,
    checks,
    repoFailure: assembled.repoFailure,
    tracked,
    refreshNow: view.facts?.refreshNow ?? null,
    refreshNowWhy: view.facts?.refreshNowWhy ?? (view.facts === undefined ? 'doctor reported no update facts' : null),
    facts,
    hostMatrix,
    versionsView,
    kitsView,
  };
  const setup = (input.setupIds ?? ((loaded) => setupIds(loaded, consoles)))(state);
  return { ...state, areas: areasOf(checks, setup, consoles) };
}
