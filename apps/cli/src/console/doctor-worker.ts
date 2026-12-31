/**
 * Off-thread worker runner for console discovery, git tracked-copy checks (`committed` / `rememberCommitted`), and
 * `collectDoctor`. Running these inside Node `worker_threads` keeps synchronous filesystem walks, workspace admission,
 * and `spawnSync('git', ...)` completely off the console's UI input event loop.
 *
 * Works both when running compiled JS (`dist/console/doctor-worker.js`, directly via Node's native ESM loader) and
 * under TypeScript dev/test execution (`src/console/doctor-worker.ts`, using `--conditions=development --import <tsx>`
 * resolved relative to this module, or falling back to a compiled sibling or async macrotask if `tsx` is absent).
 *
 * Uses a private `workerData.marker` so importing this module inside a test runner's own worker thread (such as
 * Vitest's `threads` pool) never hijacks that worker's `parentPort`.
 */
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MessagePort } from 'node:worker_threads';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { INSTALL_PATHS } from '@inventarch/db/distribution';
import { sameFile } from '@inventarch/db/internal/paths';
import type { Extension } from '../consumer.js';
import { discoverRoot, iaHomeOf } from '../discovery.js';
import type { Check, DoctorView } from '../doctor.js';
import { collectDoctor, doctorRequest } from '../doctor.js';
import type { ExtensionConsole } from '../doctor-extensions.js';
import { cliVersionRow } from '../doctor-user.js';
import { rememberCommitted, runnableCopy } from '../handoff.js';
import type { HostMatrix } from '../host-status.js';
import { collectHostMatrix } from '../host-status.js';
import type { KitsView } from '../kit-catalog.js';
import { collectKitsView } from '../kit-catalog.js';
import type { LocalCli } from '../local-cli.js';
import { readCliDependency } from '../local-cli.js';
import { readMarketplaceRecord } from '../marketplace-record.js';
import type { PackageManager } from '../package-manager.js';
import { detectPackageManager } from '../package-manager.js';
import type { Env } from '../program.js';
import type { TrackedState } from '../tracked.js';
import { readTracked, trackedRow, trackedState } from '../tracked.js';
import type { VersionsView } from '../versions.js';
import { collectVersionsView } from '../versions.js';

const WORKER_MARKER = 'ia-console-doctor-worker-v1';
/** Default concurrency bound matching `DOCTOR_LIMIT` in workspaces-state.ts. */
export const DEFAULT_WORKER_LIMIT = 4;
/** Idle workers are terminated after this duration so long-lived sessions do not retain unused threads. */
export const WORKER_IDLE_TIMEOUT_MS = 10_000;

/** Cloneable subset of `Extension` needed by `collectDoctor` / `extensionChecks` (omits non-cloneable `run`). */
export interface WorkerExtension {
  readonly token: string;
  readonly summary: string;
  readonly console?: ExtensionConsole;
}

export interface WorkerCollectInput {
  readonly cwd: string;
  readonly env: Env;
  readonly packageRoot: string;
  readonly version: string;
  readonly extensions?: readonly WorkerExtension[];
}

export interface WorkerCollectResult {
  readonly view: DoctorView;
  readonly root: string | null;
  readonly manifestDir: string | null;
  readonly copy: LocalCli | null;
  readonly other: LocalCli | null;
  /** Precomputed `cli-version` row with `other` as `packageRoot` (for older repo CLIs lacking `cli-version`). */
  readonly otherCliVersion: Check | null;
  readonly home: string | null;
  readonly tracked: boolean;
  readonly manager: PackageManager | null;
  readonly managerConflict: readonly string[];
  readonly generation: boolean;
  readonly marketplace: boolean;
  /** Unified 6-host observation matrix collected off-thread; `null` if host-matrix reads failed. */
  readonly hostMatrix?: HostMatrix | null | undefined;
  /** Unified 5-layer versions view collected off-thread; `null` if versions reads failed. */
  readonly versionsView?: VersionsView | null | undefined;
  /** Unified offline kit inventory, catalog, and bindings view collected off-thread; `null` if kits reads failed. */
  readonly kitsView?: KitsView | null | undefined;
}

type WorkerRequest =
  | {
      readonly kind: 'collect';
      readonly id: number;
      readonly input: {
        readonly cwd: string;
        readonly env: Readonly<Record<string, string | undefined>>;
        readonly packageRoot: string;
        readonly version: string;
        readonly extensions: readonly WorkerExtension[];
      };
    }
  | {
      readonly kind: 'tracked-states';
      readonly id: number;
      readonly roots: readonly string[];
    }
  | {
      readonly kind: 'runnable-copy';
      readonly id: number;
      readonly root: string;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly running: string;
    };

