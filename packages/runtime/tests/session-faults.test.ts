import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SESSION_RETENTION, appendSessionEvent, homeFolder, methodRefusal } from '../src/method/index.js';

// The session writer's looks, renames and writes, passed through unless a case changes one: the failures a full disk, a
// log another program holds open, or a log written while room is being made would cause, another writer running between
// two of them, and a volume that reports no identity for its files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    fstatSync: vi.fn(actual.fstatSync),
    lstatSync: vi.fn(actual.lstatSync),
    openSync: vi.fn(actual.openSync),
    readdirSync: vi.fn(actual.readdirSync),
    renameSync: vi.fn(actual.renameSync),
    rmdirSync: vi.fn(actual.rmdirSync),
    writeSync: vi.fn(actual.writeSync),
  };
});

const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

let dir: string, home: string, logs: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ia-session-faults-')));
  home = join(dir, 'home');
  logs = homeFolder(home, 'sessions');
});
afterEach(() => {
  vi.mocked(fs.fstatSync).mockImplementation(actual.fstatSync);
  vi.mocked(fs.lstatSync).mockImplementation(actual.lstatSync);
  vi.mocked(fs.openSync).mockImplementation(actual.openSync);
  vi.mocked(fs.readdirSync).mockImplementation(actual.readdirSync);
  vi.mocked(fs.renameSync).mockImplementation(actual.renameSync);
  vi.mocked(fs.rmdirSync).mockImplementation(actual.rmdirSync);
  vi.mocked(fs.writeSync).mockImplementation(actual.writeSync);
  rmSync(dir, { recursive: true, force: true });
});

const now = new Date('2026-12-14T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const refused = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return methodRefusal(error).error;
  }
  throw new Error('not refused');
};
/** What a call returned, or its refusal. */
const attempt = (run: () => unknown): unknown => {
  try {
    return run();
  } catch (error) {
    return methodRefusal(error).error;
  }
};
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Every entry of a folder with what it holds: a file's bytes' digest, or `folder`. */
const contents = (folder: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(folder)
      .sort()
      .map((name) => {
        const path = join(folder, name);
        return [name, actual.lstatSync(path).isDirectory() ? 'folder' : sha(readFileSync(path))];
      }),
  );
const state = (): Record<string, string> => contents(logs);
/**
 * `count` logs, by default one more than the IA home keeps (so an event needs two removed), each written two days
 * before `now`, oldest first.
 */
const crowded = (count = SESSION_RETENTION.homeFiles + 1): string[] => {
  mkdirSync(logs, { recursive: true });
  return Array.from({ length: count }, (_, i) => {
    const name = `earlier-${String(i).padStart(5, '0')}.jsonl`,
      path = join(logs, name);
    writeFileSync(path, `${name}\n`);
    const at = new Date(now.getTime() - 2 * DAY - (count - i) * 1000);
    utimesSync(path, at, at);
    return name;
  });
};
const fail = (code: string) => Object.assign(new Error(code), { code });
/** A file's stat with another inode, everything else as the file has it. */
const withIno = (stat: fs.BigIntStats, ino: bigint): fs.BigIntStats =>
  Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as fs.BigIntStats, stat, { ino });
/**
 * Makes the volume report `ino(stat)` as the inode of every file `which` picks, wherever the writer reads an identity
 * (`lstatSync` and `fstatSync` with bigint stats).
 */
const reportIno = (which: (stat: fs.BigIntStats) => boolean, ino: (stat: fs.BigIntStats) => bigint): void => {
  const as = <T>(stat: T): T =>
    stat !== undefined && typeof (stat as fs.BigIntStats).ino === 'bigint' && which(stat as fs.BigIntStats)
      ? (withIno(stat as fs.BigIntStats, ino(stat as fs.BigIntStats)) as T)
      : stat;
  vi.mocked(fs.lstatSync).mockImplementation(((path: string, options?: object) =>
    as(actual.lstatSync(path, options as never))) as never);
  vi.mocked(fs.fstatSync).mockImplementation(((fd: number, options?: object) =>
    as(actual.fstatSync(fd, options as never))) as never);
};

it('restores every log it set aside when no other can be set aside, and writes nothing', () => {
  crowded();
  const before = state();
  let renames = 0;
  // Only the first log is set aside; every other refuses, so the room cannot be made. Putting back still works.
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (String(to).includes('expiring-') && ++renames >= 2) throw fail('EBUSY');
    return actual.renameSync(from, to);
  });
  const refusal = refused(() => appendSessionEvent(home, 'blocked', { event: 'note' }, undefined, now));
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toContain('could not be set aside (EBUSY)');
  expect(state()).toEqual(before);
});

