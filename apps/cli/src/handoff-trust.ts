/**
 * Persistent, opt-in, pin-scoped workspace handoff trust stored in `<IA home>/config.json` (Stage B / M4, Decision 3).
 *
 * Kept intentionally lightweight (Node built-ins + `@inventarch/db/internal/paths` + `./discovery.js` + `./local-cli.js`
 * + `./handoff.js`) so `bin.ts` can decide handoff before any command module (`main.js`, `consumer.js`, `commands.js`)
 * loads. Trust entries bind canonical workspace root + installed `@inventarch/cli` version + canonical installed package
 * root, and remain strictly subordinate to `IA_NO_HANDOFF=1`, git-tracked copy refusal, and inconclusive Git refusal
 * inside a work tree.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathKey, sameFile } from '@inventarch/db/internal/paths';
import { iaHomeOf } from './discovery.js';
import { ALLOW_HANDOFF, committed, NO_HANDOFF } from './handoff.js';
import type { LocalCli } from './local-cli.js';
import { resolveWorkspaceCli } from './local-cli.js';

/** Key in `<IA home>/config.json` storing pin-scoped workspace handoff trust entries. */
export const TRUSTED_WORKSPACES_KEY = 'trustedWorkspaces';

const CONFIG_FILE = 'config.json';

export interface TrustedWorkspace {
  readonly root: string; // canonical realpathSync of workspace root
  readonly version: string; // installed @inventarch/cli version authorized
  readonly packageRoot: string; // canonical realpathSync of node_modules/@inventarch/cli
  readonly addedAt: string; // ISO-8601 UTC timestamp
}

export type WorkspaceTrustState =
  | 'same-as-running'
  | 'trusted-in-home'
  | 'env-allowed'
  | 'trust-expired'
  | 'blocked-committed'
  | 'disabled-by-env'
  | 'untrusted'
  | 'not-installed'
  | 'unpinned';

export interface WorkspaceTrustEvaluation {
  readonly state: WorkspaceTrustState;
  readonly runnable: boolean;
  readonly declaredRange: string | null;
  readonly installedVersion: string | null;
  readonly installedPackageRoot: string | null;
  readonly trustedEntry: TrustedWorkspace | null;
  readonly detail: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const canonicalPath = (path: string): string => {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
};

/**
 * Matches two workspace paths across symlinks, junctions, and platform case/separator aliases. While both paths exist
 * on disk, `sameFile` (device + inode, or exact realpath when inode is unidentified) is authoritative so distinct
 * case-sensitive directories never collapse; when either path is gone on disk, falls back to platform-folded resolved
 * paths so revocation still removes stale entries.
 */
function sameCanonicalPath(a: string, b: string): boolean {
  if (sameFile(a, b)) return true;
  if (existsSync(a) && existsSync(b)) return false;
  return pathKey(canonicalPath(a)) === pathKey(canonicalPath(b));
}

function parseTrustedWorkspace(value: unknown): TrustedWorkspace | null {
  if (!isRecord(value)) return null;
  const { root, version, packageRoot, addedAt } = value;
  if (
    typeof root !== 'string' ||
    root === '' ||
    !isAbsolute(root) ||
    typeof version !== 'string' ||
    version === '' ||
    typeof packageRoot !== 'string' ||
    packageRoot === '' ||
    !isAbsolute(packageRoot) ||
    typeof addedAt !== 'string' ||
    addedAt === '' ||
    Number.isNaN(Date.parse(addedAt))
  ) {
    return null;
  }
  return { root, version, packageRoot, addedAt };
}

function configError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

function assertSafeHome(home: string): string {
  if (home === '' || !isAbsolute(home)) {
    throw configError('IA-DIST-INPUT-INVALID', `IA home must be an absolute path: ${home}`);
  }
  if (existsSync(join(home, 'src'))) {
    throw configError(
      'IA-DIST-PATH-UNSAFE',
      `The IA home ${home} contains src/; move that directory away, because the home must never look like a workspace`,
    );
  }
  return join(home, CONFIG_FILE);
}

function readExistingConfig(path: string): Record<string, unknown> | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isSymbolicLink()) {
    throw configError('IA-DIST-PATH-UNSAFE', `Refusing symlinked IA config file: ${path}`);
  }
  if (!stat.isFile()) {
    throw configError('IA-DIST-PATH-UNSAFE', `Expected regular IA config file: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw configError(
      'IA-DIST-INPUT-INVALID',
      `IA config ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw configError('IA-DIST-INPUT-INVALID', `IA config ${path} must be a JSON object`);
  }
  return parsed;
}

