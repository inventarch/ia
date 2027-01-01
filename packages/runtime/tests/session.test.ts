import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  BRIEFING_LIMIT,
  CLAIM_PATH_LIMIT,
  SESSION_EVENT_LIMIT,
  SESSION_RETENTION,
  appendSessionEvent,
  homeFolder,
  methodRefusal,
  openSession,
  sessionClient,
} from '../src/method/index.js';
import type { Kit } from '../src/method/index.js';

let dir: string, home: string, root: string, logs: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ia-session-')));
  home = join(dir, 'home');
  root = join(dir, 'repo');
  mkdirSync(join(root, '.ia', 'src'), { recursive: true });
  logs = homeFolder(home, 'sessions');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const now = new Date('2026-12-14T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const open = (extra: Record<string, unknown> = {}, at = now) =>
  openSession(home, { root, workspace: null, kits: [], ...extra }, at);
const refused = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return methodRefusal(error).error;
  }
  throw new Error('not refused');
};
/**
 * What an open could not log: the session opens anyway and carries the refusal its start event met, so a full budget
 * or a held lock never stops the session itself.
 */
const notLogged = (run: () => { readonly unlogged?: { readonly code: string; readonly message: string } }) => {
  const unlogged = run().unlogged;
  if (unlogged === undefined) throw new Error('logged');
  return unlogged;
};
/**
 * Every entry of the sessions folder with what it holds (a file's bytes' digest, a link's target, or a folder), so a
 * refusal can be shown to change nothing.
 */
const state = (): Record<string, string> =>
  existsSync(logs)
    ? Object.fromEntries(
        readdirSync(logs)
          .sort()
          .map((name) => {
            const path = join(logs, name),
              stat = lstatSync(path);
            if (stat.isSymbolicLink()) return [name, `link to ${readlinkSync(path)}`];
            if (stat.isDirectory()) return [name, 'folder'];
            return [name, createHash('sha256').update(readFileSync(path)).digest('hex')];
          }),
      )
    : {};
/**
 * `count` earlier session logs of `bytes` each, written `age` milliseconds before `now`, oldest first. A test that
 * writes hundreds of logs has its own limit of 30 seconds, because one of them once took longer than the default five
 * on a Windows runner.
 */
const earlier = (count: number, age: number, bytes = 64): string[] => {
  mkdirSync(logs, { recursive: true });
  return Array.from({ length: count }, (_, i) => {
    const name = `earlier-${String(i).padStart(5, '0')}.jsonl`,
      path = join(logs, name);
    writeFileSync(path, 'x'.repeat(bytes - 1) + '\n');
    const at = new Date(now.getTime() - age - (count - i) * 1000);
    utimesSync(path, at, at);
    return name;
  });
};

it('refuses a claim path over 1,024 characters, an absolute one or an empty one, and writes nothing', () => {
  expect(CLAIM_PATH_LIMIT).toBe(1024);
  const at = (path: string) => ({ claim: { path, mode: 'write' } });
  const session = open(at('d'.repeat(CLAIM_PATH_LIMIT)));
  const line = JSON.parse(readFileSync(join(logs, `${session.sessionId}.jsonl`), 'utf8')) as {
    claim: { path: string };
  };
  expect(line.claim.path).toHaveLength(CLAIM_PATH_LIMIT);
  const before = state();
  for (const path of ['d'.repeat(CLAIM_PATH_LIMIT + 1), join(dir, 'absolute'), ''])
    expect(
      refused(() => open(at(path))),
      path.slice(0, 20),
    ).toMatchObject({ code: 'IA-CORE-USAGE' });
  expect(state()).toEqual(before);
});

it('counts a claim path in code points, and checks a claim the low-level writer is handed too', () => {
  // 1,024 code points, one of them outside the Basic Multilingual Plane: 1,025 UTF-16 code units, as a JSON Schema allows.
  const astral = `${'d'.repeat(1_023)}\u{1F600}`;
  expect([...astral]).toHaveLength(1_024);
  expect(open({ claim: { path: astral, mode: 'read' } }).sessionId).toBeTruthy();
  const before = state();
  expect(refused(() => open({ claim: { path: `${astral}d`, mode: 'read' } }))).toMatchObject({ code: 'IA-CORE-USAGE' });
  // appendSessionEvent writes no claim openSession would refuse.
  expect(
    refused(() =>
      appendSessionEvent(
        home,
        'direct-1',
        { event: 'start', claim: { path: 'p'.repeat(1_025), mode: 'write' } },
        undefined,
        now,
      ),
    ),
  ).toMatchObject({ code: 'IA-CORE-USAGE' });
  expect(state()).toEqual(before);
});

