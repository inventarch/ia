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

// The session writer's renames and writes, passed through unless a case makes one fail: the failures a full disk, a log
// another program holds open, or a log written while room is being made would cause.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    readdirSync: vi.fn(actual.readdirSync),
    renameSync: vi.fn(actual.renameSync),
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
  vi.mocked(fs.lstatSync).mockImplementation(actual.lstatSync);
  vi.mocked(fs.readdirSync).mockImplementation(actual.readdirSync);
  vi.mocked(fs.renameSync).mockImplementation(actual.renameSync);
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
const state = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(logs)
      .sort()
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(logs, name)))
          .digest('hex'),
      ]),
  );
/** One more log than the IA home keeps, each written two days before `now`, so an event needs two removed. */
const crowded = (): string[] => {
  mkdirSync(logs, { recursive: true });
  return Array.from({ length: SESSION_RETENTION.homeFiles + 1 }, (_, i) => {
    const name = `earlier-${String(i).padStart(5, '0')}.jsonl`,
      path = join(logs, name);
    writeFileSync(path, `${name}\n`);
    const at = new Date(now.getTime() - 2 * DAY - (SESSION_RETENTION.homeFiles + 1 - i) * 1000);
    utimesSync(path, at, at);
    return name;
  });
};
const fail = (code: string) => Object.assign(new Error(code), { code });

it('restores every log it set aside when the next cannot be set aside, and writes nothing', () => {
  crowded();
  const before = state();
  let renames = 0;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    renames += 1;
    if (renames === 2) throw fail('EBUSY');
    return actual.renameSync(from, to);
  });
  expect(refused(() => appendSessionEvent(home, 'blocked', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-LIMIT',
  });
  expect(state()).toEqual(before);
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
    // The folder moved aside keeps every log as it was. It also keeps the empty log opened for the event: once the
    // folder is replaced, the writer can no longer name that log to remove it (the SPEC says so).
    const moved = `${logs}-moved`;
    expect(
      Object.fromEntries(
        actual
          .readdirSync(moved)
          .sort()
          .map((name) => [
            name,
            createHash('sha256')
              .update(readFileSync(join(moved, name)))
              .digest('hex'),
          ]),
      ),
    ).toEqual({ ...original, 'swapped.jsonl': createHash('sha256').update('').digest('hex') });
  },
);
