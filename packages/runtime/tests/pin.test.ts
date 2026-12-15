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
import {
  PIN_SCAN_LIMITS,
  currentPin,
  homeFolder,
  pinProject,
  readPin,
  resolveMethod,
  writePin,
} from '../src/method/index.js';
import type { Pin } from '../src/method/index.js';
import { LEGACY_HISTORY_LIMIT, earlierPin } from '../src/method/pin.js';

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
  it('tests the owner before the shape, so a foreign pin of any shape is refused as foreign', () => {
    const own = folder('a', 'proj'),
      other = folder('b', 'proj'),
      at = folder('pin');
    for (const pin of [
      { format: 3, workspace: { root: other } },
      { format: 7, workspace: { root: other }, kits: {}, keys: {} },
      { format: 4, workspace: { root: own, repositoryRoot: other }, kits: {}, keys: {} },
    ]) {
      writeFileSync(join(at, 'binding.json'), JSON.stringify({ revision: 1, ...pin }));
      expect(thrown(() => readPin(at, own))).toMatchObject({ ...MISMATCH, pinnedRoot: other });
      expect(thrown(() => writePin(at, record(own), undefined))).toMatchObject(MISMATCH);
    }
    writeFileSync(join(at, 'binding.json'), JSON.stringify({ format: 3, revision: 1, workspace: { root: own } }));
    expect(thrown(() => readPin(at, own))).toMatchObject({ code: 'IA-CORE-PIN-MALFORMED' });
  });
  it('removes what an interrupted writer left in the folder on the next update', () => {
    const own = folder('proj'),
      at = join(dir, 'pin');
    const pin = writePin(at, record(own), undefined);
    writeFileSync(join(at, '.binding-1-1.tmp'), 'partial');
    writePin(at, record(own), pin);
    expect(readdirSync(at).sort()).toEqual(['binding.1.json', 'binding.json']);
  });
  it('names --task as a task folder when --pin has none', () => {
    expect(
      thrown(() =>
        resolveMethod(
          { entry: 'work', activity: 'task', root: dir, pin: true },
          { kits: { home: null }, restore: { select: () => undefined as never, apply: () => undefined }, env: {} },
        ),
      ),
    ).toMatchObject({ code: 'IA-CORE-USAGE', message: '--pin needs a task folder: --task, or IA_CORE_RUN_ROOT' });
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
    expect(thrown(() => writePin(at, record(own), first))).toMatchObject({
      ...CONFLICT,
      message: `${join(at, 'binding.1.json')} already holds other bytes than revision 1 of this task pin`,
    });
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

describe('a pin kept under an earlier folder name', () => {
  let work: string, own: string, other: string, keyed: string, legacy: string;
  beforeEach(() => {
    work = join(dir, 'work');
    own = folder('a', 'proj');
    other = folder('b', 'proj');
    keyed = join(work, pinProject(own), 't1');
    legacy = join(work, 'proj', 't1');
  });
  /** Writes `revisions` revisions of a pin, as the writers before this one did: one folder, history beside it. */
  const pinned = (at: string, revisions: number, root = own): void => {
    let pin: Pin | undefined;
    for (let i = 1; i <= revisions; i++) pin = writePin(at, record(root, `kit-${i}`), pin);
  };
  const adopt = (...folders: string[]): Pin => {
    const { adopt: from } = earlierPin(folders, keyed, own);
    return writePin(keyed, record(own), from?.pin, { adoptFrom: from });
  };
  const operatorRecovers = (): void => {
    for (const at of [keyed, legacy]) rmSync(join(at, '.binding.lock'), { recursive: true, force: true });
  };
  /** The keyed folder holds the legacy revisions byte for byte, the new current one and nothing else. */
  const expectAdopted = (before: Record<string, string>, revisions: number): void => {
    const after = snapshot(keyed);
    expect(Object.keys(after)).toEqual([
      ...Array.from({ length: revisions }, (_, i) => `binding.${i + 1}.json`),
      'binding.json',
    ]);
    for (let i = 1; i < revisions; i++) expect(after[`binding.${i}.json`]).toBe(before[`binding.${i}.json`]);
    expect(after[`binding.${revisions}.json`]).toBe(before['binding.json']);
    expect(JSON.parse(after['binding.json']!)).toMatchObject({ revision: revisions + 1, supersedes: revisions });
    expect(snapshot(legacy)).toEqual(before);
  };

  it('is read where it is and written nowhere until the next update, which carries it and its history over', () => {
    pinned(legacy, 2);
    const before = snapshot(legacy);
    const { adopt: from, left } = earlierPin([legacy], keyed, own);
    expect(from!.pin).toMatchObject({ revision: 2, path: join(legacy, 'binding.json') });
    expect(left).toEqual([]);
    expect(existsSync(keyed)).toBe(false);
    adopt(legacy);
    expectAdopted(before, 2);
    expect(readPin(keyed, own)).toMatchObject({ revision: 3 });
  });
  it('is one candidate when two names reach one folder', () => {
    pinned(legacy, 1);
    symlinkSync(join(work, 'proj'), join(work, 'alias'), 'junction');
    for (const names of [
      [legacy, legacy],
      [legacy, join(work, 'alias', 't1')],
    ])
      expect(earlierPin(names, keyed, own)).toMatchObject({ adopt: { folder: legacy }, left: [] });
  });
  it.skipIf(caseSensitive)('is one candidate under two cases of its name on a volume that folds case', () => {
    pinned(legacy, 1);
    expect(earlierPin([legacy, join(work, 'PROJ', 't1')], keyed, own)).toMatchObject({ adopt: { folder: legacy } });
  });
  it('of format 1 or 2 is carried over too', () => {
    const pin = (format: number): object => ({
      format,
      revision: 1,
      workspace: { root: own },
      task: 't1',
      ...(format === 1
        ? { kit: { id: 'k', version: '1' }, capability: 'do', intent: { entry: 'work', activity: 'task' } }
        : { kits: {}, keys: {} }),
    });
    for (const format of [1, 2]) {
      writeFileSync(join(folder('work', `f${format}`, 't1'), 'binding.json'), JSON.stringify(pin(format)));
      expect(earlierPin([join(work, `f${format}`, 't1')], keyed, own).adopt!.pin).toMatchObject({ format: 3 });
    }
  });

  describe('is left alone, and the task starts afresh,', () => {
    const cases: Readonly<Record<string, () => void>> = {
      'when another workspace owns it': () => pinned(legacy, 1, other),
      'when its workspace no longer exists': () => {
        const gone = folder('c', 'proj');
        pinned(legacy, 1, gone);
        rmSync(gone, { recursive: true });
      },
      'when it is malformed': () => writeFileSync(join(folder('work', 'proj', 't1'), 'binding.json'), '{'),
      'when it states no revision': () => {
        const pin = { ...record(own), format: 3 };
        writeFileSync(join(folder('work', 'proj', 't1'), 'binding.json'), JSON.stringify(pin));
      },
      'when it is over the size limit': () => {
        pinned(legacy, 1);
        fs.appendFileSync(join(legacy, 'binding.json'), ' '.repeat(PIN_SCAN_LIMITS.pinBytes));
      },
      'when one revision of its history is foreign': () => {
        pinned(legacy, 3);
        const at = join(legacy, 'binding.1.json');
        writeFileSync(at, JSON.stringify({ ...JSON.parse(readFileSync(at, 'utf8')), workspace: { root: other } }));
      },
      'when it holds a history file of its current revision with other bytes': () => {
        pinned(legacy, 2);
        const at = join(legacy, 'binding.2.json');
        writeFileSync(
          at,
          JSON.stringify({ ...JSON.parse(readFileSync(join(legacy, 'binding.json'), 'utf8')), task: 'x' }),
        );
      },
      'when it holds a history file past its current revision': () => {
        pinned(legacy, 2);
        writeFileSync(join(legacy, 'binding.3.json'), readFileSync(join(legacy, 'binding.json')));
      },
      'when its history is over the limit': () => {
        pinned(legacy, 2);
        const bytes = readFileSync(join(legacy, 'binding.1.json'));
        for (let i = 3; i <= LEGACY_HISTORY_LIMIT + 2; i++) writeFileSync(join(legacy, `binding.${i}.json`), bytes);
      },
    };
    it.each(Object.keys(cases))('%s', (name) => {
      cases[name]!();
      const before = snapshot(work);
      expect(earlierPin([legacy], keyed, own)).toEqual({ adopt: undefined, left: [legacy] });
      expect(snapshot(work)).toEqual(before);
      expect(adopt(legacy)).toMatchObject({ revision: 1, supersedes: null });
      expect(snapshot(legacy)).toEqual(
        Object.fromEntries(
          Object.entries(before)
            .filter(([path]) => path.startsWith(join('proj', 't1') + (process.platform === 'win32' ? '\\' : '/')))
            .map(([path, text]) => [path.slice(join('proj', 't1').length + 1), text]),
        ),
      );
    });
    it('when two folders each hold one that could be it', () => {
      const alias = join(work, 'alias', 't1');
      pinned(legacy, 1);
      pinned(alias, 2);
      expect(earlierPin([legacy, alias], keyed, own)).toEqual({ adopt: undefined, left: [legacy, alias] });
    });
  });
  it('is carried over though a foreign one lies under another earlier name, which is left alone', () => {
    const alias = join(work, 'alias', 't1');
    pinned(legacy, 1, other);
    pinned(alias, 1);
    expect(earlierPin([legacy, alias], keyed, own)).toMatchObject({ adopt: { folder: alias }, left: [legacy] });
  });

  it('refuses when the earlier pin, or the new one, was written meanwhile', () => {
    pinned(legacy, 2);
    const { adopt: from } = earlierPin([legacy], keyed, own);
    const pin = readPin(legacy, own)!;
    writePin(legacy, record(own, 'kit-rebound'), pin);
    const before = snapshot(legacy);
    const write = (): unknown => thrown(() => writePin(keyed, record(own), from!.pin, { adoptFrom: from }));
    expect(write()).toMatchObject(CONFLICT);
    expect(snapshot(keyed)).toEqual({});
    expect(snapshot(legacy)).toEqual(before);
    rmSync(legacy, { recursive: true });
    expect(write()).toMatchObject(CONFLICT);
    expect(snapshot(keyed)).toEqual({});
    pinned(keyed, 1);
    pinned(legacy, 2);
    const both = snapshot(work);
    expect(write()).toMatchObject(CONFLICT);
    expect(snapshot(work)).toEqual(both);
  });
  it.each([
    ['halfway through the second of three history files', /binding\.2\./],
    ['before the new revision is renamed into place', /binding\.4\./],
  ])('carries it over on the rerun when the process dies %s', (_, at) => {
    pinned(legacy, 4);
    const before = snapshot(legacy);
    interrupted(at, 'process', () => adopt(legacy));
    const left = snapshot(keyed);
    expect(Object.keys(left).some((name) => name.endsWith('.tmp'))).toBe(true);
    expect(left['binding.1.json']).toBe(before['binding.1.json']);
    expect(left['binding.json']).toBeUndefined();
    for (const name of Object.keys(left)) if (/^binding\./.test(name)) expect(left[name]).toBe(before[name]);
    operatorRecovers();
    adopt(legacy);
    expectAdopted(before, 4);
  });
  it('carries it over on the rerun when the process dies between two history files', () => {
    pinned(legacy, 3);
    const before = snapshot(legacy);
    folder('work', pinProject(own), 't1');
    writeFileSync(join(keyed, 'binding.1.json'), before['binding.1.json']!);
    adopt(legacy);
    expectAdopted(before, 3);
  });
  it('leaves no partial or temporary file when the disk fills, and a retry succeeds', () => {
    pinned(legacy, 3);
    const before = snapshot(legacy);
    expect(interrupted(/binding\.2\./, 'full disk', () => adopt(legacy))).toMatchObject({ code: 'ENOSPC' });
    expect(snapshot(keyed)).toEqual({ 'binding.1.json': before['binding.1.json'] });
    adopt(legacy);
    expectAdopted(before, 3);
  });
  it('refuses when the new folder already holds other bytes for a revision, and publishes nothing after it', () => {
    pinned(legacy, 3);
    const before = snapshot(legacy);
    folder('work', pinProject(own), 't1');
    writeFileSync(join(keyed, 'binding.1.json'), 'other');
    expect(thrown(() => adopt(legacy))).toMatchObject(CONFLICT);
    expect(snapshot(keyed)).toEqual({ 'binding.1.json': 'other' });
    expect(snapshot(legacy)).toEqual(before);
  });
  it.each(['keyed', 'legacy'] as const)(
    'names a held %s lock, however old, writes nothing, and works once the operator removes it',
    (which) => {
      pinned(legacy, 1);
      const before = snapshot(legacy);
      mkdirSync(keyed, { recursive: true });
      const lock = join(which === 'keyed' ? keyed : legacy, '.binding.lock');
      mkdirSync(lock);
      fs.utimesSync(lock, 1, 1);
      const held = snapshot(work);
      expect(thrown(() => adopt(legacy))).toMatchObject({
        ...CONFLICT,
        message: `task pin is locked at ${lock}; remove that folder if no resolver is running`,
      });
      expect(snapshot(work)).toEqual(held);
      rmSync(lock, { recursive: true });
      adopt(legacy);
      expectAdopted(before, 1);
    },
    20_000,
  );
});
