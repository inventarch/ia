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
import { readPin, writePin } from '../src/method/index.js';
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
