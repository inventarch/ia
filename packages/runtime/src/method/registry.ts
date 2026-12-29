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
export interface WorkspaceRegistry {
  readonly format: typeof REGISTRY_FORMAT;
  readonly workspaces: readonly RegisteredWorkspace[];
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
  if (!existsSync(path)) return { format: REGISTRY_FORMAT, workspaces: [] };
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
  if (parsed['format'] === REGISTRY_FORMAT) {
    if (!Array.isArray(parsed['workspaces'])) throw malformed(path, 'format 2 needs a workspaces list');
    workspaces = (parsed['workspaces'] as Record<string, unknown>[]).map((row) => {
      if (typeof row?.['id'] !== 'string') throw malformed(path, 'a workspace has no id');
      return entry(row['id'], row, 'root');
    });
  } else if (parsed['format'] === 'personal-workspace-locations-1') workspaces = keyed(parsed['workspaces'], 'root');
  else if (parsed['format'] === 1) workspaces = keyed(parsed['locations'], 'path');
  else throw malformed(path, `unknown format ${JSON.stringify(parsed['format'])}`);
  const ids = new Set<string>();
  for (const workspace of workspaces) {
    if (ids.has(workspace.id)) throw malformed(path, `${workspace.id} is listed twice`);
    ids.add(workspace.id);
  }
  return { format: REGISTRY_FORMAT, workspaces };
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

/**
 * Adds or replaces one workspace and writes the registry as format 2, keeping every other row. An existing folder is
 * listed by its real path. A root inside the IA home is refused: the home holds configuration and state, never a
 * workspace.
 */
export function registerWorkspace(
  home: string,
  workspace: { readonly id: string; readonly root: string; readonly label?: string },
  now: Date = new Date(),
): RegisteredWorkspace {
  if (!ID.test(workspace.id)) throw new MethodError(`a workspace id must be a slug: ${workspace.id}`, 'IA-CORE-USAGE');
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
  const row: RegisteredWorkspace = {
    id: workspace.id,
    root,
    ...(workspace.label === undefined ? {} : { label: workspace.label }),
    added: prior?.added ?? now.toISOString(),
  };
  writeRegistry(home, {
    workspaces: [...current.workspaces.filter((other) => other.id !== workspace.id), row],
  });
  return row;
}

/**
 * Removes one workspace by registered id or physical directory identity and writes the registry as format 2.
 * Live directories are matched strictly by physical identity (`workspaceIdentity` / `identical`), never by folded
 * spelling alone; a row whose folder is already gone matches a missing target path only when its resolved path matches.
 * Refuses `IA-CORE-REGISTRY-UNKNOWN` when no row matches.
 */
export function unregisterWorkspace(
  home: string,
  target: string,
  cwd: string = process.cwd(),
  probe?: IdentityProbe,
): RegisteredWorkspace {
  const current = readRegistry(home);
  let index = current.workspaces.findIndex((row) => row.id === target);
  if (index === -1) {
    const resolved = isAbsolute(target) ? target : resolve(cwd, target);
    const wanted = workspaceIdentity(resolved, probe);
    if (wanted !== undefined) {
      index = current.workspaces.findIndex((row) => {
        const found = workspaceIdentity(row.root, probe);
        return found !== undefined && identical(found, wanted);
      });
    } else {
      index = current.workspaces.findIndex(
        (row) => workspaceIdentity(row.root, probe) === undefined && samePath(row.root, resolved),
      );
    }
  }
  if (index === -1)
    throw new MethodError(`no registered workspace has the id or root ${target}`, 'IA-CORE-REGISTRY-UNKNOWN');
  const removed = current.workspaces[index]!;
  writeRegistry(home, {
    workspaces: current.workspaces.filter((_, at) => at !== index),
  });
  return removed;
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