it('makes room past a log it cannot set aside, with the next oldest', () => {
  const names = crowded();
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (String(from).endsWith(names[0]!)) throw fail('EPERM');
    return actual.renameSync(from, to);
  });
  appendSessionEvent(home, 'past', { event: 'note' }, undefined, now);
  const kept = actual.readdirSync(logs);
  expect(kept).toContain('past.jsonl');
  expect(kept).toContain(names[0]);
  expect(kept).not.toContain(names[1]);
  expect(kept).not.toContain(names[2]);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
});

it('counts a log another process removed once it was set aside as room made', () => {
  const names = crowded();
  let vanished = false;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    actual.renameSync(from, to);
    // A writer that does not take the lock, such as an older door, removes the first log set aside before this one
    // looks at it again.
    if (!vanished && String(to).includes('expiring-')) {
      vanished = true;
      actual.unlinkSync(to);
    }
  });
  appendSessionEvent(home, 'raced', { event: 'note' }, undefined, now);
  const kept = actual.readdirSync(logs);
  expect(kept).toContain('raced.jsonl');
  expect(kept).not.toContain(names[0]);
  expect(kept).not.toContain(names[1]);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
});

it('restores every log it set aside when writing the event fails, and leaves no log of its own', () => {
  crowded();
  const before = state();
  vi.mocked(fs.writeSync).mockImplementationOnce(() => {
    throw fail('ENOSPC');
  });
  expect(refused(() => appendSessionEvent(home, 'full', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'ENOSPC',
  });
  expect(state()).toEqual(before);
});

it('restores everything and refuses when a log it counted was written before it was set aside', () => {
  const names = crowded();
  vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => {
    // Another writer appends to the oldest log between the count and its removal.
    actual.appendFileSync(join(logs, names[0]!), 'late\n');
    return actual.renameSync(from, to);
  });
  const written = state();
  written[names[0]!] = createHash('sha256').update(`${names[0]}\nlate\n`).digest('hex');
  expect(refused(() => appendSessionEvent(home, 'raced', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-LIMIT',
  });
  expect(state()).toEqual(written);
});

it('leaves an existing log as it was, its time included, when writing to it fails part way', () => {
  mkdirSync(logs, { recursive: true });
  const path = join(logs, 'kept.jsonl'),
    old = new Date(now.getTime() - 3 * DAY);
  writeFileSync(path, 'earlier\n');
  utimesSync(path, old, old);
  let writes = 0;
  vi.mocked(fs.writeSync).mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    writes += 1;
    // Five bytes reach the log, then the disk is full.
    if (writes === 1) return actual.writeSync(fd, buffer, offset, Math.min(5, length));
    throw fail('ENOSPC');
  }) as never);
  expect(refused(() => appendSessionEvent(home, 'kept', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'ENOSPC',
  });
  expect(writes).toBe(2);
  expect(readFileSync(path, 'utf8')).toBe('earlier\n');
  // Its time is its own still, so it expires as it would have: the next event that needs room may remove it.
  expect(actual.statSync(path).mtimeMs).toBe(old.getTime());
});

it('refuses, writing and removing nothing, when the sessions folder it looks at again is not the one it counted', () => {
  crowded();
  const original = state();
  // The folder's second look answers another directory, as a replaced folder would: this runs on every platform,
  // Windows included, where a folder that holds an open log cannot be renamed (the next case).
  let looks = 0;
  vi.mocked(fs.lstatSync).mockImplementation(((path: string, options?: object) => {
    const stat = actual.lstatSync(path, options as never);
    if (path !== logs || ++looks !== 2 || stat === undefined) return stat;
    const other = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat);
    other.ino = typeof stat.ino === 'bigint' ? stat.ino + 1n : stat.ino + 1;
    return other;
  }) as never);
  expect(refused(() => appendSessionEvent(home, 'swapped', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(looks).toBeGreaterThanOrEqual(2);
  // Nothing removed or written, and the empty log opened for the event is removed again: its name still names it.
  expect(state()).toEqual(original);
});

it('keeps an event another writer appended while this one made room: writers take turns', () => {
  // As many logs as the IA home keeps, all two days old: a new session needs the oldest to give way.
  const names = crowded(SESSION_RETENTION.homeFiles),
    oldest = join(logs, names[0]!),
    session = names[0]!.slice(0, -'.jsonl'.length);
  const before = state();
  let second: unknown = 'not run',
    writes = 0;
  vi.mocked(fs.writeSync).mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    // The first writer has opened the oldest log and counted the folder, and is about to write its line: a second
    // writer, which needs a log to give way for its new session, runs now.
    if (++writes === 1) second = attempt(() => appendSessionEvent(home, 'second', { event: 'note' }, undefined, now));
    return actual.writeSync(fd, buffer, offset, length);
  }) as never);
  const line = `${JSON.stringify({ sessionId: session, event: 'note', by: 'first' })}\n`;
  expect(appendSessionEvent(home, session, { event: 'note', by: 'first' }, undefined, now)).toBe(oldest);
  // The first writer's event was acknowledged, so it is in the log it names.
  expect(actual.existsSync(oldest) ? readFileSync(oldest, 'utf8') : 'removed').toBe(`${names[0]}\n${line}`);
  // The second waited while the first held the sessions folder, then refused, naming the lock; it wrote nothing.
  expect(second).toMatchObject({
    code: 'IA-CORE-SESSION-LOCKED',
    message: expect.stringContaining(join(logs, '.lock')),
  });
  expect(state()).toEqual({ ...before, [names[0]!]: sha(`${names[0]}\n${line}`) });
}, 30_000);

