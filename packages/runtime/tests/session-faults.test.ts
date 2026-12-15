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
// log another program holds open, or a log written while room is being made would cause, and another writer running
// between two of them.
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

it('refuses, writing and removing nothing there, when the sessions folder is replaced while room is being made', () => {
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
  // The folder moved aside keeps every log as it was. It also keeps the empty log opened for the event and the writer's
  // lock: once the folder is replaced, the writer can no longer name either to remove it (the SPEC says so).
  expect(contents(`${logs}-moved`)).toEqual({ ...original, '.lock': 'folder', 'swapped.jsonl': sha('') });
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
