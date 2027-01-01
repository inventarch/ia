import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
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
 * `<IA home>/work-v1/<project>/<task>/binding.json` with every earlier revision as `binding.<n>.json`, where the project
 * is the caller's or, when it names none, the workspace's own (`pinProject`). Format 3:
 * `{ format: 3, revision, workspace: { root, revision }, task, kits: { <kit id>: { version, archive, sources,
 * implementation, retained } }, keys: { <entry>.<activity>: { kit, capability, profile, records, scopeKey, intent } },
 * createdAt, supersedes }`. A format 1 pin (one kit and capability) reads as format 3 with its one key. A pin belongs
 * to one workspace directory, however its path is spelled: a read or a write for another one refuses.
 */
export const PIN_FORMAT = 3;
/** Format 4 work-kind binding pin carrying the Decision B Layer 4 seven-tuple anchor. */
export const WORK_KIND_PIN_FORMAT = 4 as const;
/** Dedicated filename for format-4 work-kind pins so format-3 activity `binding.json` and format-4 pins coexist. */
export const WORK_KIND_PIN_FILE = 'work-binding.json' as const;

/** Canonical real path of a workspace directory (falls back to `resolve` if the path does not exist yet). */
export function canonicalWorkspaceRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/** What a look for a workspace's pins goes through: entries of the work folder, entries of its projects, and one pin. */
export const PIN_SCAN_LIMITS = Object.freeze({ projects: 2048, tasks: 8192, pinBytes: 1_048_576 });
/** The most earlier revisions a pin may have to be carried over from another folder. */
export const LEGACY_HISTORY_LIMIT = 1024;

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

/** Seven-tuple work-kind binding pin entry (Decision B Layer 4 / `#154`). */
export interface PinnedWorkKind {
  readonly rootIdentity: string;
  readonly workspaceIdentity: string;
  readonly localId: string;
  readonly workKindIdentity: string;
  readonly workKindDigest: string;
  readonly bindingIdentity: string;
  readonly bindingDigest: string;
  readonly capabilityIdentity: string;
  readonly capabilityDigest: string;
  /** Recorded workspace authored revision at pin/rebind time (audit history; revalidation checks entity/kit digests). */
  readonly authoredRevision: string;
  readonly profileIdentity?: string | null;
  readonly profileDigest?: string | null;
  readonly kitId?: string | null;
  readonly kitDigest?: string | null;
}

