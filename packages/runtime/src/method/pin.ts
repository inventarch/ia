import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { MethodError } from './errors.js';
import { homeFolder, iaHome } from './kits.js';
import { sameWorkspace, workspaceKey } from './workspace-identity.js';

/**
 * The task binding (pin): which kit versions and capabilities a task resolved, one entry per activity key, kept at
 * `<IA home>/work-v1/<project>/<task>/binding.json` with every earlier revision as `binding.<n>.json`. Format 3:
 * `{ format: 3, revision, workspace: { root, revision }, task, kits: { <kit id>: { version, archive, sources,
 * implementation, retained } }, keys: { <entry>.<activity>: { kit, capability, profile, records, scopeKey, intent } },
 * createdAt, supersedes }`. A format 1 pin (one kit and capability) reads as format 3 with its one key. A pin belongs
 * to one workspace directory, however its path is spelled: a read or a write for another one refuses.
 */
export const PIN_FORMAT = 3;

/** What a look for a workspace's pins goes through: entries of the work folder, entries of its projects, and one pin. */
export const PIN_SCAN_LIMITS = Object.freeze({ projects: 2048, tasks: 8192, pinBytes: 1_048_576 });

export interface PinnedKit {
  readonly version: string | null;
  readonly archive?: string | null;
  readonly sources?: string | null;
  readonly implementation?: string | null;
  readonly retained?: string | null;
}
export interface PinnedKey {
  readonly kit: string;
  readonly capability: string;
  readonly profile?: string | null;
  readonly records?: readonly string[];
  readonly scopeKey?: unknown;
  readonly intent?: unknown;
}
export interface Pin {
  readonly format: number;
  readonly revision: number;
  readonly workspace: { readonly root: string; readonly revision?: string };
  readonly task?: string | null;
  readonly kits: Readonly<Record<string, PinnedKit>>;
  readonly keys: Readonly<Record<string, PinnedKey>>;
  readonly createdAt?: string;
  readonly supersedes?: number | null;
  readonly path: string;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The folder that holds the task's binding, or null for a stateless resolve. */
export function pinRootFor(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly project?: string | undefined;
    readonly task?: string | undefined;
    readonly run?: string | undefined;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  for (const [name, value] of [
    ['project', options.project],
    ['task', options.task],
    ['run', options.run],
  ] as const)
    if (value !== undefined && !SLUG.test(value))
      throw new MethodError(`--${name} must be a slug (letters, digits, . _ -): ${value}`, 'IA-CORE-USAGE');
  if (env['IA_CORE_RUN_ROOT']) return resolve(env['IA_CORE_RUN_ROOT']);
  if (!options.project && !options.task) return null;
  if (!options.project || !options.task)
    throw new MethodError(
      'a task binding needs --project and --task together (or IA_CORE_RUN_ROOT); --run only names the run that attaches',
      'IA-CORE-USAGE',
    );
  return join(homeFolder(iaHome(env), 'work'), options.project, options.task);
}

/**
 * The workspace root's folder name as a slug: each character outside `[A-Za-z0-9._-]` as `-`, leading characters that
 * cannot open a slug dropped, cut to 128, and `workspace` when nothing is left.
 */
export function projectOf(root: string): string {
  const slug = basename(resolve(root))
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  return SLUG.test(slug) ? slug : 'workspace';
}

/**
 * The project a pin folder is named by when the caller names a task but no project: the folder's name and the key of its
 * canonical root, so two workspaces never share one. The `ia` plugin's `lib/pin.mjs` takes `--project` from its caller; a
 * resolve there that shares a door's pin passes this name.
 */
export const pinProject = (canonicalRoot: string): string =>
  `${projectOf(canonicalRoot).slice(0, 111)}-${workspaceKey(canonicalRoot)}`;

/** A regular file's bytes, or undefined when it is missing, unreadable, no regular file or longer than `limit`. */
export function readBounded(path: string, limit: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    // Not blocking, so a named pipe is refused below instead of waited for.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return undefined;
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length; length += read)
      read = readSync(fd, bytes, length, bytes.length - length, null);
    return length > stat.size ? undefined : bytes.subarray(0, length);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The owner test of every read and write: the pin names this very directory. */
function requireOwner(path: string, pinnedRoot: string | undefined, workspaceRoot: string): void {
  if (pinnedRoot === undefined || !sameWorkspace(pinnedRoot, workspaceRoot))
    throw new MethodError(
      `${path} binds a task in ${pinnedRoot}, not in ${workspaceRoot}: a task belongs to one repository; use that repository or another task folder`,
      'IA-CORE-RUN-MISMATCH',
      pinnedRoot === undefined ? {} : { pinnedRoot },
    );
}

function upgrade(pin: Record<string, unknown>): Record<string, unknown> {
  const { kit, capability, records, scopeKey, intent, ...rest } = pin as {
    kit: { id: string; version: string; archive?: string; sources?: string };
    capability: string;
    records?: string[];
    scopeKey?: unknown;
    intent?: { entry?: string; activity?: string };
  } & Record<string, unknown>;
  const key = `${intent?.entry}.${intent?.activity}`;
  return {
    ...rest,
    format: PIN_FORMAT,
    legacyFormat: 1,
    kits: { [kit.id]: { version: kit.version, archive: kit.archive ?? null, sources: kit.sources ?? null } },
    keys: {
      [key]: { kit: kit.id, capability, records: records ?? [], scopeKey: scopeKey ?? null, intent: intent ?? null },
    },
  };
}

/** The current pin in the folder for this workspace, or null; a pin naming another workspace root refuses. */
export function readPin(pinRoot: string | null, workspaceRoot: string): Pin | null {
  if (!pinRoot) return null;
  const path = join(pinRoot, 'binding.json');
  if (!existsSync(path)) return null;
  let pin: Record<string, unknown>;
  try {
    pin = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new MethodError(`${path} is not JSON: ${(error as Error).message}`, 'IA-CORE-PIN-MALFORMED');
  }
  const legacy = pin as {
    workspace?: { root?: string };
    kit?: { id?: string };
    intent?: { entry?: string; activity?: string };
  };
  if (
    pin['format'] === 1 &&
    legacy.workspace?.root &&
    legacy.kit?.id &&
    legacy.intent?.entry &&
    legacy.intent?.activity
  )
    pin = upgrade(pin);
  if (pin['format'] === 2) pin = { ...pin, format: PIN_FORMAT, legacyFormat: 2 };
  const shaped = pin as unknown as Partial<Pin>;
  const kits = shaped.kits,
    keys = shaped.keys;
  const valid =
    shaped.format === PIN_FORMAT &&
    Boolean(shaped.workspace?.root) &&
    kits !== undefined &&
    typeof kits === 'object' &&
    keys !== undefined &&
    typeof keys === 'object' &&
    Object.values(keys).every(
      (k) => k && typeof k.kit === 'string' && typeof k.capability === 'string' && kits[k.kit] !== undefined,
    );
  if (!valid)
    throw new MethodError(
      `${path} is not a format ${PIN_FORMAT} task binding (nor a format 1 one)`,
      'IA-CORE-PIN-MALFORMED',
    );
  requireOwner(path, shaped.workspace!.root, workspaceRoot);
  return { ...(pin as unknown as Pin), path };
}

/**
 * Runs `run` while holding the folder's `.binding.lock`, which the reference resolver takes too. A lock still held after
 * five seconds refuses by its path and is never taken over: its age cannot show that its writer is gone.
 */
function locked<T>(folder: string, run: () => T): T {
  const lock = join(folder, '.binding.lock');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline)
        throw new MethodError(
          `task pin is locked at ${lock}; remove that folder if no resolver is running`,
          'IA-CORE-PIN-CONFLICT',
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return run();
  } finally {
    rmSync(lock, { recursive: true });
  }
}