it.each([0n, -1n])(
  'writes and removes nothing where the volume reports no identity for the sessions folder or its files (inode %s)',
  (ino) => {
    crowded();
    const before = state();
    reportIno(
      () => true,
      () => ino,
    );
    expect(refused(() => appendSessionEvent(home, 'unidentified', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
      message: expect.stringContaining('reports no identity'),
    });
    expect(state()).toEqual(before);
  },
);

it('never writes through a log the volume reports no identity for, nor removes one it created', () => {
  const names = crowded(),
    oldest = join(logs, names[0]!);
  const before = state();
  // The folder lists the newest log first: an identity check that any file passes takes that one for the log opened,
  // and leaves the oldest, the one opened, to give way for its own event.
  vi.mocked(fs.readdirSync).mockImplementation(((path: string, options?: object) => {
    const listed = actual.readdirSync(path, options as never) as unknown as string[];
    return path === logs ? [...listed].sort().reverse() : listed;
  }) as never);
  reportIno(
    (stat) => stat.isFile(),
    () => 0n,
  );
  const outcome = attempt(() =>
    appendSessionEvent(home, names[0]!.slice(0, -'.jsonl'.length), { event: 'note' }, undefined, now),
  );
  expect(actual.existsSync(oldest) ? readFileSync(oldest, 'utf8') : 'removed').toBe(`${names[0]}\n`);
  expect(outcome).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
    message: expect.stringContaining('reports no identity'),
  });
  expect(state()).toEqual(before);
  // A log created for an event stays as it is, empty: nothing proves the file at its name is the one created.
  expect(refused(() => appendSessionEvent(home, 'created', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(state()).toEqual({ ...before, 'created.jsonl': sha('') });
});

it('never sets aside a log the volume reports no identity for, and names those logs when the event cannot fit', () => {
  const names = crowded();
  const before = state();
  const unidentified = new Set(names.map((name) => actual.lstatSync(join(logs, name), { bigint: true }).ino));
  reportIno(
    (stat) => unidentified.has(stat.ino),
    () => 0n,
  );
  const refusal = refused(() => appendSessionEvent(home, 'identified', { event: 'note' }, undefined, now));
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toContain(
    `${names.length} that the volume reports no identity for, which a writer never removes (${names.slice(0, 5).join(', ')} and ${names.length - 5} more)`,
  );
  expect(state()).toEqual(before);
});

it('identifies a file by an inode whose top bit is set, which Node reads as a negative number', () => {
  const names = crowded();
  reportIno(
    () => true,
    (stat) => BigInt.asIntN(64, stat.ino | (1n << 63n)),
  );
  appendSessionEvent(home, 'signed', { event: 'note' }, undefined, now);
  const kept = actual.readdirSync(logs);
  expect(kept).toContain('signed.jsonl');
  expect(kept).not.toContain(names[0]);
  expect(kept).not.toContain(names[1]);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
});

// Windows refuses to rename a folder while a file in it is open, so there the folder cannot be replaced while the log
// is open; tools/testing/tasks.json declares the skip, and the case above covers the refusal on every platform.
it.skipIf(process.platform === 'win32')(
  'refuses, writing and removing nothing there, when the sessions folder is replaced while room is being made',
  () => {
    crowded();
    const original = state();
    // The folder is replaced just as the writer looks at it again, after it counted the logs and planned the room.
    let looks = 0;
    vi.mocked(fs.lstatSync).mockImplementation(((path: string, options?: object) => {
      if (path === logs && ++looks === 2) {
        actual.renameSync(logs, `${logs}-moved`);
        actual.mkdirSync(logs);
      }
      return actual.lstatSync(path, options as never);
    }) as never);
    expect(refused(() => appendSessionEvent(home, 'swapped', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
    });
    expect(actual.readdirSync(logs)).toEqual([]);
    // The folder moved aside keeps every log as it was. It also keeps the empty log opened for the event and the
    // writer's lock: once the folder is replaced, the writer can no longer name either to remove it (the SPEC says so).
    expect(contents(`${logs}-moved`)).toEqual({ ...original, '.lock': 'folder', 'swapped.jsonl': sha('') });
  },
);

// Windows refuses to rename a folder while a file in it is open; tools/testing/tasks.json declares the skip.
it.skipIf(process.platform === 'win32')(
  'leaves the lock a successor made in a sessions folder that replaced its own while room was being made',
  () => {
    crowded();
    let looks = 0;
    vi.mocked(fs.lstatSync).mockImplementation(((path: string, options?: object) => {
      if (path === logs && ++looks === 2) {
        actual.renameSync(logs, `${logs}-moved`);
        actual.mkdirSync(logs);
        // A writer that started after the replacement holds the new folder's lock.
        actual.mkdirSync(join(logs, '.lock'));
      }
      return actual.lstatSync(path, options as never);
    }) as never);
    expect(refused(() => appendSessionEvent(home, 'swapped', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
    });
    expect(contents(logs)).toEqual({ '.lock': 'folder' });
    expect(contents(`${logs}-moved`)).toMatchObject({ '.lock': 'folder' });
  },
);

it('creates the log again when it is removed between the exclusive create and the open to append', () => {
  mkdirSync(logs, { recursive: true });
  const log = join(logs, 'gone.jsonl');
  writeFileSync(log, 'earlier\n');
  let removed = false;
  vi.mocked(fs.openSync).mockImplementation(((path: fs.PathLike, flags?: number, mode?: number) => {
    // Another process removes the log once the exclusive create has found it, before the writer opens it to append.
    if (path === log && typeof flags === 'number' && (flags & fs.constants.O_CREAT) === 0 && !removed) {
      removed = true;
      actual.unlinkSync(log);
    }
    return actual.openSync(path, flags, mode);
  }) as never);
  appendSessionEvent(home, 'gone', { event: 'note' }, undefined, now);
  expect(removed).toBe(true);
  expect(readFileSync(log, 'utf8')).toBe(`${JSON.stringify({ sessionId: 'gone', event: 'note' })}\n`);
});

it('puts a log back when it cannot look at it once it is set aside', () => {
  crowded();
  const before = state();
  let failed = false;
  vi.mocked(fs.lstatSync).mockImplementation(((path: string, options?: object) => {
    if (!failed && String(path).includes('expiring-')) {
      failed = true;
      throw fail('EACCES');
    }
    return actual.lstatSync(path, options as never);
  }) as never);
  expect(() => appendSessionEvent(home, 'unseen', { event: 'note' }, undefined, now)).toThrow('EACCES');
  expect(failed).toBe(true);
  expect(state()).toEqual(before);
});

it('lets go of its lock when the volume refuses the first removals for a moment', () => {
  crowded(2);
  let refusals = 0;
  vi.mocked(fs.rmdirSync).mockImplementation(((path: fs.PathLike, options?: object) => {
    if (String(path).endsWith('.lock') && refusals < 2) {
      refusals += 1;
      throw fail('EBUSY');
    }
    return actual.rmdirSync(path, options as never);
  }) as never);
  appendSessionEvent(home, 'busy', { event: 'note' }, undefined, now);
  expect(refusals).toBe(2);
  expect(actual.existsSync(join(logs, '.lock'))).toBe(false);
});

it('refuses a lock folder the volume reports no identity for, and leaves no lock behind', () => {
  crowded(2);
  const known = new Set([home, logs].map((path) => actual.lstatSync(path, { bigint: true }).ino));
  reportIno(
    (stat) => stat.isDirectory() && !known.has(stat.ino),
    () => 0n,
  );
  expect(refused(() => appendSessionEvent(home, 'nolock', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(actual.existsSync(join(logs, '.lock'))).toBe(false);
  expect(actual.existsSync(join(logs, 'nolock.jsonl'))).toBe(false);
});

it('never calls a log the volume reports no identity for removable once older', () => {
  const names = crowded();
  for (const name of names) utimesSync(join(logs, name), now, now);
  const before = state();
  const unidentified = new Set(names.map((name) => actual.lstatSync(join(logs, name), { bigint: true }).ino));
  reportIno(
    (stat) => unidentified.has(stat.ino),
    () => 0n,
  );
  const refusal = refused(() => appendSessionEvent(home, 'recent', { event: 'note' }, undefined, now));
  expect(refusal.message).toContain(
    `${names.length} that the volume reports no identity for, which a writer never removes`,
  );
  expect(refusal.message).not.toContain('removable once older');
  expect(state()).toEqual(before);
});
