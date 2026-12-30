import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { within } from '@inventarch/db';
import { MethodError } from './errors.js';
import { identical, workspaceIdentity } from './workspace-identity.js';
import type { IdentityProbe } from './workspace-identity.js';

/**
 * The workspace registry: `<IA home>/workspace-locations.json`, the workspace roots one person keeps. Format 2 is
 * `{ format: "ia-workspace-locations-2", workspaces: [{ id, root, label?, added }] }`. Readers also accept the two
 * earlier files and normalise them: `personal-workspace-locations-1`, whose `workspaces` object maps an id to
 * `{ root, ... }`, and Studio's `format: 1`, whose `locations` object maps an id to `{ path, ... }`. Writers write
 * format 2 only. User-facing workspaces default to `~/Documents/ia/<domain>`; the IA home holds the registry, never a
 * workspace.
 */
export const REGISTRY_FORMAT = 'ia-workspace-locations-2';
export const REGISTRY_FILE = 'workspace-locations.json';
export const REGISTRY_LOCK_FILE = 'workspace-locations.json.lock';

export interface RegisteredWorkspace {
  readonly id: string;
  readonly root: string;
  readonly label?: string;
  readonly added: string;
}
export type RegistrySourceFormat = typeof REGISTRY_FORMAT | 'personal-workspace-locations-1' | 1;

export interface WorkspaceRegistry {
  readonly format: typeof REGISTRY_FORMAT;
  readonly workspaces: readonly RegisteredWorkspace[];
  /** Format observed on disk before normalization (format 2 when absent or newly written). */
  readonly sourceFormat?: RegistrySourceFormat;
}

export interface UnregisterOutcome {
  /** Primary removed row (or first removed row when a directory removes multiple legacy format-1 rows). */
  readonly primary: RegisteredWorkspace;
  /** Every row removed by this call (may contain >1 row when removing a directory in a legacy format-1 file). */
  readonly removed: readonly RegisteredWorkspace[];
  /** Any remaining rows that still point to the same physical directory after removing by id. */
  readonly remainingForRoot: readonly RegisteredWorkspace[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const registryPath = (home: string): string => join(home, REGISTRY_FILE);
/** The default root of a user-facing workspace for a domain: `~/Documents/ia/<domain>`. */
export const defaultWorkspaceRoot = (domain: string, home: string = homedir()): string => {
  if (!ID.test(domain)) throw new MethodError(`a workspace domain must be a slug: ${domain}`, 'IA-CORE-USAGE');
  return join(home, 'Documents', 'ia', domain);
};

const malformed = (path: string, why: string): MethodError =>
  new MethodError(`${path} is not a workspace registry: ${why}`, 'IA-CORE-REGISTRY');

/** The registry, normalised to format 2 whichever format the file holds; an empty one when there is no file. */
export function readRegistry(home: string): WorkspaceRegistry {
  const path = registryPath(home);
  if (!existsSync(path)) return { format: REGISTRY_FORMAT, workspaces: [], sourceFormat: REGISTRY_FORMAT };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw malformed(path, (error as Error).message);
  }
  const fallback = statSync(path).mtime.toISOString();
  const entry = (id: string, value: unknown, rootKey: 'root' | 'path'): RegisteredWorkspace => {
    const row = (value ?? {}) as Record<string, unknown>;
    const root = row[rootKey];
    if (typeof root !== 'string' || !isAbsolute(root)) throw malformed(path, `${id} names no absolute ${rootKey}`);
    const label = typeof row['label'] === 'string' ? row['label'] : undefined;
    const added = typeof row['added'] === 'string' ? row['added'] : fallback;
    return { id, root, ...(label === undefined ? {} : { label }), added };
  };
  const keyed = (value: unknown, rootKey: 'root' | 'path'): RegisteredWorkspace[] => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw malformed(path, 'no object of ids');
    return Object.entries(value as Record<string, unknown>).map(([id, row]) => entry(id, row, rootKey));
  };
  let workspaces: RegisteredWorkspace[];
  let sourceFormat: RegistrySourceFormat;
  if (parsed['format'] === REGISTRY_FORMAT) {
    if (!Array.isArray(parsed['workspaces'])) throw malformed(path, 'format 2 needs a workspaces list');
    workspaces = (parsed['workspaces'] as Record<string, unknown>[]).map((row) => {
      if (typeof row?.['id'] !== 'string') throw malformed(path, 'a workspace has no id');
      return entry(row['id'], row, 'root');
    });
    sourceFormat = REGISTRY_FORMAT;
  } else if (parsed['format'] === 'personal-workspace-locations-1') {
    workspaces = keyed(parsed['workspaces'], 'root');
    sourceFormat = 'personal-workspace-locations-1';
  } else if (parsed['format'] === 1) {
    workspaces = keyed(parsed['locations'], 'path');
    sourceFormat = 1;
  } else throw malformed(path, `unknown format ${JSON.stringify(parsed['format'])}`);
  const ids = new Set<string>();
  for (const workspace of workspaces) {
    if (ids.has(workspace.id)) throw malformed(path, `${workspace.id} is listed twice`);
    ids.add(workspace.id);
  }
  return { format: REGISTRY_FORMAT, workspaces, sourceFormat };
}

