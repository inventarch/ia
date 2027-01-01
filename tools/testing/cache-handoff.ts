import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isEntry } from '../entry/is-entry.mjs';
import { parseOptions } from '../shared/args.mjs';

/**
 * Exports and merges Nx local cache entries (`.nx/cache` plus the SQLite index under `.nx/workspace-data`) across
 * jobs in the same workflow run. Non-main `build` jobs export their cache to a short-lived workflow artifact (with
 * `include-hidden-files: true` so builds under `.ia/src/systems/<name>/dist` arrive intact), and downstream lanes
 * validate and merge it into the lane cache restored from `main` without overwriting `main`'s entries or growing
 * the repository's Actions cache pool.
 */

const SAFE_ENTRY = /^[A-Za-z0-9_-]+$/;
const SAFE_DB = /^[A-Za-z0-9._-]+\.db$/;

export interface ExportCacheResult {
  readonly entries: number;
  readonly terminalOutputs: number;
  readonly databases: number;
}

export interface MergeCacheResult {
  readonly copiedEntries: number;
  readonly copiedTerminalOutputs: number;
  readonly mergedRows: number;
  readonly copiedDatabases: number;
  readonly skippedInvalidDatabases: number;
}

interface TaskDetailRow {
  readonly hash: string;
  readonly project: string;
  readonly target: string;
  readonly configuration: string | null;
}

interface CacheOutputRow {
  readonly hash: string;
  readonly code: number;
  readonly size: number;
  readonly is_cache_entry: number;
  readonly created_at: string;
  readonly accessed_at: string;
}

function cacheDirectory(root: string): string {
  return resolve(root, process.env['NX_CACHE_DIRECTORY'] ?? '.nx/cache');
}

function workspaceDataDirectory(root: string): string {
  return resolve(root, process.env['NX_WORKSPACE_DATA_DIRECTORY'] ?? '.nx/workspace-data');
}

function listSafe(directory: string, pattern: RegExp): readonly string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => pattern.test(name))
    .sort();
}

/** Verifies that `dbPath` is a non-empty, intact SQLite database containing Nx's required cache tables and columns. */
export function validateCacheDatabase(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const stat = lstatSync(dbPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const check = db.prepare('PRAGMA quick_check').all() as { quick_check?: string }[];
    if (check.length !== 1 || check[0]?.quick_check !== 'ok') return false;
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
        (row) => row.name,
      ),
    );
    if (!tables.has('task_details') || !tables.has('cache_outputs')) return false;
    db.prepare('SELECT hash, project, target, configuration FROM task_details LIMIT 1').all();
    db.prepare('SELECT hash, code, size, is_cache_entry, created_at, accessed_at FROM cache_outputs LIMIT 1').all();
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

function vacuumCopy(source: string, destination: string): void {
  const temp = `${destination}.tmp`;
  rmSync(temp, { force: true });
  rmSync(destination, { force: true });
  const db = new DatabaseSync(source);
  try {
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  } finally {
    db.close();
  }
  if (!validateCacheDatabase(temp)) {
    rmSync(temp, { force: true });
    throw new Error(`Exported Nx cache database failed validation: ${source}`);
  }
  renameSync(temp, destination);
}

/** Exports local Nx cache entries and validated, compacted workspace-data SQLite indexes into `outDir`. */
export function exportBuildCache(root: string, outDir: string): ExportCacheResult {
  const srcCache = cacheDirectory(root);
  if (!existsSync(srcCache)) return { entries: 0, terminalOutputs: 0, databases: 0 };

  const dstCache = resolve(outDir, 'cache');
  const dstTerminal = resolve(dstCache, 'terminalOutputs');
  const dstWorkspaceData = resolve(outDir, 'workspace-data');
  mkdirSync(dstCache, { recursive: true });

  let entries = 0;
  for (const name of listSafe(srcCache, SAFE_ENTRY)) {
    if (name === 'terminalOutputs') continue;
    const src = resolve(srcCache, name);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    cpSync(src, resolve(dstCache, name), { recursive: true });
    entries += 1;
  }

  let terminalOutputs = 0;
  const srcTerminal = resolve(srcCache, 'terminalOutputs');
  if (existsSync(srcTerminal)) {
    mkdirSync(dstTerminal, { recursive: true });
    for (const name of listSafe(srcTerminal, SAFE_ENTRY)) {
      const src = resolve(srcTerminal, name);
      const stat = lstatSync(src);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      copyFileSync(src, resolve(dstTerminal, name));
      terminalOutputs += 1;
    }
  }

  let databases = 0;
  const srcWorkspaceData = workspaceDataDirectory(root);
  const dbNames = listSafe(srcWorkspaceData, SAFE_DB);
  if (dbNames.length > 0) {
    mkdirSync(dstWorkspaceData, { recursive: true });
    for (const name of dbNames) {
      const src = resolve(srcWorkspaceData, name);
      const stat = lstatSync(src);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      vacuumCopy(src, resolve(dstWorkspaceData, name));
      databases += 1;
    }
  }

  return { entries, terminalOutputs, databases };
}

