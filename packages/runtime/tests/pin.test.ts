/**
 * Task pins: which workspace a pin belongs to, what a refused or interrupted write leaves behind, and how a pin kept
 * under an earlier folder name is carried over. Two cases need a volume that keeps `Proj` and `proj` apart and are
 * skipped elsewhere; `workspace-identity.test.ts` covers that rule on every platform through an injected probe.
 */
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PIN_SCAN_LIMITS, currentPin, homeFolder, pinProject, readPin, writePin } from '../src/method/index.js';
import type { Pin } from '../src/method/index.js';

const probeDir = mkdtempSync(join(tmpdir(), 'ia-pin-case-'));
const caseSensitive = !existsSync(join(tmpdir(), 'IA-PIN-CASE-' + probeDir.slice(-6)));
rmSync(probeDir, { recursive: true, force: true });

let dir: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ia-pin-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const folder = (...parts: string[]): string => {
  const path = join(dir, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const record = (root: string, kit = 'kit-a'): Parameters<typeof writePin>[1] => ({
  workspace: { root, revision: 'r' },
  task: 't1',
  kits: { [kit]: { version: '1.0.0' } },
  keys: { 'work.task': { kit, capability: 'do' } },
});
/** Every entry of a folder with its content, so a rewritten file shows as well as a new or missing one. */
const snapshot = (at: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(at, { recursive: true, withFileTypes: true })
      .map((entry): [string, string] => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(at.length + 1), entry.isFile() ? readFileSync(path, 'latin1') : '<not a file>'];
      })
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};
const MISMATCH = { code: 'IA-CORE-RUN-MISMATCH' },
  CONFLICT = { code: 'IA-CORE-PIN-CONFLICT' };

type Write = (path: string, bytes: Uint8Array | string, options: unknown) => void;
/**
 * Runs `action` while a write whose path matches stops after half its bytes: with a full disk, or with the process, in
 * which case nothing after it changes the disk either, cleanup included.
 */
