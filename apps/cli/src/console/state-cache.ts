/**
 * Display-only stale-while-revalidate summary cache for the interactive console (`<IA home>/console-cache.json`).
 *
 * Security & correctness boundary:
 * - Persists ONLY lightweight visual summaries (root, updatedAt, repoVersion, area titles/statuses/summaries,
 *   summaryClass, check status counts). It NEVER stores `fix`, `offers`, `remedy`, `refreshNow`, or runnable commands.
 * - `readConsoleCache` never throws on missing, corrupt, or wrong-format files and strips any unknown fields.
 * - `writeConsoleCache` writes atomically (temp file + rename) and ignores filesystem errors (e.g. read-only IA home)
 *   so cache failure can never disrupt the console.
 * - `cachedStateShell` and `cachedRepoRow` produce clearly flagged display-only snapshots (`cached: true`,
 *   `loading: true` / `state: 'loading'`, `badge: 'refreshing…'`, zero offers, zero runnable fixes) so cached data can
 *   NEVER enable or authorize any action.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { sameFile } from '@inventarch/db/internal/paths';
import type { TrackedWorkspace } from '../tracked.js';
import type { Area, AreaStatus, ConsoleState } from './state.js';
import type { RepoRow } from './workspaces-state.js';

export const CONSOLE_CACHE_FILE = 'console-cache.json';
export const CONSOLE_CACHE_FORMAT = 'ia-console-cache-1';
/** Display badge shown while live off-thread diagnostics are still refreshing. */
export const CACHED_BADGE = 'refreshing…';
const MAX_CACHE_ENTRIES = 256;

const AREA_STATUSES: ReadonlySet<string> = new Set<AreaStatus>(['fail', 'warn', 'unknown', 'setup', 'ok', 'absent']);
export type CachedSummaryClass = 'healthy' | 'warning' | 'failing' | 'unchecked' | 'failed';
const SUMMARY_CLASSES: ReadonlySet<string> = new Set<CachedSummaryClass>([
  'healthy',
  'warning',
  'failing',
  'unchecked',
  'failed',
]);

export interface CachedAreaSummary {
  readonly id: string;
  readonly title: string;
  readonly status: AreaStatus;
  readonly summary: string;
}

export interface CachedCheckCounts {
  readonly ok: number;
  readonly warn: number;
  readonly fail: number;
  readonly unknown: number;
  readonly info: number;
}

export interface CachedWorkspaceEntry {
  /** Canonical real path of the workspace root. */
  readonly root: string;
  /** ISO-8601 UTC timestamp when this display summary was recorded. */
  readonly updatedAt: string;
  /** Workspace-pinned CLI version as last displayed, or null. */
  readonly repoVersion: string | null;
  /** Display-only area summaries (no checks, fixes, or remedies). */
  readonly areas: readonly CachedAreaSummary[];
  /** Display-only summary class. */
  readonly summaryClass: CachedSummaryClass;
  /** Display-only counts of reported checks by status. */
  readonly counts: CachedCheckCounts;
}

export interface ConsoleCache {
  readonly format: typeof CONSOLE_CACHE_FORMAT;
  readonly workspaces: Readonly<Record<string, CachedWorkspaceEntry>>;
}

/**
 * Display-only shell of `ConsoleState` shown immediately on launch while live diagnostics run off-thread.
 * Carries zero offers, zero checks, zero runnable `repo` entry, and `refreshNow: null` so cached data can never
 * enable or run any action.
 */
export interface CachedConsoleState extends ConsoleState {
  readonly cached: true;
  readonly loading: true;
  readonly badge: typeof CACHED_BADGE;
  readonly cachedAt: string | null;
  readonly cachedRepoVersion: string | null;
  readonly cachedSummaryClass: CachedSummaryClass | null;
  readonly cachedCounts: CachedCheckCounts | null;
  readonly offers: readonly [];
}

/**
 * Display-only `RepoRow` for the all-workspaces table while live diagnostics refresh.
 * Always `state: 'loading'`, `console: null`, `offers: []`, and `cached: true` so it can never be batched or run.
 */