function atomicWriteConfig(home: string, path: string, doc: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true });
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      throw configError('IA-DIST-PATH-UNSAFE', `Refusing symlinked IA config file: ${path}`);
    }
    if (!existing.isFile()) {
      throw configError('IA-DIST-PATH-UNSAFE', `Expected regular IA config file: ${path}`);
    }
  }
  const stage = `${path}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  try {
    const fd = openSync(stage, 'wx', 0o600);
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(stage, path);
    if (process.platform !== 'win32') {
      try {
        const dirFd = openSync(home, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best-effort on filesystems that do not support it.
      }
    }
  } finally {
    if (existsSync(stage)) rmSync(stage, { force: true });
  }
}

/**
 * Reads persisted workspace handoff trust entries from `<home>/config.json` using plain `node:fs` calls (fast enough
 * for `bin.ts` pre-parse handoff). Never throws; returns `[]` for absent, unreadable, symlinked, workspace-like, or
 * malformed configs and skips malformed entries safely.
 */
export function readTrustedWorkspaces(home: string | null | undefined): readonly TrustedWorkspace[] {
  if (home === null || home === undefined || home === '') return [];
  try {
    if (existsSync(join(home, 'src'))) return [];
    const path = join(home, CONFIG_FILE);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return [];
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) return [];
    const raw = parsed[TRUSTED_WORKSPACES_KEY];
    if (!Array.isArray(raw)) return [];
    const entries: TrustedWorkspace[] = [];
    for (const item of raw) {
      const entry = parseTrustedWorkspace(item);
      if (entry !== null) entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}

/** Finds the persisted trust entry for `root`, resolving symlinks and platform case/separator aliases. */
export function findTrustedWorkspace(home: string | null | undefined, root: string): TrustedWorkspace | null {
  if (root === '') return null;
  for (const entry of readTrustedWorkspaces(home)) {
    if (sameCanonicalPath(entry.root, root)) return entry;
  }
  return null;
}

/**
 * True only when `entry` authorizes the exact installed workspace copy `local` at `root`: canonical workspace root,
 * exact installed version, and canonical installed package root must all match.
 */
export function matchesTrustedCopy(entry: TrustedWorkspace, root: string, local: LocalCli): boolean {
  return (
    sameFile(entry.root, root) && entry.version === local.version && sameFile(entry.packageRoot, local.packageRoot)
  );
}

/**
 * Persists a pin-scoped canonical trust entry for `(root, local)` in `<home>/config.json`, replacing any prior entry
 * for the same workspace while preserving all other keys (`updateCheck`, `accountOffer`, `worktreeRoot`, unknown keys).
 * Refuses workspace-like `home` containing `src/` or a symlinked `config.json`, creates `home` if missing, and writes
 * atomically via temp file + fsync + rename.
 */
export function grantWorkspaceTrust(
  home: string,
  root: string,
  local: LocalCli,
  now: Date = new Date(),
): { readonly entry: TrustedWorkspace; readonly previous: TrustedWorkspace | null; readonly path: string } {
  const path = assertSafeHome(home);
  const doc = readExistingConfig(path) ?? {};
  const entry: TrustedWorkspace = {
    root: canonicalPath(root),
    version: local.version,
    packageRoot: canonicalPath(local.packageRoot),
    addedAt: now.toISOString(),
  };

  let previous: TrustedWorkspace | null = null;
  const kept: unknown[] = [];
  const raw = doc[TRUSTED_WORKSPACES_KEY];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = parseTrustedWorkspace(item);
      if (parsed === null) continue;
      if (sameCanonicalPath(parsed.root, root)) {
        if (previous === null) previous = parsed;
      } else {
        kept.push(item);
      }
    }
  }

  const nextDoc: Record<string, unknown> = {
    ...doc,
    [TRUSTED_WORKSPACES_KEY]: [...kept, entry],
  };
  atomicWriteConfig(home, path, nextDoc);
  return { entry, previous, path };
}

/**
 * Removes any canonical-matching trust entry for `root` from `<home>/config.json`, preserving all other keys. Returns
 * `{ removed: null, path }` cleanly without creating or rewriting a file when absent or not listed.
 */
export function revokeWorkspaceTrust(
  home: string,
  root: string,
): { readonly removed: TrustedWorkspace | null; readonly path: string } {
  const path = assertSafeHome(home);
  const doc = readExistingConfig(path);
  if (doc === null) return { removed: null, path };
  const raw = doc[TRUSTED_WORKSPACES_KEY];
  if (!Array.isArray(raw)) return { removed: null, path };

  let removed: TrustedWorkspace | null = null;
  const kept: unknown[] = [];
  for (const item of raw) {
    const parsed = parseTrustedWorkspace(item);
    if (parsed !== null && sameCanonicalPath(parsed.root, root)) {
      if (removed === null) removed = parsed;
    } else {
      kept.push(item);
    }
  }

  if (removed === null) return { removed: null, path };
  const nextDoc: Record<string, unknown> = {
    ...doc,
    [TRUSTED_WORKSPACES_KEY]: kept,
  };
  atomicWriteConfig(home, path, nextDoc);
  return { removed, path };
}

/**
 * Evaluates workspace CLI handoff trust, distinguishing declared dependency range from resolved installed version and
 * enforcing strict Decision 3 safety precedence (`same-as-running` > `disabled-by-env` > `blocked-committed` >
 * `env-allowed` > `trusted-in-home` > `trust-expired` > `untrusted`).
 */
export function evaluateWorkspaceTrust(input: {
  readonly root: string;
  readonly running: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly iaHome?: string | null | undefined;
  readonly committed?: (packageRoot: string) => boolean;
}): WorkspaceTrustEvaluation {
  const canonicalRoot = canonicalPath(input.root);
  const resolved = resolveWorkspaceCli(canonicalRoot);
  const declaredRange = resolved.dependency?.range ?? null;
  const local = resolved.local;
  const installedVersion = local?.version ?? null;
  const installedPackageRoot = local?.packageRoot ?? null;
  const home = input.iaHome === undefined ? iaHomeOf(input.env) : input.iaHome;
  const trustedEntry = findTrustedWorkspace(home, canonicalRoot);

  if (resolved.dependency === null) {
    return {
      state: 'unpinned',
      runnable: false,
      declaredRange: null,
      installedVersion: null,
      installedPackageRoot: null,
      trustedEntry,
      detail: 'No @inventarch/cli dependency is declared for this workspace.',
    };
  }

  if (local === null) {
    return {
      state: 'not-installed',
      runnable: false,
      declaredRange,
      installedVersion: null,
      installedPackageRoot: null,
      trustedEntry,
      detail: `@inventarch/cli ${declaredRange} is declared but not installed in this workspace.`,
    };
  }

  if (sameFile(local.packageRoot, input.running)) {
    return {
      state: 'same-as-running',
      runnable: true,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail: `Running this workspace's installed @inventarch/cli ${local.version} directly.`,
    };
  }

  if (input.env[NO_HANDOFF] === '1') {
    return {
      state: 'disabled-by-env',
      runnable: false,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail: `${NO_HANDOFF}=1 disables handoff to this workspace's @inventarch/cli ${local.version}.`,
    };
  }

  if ((input.committed ?? committed)(local.packageRoot)) {
    return {
      state: 'blocked-committed',
      runnable: false,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail: `@inventarch/cli ${local.version} is tracked by Git or could not be verified safely inside this work tree, so handoff is refused.`,
    };
  }

  if (input.env[ALLOW_HANDOFF] === '1') {
    return {
      state: 'env-allowed',
      runnable: true,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail: `${ALLOW_HANDOFF}=1 authorizes handoff to @inventarch/cli ${local.version}.`,
    };
  }

  if (trustedEntry !== null && matchesTrustedCopy(trustedEntry, canonicalRoot, local)) {
    return {
      state: 'trusted-in-home',
      runnable: true,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail: `@inventarch/cli ${local.version} is trusted for handoff in the IA home config.`,
    };
  }

  if (trustedEntry !== null) {
    const detail =
      trustedEntry.version !== local.version
        ? `Handoff trust for @inventarch/cli ${trustedEntry.version} expired after the workspace installed ${local.version} (declared ${declaredRange}).`
        : `Handoff trust for @inventarch/cli ${trustedEntry.version} expired because the installed package path changed.`;
    return {
      state: 'trust-expired',
      runnable: false,
      declaredRange,
      installedVersion,
      installedPackageRoot,
      trustedEntry,
      detail,
    };
  }

  return {
    state: 'untrusted',
    runnable: false,
    declaredRange,
    installedVersion,
    installedPackageRoot,
    trustedEntry: null,
    detail: `@inventarch/cli ${local.version} is installed (declared ${declaredRange}) but handoff trust is not authorized.`,
  };
}