function interrupted(match: RegExp, stop: 'full disk' | 'process', action: () => unknown): unknown {
  const names = ['writeFileSync', 'rmSync', 'renameSync', 'mkdirSync'] as const;
  const mutable = fs as unknown as Record<(typeof names)[number], (...args: never[]) => unknown>;
  const kept = Object.fromEntries(names.map((name) => [name, mutable[name]])) as typeof mutable;
  const dead = (): never => {
    throw new Error('the process is gone');
  };
  mutable.writeFileSync = ((path, bytes, options) => {
    if (!match.test(path)) return (kept.writeFileSync as unknown as Write)(path, bytes, options);
    (kept.writeFileSync as unknown as Write)(path, bytes.slice(0, bytes.length >> 1), options);
    if (stop === 'process') {
      for (const name of names) mutable[name] = dead;
      syncBuiltinESMExports();
      dead();
    }
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  }) as Write as never;
  syncBuiltinESMExports();
  try {
    return thrown(action);
  } finally {
    Object.assign(mutable, kept);
    syncBuiltinESMExports();
    // The rerun is another process. Here only the clock tells its staged names from the ones left behind.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

describe('the workspace a pin belongs to', () => {
  it('refuses to read a pin of another directory, and reads its own through a link', () => {
    const own = folder('a', 'proj'),
      other = folder('b', 'proj'),
      at = join(dir, 'pin');
    symlinkSync(own, join(dir, 'link'), 'junction');
    writePin(at, record(own), undefined);
    expect(readPin(at, own)).toMatchObject({ revision: 1 });
    expect(readPin(at, join(dir, 'link'))).toMatchObject({ revision: 1 });
    expect(thrown(() => readPin(at, other))).toMatchObject({ ...MISMATCH, pinnedRoot: own });
    rmSync(own, { recursive: true });
    expect(thrown(() => readPin(at, other))).toMatchObject(MISMATCH);
  });
  it.skipIf(!caseSensitive)('refuses a pin of a directory whose name differs only by case', () => {
    const own = folder('Proj'),
      other = folder('proj'),
      at = join(dir, 'pin');
    const pin = writePin(at, record(own), undefined),
      before = snapshot(at);
    expect(thrown(() => readPin(at, other))).toMatchObject(MISMATCH);
    expect(thrown(() => writePin(at, record(other), pin))).toMatchObject(MISMATCH);
    expect(snapshot(at)).toEqual(before);
  });
  it('refuses a write when the pin on disk was replaced by another workspace after it was read', () => {
    const own = folder('a', 'proj'),
      other = folder('b', 'proj'),
      at = join(dir, 'pin');
    const pin = writePin(at, record(own), undefined);
    // The same revision, so only the owner tells the two apart.
    writeFileSync(join(at, 'binding.json'), JSON.stringify({ ...pin, workspace: { root: other } }));
    const before = snapshot(at);
    expect(thrown(() => writePin(at, record(own), pin))).toMatchObject({ ...MISMATCH, pinnedRoot: other });
    expect(thrown(() => writePin(at, record(own), undefined))).toMatchObject(MISMATCH);
    expect(snapshot(at)).toEqual(before);
  });
});

describe('a pin update that does not finish', () => {
  let at: string, own: string, first: Pin, bytes: string;
  beforeEach(() => {
    own = folder('proj');
    at = join(dir, 'pin');
    first = writePin(at, record(own), undefined);
    bytes = readFileSync(join(at, 'binding.json'), 'utf8');
  });
  const retry = (): void => {
    expect(writePin(at, record(own), first)).toMatchObject({ revision: 2, supersedes: 1 });
    expect(readFileSync(join(at, 'binding.1.json'), 'utf8')).toBe(bytes);
  };
  it('leaves no partial history when the disk is full, and a retry succeeds', () => {
    const before = snapshot(at);
    expect(interrupted(/binding\.1\./, 'full disk', () => writePin(at, record(own), first))).toMatchObject({
      code: 'ENOSPC',
    });
    expect(snapshot(at)).toEqual(before);
    retry();
  });
  it('leaves no partial file under a final name when the process dies; after operator recovery a retry succeeds', () => {
    interrupted(/binding\.1\./, 'process', () => writePin(at, record(own), first));
    expect(existsSync(join(at, 'binding.1.json'))).toBe(false);
    expect(readFileSync(join(at, 'binding.json'), 'utf8')).toBe(bytes);
    rmSync(join(at, '.binding.lock'), { recursive: true });
    retry();
  });
  it('keeps a revision already published with equal bytes and refuses one with others', () => {
    writeFileSync(join(at, 'binding.1.json'), 'other');
    const before = snapshot(at);
    expect(thrown(() => writePin(at, record(own), first))).toMatchObject(CONFLICT);
    expect(snapshot(at)).toEqual(before);
    writeFileSync(join(at, 'binding.1.json'), bytes);
    retry();
  });
  it('names a lock that is held, never takes it over, and works once the operator removes it', () => {
    const lock = join(at, '.binding.lock');
    mkdirSync(lock);
    fs.utimesSync(lock, 1, 1);
    const before = snapshot(at);
    expect(thrown(() => writePin(at, record(own), first))).toMatchObject({
      ...CONFLICT,
      message: `task pin is locked at ${lock}; remove that folder if no resolver is running`,
    });
    expect(snapshot(at)).toEqual(before);
    rmSync(lock, { recursive: true });
    retry();
  }, 20_000);
});

describe('pinProject', () => {
  it('names the folder and the key of its canonical path, as a slug of at most 128 characters', () => {
    // The vector the `ia` plugin's own derivation of this name is tested with.
    expect(pinProject('/a/proj')).toBe('proj-fae85d11e989f8db');
    expect(pinProject('/b/proj')).not.toBe(pinProject('/a/proj'));
    for (const name of ['proj', '.my repo', '...', 'x'.repeat(200)])
      expect(pinProject(join(dir, name))).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,110}-[0-9a-f]{16}$/);
    expect(pinProject(join(dir, 'x'.repeat(200)))).toHaveLength(128);
  });
});