function mergeDatabase(srcDbPath: string, dstDbPath: string, cacheDir: string): number {
  const srcDb = new DatabaseSync(srcDbPath, { readOnly: true });
  const dstDb = new DatabaseSync(dstDbPath);
  try {
    const details = (
      srcDb
        .prepare('SELECT hash, project, target, configuration FROM task_details')
        .all() as unknown as readonly TaskDetailRow[]
    ).filter((row) => SAFE_ENTRY.test(row.hash) && existsSync(resolve(cacheDir, row.hash)));
    const outputs = (
      srcDb
        .prepare('SELECT hash, code, size, is_cache_entry, created_at, accessed_at FROM cache_outputs')
        .all() as unknown as readonly CacheOutputRow[]
    ).filter((row) => SAFE_ENTRY.test(row.hash) && existsSync(resolve(cacheDir, row.hash)));

    const insertDetail = dstDb.prepare(
      'INSERT OR IGNORE INTO task_details (hash, project, target, configuration) VALUES (?, ?, ?, ?)',
    );
    const insertOutput = dstDb.prepare(
      'INSERT OR IGNORE INTO cache_outputs (hash, code, size, is_cache_entry, created_at, accessed_at) VALUES (?, ?, ?, ?, ?, ?)',
    );

    let merged = 0;
    dstDb.exec('BEGIN');
    try {
      for (const row of details) insertDetail.run(row.hash, row.project, row.target, row.configuration);
      for (const row of outputs) {
        const result = insertOutput.run(
          row.hash,
          row.code,
          row.size,
          row.is_cache_entry,
          row.created_at,
          row.accessed_at,
        );
        merged += Number(result.changes);
      }
      dstDb.exec('COMMIT');
    } catch (error) {
      dstDb.exec('ROLLBACK');
      throw error;
    }
    return merged;
  } finally {
    srcDb.close();
    dstDb.close();
  }
}