it('refuses a claim path that leaves the workspace, as any platform would read it', () => {
  const before = state();
  for (const path of [
    '../sibling',
    'docs/../../sibling',
    'C:notes',
    'c:/x',
    '\\\\server\\share',
    '/rooted',
    '\\rooted',
  ])
    expect(
      refused(() => open({ claim: { path, mode: 'read' } })),
      path,
    ).toMatchObject({ code: 'IA-CORE-USAGE' });
  expect(state()).toEqual(before);
  for (const path of ['docs/../src', './docs', 'docs/'])
    expect(open({ claim: { path, mode: 'read' } }).sessionId, path).toBeTruthy();
});

it('refuses a claim path that climbs out through a name either platform reads as two', () => {
  // On POSIX `a\\b` is one folder, so `a\\b/../../note` climbs above the root; on Windows `a/..\\..\\note` does.
  for (const path of ['a\\b/../../note', 'a/..\\..\\note'])
    expect(
      refused(() => open({ claim: { path, mode: 'read' } })),
      path,
    ).toMatchObject({ code: 'IA-CORE-USAGE' });
});

it('refuses a clock that is not a valid time, before anything is written', () => {
  const invalid = new Date(Number.NaN);
  expect(refused(() => appendSessionEvent(home, 'clock-1', { event: 'note' }, undefined, invalid))).toMatchObject({
    code: 'IA-CORE-USAGE',
  });
  expect(refused(() => open({}, invalid))).toMatchObject({ code: 'IA-CORE-USAGE' });
  expect(state()).toEqual({});
});

it('refuses a session id that is not a string', () => {
  expect(
    refused(() => appendSessionEvent(home, undefined as unknown as string, { event: 'note' }, undefined, now)),
  ).toMatchObject({ code: 'IA-CORE-USAGE' });
  expect(existsSync(join(logs, 'undefined.jsonl'))).toBe(false);
});

it('writes the record it checked: the session id it was given, and only a claim it accepts', () => {
  appendSessionEvent(home, 'own-1', { event: 'note', sessionId: 'other' }, undefined, now);
  expect(JSON.parse(readFileSync(join(logs, 'own-1.jsonl'), 'utf8'))).toMatchObject({ sessionId: 'own-1' });
  const before = state();
  // An event that serializes as another session's record is judged by what it serializes to.
  const posing = { event: 'note', toJSON: () => ({ sessionId: 'other', event: 'note' }) };
  expect(refused(() => appendSessionEvent(home, 'own-3', posing, undefined, now))).toMatchObject({
    code: 'IA-CORE-USAGE',
  });
  // A claim that checks as one path and serializes as another is judged as it would be written.
  const shifting = {
    event: 'start',
    claim: { path: 'docs', mode: 'read', toJSON: () => ({ path: 'p'.repeat(1_025), mode: 'read' }) },
  };
  expect(refused(() => appendSessionEvent(home, 'own-2', shifting, undefined, now))).toMatchObject({
    code: 'IA-CORE-USAGE',
  });
  expect(state()).toEqual(before);
});

it('admits an event of exactly 65,536 serialized UTF-8 bytes and refuses one more, counting multibyte text in bytes', () => {
  const sized = (bytes: number) => {
    // The line is `{"sessionId":"sized-1","event":"note","text":"…"}\n`; é is two bytes.
    const frame = Buffer.byteLength(JSON.stringify({ sessionId: 'sized-1', event: 'note', text: '' }) + '\n');
    const room = bytes - frame;
    return { event: 'note', text: 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) };
  };
  const exact = sized(65_536);
  const line = `${JSON.stringify({ sessionId: 'sized-1', ...exact })}\n`;
  expect(Buffer.byteLength(line)).toBe(65_536);
  appendSessionEvent(home, 'sized-1', exact, undefined, now);
  expect(readFileSync(join(logs, 'sized-1.jsonl'), 'utf8')).toBe(line);
  const before = state();
  expect(refused(() => appendSessionEvent(home, 'sized-2', sized(65_537), undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-LIMIT',
  });
  expect(state()).toEqual(before);
});