describe('currentPin', () => {
  let home: string, work: string, own: string;
  beforeEach(() => {
    home = join(dir, 'home');
    work = homeFolder(home, 'work');
    own = folder('proj');
  });
  const pinned = (project: string, task: string, root = own, kit?: string): string => {
    const at = join(work, project, task);
    writePin(at, record(root, kit), undefined);
    return join(at, 'binding.json');
  };
  const aged = (path: string, seconds: number): void => fs.utimesSync(path, seconds, seconds);

  it('names only the pin of the directory asked about, through a link and under a caller-named project too', () => {
    const other = folder('b', 'proj');
    symlinkSync(own, join(dir, 'link'), 'junction');
    aged(pinned('custom', 't1', join(dir, 'link')), 100);
    aged(pinned('proj', 't1', other), 200);
    expect(currentPin(home, own)).toEqual({ task: 'custom/t1', key: 'work.task', revision: 1 });
    expect(currentPin(home, join(dir, 'link'))).toMatchObject({ task: 'custom/t1' });
    expect(currentPin(home, other)).toMatchObject({ task: 'proj/t1' });
    expect(currentPin(home, join(dir, 'gone'))).toBeUndefined();
  });
  it.skipIf(!caseSensitive)('does not name the pin of a directory whose name differs only by case', () => {
    pinned('proj', 't1', folder('Proj'));
    expect(currentPin(home, own)).toBeUndefined();
  });
  it('prefers the keyed pin of a task to the one under the folder name, though that one is newer', () => {
    aged(pinned(pinProject(own), 't1'), 100);
    aged(pinned('proj', 't1'), 200);
    expect(currentPin(home, own)).toMatchObject({ task: `${pinProject(own)}/t1` });
    // Another task's pin there is still the most recent one.
    aged(pinned('proj', 't2'), 300);
    expect(currentPin(home, own)).toMatchObject({ task: 'proj/t2' });
  });
  it('skips what is not a pin in a real folder, and one over the size limit, without throwing', () => {
    const real = pinned('custom', 't1');
    aged(real, 100);
    writeFileSync(join(work, 'stray'), '');
    writeFileSync(join(work, 'custom', 'stray'), '');
    folder('home', 'work-v1', 'custom', 'empty');
    folder('home', 'work-v1', 'custom', 'directory', 'binding.json');
    symlinkSync(join(work, 'custom'), join(work, 'linked-project'), 'junction');
    symlinkSync(join(work, 'custom', 't1'), join(work, 'custom', 'linked-task'), 'junction');
    symlinkSync(join(dir, 'gone'), join(work, 'dangling'), 'junction');
    for (const [task, text] of [
      ['not-json', '{'],
      ['null', 'null'],
      ['no-root', '{"keys":{"a":{}}}'],
      ['root-type', '{"workspace":{"root":5},"keys":{"a":{}}}'],
      ['large', readFileSync(real, 'utf8') + ' '.repeat(PIN_SCAN_LIMITS.pinBytes)],
    ] as const) {
      folder('home', 'work-v1', 'custom', task);
      writeFileSync(join(work, 'custom', task, 'binding.json'), text);
    }
    expect(currentPin(home, own)).toMatchObject({ task: 'custom/t1' });
  });
  it('looks at a bounded number of entries, the keyed project first', () => {
    const project = pinProject(own);
    pinned(project, 't1');
    for (let i = 0; i < PIN_SCAN_LIMITS.projects + 100; i++) mkdirSync(join(work, `p${i}`));
    for (let i = 0; i < PIN_SCAN_LIMITS.tasks + 100; i++) writeFileSync(join(work, project, `s${i}`), '');
    const mutable = fs as { lstatSync: unknown };
    const real = fs.lstatSync;
    let looked = 0;
    mutable.lstatSync = (...args: Parameters<typeof real>) => {
      looked++;
      return real(...args);
    };
    syncBuiltinESMExports();
    try {
      currentPin(home, own);
      expect(looked).toBeGreaterThan(0);
      expect(looked).toBeLessThanOrEqual(1 + PIN_SCAN_LIMITS.projects + 2 * PIN_SCAN_LIMITS.tasks);
      for (let i = 0; i < PIN_SCAN_LIMITS.tasks + 100; i++) rmSync(join(work, project, `s${i}`));
      looked = 0;
      expect(currentPin(home, own)).toMatchObject({ task: `${project}/t1` });
      expect(looked).toBeLessThanOrEqual(PIN_SCAN_LIMITS.projects + 10);
    } finally {
      mutable.lstatSync = real;
      syncBuiltinESMExports();
    }
  }, 60_000);
});
