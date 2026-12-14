import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { sameIdentity } from '@inventarch/db';
import { MethodError } from './errors.js';

/**
 * Which workspace a path names, decided by the directory on disk and never by its spelling: case is not folded, and a
 * link is the directory it leads to.
 */

/** How a path is looked up; injectable so a test can stand in for another volume. */
export interface IdentityProbe {
  /** The real path of an existing path; throws otherwise. `realpathSync.native` by default. */
  real(path: string): string;
  stat(path: string): { readonly dev: bigint; readonly ino: bigint; isDirectory(): boolean } | undefined;
}
const DISK: IdentityProbe = {
  real: (path) => realpathSync.native(path),
  stat: (path) => statSync(path, { bigint: true, throwIfNoEntry: false }),
};

/** One lookup of a directory: its real path, and the device and inode found there. */
export interface WorkspaceIdentity {
  readonly real: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** The directory `path` names now, or undefined when it is missing, unreadable or not a directory. */
export function workspaceIdentity(path: string, probe: IdentityProbe = DISK): WorkspaceIdentity | undefined {
  try {
    const real = probe.real(path),
      stat = probe.stat(real);
    return stat?.isDirectory() ? { real, dev: stat.dev, ino: stat.ino } : undefined;
  } catch {
    return undefined;
  }
}

/** Two lookups found one directory; where the volume reports no inode, they found the same exact real path. */
export const identical = (a: WorkspaceIdentity, b: WorkspaceIdentity): boolean =>
  sameIdentity(a.real, b.real, a, b, (path) => path);

/** The real path of an existing directory; refuses `IA-CORE-ROOT-UNAVAILABLE` otherwise. */
export function realWorkspaceRoot(path: string, probe?: IdentityProbe): string {
  const found = workspaceIdentity(path, probe);
  if (found === undefined)
    throw new MethodError(`${path} is not a directory that can be read`, 'IA-CORE-ROOT-UNAVAILABLE');
  return found.real;
}

/** Both are existing directories, and they are one directory. Any failure to look one up is false. */
export function sameWorkspace(a: string, b: string, probe?: IdentityProbe): boolean {
  const left = workspaceIdentity(a, probe),
    right = workspaceIdentity(b, probe);
  return left !== undefined && right !== undefined && identical(left, right);
}

/** The key of a workspace's canonical root (`realWorkspaceRoot`): the first 16 hex of its SHA-256. */
export const workspaceKey = (canonical: string): string =>
  createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
