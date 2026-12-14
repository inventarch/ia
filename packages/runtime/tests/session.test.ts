import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
/** Every file under the sessions folder with its bytes' digest, so a refusal can be shown to change nothing. */
const state = (): Record<string, string> =>
  existsSync(logs)
    ? Object.fromEntries(
        readdirSync(logs)
          .sort()
          .map((name) => [
            name,
            createHash('sha256')
              .update(readFileSync(join(logs, name)))
              .digest('hex'),
          ]),
      )
    : {};
/** `count` earlier session logs of `bytes` each, written `age` milliseconds before `now`, oldest first. */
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

it('refuses an event over its serialized limit and writes nothing', () => {
  const kits = Array.from({ length: 4000 }, (_, i) => ({
    id: `inventarch/kit-${i}-${'k'.repeat(40)}`,
    version: '1.0.0',
    origin: 'home',
  })) as unknown as Kit[];
  open();
  const before = state();
  const refusal = refused(() => open({ kits }));
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toContain(String(SESSION_EVENT_LIMIT));
  expect(state()).toEqual(before);
  // The next session, of an ordinary size, opens.
  expect(open().sessionId).toMatch(/^[0-9a-f-]{36}$/);
});

it('expires the oldest logs past the active window to keep the IA home within its file cap', () => {
  const names = earlier(SESSION_RETENTION.homeFiles, 2 * DAY);
  const session = open();
  const kept = readdirSync(logs);
  expect(kept).toHaveLength(SESSION_RETENTION.homeFiles);
  expect(kept).toContain(`${session.sessionId}.jsonl`);
  expect(kept).not.toContain(names[0]);
  expect(kept).toContain(names[1]);
  // Repeated sessions stay within the cap, each expiring the next oldest.
  for (let i = 0; i < 5; i++) open();
  expect(readdirSync(logs)).toHaveLength(SESSION_RETENTION.homeFiles);
  expect(readdirSync(logs)).not.toContain(names[5]);
});

it('expires by bytes as well as by files', () => {
  const big = Math.floor(SESSION_RETENTION.homeBytes / 2);
  const [older, newer] = earlier(2, 2 * DAY, big);
  open();
  expect(existsSync(join(logs, older!))).toBe(false);
  expect(existsSync(join(logs, newer!))).toBe(true);
});

it('never expires a log written within the active window, and refuses without changing anything when only those would make room', () => {
  earlier(SESSION_RETENTION.homeFiles, 0);
  const before = state();
  const refusal = refused(() => open());
  expect(refusal).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(refusal.message).toMatch(/active window/);
  expect(state()).toEqual(before);
  // Once the window has passed, the oldest gives way.
  expect(open({}, new Date(now.getTime() + SESSION_RETENTION.activeMs + 60_000)).sessionId).toBeTruthy();
  expect(readdirSync(logs)).toHaveLength(SESSION_RETENTION.homeFiles);
});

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
});

it('refuses without removing anything when removing every log past the window would still not make room', () => {
  const old = earlier(2, 2 * DAY, 1024);
  const big = join(logs, 'active-big.jsonl');
  writeFileSync(big, 'b'.repeat(SESSION_RETENTION.homeBytes - 100) + '\n');
  const before = state();
  expect(refused(() => open())).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(state()).toEqual(before);
  for (const name of old) expect(existsSync(join(logs, name))).toBe(true);
});

it('caps the sessions one client opens, refuses one more without writing, and a new client opens again', () => {
  const client = sessionClient();
  for (let i = 0; i < SESSION_RETENTION.clientSessions; i++) open({ client });
  const before = state();
  expect(refused(() => open({ client }))).toMatchObject({ code: 'IA-CORE-SESSION-LIMIT' });
  expect(state()).toEqual(before);
  expect(open({ client: sessionClient() }).sessionId).toBeTruthy();
});

it('caps the bytes one client writes, counting appended events', () => {
  const client = sessionClient();
  const session = open({ client });
  const event = { event: 'note', text: 'n'.repeat(60 * 1024) };
  const size = Buffer.byteLength(JSON.stringify({ sessionId: session.sessionId, ...event }) + '\n');
  let appended = 0;
  while (client.bytes + size <= SESSION_RETENTION.clientBytes) {
    appendSessionEvent(home, session.sessionId, event, client, now);
    appended += 1;
  }
  expect(appended).toBeGreaterThan(60);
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

it.skipIf(!fileLinks)('neither counts, follows nor removes a link among the logs, however old it looks', () => {
  const outside = join(dir, 'outside.jsonl');
  writeFileSync(outside, 'outside\n');
  earlier(SESSION_RETENTION.homeFiles - 1, 2 * DAY);
  const link = join(logs, 'linked.jsonl');
  symlinkSync(outside, link, 'file');
  const ancient = new Date(now.getTime() - 30 * DAY);
  lutimesSync(link, ancient, ancient);
  open();
  open();
  expect(readFileSync(outside, 'utf8')).toBe('outside\n');
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readdirSync(logs).filter((name) => name !== 'linked.jsonl')).toHaveLength(SESSION_RETENTION.homeFiles);
});