/** Merges an exported build cache into the workspace's existing `.nx` cache without clobbering restored lane entries. */
export function mergeBuildCache(root: string, fromDir: string): MergeCacheResult {
  const srcCache = resolve(fromDir, 'cache');
  if (!existsSync(srcCache))
    return {
      copiedEntries: 0,
      copiedTerminalOutputs: 0,
      mergedRows: 0,
      copiedDatabases: 0,
      skippedInvalidDatabases: 0,
    };

  const srcWorkspaceData = resolve(fromDir, 'workspace-data');
  const srcDbNames = listSafe(srcWorkspaceData, SAFE_DB);
  const validSrcDbs = srcDbNames.filter((name) => validateCacheDatabase(resolve(srcWorkspaceData, name)));
  const skippedInvalidDatabases = srcDbNames.length - validSrcDbs.length;
  // Never copy unindexed cache entries when the exported SQLite index itself is missing or damaged.
  if (srcDbNames.length === 0 || validSrcDbs.length === 0) {
    return {
      copiedEntries: 0,
      copiedTerminalOutputs: 0,
      mergedRows: 0,
      copiedDatabases: 0,
      skippedInvalidDatabases,
    };
  }

  const dstCache = cacheDirectory(root);
  const dstTerminal = resolve(dstCache, 'terminalOutputs');
  const dstWorkspaceData = workspaceDataDirectory(root);
  mkdirSync(dstCache, { recursive: true });

  let copiedEntries = 0;
  for (const name of listSafe(srcCache, SAFE_ENTRY)) {
    if (name === 'terminalOutputs') continue;
    const src = resolve(srcCache, name);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const dst = resolve(dstCache, name);
    if (existsSync(dst)) continue;
    cpSync(src, dst, { recursive: true });
    copiedEntries += 1;
  }

  let copiedTerminalOutputs = 0;
  const srcTerminal = resolve(srcCache, 'terminalOutputs');
  if (existsSync(srcTerminal)) {
    mkdirSync(dstTerminal, { recursive: true });
    for (const name of listSafe(srcTerminal, SAFE_ENTRY)) {
      const src = resolve(srcTerminal, name);
      const stat = lstatSync(src);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const dst = resolve(dstTerminal, name);
      if (existsSync(dst)) continue;
      copyFileSync(src, dst);
      copiedTerminalOutputs += 1;
    }
  }

  let mergedRows = 0;
  let copiedDatabases = 0;
  let extraSkipped = 0;
  mkdirSync(dstWorkspaceData, { recursive: true });
  const existingDstDbs = listSafe(dstWorkspaceData, SAFE_DB);
  const validDstDbs: string[] = [];
  for (const targetName of existingDstDbs) {
    const dstDbPath = resolve(dstWorkspaceData, targetName);
    if (!validateCacheDatabase(dstDbPath)) {
      extraSkipped += 1;
      continue;
    }
    validDstDbs.push(targetName);
  }

  const copiedDbNames: string[] = [];
  for (const name of validSrcDbs) {
    if (!existingDstDbs.includes(name)) {
      copyFileSync(resolve(srcWorkspaceData, name), resolve(dstWorkspaceData, name));
      copiedDatabases += 1;
      copiedDbNames.push(name);
    }
  }

  const allValidDstDbs = [...validDstDbs, ...copiedDbNames];
  for (const srcName of validSrcDbs) {
    const src = resolve(srcWorkspaceData, srcName);
    for (const dstName of allValidDstDbs) {
      if (srcName === dstName && copiedDbNames.includes(dstName)) continue;
      mergedRows += mergeDatabase(src, resolve(dstWorkspaceData, dstName), dstCache);
    }
  }
  for (const laneName of validDstDbs) {
    const lanePath = resolve(dstWorkspaceData, laneName);
    for (const dstName of allValidDstDbs) {
      if (laneName === dstName) continue;
      mergedRows += mergeDatabase(lanePath, resolve(dstWorkspaceData, dstName), dstCache);
    }
  }

  return {
    copiedEntries,
    copiedTerminalOutputs,
    mergedRows,
    copiedDatabases,
    skippedInvalidDatabases: skippedInvalidDatabases + extraSkipped,
  };
}

function main(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  if (command !== 'export' && command !== 'merge') {
    console.error('Usage: pnpm tests:cache-handoff <export --out <dir> | merge --from <dir>> [--root <dir>]');
    return 2;
  }
  let options: ReturnType<typeof parseOptions>;
  try {
    options = parseOptions(rest, {
      values: command === 'export' ? ['out', 'root'] : ['from', 'root'],
      required: [command === 'export' ? 'out' : 'from'],
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const root = resolve(options.value('root') ?? process.cwd());
  if (command === 'export') {
    const out = options.value('out')!;
    const result = exportBuildCache(root, resolve(out));
    console.log(
      `Exported build cache: ${result.entries} entries, ${result.terminalOutputs} terminal outputs, ${result.databases} databases.`,
    );
    return 0;
  }
  const from = options.value('from')!;
  const result = mergeBuildCache(root, resolve(from));
  console.log(
    `Merged build cache: ${result.copiedEntries} entries copied, ${result.copiedTerminalOutputs} terminal outputs copied, ${result.mergedRows} index rows merged, ${result.copiedDatabases} databases copied, ${result.skippedInvalidDatabases} invalid databases skipped.`,
  );
  return 0;
}

if (isEntry(process.argv[1], import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