export interface CachedRepoRow extends RepoRow {
  readonly state: 'loading';
  readonly console: null;
  readonly offers: readonly [];
  readonly failure: null;
  readonly cached: true;
  readonly cachedSummary: CachedWorkspaceEntry | null;
  readonly badge: typeof CACHED_BADGE;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** Canonical real path for a workspace root, falling back to lexical resolution when the path is absent. */
export function canonicalRoot(root: string): string {
  const absolute = resolve(root);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export function emptyConsoleCache(): ConsoleCache {
  return { format: CONSOLE_CACHE_FORMAT, workspaces: {} };
}

/** Strictly parses and whitelists one display-only entry, dropping all unknown/action fields. */
function sanitizeEntry(raw: unknown): CachedWorkspaceEntry | null {
  if (!isRecord(raw)) return null;
  const { root, updatedAt, repoVersion, areas, summaryClass, counts } = raw;
  if (typeof root !== 'string' || root.trim() === '') return null;
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return null;
  if (repoVersion !== null && typeof repoVersion !== 'string') return null;
  if (!Array.isArray(areas)) return null;
  if (typeof summaryClass !== 'string' || !SUMMARY_CLASSES.has(summaryClass)) return null;
  if (!isRecord(counts)) return null;
  const { ok, warn, fail, unknown, info } = counts;
  if (!isCount(ok) || !isCount(warn) || !isCount(fail) || !isCount(unknown) || !isCount(info)) return null;
  const cleanAreas: CachedAreaSummary[] = [];
  for (const item of areas) {
    if (!isRecord(item)) return null;
    const { id, title, status, summary } = item;
    if (
      typeof id !== 'string' ||
      typeof title !== 'string' ||
      typeof status !== 'string' ||
      !AREA_STATUSES.has(status) ||
      typeof summary !== 'string'
    ) {
      return null;
    }
    cleanAreas.push({ id, title, status: status as AreaStatus, summary });
  }
  const canonical = canonicalRoot(root);
  return {
    root: canonical,
    updatedAt,
    repoVersion,
    areas: cleanAreas,
    summaryClass: summaryClass as CachedSummaryClass,
    counts: { ok, warn, fail, unknown, info },
  };
}

function capWorkspaces(entries: readonly CachedWorkspaceEntry[]): Record<string, CachedWorkspaceEntry> {
  const deduped = new Map<string, CachedWorkspaceEntry>();
  for (const entry of entries) {
    const existing = deduped.get(entry.root);
    if (existing === undefined || Date.parse(entry.updatedAt) >= Date.parse(existing.updatedAt)) {
      deduped.set(entry.root, entry);
    }
  }
  const sorted = [...deduped.values()]
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, MAX_CACHE_ENTRIES);
  const workspaces: Record<string, CachedWorkspaceEntry> = {};
  for (const entry of sorted) workspaces[entry.root] = entry;
  return workspaces;
}

/**
 * Reads `<IA home>/console-cache.json`. Never throws: missing, unreadable, corrupt, or wrong-format files yield an
 * empty cache, and any unknown properties (such as injected `fix` or `offers`) are stripped.
 */
export function readConsoleCache(home: string | null): ConsoleCache {
  if (home === null || home.trim() === '') return emptyConsoleCache();
  let text: string;
  try {
    text = readFileSync(join(home, CONSOLE_CACHE_FILE), 'utf8');
  } catch {
    return emptyConsoleCache();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyConsoleCache();
  }
  if (!isRecord(parsed) || parsed['format'] !== CONSOLE_CACHE_FORMAT) return emptyConsoleCache();
  const rawWorkspaces = parsed['workspaces'];
  const entries: CachedWorkspaceEntry[] = [];
  if (isRecord(rawWorkspaces)) {
    for (const value of Object.values(rawWorkspaces)) {
      const clean = sanitizeEntry(value);
      if (clean !== null) entries.push(clean);
    }
  } else if (Array.isArray(rawWorkspaces)) {
    for (const value of rawWorkspaces) {
      const clean = sanitizeEntry(value);
      if (clean !== null) entries.push(clean);
    }
  } else {
    return emptyConsoleCache();
  }
  return { format: CONSOLE_CACHE_FORMAT, workspaces: capWorkspaces(entries) };
}

export type ConsoleCacheWriteInput =
  | ConsoleCache
  | readonly CachedWorkspaceEntry[]
  | Readonly<Record<string, CachedWorkspaceEntry>>;

/**
 * Persists lightweight display-only summaries to `<IA home>/console-cache.json` atomically (temp file + rename).
 * Never throws: returns `false` if `home` is null, looks like a workspace (`src/`), or is read-only/unwritable.
 */
export function writeConsoleCache(home: string | null, entries: ConsoleCacheWriteInput): boolean {
  if (home === null || home.trim() === '') return false;
  try {
    // Respect host-plugin-distribution §3: never write into a home containing `src/`.
    if (existsSync(join(home, 'src'))) return false;
    const rawInput: unknown = entries;
    const rawList: unknown[] = Array.isArray(rawInput)
      ? rawInput
      : isRecord(rawInput) && rawInput['format'] === CONSOLE_CACHE_FORMAT && isRecord(rawInput['workspaces'])
        ? Object.values(rawInput['workspaces'])
        : isRecord(rawInput)
          ? Object.values(rawInput)
          : [];
    const clean: CachedWorkspaceEntry[] = [];
    for (const item of rawList) {
      const entry = sanitizeEntry(item);
      if (entry !== null) clean.push(entry);
    }
    const payload: ConsoleCache = {
      format: CONSOLE_CACHE_FORMAT,
      workspaces: capWorkspaces(clean),
    };
    mkdirSync(home, { recursive: true });
    const target = join(home, CONSOLE_CACHE_FILE);
    const stage = `${target}.${randomUUID()}.tmp`;
    try {
      const fd = openSync(stage, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      } finally {
        closeSync(fd);
      }
      renameSync(stage, target);
    } finally {
      if (existsSync(stage)) {
        try {
          rmSync(stage, { force: true });
        } catch {
          // Best-effort cleanup only.
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Finds a cached display summary for `root`, matching canonical real paths and filesystem aliases (`sameFile`). */
export function lookupCachedWorkspace(cache: ConsoleCache, root: string): CachedWorkspaceEntry | null {
  const canonical = canonicalRoot(root);
  const direct = cache.workspaces[canonical];
  if (direct !== undefined) return direct;
  for (const entry of Object.values(cache.workspaces)) {
    if (sameFile(entry.root, canonical)) return entry;
  }
  return null;
}

/** Extracts a strictly display-only cache entry from a freshly loaded `ConsoleState`, or `null` outside a workspace. */
export function summarizeForCache(state: ConsoleState, now: Date = new Date()): CachedWorkspaceEntry | null {
  if (state.root === null) return null;
  const reported = state.checks.filter((check) => check.reported);
  const counts: CachedCheckCounts = {
    ok: reported.filter((check) => check.status === 'ok').length,
    warn: reported.filter((check) => check.status === 'warn').length,
    fail: reported.filter((check) => check.status === 'fail').length,
    unknown: reported.filter((check) => check.status === 'unknown').length,
    info: reported.filter((check) => check.status === 'info').length,
  };
  let summaryClass: CachedSummaryClass;
  if (state.repoFailure !== null) summaryClass = 'failed';
  else {
    const repoStatuses = reported.filter((check) => check.from !== 'running').map((check) => check.status);
    if (repoStatuses.includes('fail')) summaryClass = 'failing';
    else if (repoStatuses.includes('warn')) summaryClass = 'warning';
    else if (repoStatuses.includes('unknown')) summaryClass = 'unchecked';
    else summaryClass = 'healthy';
  }
  return {
    root: canonicalRoot(state.root),
    updatedAt: now.toISOString(),
    repoVersion: state.repo?.version ?? null,
    areas: state.areas.map((area) => ({
      id: area.id,
      title: area.title,
      status: area.status,
      summary: area.summary,
    })),
    summaryClass,
    counts,
  };
}

/** Merges fresh display summaries into `<IA home>/console-cache.json` and returns the updated cache. Never throws. */
export function updateConsoleCache(
  home: string | null,
  states: readonly ConsoleState[],
  now: Date = new Date(),
): ConsoleCache {
  const current = readConsoleCache(home);
  const entries: CachedWorkspaceEntry[] = Object.values(current.workspaces);
  for (const state of states) {
    const summary = summarizeForCache(state, now);
    if (summary !== null) entries.push(summary);
  }
  const next: ConsoleCache = { format: CONSOLE_CACHE_FORMAT, workspaces: capWorkspaces(entries) };
  writeConsoleCache(home, next);
  return next;
}

/**
 * Builds a clearly flagged display-only `ConsoleState` shell for immediate launch rendering before live diagnostics
 * finish. Carries zero checks, zero offers, `repo: null`, `tracked: true`, and `refreshNow: null` so no runnable
 * command or action can ever be enabled from cached state.
 */
export function cachedStateShell(input: {
  readonly root?: string | null;
  readonly packageRoot: string;
  readonly version: string;
  readonly home?: string | null;
  readonly entry?: CachedWorkspaceEntry | null;
}): CachedConsoleState {
  const entry = input.entry ?? null;
  const areas: readonly Area[] =
    entry === null
      ? []
      : entry.areas.map((area) => ({
          id: area.id,
          title: area.title,
          status: area.status,
          summary: area.summary,
          checks: [],
        }));
  return {
    cached: true,
    loading: true,
    badge: CACHED_BADGE,
    cachedAt: entry?.updatedAt ?? null,
    cachedRepoVersion: entry?.repoVersion ?? null,
    cachedSummaryClass: entry?.summaryClass ?? null,
    cachedCounts: entry?.counts ?? null,
    offers: [],
    root: entry?.root ?? input.root ?? null,
    running: { packageRoot: input.packageRoot, version: input.version },
    repo: null,
    checks: [],
    areas,
    repoFailure: null,
    tracked: true,
    refreshNow: null,
    refreshNowWhy: CACHED_BADGE,
    facts: {
      home: input.home ?? null,
      latest: null,
      manifestDir: null,
      manager: null,
      managerConflict: [],
      generation: false,
      marketplace: false,
    },
  };
}

/**
 * Builds a clearly flagged display-only `RepoRow` for a tracked workspace while live diagnostics are refreshing.
 * Keeps `state: 'loading'`, `console: null`, and `offers: []` so it cannot be drilled into for actions or batched.
 */
export function cachedRepoRow(tracked: TrackedWorkspace, entry: CachedWorkspaceEntry | null = null): CachedRepoRow {
  return {
    tracked,
    state: 'loading',
    console: null,
    offers: [],
    failure: null,
    cached: true,
    cachedSummary: entry,
    badge: CACHED_BADGE,
  };
}
