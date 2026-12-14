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
  return { ...actual, renameSync: vi.fn(actual.renameSync), writeSync: vi.fn(actual.writeSync) };
});

const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

let dir: string, home: string, logs: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ia-session-faults-')));
  home = join(dir, 'home');
  logs = homeFolder(home, 'sessions');
});
afterEach(() => {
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