/** Format 4 task pin storing work-kind binding anchors keyed by qualified work-kind id (`<workspace>#<local-id>`). */
export interface WorkKindPin {
  readonly format: typeof WORK_KIND_PIN_FORMAT;
  readonly revision: number;
  readonly workspace: { readonly repositoryRoot: string; readonly revision: string };
  readonly task?: string | null;
  readonly workKinds: Readonly<Record<string, PinnedWorkKind>>;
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

/** The workspace folder a pin records: `repositoryRoot` in a format 4 method pin, `root` before it. */
const pinnedRootOf = (pin: unknown): unknown => {
  const { format, workspace } = (pin ?? {}) as { format?: unknown; workspace?: Record<string, unknown> | null };
  return format === 4 ? workspace?.['repositoryRoot'] : workspace?.['root'];
};

/** The owner test of every read and write: the pin names this very directory. */
function requireOwner(path: string, pin: unknown, workspaceRoot: string): void {
  const pinnedRoot = pinnedRootOf(pin) as string | undefined;
  if (typeof pinnedRoot !== 'string' || !sameWorkspace(pinnedRoot, workspaceRoot))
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

/** The pin `text` at `path` holds for this workspace; refuses what is not a pin and a pin of another workspace root. */
function parsePin(path: string, text: string, workspaceRoot: string): Pin {
  let pin: Record<string, unknown>;
  try {
    pin = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new MethodError(`${path} is not JSON: ${(error as Error).message}`, 'IA-CORE-PIN-MALFORMED');
  }
  // The owner first: a pin of another workspace is refused as foreign, whatever its shape.
  if (pinnedRootOf(pin)) requireOwner(path, pin, workspaceRoot);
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
  return { ...(pin as unknown as Pin), path };
}

/** The current pin in the folder for this workspace, or null; a pin naming another workspace root refuses. */
export function readPin(pinRoot: string | null, workspaceRoot: string): Pin | null {
  if (!pinRoot) return null;
  const path = join(pinRoot, 'binding.json');
  return existsSync(path) ? parsePin(path, readFileSync(path, 'utf8'), workspaceRoot) : null;
}

/** A pin kept under an earlier folder name that belongs, with its whole history, to one workspace. */
export interface LegacyPin {
  readonly folder: string;
  readonly pin: Pin;
  /** The exact current file the pin was read from. */
  readonly bytes: Buffer;
  /** The earlier revisions beside it, oldest first. */
  readonly history: readonly string[];
}
const historyFile = (folder: string, revision: number | string): string => join(folder, `binding.${revision}.json`);

/** The folder's pin when it and every earlier revision are pins of this workspace within the limits. */
function readLegacy(folder: string, workspaceRoot: string): LegacyPin | undefined {
  const read = (path: string): Pick<LegacyPin, 'pin' | 'bytes'> | undefined => {
    const bytes = readBounded(path, PIN_SCAN_LIMITS.pinBytes);
    return bytes && { pin: parsePin(path, bytes.toString('utf8'), workspaceRoot), bytes };
  };
  try {
    const current = read(join(folder, 'binding.json'));
    if (current === undefined || !Number.isSafeInteger(current.pin.revision)) return undefined;
    const history = readdirSync(folder)
      .flatMap((name) => /^binding\.(\d+)\.json$/.exec(name)?.[1] ?? [])
      .sort((a, b) => Number(a) - Number(b));
    if (history.length > LEGACY_HISTORY_LIMIT) return undefined;
    // A revision at or past the current one would be written again, with the current file's bytes or later ones.
    const fits = (revision: string): boolean =>
      Number(revision) < current.pin.revision ||
      (Number(revision) === current.pin.revision &&
        readBounded(historyFile(folder, revision), PIN_SCAN_LIMITS.pinBytes)?.equals(current.bytes) === true);
    return history.every((revision) => fits(revision) && read(historyFile(folder, revision)))
      ? { folder, ...current, history }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pin a workspace kept under an earlier folder name, when the folder its key names holds none: `adopt` when exactly
 * one of the folders is this workspace's beyond doubt, and `left`, the folders whose pin stays unread and unwritten. Two
 * names of one folder are one candidate. It writes nothing; `writePin` carries the pin over.
 */
export function earlierPin(
  folders: readonly string[],
  keyed: string,
  workspaceRoot: string,
): { readonly adopt: LegacyPin | undefined; readonly left: readonly string[] } {
  const held: string[] = [];
  for (const folder of folders)
    if (existsSync(join(folder, 'binding.json')) && ![keyed, ...held].some((other) => sameWorkspace(other, folder)))
      held.push(folder);
  const owned = held.flatMap((folder) => readLegacy(folder, workspaceRoot) ?? []);
  const adopt = owned.length === 1 ? owned[0] : undefined;
  return { adopt, left: held.filter((folder) => folder !== adopt?.folder) };
}

const changed = (): MethodError =>
  new MethodError(
    'task pin changed during resolution; resolve again against the current revision',
    'IA-CORE-PIN-CONFLICT',
  );

function lockedWith<T>(folder: string, lockName: string, run: () => T): T {
  const lock = join(folder, lockName);
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') throw changed();
      if (code !== 'EEXIST') throw error;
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
 * Runs `run` while holding the folder's `.binding.lock`, which the reference resolver takes too. A lock still held after
 * five seconds refuses by its path and is never taken over: its age cannot show that its writer is gone.
 */
function locked<T>(folder: string, run: () => T): T {
  return lockedWith(folder, '.binding.lock', run);
}

/**
 * Keeps `bytes` as `binding.<revision>.json`. They are staged, read back and renamed, so the final name only ever holds a
 * whole revision; one that is already there must hold the same bytes.
 */
function publishHistory(pinRoot: string, revision: number | string, bytes: Buffer): void {
  const history = historyFile(pinRoot, revision);
  if (existsSync(history)) {
    if (!readFileSync(history).equals(bytes))
      throw new MethodError(
        `${history} already holds other bytes than revision ${revision} of this task pin`,
        'IA-CORE-PIN-CONFLICT',
      );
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

/**
 * Writes the next revision; the previous current file is kept as `binding.<n>.json`. With `adoptFrom`, `previous` is that
 * folder's pin: both folders are locked, its history and current file are published here byte for byte, and its own files
 * are not touched. Until the last rename there is no current file here, so an interrupted adoption is done again.
 */
export function writePin(
  pinRoot: string,
  record: Pick<Pin, 'workspace' | 'task' | 'kits' | 'keys'>,
  previous: Pin | undefined,
  { adoptFrom }: { readonly adoptFrom?: LegacyPin | undefined } = {},
): Pin {
  mkdirSync(pinRoot, { recursive: true });
  const path = join(pinRoot, 'binding.json');
  const write = (): Pin => {
    let bytes: Buffer | null = existsSync(path) ? readFileSync(path) : null;
    let legacy: LegacyPin | undefined;
    if (adoptFrom) {
      legacy = readLegacy(adoptFrom.folder, record.workspace.root);
      if (bytes || !legacy?.bytes.equals(adoptFrom.bytes)) throw changed();
      bytes = legacy.bytes;
    }
    const current = bytes ? (JSON.parse(bytes.toString('utf8')) as Partial<Pin>) : null;
    if (current) requireOwner(path, current, record.workspace.root);
    if ((current?.revision ?? null) !== (previous?.revision ?? null)) throw changed();
    // Every writer takes this lock, so a temporary file here is what an interrupted one left.
    for (const name of readdirSync(pinRoot)) if (/^\.binding.*\.tmp$/.test(name)) rmSync(join(pinRoot, name));
    if (legacy) {
      for (const revision of legacy.history) {
        const earlier = readBounded(historyFile(legacy.folder, revision), PIN_SCAN_LIMITS.pinBytes);
        if (!earlier) throw changed();
        publishHistory(pinRoot, revision, earlier);
      }
    }
    const pin = {
      format: PIN_FORMAT,
      revision: (previous?.revision ?? 0) + 1,
      ...record,
      createdAt: new Date().toISOString(),
      supersedes: previous ? previous.revision : null,
    };
    const temporary = join(pinRoot, `.binding-${process.pid}-${Date.now()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(pin, null, 2) + '\n', { flag: 'wx' });
      if (previous) publishHistory(pinRoot, previous.revision, bytes!);
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { ...pin, path };
  };
  return locked(pinRoot, () => (adoptFrom ? locked(adoptFrom.folder, write) : write()));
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

const workKindHistoryFile = (folder: string, revision: number | string): string =>
  join(folder, `work-binding.${revision}.json`);

function publishWorkKindHistory(pinRoot: string, revision: number | string, bytes: Buffer): void {
  const history = workKindHistoryFile(pinRoot, revision);
  if (existsSync(history)) {
    if (!readFileSync(history).equals(bytes))
      throw new MethodError(
        `${history} already holds other bytes than revision ${revision} of this work-kind pin`,
        'IA-CORE-PIN-CONFLICT',
      );
    return;
  }
  const staged = join(pinRoot, `.work-binding.${revision}.${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(staged, bytes, { flag: 'wx' });
    if (!readFileSync(staged).equals(bytes))
      throw new MethodError(`staged history ${staged} changed before rename`, 'IA-CORE-PIN-CONFLICT');
    renameSync(staged, history);
  } finally {
    rmSync(staged, { force: true });
  }
}

function isPinnedWorkKind(entry: unknown): entry is PinnedWorkKind {
  if (!entry || typeof entry !== 'object') return false;
  const r = entry as Record<string, unknown>;
  return (
    typeof r['rootIdentity'] === 'string' &&
    r['rootIdentity'].length > 0 &&
    typeof r['workspaceIdentity'] === 'string' &&
    r['workspaceIdentity'].length > 0 &&
    typeof r['localId'] === 'string' &&
    r['localId'].length > 0 &&
    typeof r['workKindIdentity'] === 'string' &&
    r['workKindIdentity'].length > 0 &&
    typeof r['workKindDigest'] === 'string' &&
    r['workKindDigest'].length > 0 &&
    typeof r['bindingIdentity'] === 'string' &&
    r['bindingIdentity'].length > 0 &&
    typeof r['bindingDigest'] === 'string' &&
    r['bindingDigest'].length > 0 &&
    typeof r['capabilityIdentity'] === 'string' &&
    r['capabilityIdentity'].length > 0 &&
    typeof r['capabilityDigest'] === 'string' &&
    r['capabilityDigest'].length > 0 &&
    typeof r['authoredRevision'] === 'string' &&
    r['authoredRevision'].length > 0
  );
}

/** Parse a format-4 work-kind pin file for this workspace root; refuses foreign roots with `IA-CORE-RUN-MISMATCH`. */
function parseWorkKindPin(path: string, text: string, workspaceRoot: string): WorkKindPin {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new MethodError(`${path} is not JSON: ${(error as Error).message}`, 'IA-CORE-PIN-MALFORMED');
  }
  if (raw['format'] !== WORK_KIND_PIN_FORMAT) {
    throw new MethodError(
      `${path} is not a format ${WORK_KIND_PIN_FORMAT} work-kind binding pin`,
      'IA-CORE-PIN-MALFORMED',
    );
  }
  if (pinnedRootOf(raw)) requireOwner(path, raw, workspaceRoot);
  const ws = raw['workspace'] as Record<string, unknown> | undefined;
  const workKinds = raw['workKinds'] as Record<string, unknown> | undefined;
  const valid =
    typeof raw['revision'] === 'number' &&
    Number.isSafeInteger(raw['revision']) &&
    typeof ws?.['repositoryRoot'] === 'string' &&
    typeof ws?.['revision'] === 'string' &&
    workKinds !== undefined &&
    typeof workKinds === 'object' &&
    !Array.isArray(workKinds) &&
    Object.values(workKinds).every(isPinnedWorkKind);
  if (!valid) {
    throw new MethodError(
      `${path} is not a format ${WORK_KIND_PIN_FORMAT} work-kind binding pin`,
      'IA-CORE-PIN-MALFORMED',
    );
  }
  return { ...(raw as unknown as WorkKindPin), path };
}

/**
 * Read the current format-4 work-kind pin (`work-binding.json`) in `pinRoot` for `workspaceRoot`, or `null` when
 * absent. Keeps a separate file from format-3 activity `binding.json` so both pin formats coexist in one task folder.
 */
export function readWorkKindPin(pinRoot: string | null, workspaceRoot: string): WorkKindPin | null {
  if (!pinRoot) return null;
  const path = join(pinRoot, WORK_KIND_PIN_FILE);
  return existsSync(path)
    ? parseWorkKindPin(path, readFileSync(path, 'utf8'), canonicalWorkspaceRoot(workspaceRoot))
    : null;
}

/**
 * Write the next format-4 work-kind pin (`work-binding.json`) atomically under `.work-binding.lock`, preserving
 * `work-binding.<revision>.json` history revisions and storing canonical real workspace root paths.
 */
export function writeWorkKindPin(
  pinRoot: string,
  record: Pick<WorkKindPin, 'workspace' | 'task' | 'workKinds'>,
  previous: WorkKindPin | undefined,
): WorkKindPin {
  mkdirSync(pinRoot, { recursive: true });
  const path = join(pinRoot, WORK_KIND_PIN_FILE);
  const canonicalRoot = canonicalWorkspaceRoot(record.workspace.repositoryRoot);
  const normalizedWorkKinds: Record<string, PinnedWorkKind> = {};
  for (const [key, entry] of Object.entries(record.workKinds)) {
    normalizedWorkKinds[key] = Object.freeze({
      ...entry,
      rootIdentity: canonicalWorkspaceRoot(entry.rootIdentity),
    });
  }
  return lockedWith(pinRoot, '.work-binding.lock', () => {
    const bytes: Buffer | null = existsSync(path) ? readFileSync(path) : null;
    let current: Partial<WorkKindPin> | null = null;
    if (bytes) {
      try {
        current = JSON.parse(bytes.toString('utf8')) as Partial<WorkKindPin>;
      } catch (error) {
        throw new MethodError(`${path} is not JSON: ${(error as Error).message}`, 'IA-CORE-PIN-MALFORMED');
      }
      if (current.format !== WORK_KIND_PIN_FORMAT) {
        throw new MethodError(
          `${path} has format ${String(current.format)}, not format ${WORK_KIND_PIN_FORMAT}`,
          'IA-CORE-PIN-MALFORMED',
        );
      }
      requireOwner(path, current, canonicalRoot);
    }
    if ((current?.revision ?? null) !== (previous?.revision ?? null)) throw changed();
    for (const name of readdirSync(pinRoot)) if (/^\.work-binding.*\.tmp$/.test(name)) rmSync(join(pinRoot, name));
    const pin = {
      format: WORK_KIND_PIN_FORMAT,
      revision: (previous?.revision ?? 0) + 1,
      workspace: { repositoryRoot: canonicalRoot, revision: record.workspace.revision },
      ...(record.task === undefined ? {} : { task: record.task }),
      workKinds: normalizedWorkKinds,
      createdAt: new Date().toISOString(),
      supersedes: previous ? previous.revision : null,
    };
    const temporary = join(pinRoot, `.work-binding-${process.pid}-${Date.now()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(pin, null, 2) + '\n', { flag: 'wx' });
      if (previous) publishWorkKindHistory(pinRoot, previous.revision, bytes!);
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return { ...pin, path };
  });
}

/**
 * Revalidate a pinned 7-tuple work-kind entry against the live workspace root and current admitted work-kind binding
 * state (Decision B Layer 4):
 * - Cross-root / cloned checkout mismatch (`!sameWorkspace`) refuses with `IA-CORE-RUN-MISMATCH`.
 * - Missing/superseded work-kind or binding, owner move, local-id change, work-kind/binding/capability/profile digest
 *   drift, or kit provenance drift refuses with `IA-CORE-REBIND-REQUIRED`. Unrelated repository edits that change
 *   `authoredRevision` without changing the pinned entities or kit do NOT invalidate the pin.
 */
export function revalidateWorkKindPin(
  pinned: PinnedWorkKind,
  current: {
    readonly rootIdentity: string;
    readonly workspaceIdentity: string;
    readonly localId: string;
    readonly workKindIdentity: string;
    readonly workKindDigest: string | null;
    readonly bindingIdentity: string | null;
    readonly bindingDigest: string | null;
    readonly capabilityIdentity: string | null;
    readonly capabilityDigest: string | null;
    readonly authoredRevision?: string;
    readonly profileIdentity?: string | null;
    readonly profileDigest?: string | null;
    readonly kitId?: string | null;
    readonly kitDigest?: string | null;
    readonly live: boolean;
  },
): void {
  if (!sameWorkspace(pinned.rootIdentity, current.rootIdentity)) {
    throw new MethodError(
      `Work-kind pin belongs to root ${pinned.rootIdentity}, not ${current.rootIdentity}: cloned or separate checkouts cannot reuse task pins.`,
      'IA-CORE-RUN-MISMATCH',
      { pinnedRoot: pinned.rootIdentity },
    );
  }
  const reasons: string[] = [];
  if (!current.live) reasons.push('binding or work-kind is no longer live (superseded or unavailable)');
  if (pinned.workspaceIdentity !== current.workspaceIdentity)
    reasons.push(`owner workspace changed (${pinned.workspaceIdentity} -> ${current.workspaceIdentity})`);
  if (pinned.localId !== current.localId) reasons.push(`local-id changed (${pinned.localId} -> ${current.localId})`);
  if (pinned.workKindIdentity !== current.workKindIdentity)
    reasons.push(`work-kind identity changed (${pinned.workKindIdentity} -> ${current.workKindIdentity})`);
  if (pinned.workKindDigest !== current.workKindDigest) reasons.push('work-kind digest drifted');
  if (pinned.bindingIdentity !== current.bindingIdentity)
    reasons.push(`binding identity changed (${pinned.bindingIdentity} -> ${current.bindingIdentity ?? 'none'})`);
  if (pinned.bindingDigest !== current.bindingDigest) reasons.push('binding digest drifted');
  if (pinned.capabilityIdentity !== current.capabilityIdentity)
    reasons.push(`capability changed (${pinned.capabilityIdentity} -> ${current.capabilityIdentity ?? 'none'})`);
  if (pinned.capabilityDigest !== current.capabilityDigest) reasons.push('capability digest drifted');
  if ((pinned.profileIdentity ?? null) !== (current.profileIdentity ?? null))
    reasons.push(`profile changed (${pinned.profileIdentity ?? 'none'} -> ${current.profileIdentity ?? 'none'})`);
  if ((pinned.profileDigest ?? null) !== (current.profileDigest ?? null)) reasons.push('profile digest drifted');
  if ((pinned.kitId ?? null) !== (current.kitId ?? null))
    reasons.push(`kit changed (${pinned.kitId ?? 'none'} -> ${current.kitId ?? 'none'})`);
  if ((pinned.kitDigest ?? null) !== (current.kitDigest ?? null)) reasons.push('kit digest drifted');
  if (reasons.length > 0) {
    throw new MethodError(
      `Pinned work-kind binding ${pinned.workspaceIdentity}#${pinned.localId} requires explicit rebind: ${reasons.join('; ')}.`,
      'IA-CORE-REBIND-REQUIRED',
      { key: `${pinned.workspaceIdentity}#${pinned.localId}` },
    );
  }
}
