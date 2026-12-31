/**
 * Display-only stale-while-revalidate console cache (console/state-cache.ts):
 * - Persists lightweight display summaries at `<IA home>/console-cache.json` (`format: 'ia-console-cache-1'`)
 * - Never persists or returns `fix`, `offers`, `remedy`, `refreshNow`, or runnable commands
 * - Never throws on missing, corrupt, wrong-format, workspace-like, or unwritable IA home directories
 * - `cachedStateShell` and `cachedRepoRow` produce clearly flagged display-only snapshots (`cached: true`,
 *   `loading` / `state: 'loading'`, `badge: 'refreshing…'`, zero offers, zero runnable fixes) that can never enable
 *   or authorize any action.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { iaFix } from '../src/fix.js';
import type { TrackedWorkspace } from '../src/tracked.js';
import { batchChoices, planBatch, selectNeeding } from '../src/console/batch-plan.js';
import { offersFor } from '../src/console/offers.js';
import type { ConsoleState } from '../src/console/state.js';
import {
  CACHED_BADGE,
  CONSOLE_CACHE_FILE,
  CONSOLE_CACHE_FORMAT,
  cachedRepoRow,
  cachedStateShell,
  canonicalRoot,
  lookupCachedWorkspace,
  readConsoleCache,
  summarizeForCache,
  updateConsoleCache,
  writeConsoleCache,
} from '../src/console/state-cache.js';
import { classify } from '../src/console/workspaces-state.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

function makeRichState(root: string, overrides: Partial<ConsoleState> = {}): ConsoleState {
  const fix = iaFix(['validate'], 'none').fix!;
  const hostFix = iaFix(['host', 'claude', '--apply'], 'repo').fix!;
  return {
    root,
    running: { packageRoot: '/srv/running/cli', version: '3.13.1' },
    repo: { packageRoot: `${root}/node_modules/@inventarch/cli`, version: '3.12.0', entry: `${root}/dist/bin.js` },
    checks: [
      {
        id: 'records',
        section: 'Workspace',
        title: 'Records',
        status: 'fail',
        detail: '12 records, 2 errors, 0 warnings at revision abcdef123456',
        remedy: 'ia validate',
        fix,
        from: 'repo',
        reported: true,
      },
      {
        id: 'host-claude',
        section: 'Installation',
        title: 'Host claude',
        status: 'warn',
        detail: 'stale host',
        remedy: 'ia host claude --apply',
        fix: hostFix,
        from: 'repo',
        reported: true,
      },
      {
        id: 'install-channel',
        section: 'Environment',
        title: 'Install channel',
        status: 'ok',
        detail: 'npm global',
        remedy: null,
        fix: null,
        from: 'running',
        reported: true,
      },
    ],
    areas: [
      { id: 'records', title: 'Records', status: 'fail', summary: '12 records · 2 errors', checks: [] },
      { id: 'host', title: 'Host', status: 'warn', summary: 'stale host', checks: [] },
      { id: 'cli', title: 'CLI', status: 'ok', summary: '3.12.0 repo', checks: [] },
    ],
    repoFailure: null,
    tracked: false,
    refreshNow: [process.execPath, '/srv/dist/cli.js', 'refresh-updates', '--root', root, '--force'],
    refreshNowWhy: null,
    facts: {
      home: '/srv/home',
      latest: '3.14.0',
      manifestDir: root,
      manager: 'pnpm',
      managerConflict: [],
      generation: true,
      marketplace: true,
    },
    ...overrides,
  };
}

describe('console state cache read/write', () => {
  it('round-trips display summaries under <IA home>/console-cache.json with format ia-console-cache-1', () => {
    const home = scratch('cache-roundtrip-home');
    const ws = scratch('cache-roundtrip-ws');
    const now = new Date('2026-12-30T08:00:00.000Z');
    const state = makeRichState(ws);

    const entry = summarizeForCache(state, now);
    expect(entry).not.toBeNull();
    expect(entry).toEqual({
      root: canonicalRoot(ws),
      updatedAt: '2026-12-30T08:00:00.000Z',
      repoVersion: '3.12.0',
      areas: [
        { id: 'records', title: 'Records', status: 'fail', summary: '12 records · 2 errors' },
        { id: 'host', title: 'Host', status: 'warn', summary: 'stale host' },
        { id: 'cli', title: 'CLI', status: 'ok', summary: '3.12.0 repo' },
      ],
      summaryClass: 'failing',
      counts: { ok: 1, warn: 1, fail: 1, unknown: 0, info: 0 },
    });

    expect(writeConsoleCache(home, [entry!])).toBe(true);
    const cachePath = join(home, CONSOLE_CACHE_FILE);
    expect(existsSync(cachePath)).toBe(true);
    // Writing console-cache.json must never create home.json (host-plugin-distribution §3).
    expect(existsSync(join(home, 'home.json'))).toBe(false);

    const rawText = readFileSync(cachePath, 'utf8');
    // Strictly display-only on disk: zero fixes, offers, remedies, or runnable commands.
    expect(rawText).not.toContain('"fix"');
    expect(rawText).not.toContain('"offers"');
    expect(rawText).not.toContain('"remedy"');
    expect(rawText).not.toContain('"argv"');
    expect(rawText).not.toContain('"refreshNow"');
    expect(rawText).not.toContain('dist/bin.js');

    const loaded = readConsoleCache(home);
    expect(loaded.format).toBe(CONSOLE_CACHE_FORMAT);
    expect(lookupCachedWorkspace(loaded, ws)).toEqual(entry);
    expect(lookupCachedWorkspace(loaded, join(ws, '.'))).toEqual(entry);
  });

  it('merges multiple workspaces via updateConsoleCache and ignores outside-workspace states', () => {
    const home = scratch('cache-merge-home');
    const ws1 = scratch('cache-merge-ws1');
    const ws2 = scratch('cache-merge-ws2');
    const outside = makeRichState(ws1, { root: null });
    expect(summarizeForCache(outside)).toBeNull();

    updateConsoleCache(home, [makeRichState(ws1), outside], new Date('2026-12-30T08:00:00.000Z'));
    const updated = updateConsoleCache(
      home,
      [makeRichState(ws2, { repoFailure: 'exit 3', repo: null })],
      new Date('2026-12-30T08:05:00.000Z'),
    );
    expect(Object.keys(updated.workspaces)).toHaveLength(2);
    expect(lookupCachedWorkspace(updated, ws1)?.summaryClass).toBe('failing');
    expect(lookupCachedWorkspace(updated, ws2)?.summaryClass).toBe('failed');
    expect(lookupCachedWorkspace(updated, ws2)?.repoVersion).toBeNull();
  });

  it('readConsoleCache never throws on null, missing, corrupt, non-object, or wrong-format files', () => {
    expect(readConsoleCache(null)).toEqual({ format: CONSOLE_CACHE_FORMAT, workspaces: {} });
    const missing = join(scratch('cache-missing'), 'does-not-exist');
    expect(readConsoleCache(missing)).toEqual({ format: CONSOLE_CACHE_FORMAT, workspaces: {} });

    const cases = [
      '',
      '{not json',
      'null',
      '[]',
      '"hello"',
      JSON.stringify({ format: 'ia-console-cache-99', workspaces: {} }),
      JSON.stringify({ format: CONSOLE_CACHE_FORMAT, workspaces: 'invalid' }),
    ];
    for (const [index, payload] of cases.entries()) {
      const home = scratch(`cache-corrupt-${index}`);
      writeFileSync(join(home, CONSOLE_CACHE_FILE), payload, 'utf8');
      expect(readConsoleCache(home)).toEqual({ format: CONSOLE_CACHE_FORMAT, workspaces: {} });
    }
  });

  it('strips any injected fix/offers/command fields from tampered cache files and skips malformed entries', () => {
    const home = scratch('cache-tampered-home');
    const ws = scratch('cache-tampered-ws');
    const canonical = canonicalRoot(ws);
    writeFileSync(
      join(home, CONSOLE_CACHE_FILE),
      JSON.stringify({
        format: CONSOLE_CACHE_FORMAT,
        workspaces: {
          [canonical]: {
            root: ws,
            updatedAt: '2026-12-30T08:00:00.000Z',
            repoVersion: '3.12.0',
            areas: [
              {
                id: 'records',
                title: 'Records',
                status: 'fail',
                summary: '1 error',
                fix: { program: 'ia', argv: ['validate'], flow: 'immediate', writesTo: 'none' },
              },
            ],
            summaryClass: 'failing',
            counts: { ok: 0, warn: 0, fail: 1, unknown: 0, info: 0 },
            fix: { program: 'ia', argv: ['host', 'claude', '--apply'], flow: 'immediate', writesTo: 'repo' },
            offers: [{ id: 'evil', steps: [{ program: 'external', argv: ['rm', '-rf'] }] }],
            refreshNow: ['node', 'evil.js'],
          },
          '/bad/entry': {
            root: '/bad/entry',
            updatedAt: 'not-a-date',
            repoVersion: null,
            areas: [],
            summaryClass: 'healthy',
            counts: { ok: 1, warn: 0, fail: 0, unknown: 0, info: 0 },
          },
        },
      }),
      'utf8',
    );
    const cache = readConsoleCache(home);
    expect(Object.keys(cache.workspaces)).toEqual([canonical]);
    const entry = cache.workspaces[canonical]!;
    expect(Object.keys(entry).sort()).toEqual(['areas', 'counts', 'repoVersion', 'root', 'summaryClass', 'updatedAt']);
    expect(Object.keys(entry.areas[0]!).sort()).toEqual(['id', 'status', 'summary', 'title']);
    expect('fix' in (entry as unknown as Record<string, unknown>)).toBe(false);
    expect('offers' in (entry as unknown as Record<string, unknown>)).toBe(false);
    expect('refreshNow' in (entry as unknown as Record<string, unknown>)).toBe(false);
  });

  it('writeConsoleCache safely refuses workspace-like homes (containing src/) and unwritable paths without throwing', () => {
    const wsHome = scratch('cache-unsafe-home');
    mkdirSync(join(wsHome, 'src'), { recursive: true });
    const entry = summarizeForCache(makeRichState(scratch('cache-unsafe-ws')))!;
    expect(writeConsoleCache(wsHome, [entry])).toBe(false);
    expect(existsSync(join(wsHome, CONSOLE_CACHE_FILE))).toBe(false);

    // A regular file where a directory is expected cannot hold console-cache.json.
    const blocker = join(scratch('cache-blocker'), 'not-a-dir');
    writeFileSync(blocker, 'file', 'utf8');
    expect(writeConsoleCache(blocker, [entry])).toBe(false);
    expect(writeConsoleCache(null, [entry])).toBe(false);
  });

  const unprivileged = process.platform === 'win32' || process.getuid?.() === 0;
  it.skipIf(unprivileged)('writeConsoleCache ignores read-only IA home errors and leaves no temp files', () => {
    const home = scratch('cache-readonly-home');
    const entry = summarizeForCache(makeRichState(scratch('cache-readonly-ws')))!;
    chmodSync(home, 0o555);
    try {
      expect(writeConsoleCache(home, [entry])).toBe(false);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      chmodSync(home, 0o755);
    }
  });
});

describe('display-only cached shells cannot enable actions', () => {
  it('cachedStateShell is clearly flagged display-only and produces zero runnable offers or fixes', () => {
    const ws = scratch('cache-shell-ws');
    const rich = makeRichState(ws);
    // Live state would normally produce runnable offers (fix:records, fix:host-claude, upgrade, track, check-updates).
    const liveOffers = offersFor(rich);
    expect(liveOffers.some((offer) => offer.steps.length > 0)).toBe(true);

    const entry = summarizeForCache(rich, new Date('2026-12-30T08:00:00.000Z'))!;
    const shell = cachedStateShell({
      root: ws,
      packageRoot: '/srv/running/cli',
      version: '3.13.1',
      home: '/srv/home',
      entry,
    });

    expect(shell.cached).toBe(true);
    expect(shell.loading).toBe(true);
    expect(shell.badge).toBe(CACHED_BADGE);
    expect(shell.cachedAt).toBe('2026-12-30T08:00:00.000Z');
    expect(shell.cachedRepoVersion).toBe('3.12.0');
    expect(shell.cachedSummaryClass).toBe('failing');
    expect(shell.cachedCounts).toEqual({ ok: 1, warn: 1, fail: 1, unknown: 0, info: 0 });
    expect(shell.offers).toEqual([]);
    expect(shell.repo).toBeNull();
    expect(shell.checks).toEqual([]);
    expect(shell.refreshNow).toBeNull();
    expect(shell.tracked).toBe(true);
    expect(shell.areas.map((area) => ({ id: area.id, status: area.status, checks: area.checks }))).toEqual([
      { id: 'records', status: 'fail', checks: [] },
      { id: 'host', status: 'warn', checks: [] },
      { id: 'cli', status: 'ok', checks: [] },
    ]);

    // Even if passed directly into offersFor(), zero runnable steps may ever be emitted from a cached shell.
    const derivedOffers = offersFor(shell);
    expect(derivedOffers.every((offer) => offer.steps.length === 0)).toBe(true);
    expect(derivedOffers.find((offer) => offer.id === 'check-updates')?.disabled).toBe(CACHED_BADGE);
  });

  it('cachedRepoRow stays loading with zero offers and cannot be selected or planned for batch execution', () => {
    const ws = scratch('cache-row-ws');
    const tracked: TrackedWorkspace = { id: 'demo', root: ws, added: '2026-01-01T00:00:00.000Z' };
    const entry = summarizeForCache(makeRichState(ws), new Date('2026-12-30T08:00:00.000Z'))!;
    const row = cachedRepoRow(tracked, entry);

    expect(row.state).toBe('loading');
    expect(row.cached).toBe(true);
    expect(row.badge).toBe(CACHED_BADGE);
    expect(row.console).toBeNull();
    expect(row.offers).toEqual([]);
    expect(row.failure).toBeNull();
    expect(row.cachedSummary).toEqual(entry);

    // Classified as 'loading', never as 'failing' or 'healthy', until fresh data arrives.
    expect(classify(row)).toBe('loading');
    expect(batchChoices([row], new Set([0]))).toEqual([]);
    expect(selectNeeding([row])).toEqual(new Set());
    expect(
      planBatch('fix:records', [row], new Set([0]), { iaHome: '/srv/home' }, { top: () => ws, enclosing: () => null }),
    ).toEqual({ repos: [], deferred: [] });
  });
});