type WorkerResponse =
  | { readonly id: number; readonly ok: true; readonly kind: 'collect'; readonly result: WorkerCollectResult }
  | {
      readonly id: number;
      readonly ok: true;
      readonly kind: 'tracked-states';
      readonly result: readonly TrackedState[];
    }
  | { readonly id: number; readonly ok: true; readonly kind: 'runnable-copy'; readonly result: LocalCli | null }
  | { readonly id: number; readonly ok: false; readonly message: string; readonly stack?: string };

export interface WorkerLaunchSpec {
  readonly url: URL;
  readonly execArgv: readonly string[];
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Copies an `Env` (including Node's `process.env` proxy) into a plain structured-cloneable object. */
export function cloneEnv(env: Env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Strips non-cloneable `run` handlers from `Extension` entries while keeping `console` data intact. */
export function toWorkerExtensions(extensions: readonly Extension[]): readonly WorkerExtension[] {
  return extensions.map((extension) => ({
    token: extension.token,
    summary: extension.summary,
    ...(extension.console === undefined ? {} : { console: extension.console }),
  }));
}

function fromWorkerExtensions(extensions: readonly WorkerExtension[]): readonly Extension[] {
  return extensions.map((extension) => ({
    token: extension.token,
    summary: extension.summary,
    ...(extension.console === undefined ? {} : { console: extension.console }),
    run: async () => ({ exitCode: 3, stdout: '' }),
  }));
}

const KIT_UPDATE_ARROW = /(?:→|->)\s*([^\s()]+)/u;
const KIT_UPDATE_AVAILABLE = /^\S+\s+([0-9]+\.[0-9]+\.[0-9][^\s()]*)\s+is available\b/u;

/** Extracts `{ [unitId]: latestVersion }` hints from any `kit-update:<id>` checks reported by doctor. */
export function extractKitUpdateHints(checks: readonly Check[]): Readonly<Record<string, string>> | undefined {
  const hints: Record<string, string> = {};
  for (const check of checks) {
    if (!check.id.startsWith('kit-update:')) continue;
    const unitId = check.id.slice('kit-update:'.length).trim();
    if (unitId === '') continue;
    let latest: string | null = null;
    const arrow = KIT_UPDATE_ARROW.exec(check.detail);
    if (arrow?.[1] !== undefined) {
      latest = arrow[1];
    } else if (check.fix !== null) {
      const toIndex = check.fix.argv.indexOf('--to');
      if (toIndex !== -1 && typeof check.fix.argv[toIndex + 1] === 'string' && check.fix.argv[toIndex + 1] !== '') {
        latest = check.fix.argv[toIndex + 1]!;
      } else {
        const prefix = `${unitId}@`;
        const pinned = check.fix.argv.find((arg) => arg.startsWith(prefix));
        if (pinned !== undefined && pinned.length > prefix.length) {
          latest = pinned.slice(prefix.length);
        }
      }
    }
    if (latest === null) {
      const available = KIT_UPDATE_AVAILABLE.exec(check.detail);
      if (available?.[1] !== undefined) latest = available[1];
    }
    if (latest !== null) hints[unitId] = latest;
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

/**
 * Pure synchronous collection routine executed inside the worker thread (or as a fallback). Runs the existing
 * `collectDoctor`, `discoverRoot`, `readCliDependency`, `runnableCopy` (including `committed`), `cliVersionRow` for
 * older repo copies, and local facts reads in the exact order `loadState` expects.
 */
export function collectWorkspaceSync(
  input: WorkerCollectInput,
  committed: (packageRoot: string) => boolean,
): WorkerCollectResult {
  const { env, packageRoot, version } = input;
  const extensions = fromWorkerExtensions(input.extensions ?? []);
  const view = collectDoctor(doctorRequest({ cwd: input.cwd, packageRoot, env, version, extensions, committed }));
  const found = discoverRoot(input.cwd, iaHomeOf(env));
  const root = found === undefined ? null : real(found);
  const dependency = root === null ? null : readCliDependency(root);
  const manifestDir = dependency === null ? null : dirname(dependency.manifest);
  const copy = root === null ? null : runnableCopy(root, { env, running: packageRoot, committed });
  const other = copy !== null && !sameFile(copy.packageRoot, packageRoot) ? copy : null;
  const otherCliVersion =
    other !== null && root !== null
      ? cliVersionRow({
          root,
          packageRoot: other.packageRoot,
          version: other.version,
          env,
          host: false,
          committed,
        })
      : null;
  const home = view.facts?.home ?? iaHomeOf(env) ?? null;
  let tracked = true;
  if (root !== null && home !== null) {
    try {
      tracked = trackedRow(readTracked(home), root) !== undefined;
    } catch {
      tracked = true;
    }
  }
  const managed = manifestDir === null ? null : detectPackageManager(manifestDir);
  let hostMatrix: HostMatrix | null = null;
  try {
    hostMatrix = collectHostMatrix({ root, env, home, version, packageRoot });
  } catch {
    hostMatrix = null;
  }
  let versionsView: VersionsView | null = null;
  try {
    versionsView = collectVersionsView({
      root,
      env,
      home,
      packageRoot,
      version,
      committed,
      refreshNow: view.facts?.refreshNow ?? null,
    });
  } catch {
    versionsView = null;
  }
  let kitsView: KitsView | null = null;
  try {
    const updateHints = extractKitUpdateHints(view.checks);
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
  return {
    view,
    root,
    manifestDir,
    copy,
    other,
    otherCliVersion,
    home,
    tracked,
    manager: managed?.manager ?? null,
    managerConflict: managed?.conflict ?? [],
    generation: root !== null && existsSync(join(root, INSTALL_PATHS.active)),
    marketplace: home !== null && readMarketplaceRecord(home).state === 'present',
    hostMatrix,
    versionsView,
    kitsView,
  };
}

/**
 * Resolves how to launch this module as a Node `Worker` in both compiled JS (`dist/console/doctor-worker.js`) and
 * TypeScript (`src/console/doctor-worker.ts` under Vitest/tsx) runtimes. Returns `null` only if running `.ts` without
 * either `tsx` or a compiled sibling.
 */
export function resolveWorkerLaunch(moduleUrl: string = import.meta.url): WorkerLaunchSpec | null {
  const url = new URL(moduleUrl);
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith('.js') || pathname.endsWith('.mjs') || pathname.endsWith('.cjs')) {
    return { url, execArgv: [] };
  }
  if (pathname.endsWith('.ts') || pathname.endsWith('.mts')) {
    try {
      const tsxPath = createRequire(moduleUrl).resolve('tsx');
      return {
        url,
        execArgv: ['--conditions=development', '--import', pathToFileURL(tsxPath).href],
      };
    } catch {
      try {
        const currentFile = fileURLToPath(url);
        const compiled = join(dirname(currentFile), '..', '..', 'dist', 'console', 'doctor-worker.js');
        if (existsSync(compiled)) return { url: pathToFileURL(compiled), execArgv: [] };
      } catch {
        // Non-native file URL or missing compiled sibling: fall back cleanly.
      }
      return null;
    }
  }
  return null;
}

const yieldMacrotask = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * Fingerprint of process-level env variables that `handoff.ts` (`askGit` / `copyState`) reads directly from
 * `process.env`. Idle workers spawned under an older fingerprint are retired before reuse so PATH or GIT_* changes in
 * tests never hit a stale worker environment.
 */
function processGitFingerprint(): string {
  const env = process.env;
  const pathKey = Object.keys(env).find((key) =>
    process.platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH',
  );
  const pathValue = pathKey === undefined ? '' : (env[pathKey] ?? '');
  const gitVars = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES']
    .map((name) => `${name}=${env[name] ?? ''}`)
    .join('\0');
  return `${pathValue}\0${gitVars}`;
}

export interface DoctorWorkerPool {
  /** Runs discovery, git committed check, and `collectDoctor` off-thread; returns `null` when aborted. */
  collect(input: WorkerCollectInput, signal?: AbortSignal): Promise<WorkerCollectResult | null>;
  /** Evaluates `trackedState` for each root off-thread; returns `null` when aborted. */
  trackedStates(roots: readonly string[], signal?: AbortSignal): Promise<readonly TrackedState[] | null>;
  /** Evaluates `runnableCopy` (including git committed check) off-thread; returns `null` when aborted. */
  runnableCopy(root: string, env: Env, running: string, signal?: AbortSignal): Promise<LocalCli | null | undefined>;
  /** Terminates all live workers immediately. */
  close(): Promise<void>;
  /** Whether real `worker_threads` workers are supported in the current runtime. */
  readonly threaded: boolean;
}

interface WorkerSlot {
  readonly worker: Worker;
  readonly fingerprint: string;
  busy: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface QueuedTask {
  readonly request: WorkerRequest;
  readonly signal: AbortSignal | undefined;
  readonly settle: (response: WorkerResponse | null) => void;
  readonly reject: (error: Error) => void;
  readonly onAbort: () => void;
}

/**
 * Bounded pool of Node `worker_threads` workers (capped at `limit`, 4 by default).
 *
 * - Idle workers are `.unref()`'d and retired after `idleTimeoutMs` so they never hold the process open.
 * - Aborting a request while queued skips it immediately; aborting while in flight terminates that busy worker
 *   immediately so a blocked `spawnSync('git', ...)` or slow validation never delays quit or refresh cancellation.
 */
export function createDoctorWorkerPool(
  options: { readonly limit?: number; readonly idleTimeoutMs?: number; readonly moduleUrl?: string } = {},
): DoctorWorkerPool {
  const limit = Math.max(1, options.limit ?? DEFAULT_WORKER_LIMIT);
  const idleTimeoutMs = options.idleTimeoutMs ?? WORKER_IDLE_TIMEOUT_MS;
  const launch = resolveWorkerLaunch(options.moduleUrl);
  const fallbackCommitted = rememberCommitted();
  let nextId = 1;
  let closed = false;
  const slots = new Set<WorkerSlot>();
  const queue: QueuedTask[] = [];

  const clearIdle = (slot: WorkerSlot): void => {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  };

  const destroySlot = (slot: WorkerSlot): void => {
    clearIdle(slot);
    slots.delete(slot);
    slot.worker.removeAllListeners();
    void slot.worker.terminate().catch(() => {});
  };

  const armIdle = (slot: WorkerSlot): void => {
    clearIdle(slot);
    slot.worker.unref();
    if (idleTimeoutMs <= 0) return;
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy) destroySlot(slot);
    }, idleTimeoutMs);
    slot.idleTimer.unref();
  };

  const spawnSlot = (fingerprint: string): WorkerSlot => {
    const worker = new Worker(launch!.url, {
      execArgv: [...launch!.execArgv],
      workerData: { marker: WORKER_MARKER },
    });
    const slot: WorkerSlot = { worker, fingerprint, busy: false, idleTimer: null };
    slots.add(slot);
    return slot;
  };

  const runOnSlot = (slot: WorkerSlot, task: QueuedTask): void => {
    if (closed || task.signal?.aborted) {
      task.signal?.removeEventListener('abort', task.onAbort);
      task.settle(null);
      if (!closed) {
        slot.busy = false;
        armIdle(slot);
        pump();
      }
      return;
    }
    clearIdle(slot);
    slot.busy = true;
    slot.worker.ref();
    let done = false;
    const cleanup = (): void => {
      slot.worker.off('message', onMessage);
      slot.worker.off('error', onError);
      slot.worker.off('exit', onExit);
      task.signal?.removeEventListener('abort', onAbortDuringRun);
    };
    const finishIdle = (): void => {
      if (closed) {
        destroySlot(slot);
        return;
      }
      slot.busy = false;
      armIdle(slot);
      pump();
    };
    const onMessage = (message: WorkerResponse): void => {
      if (done || message.id !== task.request.id) return;
      done = true;
      cleanup();
      finishIdle();
      task.settle(message);
    };
    const onError = (error: unknown): void => {
      if (done) return;
      done = true;
      cleanup();
      destroySlot(slot);
      pump();
      task.reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onExit = (code: number): void => {
      if (done) return;
      done = true;
      cleanup();
      destroySlot(slot);
      pump();
      task.reject(new Error(`doctor worker exited unexpectedly (code ${code})`));
    };
    const onAbortDuringRun = (): void => {
      if (done) return;
      done = true;
      cleanup();
      // Terminate immediately so a blocking git or validation call inside this worker cannot stall shutdown.
      destroySlot(slot);
      pump();
      task.settle(null);
    };
    task.signal?.removeEventListener('abort', task.onAbort);
    slot.worker.on('message', onMessage);
    slot.worker.on('error', onError);
    slot.worker.on('exit', onExit);
    task.signal?.addEventListener('abort', onAbortDuringRun, { once: true });
    slot.worker.postMessage(task.request);
  };

  const pump = (): void => {
    if (closed || launch === null) return;
    while (queue.length > 0) {
      const fingerprint = processGitFingerprint();
      // Retire any idle worker whose spawn-time PATH / GIT_* differs from the current process environment.
      for (const slot of [...slots]) {
        if (!slot.busy && slot.fingerprint !== fingerprint) destroySlot(slot);
      }
      let chosen: WorkerSlot | undefined;
      for (const slot of slots) {
        if (!slot.busy) {
          chosen = slot;
          break;
        }
      }
      if (chosen === undefined) {
        if (slots.size >= limit) return;
        chosen = spawnSlot(fingerprint);
      }
      const task = queue.shift()!;
      runOnSlot(chosen, task);
    }
  };

  const dispatch = (request: WorkerRequest, signal?: AbortSignal): Promise<WorkerResponse | null> => {
    if (closed || signal?.aborted) return Promise.resolve(null);
    if (launch === null) {
      return (async (): Promise<WorkerResponse | null> => {
        await yieldMacrotask();
        if (closed || signal?.aborted) return null;
        return executeLocally(request, fallbackCommitted);
      })();
    }
    return new Promise<WorkerResponse | null>((resolve, reject) => {
      const task: QueuedTask = {
        request,
        signal,
        settle: resolve,
        reject,
        onAbort: () => {
          const at = queue.indexOf(task);
          if (at !== -1) {
            queue.splice(at, 1);
            resolve(null);
          }
        },
      };
      signal?.addEventListener('abort', task.onAbort, { once: true });
      queue.push(task);
      pump();
    });
  };

  return {
    threaded: launch !== null,
    async collect(input, signal) {
      const id = nextId++;
      const response = await dispatch(
        {
          kind: 'collect',
          id,
          input: {
            cwd: input.cwd,
            env: cloneEnv(input.env),
            packageRoot: input.packageRoot,
            version: input.version,
            extensions: input.extensions ?? [],
          },
        },
        signal,
      );
      if (response === null) return null;
      if (!response.ok) throw new Error(response.message);
      if (response.kind !== 'collect') throw new Error(`unexpected worker response kind: ${response.kind}`);
      return response.result;
    },
    async trackedStates(roots, signal) {
      if (roots.length === 0) return [];
      const id = nextId++;
      const response = await dispatch({ kind: 'tracked-states', id, roots: [...roots] }, signal);
      if (response === null) return null;
      if (!response.ok) throw new Error(response.message);
      if (response.kind !== 'tracked-states') throw new Error(`unexpected worker response kind: ${response.kind}`);
      return response.result;
    },
    async runnableCopy(root, env, running, signal) {
      const id = nextId++;
      const response = await dispatch({ kind: 'runnable-copy', id, root, env: cloneEnv(env), running }, signal);
      if (response === null) return undefined;
      if (!response.ok) throw new Error(response.message);
      if (response.kind !== 'runnable-copy') throw new Error(`unexpected worker response kind: ${response.kind}`);
      return response.result;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const task of queue.splice(0)) {
        task.signal?.removeEventListener('abort', task.onAbort);
        task.settle(null);
      }
      const terminating = [...slots].map((slot) => {
        clearIdle(slot);
        slot.worker.removeAllListeners();
        return slot.worker.terminate().catch(() => 0);
      });
      slots.clear();
      await Promise.all(terminating);
    },
  };
}

let sharedPool: DoctorWorkerPool | null = null;
/** Returns the module's lazy default off-thread worker pool (bounded at `DEFAULT_WORKER_LIMIT`, idle workers unref'd). */
export function defaultDoctorWorkerPool(): DoctorWorkerPool {
  if (sharedPool === null) sharedPool = createDoctorWorkerPool();
  return sharedPool;
}
/** Closes and resets the module's default off-thread worker pool. */
export async function closeDefaultDoctorWorkerPool(): Promise<void> {
  if (sharedPool === null) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.close();
}

function executeLocally(request: WorkerRequest, committed: (packageRoot: string) => boolean): WorkerResponse {
  try {
    switch (request.kind) {
      case 'collect':
        return {
          id: request.id,
          ok: true,
          kind: 'collect',
          result: collectWorkspaceSync(request.input, committed),
        };
      case 'tracked-states':
        return {
          id: request.id,
          ok: true,
          kind: 'tracked-states',
          result: request.roots.map((root) => trackedState({ root })),
        };
      case 'runnable-copy':
        return {
          id: request.id,
          ok: true,
          kind: 'runnable-copy',
          result: runnableCopy(request.root, { env: request.env, running: request.running, committed }),
        };
    }
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
}

function runWorkerLoop(port: MessagePort): void {
  const committed = rememberCommitted();
  port.on('message', (request: WorkerRequest) => {
    const response = executeLocally(request, committed);
    port.postMessage(response);
  });
}

if (
  !isMainThread &&
  parentPort !== null &&
  typeof workerData === 'object' &&
  workerData !== null &&
  (workerData as { readonly marker?: unknown }).marker === WORKER_MARKER
) {
  runWorkerLoop(parentPort);
}