it('refuses a destination it cannot write before it removes any log', () => {
  const names = earlier(SESSION_RETENTION.homeFiles, 2 * DAY);
  // A directory sits at the name the event would be written to.
  mkdirSync(join(logs, 'blocked.jsonl'));
  const before = state();
  expect(refused(() => appendSessionEvent(home, 'blocked', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(state()).toEqual(before);
  expect(existsSync(join(logs, names[0]!))).toBe(true);
}, 30_000);

it('refuses, naming the lock, while another writer holds the sessions folder past the wait, and changes nothing', () => {
  earlier(SESSION_RETENTION.homeFiles, 2 * DAY);
  const lock = join(logs, '.lock');
  mkdirSync(lock);
  const before = state();
  const refusal = refused(() => appendSessionEvent(home, 'waiting', { event: 'note' }, undefined, now));
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LOCKED' });
  // No writer takes over a lock another left, however old, so the refusal names the lock a person removes.
  expect(refusal.message).toContain(`remove ${lock}`);
  expect(state()).toEqual(before);
}, 30_000);

it('waits while another process holds the sessions folder, and writes once that process lets it go', async () => {
  const lock = join(logs, '.lock'),
    ready = join(dir, 'ready'),
    released = join(dir, 'released');
  mkdirSync(lock, { recursive: true });
  const holder = spawn(
    process.execPath,
    [
      '-e',
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(ready)}, '');`,
        `setTimeout(() => { fs.writeFileSync(${JSON.stringify(released)}, ''); fs.rmdirSync(${JSON.stringify(lock)}); }, 200);`,
      ].join('\n'),
    ],
    { stdio: 'ignore' },
  );
  const exited = once(holder, 'exit');
  while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
  const path = appendSessionEvent(home, 'patient', { event: 'note' }, undefined, now);
  // Written only once the other process had let the lock go.
  const waited = existsSync(released);
  expect(await exited).toEqual([0, null]);
  expect(waited).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify({ sessionId: 'patient', event: 'note' })}\n`);
  expect(existsSync(lock)).toBe(false);
}, 30_000);

it('refuses a file where the sessions folder belongs with its own code, not a filesystem error', () => {
  mkdirSync(join(logs, '..'), { recursive: true });
  writeFileSync(logs, 'not a folder\n');
  expect(refused(() => appendSessionEvent(home, 'any', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(readFileSync(logs, 'utf8')).toBe('not a folder\n');
});

it('refuses to append through a second name for a file outside the home, and changes nothing', () => {
  const outside = join(dir, 'outside.jsonl');
  writeFileSync(outside, 'outside\n');
  mkdirSync(logs, { recursive: true });
  linkSync(outside, join(logs, 'shared.jsonl'));
  const before = state();
  expect(refused(() => appendSessionEvent(home, 'shared', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  expect(state()).toEqual(before);
  // The same when the second name cannot even be opened to write: what is there is judged, not the open's error.
  chmodSync(outside, 0o444);
  expect(refused(() => appendSessionEvent(home, 'shared', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-UNSAFE',
  });
  chmodSync(outside, 0o644);
  expect(state()).toEqual(before);
});

/** Whether the sessions folder's volume folds case, as APFS and NTFS do by default. */
const foldsCase = (): boolean => {
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'probe.jsonl'), '');
  const folded = existsSync(join(logs, 'PROBE.jsonl'));
  rmSync(join(logs, 'probe.jsonl'));
  return folded;
};

it('refuses to append to a file it does not count as a session log, as a name in another case can open', () => {
  const folded = foldsCase();
  writeFileSync(join(logs, 'alpha.JSONL'), 'uncounted\n');
  const before = state();
  if (folded) {
    // `alpha.jsonl` opens `alpha.JSONL`, which the folder does not list under a session log's name.
    expect(refused(() => appendSessionEvent(home, 'alpha', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
    });
    expect(state()).toEqual(before);
  } else {
    appendSessionEvent(home, 'alpha', { event: 'note' }, undefined, now);
    expect(readFileSync(join(logs, 'alpha.JSONL'), 'utf8')).toBe('uncounted\n');
  }
});

it('charges an event for a log it counts under another case to that log, not to a new one', () => {
  const folded = foldsCase();
  const names = earlier(SESSION_RETENTION.homeFiles - 1, 2 * DAY);
  writeFileSync(join(logs, 'Alpha.jsonl'), 'counted\n');
  utimesSync(join(logs, 'Alpha.jsonl'), now, now);
  appendSessionEvent(home, 'alpha', { event: 'note' }, undefined, now);
  if (folded) {
    // The event went to `Alpha.jsonl`, already one of the 1,024 logs, so nothing had to give way.
    expect(readFileSync(join(logs, 'Alpha.jsonl'), 'utf8')).toMatch(/^counted\n\{"sessionId":"alpha"/);
    expect(readdirSync(logs)).toContain(names[0]);
  } else expect(readdirSync(logs)).not.toContain(names[0]);
  expect(readdirSync(logs)).toHaveLength(SESSION_RETENTION.homeFiles);
}, 30_000);

it('protects the log a client wrote under the spelling the folder lists, and counts it as one session', () => {
  const folded = foldsCase();
  const old = new Date(now.getTime() - 3 * DAY);
  writeFileSync(join(logs, 'Alpha.jsonl'), 'earlier\n');
  utimesSync(join(logs, 'Alpha.jsonl'), old, old);
  const client = sessionClient();
  appendSessionEvent(home, 'alpha', { event: 'note' }, client, now);
  appendSessionEvent(home, 'ALPHA', { event: 'note' }, client, now);
  expect(client.sessions).toBe(folded ? 1 : 2);
  utimesSync(join(logs, 'Alpha.jsonl'), old, old);
  earlier(SESSION_RETENTION.homeFiles - (folded ? 1 : 3), 2 * DAY);
  appendSessionEvent(home, 'beta', { event: 'note' }, client, now);
  // Where the volume folds case, Alpha.jsonl is the log this client wrote, so making room never removes it; elsewhere
  // it is another session's oldest log, and goes first.
  expect(readdirSync(logs).includes('Alpha.jsonl')).toBe(folded);
}, 30_000);

it('says which logs it keeps when it cannot make room, and how each can give way', () => {
  const client = sessionClient();
  const own = open({ client });
  // Written on this machine's clock, two days after the test's: dated at the test's clock, as a log in use is.
  utimesSync(join(logs, `${own.sessionId}.jsonl`), now, now);
  earlier(SESSION_RETENTION.homeFiles - 1, 0);
  const crowded = notLogged(() => open({ client }));
  expect(crowded).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  // Every kept log is recent, the client's own among them: that one needs both time and a restart.
  expect(crowded.message).toContain(
    `${SESSION_RETENTION.homeFiles} written within the active window of 24 hours, removable once older (1 of them this client's own, which it removes only after it restarts)`,
  );
  expect(crowded.message).not.toContain("of this client's own sessions, removable once it restarts");
  expect(crowded.message).not.toContain("this session's own log");
  rmSync(logs, { recursive: true });
  // A log that already holds nearly the whole byte budget keeps its own session from writing more, however old it is:
  // the log being written is never removed to make room for its own event.
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'big.jsonl'), 'b'.repeat(SESSION_RETENTION.homeBytes - 100) + '\n');
  const old = new Date(now.getTime() - 2 * DAY);
  utimesSync(join(logs, 'big.jsonl'), old, old);
  const full = refused(() => appendSessionEvent(home, 'big', { event: 'note', text: 'n'.repeat(200) }, undefined, now));
  expect(full.message).toContain(
    `this session's own log of ${SESSION_RETENTION.homeBytes - 99} bytes, which only another session's event removes.`,
  );
  expect(full.message).not.toContain('active window of 24 hours, removable');
  // Written within the active window, it gives way to another session only once it is older.
  const recent = new Date(now.getTime() - 60_000);
  utimesSync(join(logs, 'big.jsonl'), recent, recent);
  const fresh = refused(() =>
    appendSessionEvent(home, 'big', { event: 'note', text: 'n'.repeat(200) }, undefined, now),
  );
  expect(fresh.message).toContain(
    "which only another session's event removes, once it is older than the active window",
  );
}, 30_000);

it('writes no event over its serialized limit: the session opens unlogged and nothing is written', () => {
  const kits = Array.from({ length: 4000 }, (_, i) => ({
    id: `inventarch/kit-${i}-${'k'.repeat(40)}`,
    version: '1.0.0',
    origin: 'home',
  })) as unknown as Kit[];
  open();
  const before = state();
  const session = open({ kits });
  const refusal = session.unlogged!;
  // However long the rest, the briefing keeps the line that says the start was not logged.
  expect(session.briefing).toContain("This session's start was not logged (IA-CORE-SESSION-LIMIT)");
  expect(session.briefing.length).toBeLessThanOrEqual(BRIEFING_LIMIT);
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toContain(String(SESSION_EVENT_LIMIT));
  expect(state()).toEqual(before);
  // The next session, of an ordinary size, opens.
  expect(open().sessionId).toMatch(/^[0-9a-f-]{36}$/);
});

it('expires the oldest logs past the active window to keep the IA home within its file cap', () => {
  const names = earlier(SESSION_RETENTION.homeFiles, 2 * DAY);
  // Each session's log is dated at the test's clock, whatever the machine's says.
  const dated = (session: { readonly sessionId: string }) => {
    utimesSync(join(logs, `${session.sessionId}.jsonl`), now, now);
    return session;
  };
  const session = dated(open());
  const kept = readdirSync(logs);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
  expect(kept).toContain(`${session.sessionId}.jsonl`);
  expect(kept).not.toContain(names[0]);
  expect(kept).toContain(names[1]);
  // Repeated sessions stay within the cap, each expiring the next oldest.
  for (let i = 0; i < 5; i++) dated(open());
  expect(readdirSync(logs)).toHaveLength(SESSION_RETENTION.homeFiles);
  expect(readdirSync(logs)).not.toContain(names[5]);
}, 30_000);

it('expires by bytes as well as by files', () => {
  const big = Math.floor(SESSION_RETENTION.homeBytes / 2);
  const [older, newer] = earlier(2, 2 * DAY, big);
  open();
  expect(existsSync(join(logs, older!))).toBe(false);
  expect(existsSync(join(logs, newer!))).toBe(true);
});

it('never expires a log written within the active window, and opens unlogged, changing nothing, when only those would make room', () => {
  earlier(SESSION_RETENTION.homeFiles, 0);
  const before = state();
  const refusal = notLogged(() => open());
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toMatch(/active window/);
  expect(state()).toEqual(before);
  // Once the window has passed, the oldest gives way.
  expect(open({}, new Date(now.getTime() + SESSION_RETENTION.activeMs + 60_000)).sessionId).toBeTruthy();
  expect(readdirSync(logs)).toHaveLength(SESSION_RETENTION.homeFiles);
}, 30_000);

it("never expires one of the writing client's own logs, however old", () => {
  const client = sessionClient();
  const own = open({ client }, new Date(now.getTime() - 3 * DAY));
  const ownLog = `${own.sessionId}.jsonl`;
  utimesSync(join(logs, ownLog), new Date(now.getTime() - 3 * DAY), new Date(now.getTime() - 3 * DAY));
  const names = earlier(SESSION_RETENTION.homeFiles - 1, 2 * DAY);
  open({ client });
  const kept = readdirSync(logs);
  expect(kept).toContain(ownLog);
  expect(kept).not.toContain(names[0]);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
}, 30_000);

it('opens unlogged, removing nothing, when removing every log past the window would still not make room', () => {
  const old = earlier(2, 2 * DAY, 1024);
  const big = join(logs, 'active-big.jsonl');
  writeFileSync(big, 'b'.repeat(SESSION_RETENTION.homeBytes - 100) + '\n');
  utimesSync(big, now, now);
  const before = state();
  expect(notLogged(() => open())).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(state()).toEqual(before);
  for (const name of old) expect(existsSync(join(logs, name))).toBe(true);
});

it('caps the sessions one client logs: one more opens unlogged without writing, and a new client logs again', () => {
  // The published budget, pinned apart from the code that applies it.
  expect(SESSION_EVENT_LIMIT).toBe(65_536);
  expect(SESSION_RETENTION).toEqual({
    homeFiles: 1_024,
    homeBytes: 16_777_216,
    clientSessions: 256,
    clientBytes: 4_194_304,
    activeMs: 86_400_000,
  });
  const client = sessionClient();
  for (let i = 0; i < SESSION_RETENTION.clientSessions; i++) open({ client });
  const before = state();
  const capped = notLogged(() => open({ client }));
  expect(capped).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  // The session opened: what the client cannot do is log it.
  expect(capped.message).toContain('restart it to log more');
  expect(state()).toEqual(before);
  expect(open({ client: sessionClient() }).sessionId).toBeTruthy();
}, 30_000);

it('caps the bytes one client writes, counting appended events', () => {
  const client = sessionClient();
  const session = open({ client });
  const event = { event: 'note', text: 'n'.repeat(60 * 1024) };
  // Measured apart from the writer: the start line as it lies in the log, then each event's serialized line.
  const start = lstatSync(join(logs, `${session.sessionId}.jsonl`)).size;
  let written = start;
  const size = Buffer.byteLength(JSON.stringify({ sessionId: session.sessionId, ...event }) + '\n');
  let appended = 0;
  while (written + size <= 4_194_304) {
    appendSessionEvent(home, session.sessionId, event, client, now);
    written += size;
    appended += 1;
  }
  expect(appended).toBe(Math.floor((4_194_304 - start) / size));
  expect(client.bytes).toBe(written);
  expect(lstatSync(join(logs, `${session.sessionId}.jsonl`)).size).toBe(written);
  const before = state();
  expect(refused(() => appendSessionEvent(home, session.sessionId, event, client, now))).toMatchObject({
    code: 'IA-CORE-SESSION-LIMIT',
  });
  expect(state()).toEqual(before);
});

/** Whether this machine grants file links: Windows does only with a privilege (Developer Mode or elevation). */
const fileLinks = (() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ia-session-probe-')));
  try {
    writeFileSync(join(base, 'target'), '');
    symlinkSync(join(base, 'target'), join(base, 'link'), 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
})();

it.skipIf(!fileLinks)(
  'neither counts, follows nor removes a link among the logs, however old it looks',
  () => {
    const outside = join(dir, 'outside.jsonl');
    writeFileSync(outside, 'outside\n');
    const names = earlier(SESSION_RETENTION.homeFiles - 1, 2 * DAY);
    // A link to a log the folder lists: the open (or, where opens follow links, the name check) refuses it.
    const listed = names.at(-1)!,
      listedBytes = readFileSync(join(logs, listed));
    symlinkSync(join(logs, listed), join(logs, 'alias.jsonl'), 'file');
    expect(refused(() => appendSessionEvent(home, 'alias', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
    });
    expect(readFileSync(join(logs, listed)).equals(listedBytes)).toBe(true);
    const link = join(logs, 'linked.jsonl');
    symlinkSync(outside, link, 'file');
    const ancient = new Date(now.getTime() - 30 * DAY);
    lutimesSync(link, ancient, ancient);
    open();
    open();
    // An event for the session the link is named after is refused, and goes through no link.
    expect(refused(() => appendSessionEvent(home, 'linked', { event: 'note' }, undefined, now))).toMatchObject({
      code: 'IA-CORE-SESSION-UNSAFE',
    });
    expect(readFileSync(outside, 'utf8')).toBe('outside\n');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(logs).filter((name) => name !== 'linked.jsonl' && name !== 'alias.jsonl')).toHaveLength(
      SESSION_RETENTION.homeFiles,
    );
  },
  30_000,
);

it('opens a session it cannot log while another process holds the sessions folder past the wait, and says so', () => {
  const lock = join(logs, '.lock');
  mkdirSync(lock, { recursive: true });
  const before = state();
  const session = open();
  expect(session.sessionId).toBeTruthy();
  // Nothing is written, and the session carries the refusal its start met, the lock to remove included.
  expect(session.unlogged).toMatchObject({ code: 'IA-CORE-SESSION-LOCKED' });
  expect(session.unlogged?.message).toContain(`remove ${lock}`);
  expect(session.briefing).toContain('was not logged');
  expect(state()).toEqual(before);
}, 30_000);

it('still refuses to open a session whose log it cannot write safely', () => {
  mkdirSync(home, { recursive: true });
  writeFileSync(logs, 'not a folder');
  expect(refused(() => open())).toMatchObject({ code: 'IA-CORE-SESSION-UNSAFE' });
});

it('expires a log dated ahead of the clock as it would one as far behind it', () => {
  const ahead = earlier(SESSION_RETENTION.homeFiles, -400 * DAY);
  appendSessionEvent(home, 'later', { event: 'note' }, undefined, now);
  const kept = readdirSync(logs);
  expect(kept).toContain('later.jsonl');
  expect(kept).not.toContain(ahead[0]);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
}, 30_000);

it('keeps a log dated just ahead of the clock as recent', () => {
  earlier(SESSION_RETENTION.homeFiles, -60 * 60 * 1000);
  const before = state();
  expect(refused(() => appendSessionEvent(home, 'soon', { event: 'note' }, undefined, now))).toMatchObject({
    code: 'IA-CORE-SESSION-LIMIT',
  });
  expect(state()).toEqual(before);
}, 30_000);
