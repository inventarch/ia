import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface InventoryLimits {
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxPathBytes: number;
}

/** A deliberately finite tree for read-only plans and checks; names, not file contents, consume the byte budget. */
export const INVENTORY_LIMITS: InventoryLimits = Object.freeze({
  maxDepth: 64,
  maxEntries: 20_000,
  maxPathBytes: 4 * 1024 * 1024,
});

export type InventoryIssue =
  | 'root-link'
  | 'outside-root'
  | 'not-directory'
  | 'depth-limit'
  | 'entry-limit'
  | 'path-byte-limit';

/** An unsafe or excessive inventory is a refusal at the command boundary, never a partial list. */
export class InventoryError extends Error {
  constructor(
    readonly path: string,
    readonly issue: InventoryIssue,
    reason: string,
  ) {
    super(`Cannot inventory ${path}: ${reason}`);
    this.name = 'InventoryError';
  }
}

/** Whether `path` is `base` or physically below it, without treating a sibling such as `..x` as an escape. */
const within = (base: string, path: string): boolean => {
  const here = relative(base, path);
  return here === '' || (here !== '..' && !here.startsWith(`..${sep}`) && !isAbsolute(here));
};

/**
 * Every non-directory entry below a workspace-relative directory, sorted and without following links. The starting
 * directory and every traversed child are lstat-checked, while streaming reads make the entry ceiling effective even
 * for one very large directory.
 */
export function boundedFilesBelow(
  root: string,
  directory: string,
  limits: InventoryLimits = INVENTORY_LIMITS,
): readonly string[] {
  const workspace = resolve(root);
  const base = resolve(workspace, directory);
  if (!within(workspace, base))
    throw new InventoryError(directory, 'outside-root', 'the starting directory leaves the workspace');

  const baseStat = lstatSync(base, { throwIfNoEntry: false });
  if (baseStat === undefined) return [];
  if (baseStat.isSymbolicLink())
    throw new InventoryError(directory, 'root-link', 'the starting directory is a symbolic link or junction');
  if (!baseStat.isDirectory())
    throw new InventoryError(directory, 'not-directory', 'the starting path is not a directory');

  const physicalWorkspace = realpathSync(workspace);
  const physicalBase = realpathSync(base);
  if (!within(physicalWorkspace, physicalBase))
    throw new InventoryError(directory, 'outside-root', 'the starting directory resolves outside the workspace');

  const found: string[] = [];
  const pending: { relative: string; physical: string; depth: number }[] = [
    { relative: directory, physical: physicalBase, depth: 0 },
  ];
  let entries = 0;
  let pathBytes = 0;
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    const current = pending[cursor]!;
    const opened = opendirSync(current.physical);
    try {
      for (let entry = opened.readSync(); entry !== null; entry = opened.readSync()) {
        const path = `${current.relative}/${entry.name}`;
        entries += 1;
        if (entries > limits.maxEntries)
          throw new InventoryError(directory, 'entry-limit', `the tree exceeds ${limits.maxEntries} entries`);
        pathBytes += Buffer.byteLength(path, 'utf8');
        if (pathBytes > limits.maxPathBytes)
          throw new InventoryError(
            directory,
            'path-byte-limit',
            `the tree exceeds ${limits.maxPathBytes} aggregate path bytes`,
          );
        const depth = current.depth + 1;
        if (depth > limits.maxDepth)
          throw new InventoryError(directory, 'depth-limit', `the tree exceeds ${limits.maxDepth} levels`);

        const absolute = resolve(workspace, path);
        const stat = lstatSync(absolute);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          const physical = realpathSync(absolute);
          if (!within(physicalWorkspace, physical))
            throw new InventoryError(path, 'outside-root', 'a traversed directory resolves outside the workspace');
          pending.push({ relative: path, physical, depth });
        } else found.push(path);
      }
    } finally {
      opened.closeSync();
    }
  }
  return found.sort();
}