/**
 * Keeps `bytes` as `binding.<revision>.json`. They are staged, read back and renamed, so the final name only ever holds a
 * whole revision; one that is already there must hold the same bytes.
 */
function publishHistory(pinRoot: string, revision: number | string, bytes: Buffer): void {
  const history = join(pinRoot, `binding.${revision}.json`);
  if (existsSync(history)) {
    if (!readFileSync(history).equals(bytes))
      throw new MethodError('task pin history already contains different bytes', 'IA-CORE-PIN-CONFLICT');
    return;
  }
  const staged = join(pinRoot, `.binding.${revision}.${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(staged, bytes, { flag: 'wx' });
    if (!readFileSync(staged).equals(bytes))
      throw new MethodError(`${staged} does not hold the bytes written to it`, 'IA-CORE-PIN-CONFLICT');
    renameSync(staged, history);
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Writes the next revision; the previous current file is kept as `binding.<n>.json`. */
export function writePin(
  pinRoot: string,
  record: Pick<Pin, 'workspace' | 'task' | 'kits' | 'keys'>,
  previous: Pin | undefined,
): Pin {
  mkdirSync(pinRoot, { recursive: true });
  return locked(pinRoot, () => {
    const path = join(pinRoot, 'binding.json'),
      temporary = join(pinRoot, `.binding-${process.pid}-${Date.now()}.tmp`);
    const bytes = existsSync(path) ? readFileSync(path) : null;
    const current = bytes ? (JSON.parse(bytes.toString('utf8')) as Partial<Pin>) : null;
    if (current) requireOwner(path, current.workspace?.root, record.workspace.root);
    if ((current?.revision ?? null) !== (previous?.revision ?? null))
      throw new MethodError(
        'task pin changed during resolution; resolve again against the current revision',
        'IA-CORE-PIN-CONFLICT',
      );
    const pin = {
      format: PIN_FORMAT,
      revision: (previous?.revision ?? 0) + 1,
      ...record,
      createdAt: new Date().toISOString(),
      supersedes: previous ? previous.revision : null,
    };
    try {
      writeFileSync(temporary, JSON.stringify(pin, null, 2) + '\n', { flag: 'wx' });
      if (previous) publishHistory(pinRoot, previous.revision, bytes!);
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { ...pin, path };
  });
}

/** Null when the pinned kit is the available version, else both. */
export function kitUpdate(
  pinnedKit: PinnedKit | null | undefined,
  available: { readonly version: string | null | undefined; readonly archive: string | null | undefined } | null,
): {
  readonly pinned: { readonly version: string | null; readonly archive: string | null };
  readonly available: { readonly version: string | null | undefined; readonly archive: string | null };
} | null {
  if (!pinnedKit || !available) return null;
  if (pinnedKit.version === available.version && (pinnedKit.archive ?? null) === (available.archive ?? null))
    return null;
  return {
    pinned: { version: pinnedKit.version, archive: pinnedKit.archive ?? null },
    available: { version: available.version, archive: available.archive ?? null },
  };
}