/** Writes the registry as format 2, atomically. */
export function writeRegistry(home: string, registry: Pick<WorkspaceRegistry, 'workspaces'>): string {
  const path = registryPath(home);
  mkdirSync(home, { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body: WorkspaceRegistry = { format: REGISTRY_FORMAT, workspaces: registry.workspaces };
  try {
    writeFileSync(temporary, JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/**
 * The share or device a Windows path names, its ASCII letters in lower case, or undefined for a path on a drive. `\\?\UNC\server\share` is
 * `\\server\share`. A path with a `.` or `..` segment, or on another device, stands for itself whole, so it can lead to
 * no share but its own.
 */
export function remoteVolume(path: string): string | undefined {
  if (!/^[\\/](?:[\\/]|\?\?[\\/])/.test(path)) return undefined;
  // Only ASCII letters fold: toLowerCase also folds the Kelvin sign to k, which no server name contains.
  const [first = '', second = '', ...rest] = path
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    .split(/[\\/]+/)
    .filter(Boolean);
  const whole = [first, second, ...rest].join('\\');
  if ([second, ...rest].some((part) => /^[. ]+$/.test(part))) return whole;
  if (!['?', '.', '??'].includes(first)) return `${first}\\${second}`;
  if (second === 'unc') return rest.slice(0, 2).join('\\');
  return /^[a-z]:$/.test(second) ? `${first}\\${second}` : whole;
}

/**
 * The real path of the launch root or registered workspace that `requested` physically is, else a refusal. Each
 * candidate is looked up once, and the path returned is the one that was compared. A row whose folder is gone matches
 * nothing. The request is not trusted yet, and on Windows opening a path on a share signs in to its server, so one on a
 * share or device no candidate is on refuses before anything is looked up.
 */
export function resolveRegistered(
  home: string,
  launchRoot: string,
  requested: string,
  probe?: IdentityProbe,
  platform: NodeJS.Platform = process.platform,
): string {
  const candidates = [launchRoot, ...readRegistry(home).workspaces.map((row) => row.root)];
  const remote = platform === 'win32' ? remoteVolume(requested) : undefined;
  const reachable = remote === undefined || candidates.some((candidate) => remoteVolume(candidate) === remote);
  const wanted = reachable ? workspaceIdentity(requested, probe) : undefined;
  if (wanted !== undefined)
    for (const candidate of candidates) {
      const found = workspaceIdentity(candidate, probe);
      if (found !== undefined && identical(found, wanted)) return found.real;
    }
  throw new MethodError(
    `${requested} is neither this door's root nor a workspace the IA home's registry lists`,
    'IA-CORE-ROOT-UNREGISTERED',
  );
}

/** An absent path that is, or lies under, a link to nothing: where it leads is not settled yet. */
function dangling(path: string): boolean {
  for (let at = path; !existsSync(at) && at !== dirname(at); at = dirname(at))
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  return false;
}

/** Canonicalizes existing live rows' roots when upgrading an older registry format to format 2. */
function upgradeRows(current: WorkspaceRegistry, rows: readonly RegisteredWorkspace[]): readonly RegisteredWorkspace[] {
  if (current.sourceFormat === REGISTRY_FORMAT) return rows;
  return rows.map((row) => {
    const real = workspaceIdentity(row.root)?.real;
    return real !== undefined && real !== row.root ? { ...row, root: real } : row;
  });
}

/**
 * Adds or replaces one workspace and writes the registry as format 2, keeping every other row. An existing folder is
 * listed by its real path (and when upgrading from an older registry format, existing live rows are canonicalized to
 * their real paths too). A root inside the IA home is refused: the home holds configuration and state, never a
 * workspace.
 */
export function registerWorkspace(
  home: string,
  workspace: { readonly id: string; readonly root: string; readonly label?: string },
  now: Date = new Date(),
): RegisteredWorkspace {
  if (!isAbsolute(workspace.root))
    throw new MethodError(`a workspace root must be absolute: ${workspace.root}`, 'IA-CORE-USAGE');
  const root = workspaceIdentity(workspace.root)?.real ?? resolve(workspace.root);
  let unsettled: boolean, inside: boolean;
  try {
    unsettled = dangling(root);
    inside = !unsettled && within(home, root);
  } catch (error) {
    throw new MethodError(`${root} cannot be examined: ${(error as Error).message}`, 'IA-CORE-USAGE');
  }
  if (unsettled) throw new MethodError(`${root} leads through a link to a folder that is absent`, 'IA-CORE-USAGE');
  if (inside)
    throw new MethodError(`${root} is inside the IA home ${home}; a workspace lives elsewhere`, 'IA-CORE-USAGE');
  const current = readRegistry(home);
  const prior = current.workspaces.find((row) => row.id === workspace.id);
  // Keep an existing row's id (even if it contains spaces from an older or hand-edited registry) when only
  // correcting the stored path of that same physical workspace folder.
  const preservingExistingId = prior !== undefined && matchesSameFolder(prior, root);
  if (!preservingExistingId && !ID.test(workspace.id))
    throw new MethodError(`a workspace id must be a slug: ${workspace.id}`, 'IA-CORE-USAGE');
  const row: RegisteredWorkspace = {
    id: workspace.id,
    root,
    ...(workspace.label === undefined ? {} : { label: workspace.label }),
    added: prior?.added ?? now.toISOString(),
  };
  writeRegistry(home, {
    workspaces: [
      ...upgradeRows(
        current,
        current.workspaces.filter((other) => other.id !== workspace.id),
      ),
      row,
    ],
  });
  return row;
}

function matchesSameFolder(row: RegisteredWorkspace, targetRoot: string, probe?: IdentityProbe): boolean {
  const wanted = workspaceIdentity(targetRoot, probe);
  if (wanted !== undefined) {
    const found = workspaceIdentity(row.root, probe);
    return found !== undefined && identical(found, wanted);
  }
  return workspaceIdentity(row.root, probe) === undefined && samePath(row.root, targetRoot);
}

/**
 * Removes registered workspace row(s) matching `target` (either a registered id or a physical directory) and writes
 * the registry as format 2.
 *
 * - When `target` matches a registered id: removes that row (refusing `IA-CORE-REGISTRY-CHANGED` if `expectedRoot`
 *   was supplied and no longer matches that row's folder) and reports any other remaining rows that still point to
 *   the same physical folder (`remainingForRoot`).
 * - When `target` is a directory: removes EVERY row physically matching that directory (including duplicate legacy
 *   format-1 rows) in one atomic write so the door never continues trusting the folder.
 */
export function unregisterWorkspaceDetailed(
  home: string,
  target: string,
  cwd: string = process.cwd(),
  probe?: IdentityProbe,
  expectedRoot?: string,
): UnregisterOutcome {
  const current = readRegistry(home);
  const byIdIndex = current.workspaces.findIndex((row) => row.id === target);
  if (byIdIndex !== -1) {
    const removed = current.workspaces[byIdIndex]!;
    if (expectedRoot !== undefined && !matchesSameFolder(removed, expectedRoot, probe)) {
      throw new MethodError(
        `registered workspace ${target} changed from ${expectedRoot} to ${removed.root} before removal`,
        'IA-CORE-REGISTRY-CHANGED',
      );
    }
    const kept = current.workspaces.filter((_, at) => at !== byIdIndex);
    const remainingForRoot = kept.filter((row) => matchesSameFolder(row, removed.root, probe));
    writeRegistry(home, { workspaces: upgradeRows(current, kept) });
    return { primary: removed, removed: [removed], remainingForRoot };
  }

  const resolved = isAbsolute(target) ? target : resolve(cwd, target);
  const matched: RegisteredWorkspace[] = [];
  const kept: RegisteredWorkspace[] = [];
  for (const row of current.workspaces) {
    if (matchesSameFolder(row, resolved, probe)) matched.push(row);
    else kept.push(row);
  }
  if (matched.length === 0)
    throw new MethodError(`no registered workspace has the id or root ${target}`, 'IA-CORE-REGISTRY-UNKNOWN');
  if (expectedRoot !== undefined && !matched.some((row) => matchesSameFolder(row, expectedRoot, probe))) {
    throw new MethodError(
      `registered workspace at ${target} changed from ${expectedRoot} before removal`,
      'IA-CORE-REGISTRY-CHANGED',
    );
  }
  writeRegistry(home, { workspaces: upgradeRows(current, kept) });
  return { primary: matched[0]!, removed: matched, remainingForRoot: [] };
}

/**
 * Removes workspace row(s) by registered id or physical directory identity and writes the registry as format 2.
 * When `target` is a directory, every row physically pointing to that folder is removed so the door no longer trusts
 * it; returns the primary removed row. Refuses `IA-CORE-REGISTRY-UNKNOWN` when no row matches.
 */
export function unregisterWorkspace(
  home: string,
  target: string,
  cwd: string = process.cwd(),
  probe?: IdentityProbe,
): RegisteredWorkspace {
  return unregisterWorkspaceDetailed(home, target, cwd, probe).primary;
}

/** The text without its trailing slashes, in one pass: a pattern anchored only at its end backtracks on a run of them. */
const trimSlashes = (text: string): string => {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end -= 1;
  return text.slice(0, end);
};
const key = (path: string): string => {
  const plain = trimSlashes(resolve(path).replace(/\\/g, '/'));
  return process.platform === 'win32' || process.platform === 'darwin' ? plain.toLowerCase() : plain;
};
/**
 * Whether two paths are one spelling, case folded where the platform usually folds it.
 * @deprecated It can take two folders for one on a case-sensitive volume; use `sameWorkspace`.
 */
export const samePath = (a: string, b: string): boolean => key(a) === key(b);
