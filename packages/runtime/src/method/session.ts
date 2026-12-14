import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MethodError } from './errors.js';
import { homeFolder } from './kits.js';
import type { Kit, KitOrigin } from './kits.js';
import { RESTORE_NEEDED, STORE } from './installed-kits.js';
import type { LockedKit } from './installed-kits.js';
import { samePath } from './registry.js';

/**
 * A public session: one id, a line per event in `<IA home>/sessions-v1/<id>.jsonl`, and the briefing a host shows at
 * the start (at most `BRIEFING_LIMIT` characters): the workspace, the kits, the three lanes and the task pin last
 * written for this workspace. A claim is advisory: recorded, never fenced. Fenced claims, judging and sealing are
 * private governance's.
 */
export const BRIEFING_LIMIT = 2500;
/** The legacy folder name; the authoritative folder is `homeFolder(home, 'sessions')`. */
export const SESSION_DIRECTORY = 'sessions-v1';
/** The three lanes, in the order a briefing names them. */
export const LANES = ['work', 'knowledge', 'delivery'] as const;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A session log's file name: a session id and `.jsonl`. Nothing else in the folder is counted, read or removed. */
const SESSION_LOG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.jsonl$/;
/** The longest workspace-relative path a claim may name, as the door's `ia_session` schema advertises. */
export const CLAIM_PATH_LIMIT = 1024;
/** The most bytes one event may take in its session log, serialized as one JSON line with its newline. */
export const SESSION_EVENT_LIMIT = 64 * 1024;
/**
 * The storage budget of the session logs. An IA home keeps at most `homeFiles` logs and `homeBytes` bytes of them; to
 * make room for an event, the oldest logs last written before `activeMs` ago are removed, never one written since, nor
 * one of the writing client's own sessions. One client (a door process, for the MCP client it serves) opens at most
 * `clientSessions` sessions and writes at most `clientBytes` bytes. An event that cannot fit refuses before anything is
 * removed or written.
 */
export const SESSION_RETENTION = Object.freeze({
  homeFiles: 1024,
  homeBytes: 16 * 1024 * 1024,
  clientSessions: 256,
  clientBytes: 4 * 1024 * 1024,
  activeMs: 24 * 60 * 60 * 1000,
});
/** What one client has written to the session logs; its writer keeps one for as long as it serves that client. */
export interface SessionClient {
  sessions: number;
  bytes: number;
  readonly own: Set<string>;
}
export const sessionClient = (): SessionClient => ({ sessions: 0, bytes: 0, own: new Set() });
const limited = (message: string): MethodError => new MethodError(message, 'IA-CORE-SESSION-LIMIT');

export interface SessionKit {
  readonly kit: string;
  readonly version: string | null;
  readonly source: KitOrigin;
}
export interface SessionPin {
  readonly task: string;
  readonly key: string;
  readonly revision: number;
}
/** The kits the workspace lock installs that its store lacks, so the workspace needs `ia restore` (contract C7b). */
export interface SessionRestore {
  readonly kits: readonly string[];
  readonly message: string;
}
export interface SessionClaim {
  readonly path: string;
  readonly mode: 'read' | 'write';
}
export interface Session {
  readonly sessionId: string;
  readonly root: string;
  readonly workspace: string | null;
  readonly kits: readonly SessionKit[];
  readonly lanes: readonly string[];
  readonly pin?: SessionPin;
  /** Present only when the workspace lock installs kits its store lacks. */
  readonly restore?: SessionRestore;
  readonly briefing: string;
}

/** The restore notice for kits the lock installs that the store lacks, or none. */
export const sessionRestore = (missing: readonly LockedKit[]): SessionRestore | undefined =>
  missing.length === 0
    ? undefined
    : {
        kits: missing.map((kit) => `${kit.id}@${kit.version}`),
        message: `The lock installs ${missing.map((kit) => `${kit.id}@${kit.version} (from ${kit.package})`).join(', ')}, which ${STORE} does not hold: ${RESTORE_NEEDED} in this workspace to install them.`,
      };
export const sessionKits = (kits: readonly Kit[]): SessionKit[] =>
  kits.map((kit) => ({ kit: kit.id, version: kit.latest?.version ?? kit.version ?? null, source: kit.origin }));

/** The task pin most recently written for the workspace at root, under `<IA home>/work-v1/<project>/<task>/`. */
export function currentPin(home: string, root: string): SessionPin | undefined {
  const work = homeFolder(home, 'work');
  if (!existsSync(work)) return undefined;
  let found: { pin: SessionPin; at: number } | undefined;
  for (const project of readdirSync(work)) {
    const projectDir = join(work, project);
    if (!statSync(projectDir).isDirectory()) continue;
    for (const task of readdirSync(projectDir)) {
      const path = join(projectDir, task, 'binding.json');
      if (!existsSync(path)) continue;
      let pin: { workspace?: { root?: string }; revision?: number; keys?: Record<string, unknown> };
      try {
        pin = JSON.parse(readFileSync(path, 'utf8')) as typeof pin;
      } catch {
        continue;
      }
      const keys = Object.keys(pin.keys ?? {});
      if (!pin.workspace?.root || !samePath(pin.workspace.root, root) || keys.length === 0) continue;
      const at = statSync(path).mtimeMs;
      if (found === undefined || at > found.at)
        found = { pin: { task: `${project}/${task}`, key: keys.at(-1)!, revision: pin.revision ?? 0 }, at };
    }
  }
  return found?.pin;
}

/** The briefing: who, what is carried, how to ask, and where the task stands, cut to `BRIEFING_LIMIT`. */
export function briefing(session: Omit<Session, 'briefing' | 'sessionId'>): string {
  const lines = [
    `IA workspace ${session.workspace ?? '(no @workspace)'} at ${session.root}.`,
    `Kits: ${session.kits.length ? session.kits.map((kit) => `${kit.kit}@${kit.version ?? '?'} (${kit.source})`).join(', ') : 'none found'}.`,
    // Kits the lock installs but the store lacks are said before the lanes, never left as a shorter list.
    ...(session.restore === undefined ? [] : [`Kits not restored: ${session.restore.message}`]),
    `Lanes: ${session.lanes.map((lane) => `ia:${lane}`).join(', ')}. For a task, pick the lane, call ia_catalogue {lane} and map the request to one item's key, then call ia_method {key} and follow the packet it returns.`,
    session.pin
      ? `Current pin: task ${session.pin.task}, ${session.pin.key}, revision ${session.pin.revision}. After a context loss, call ia_method {key: "${session.pin.key}"} with that task to re-read it.`
      : 'No task pin is recorded for this workspace yet.',
  ];
  const text = lines.join('\n');
  return text.length <= BRIEFING_LIMIT ? text : `${text.slice(0, BRIEFING_LIMIT - 1)}…`;
}

/** Opens a session: its id, briefing and first log line. A parent names the session that started this one. */
export function openSession(
  home: string,
  context: {
    readonly root: string;
    readonly workspace: string | null;
    readonly kits: readonly Kit[];
    /** The kits the lock installs that the store lacks, as `workspaceKits` reported them. */
    readonly missing?: readonly LockedKit[];
    /** A restore notice the caller already has, such as an installation that needs restoring before it opens. */
    readonly restore?: SessionRestore;
    readonly parent?: string;
    readonly claim?: SessionClaim;
    /** The client this session is opened for, whose budget it counts against; none is counted without one. */
    readonly client?: SessionClient;
  },
  now: Date = new Date(),
): Session {
  if (context.parent !== undefined && !SESSION_ID.test(context.parent))
    throw new MethodError(`parent must be a session id: ${context.parent}`, 'IA-CORE-USAGE');
  if (context.claim !== undefined && !['read', 'write'].includes(context.claim.mode))
    throw new MethodError('a claim mode is read or write', 'IA-CORE-USAGE');
  if (
    context.claim !== undefined &&
    (typeof context.claim.path !== 'string' ||
      context.claim.path.length === 0 ||
      context.claim.path.length > CLAIM_PATH_LIMIT ||
      isAbsolute(context.claim.path))
  )
    throw new MethodError(
      `a claim path is workspace-relative, of 1 to ${CLAIM_PATH_LIMIT} characters`,
      'IA-CORE-USAGE',
    );
  const sessionId = randomUUID();
  const pin = currentPin(home, context.root);
  const restore = context.restore ?? sessionRestore(context.missing ?? []);
  const body = {
    root: context.root,
    workspace: context.workspace,
    kits: sessionKits(context.kits),
    lanes: [...LANES],
    ...(pin === undefined ? {} : { pin }),
    ...(restore === undefined ? {} : { restore }),
  };
  const session: Session = { sessionId, ...body, briefing: briefing(body) };
  appendSessionEvent(
    home,
    sessionId,
    {
      event: 'start',
      at: now.toISOString(),
      ...(context.parent === undefined ? {} : { parent: context.parent }),
      ...body,
      ...(context.claim === undefined ? {} : { claim: { ...context.claim, advisory: true } }),
    },
    context.client,
    now,
  );
  return session;
}

interface SessionLog {
  readonly name: string;
  readonly bytes: number;
  readonly written: number;
}
/** The session logs in `dir`, by name, size and last write: regular files with a session log's name, nothing else. */
function sessionLogs(dir: string): SessionLog[] {
  const logs: SessionLog[] = [];
  for (const name of readdirSync(dir)) {
    if (!SESSION_LOG.test(name)) continue;
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (stat?.isFile() === true) logs.push({ name, bytes: stat.size, written: stat.mtimeMs });
  }
  return logs;
}

/**
 * Appends one event line to a session's log, within the storage budget (`SESSION_EVENT_LIMIT`, `SESSION_RETENTION`):
 * the client's, when one is given, and the IA home's, making room by removing the oldest logs past the active window.
 * An event that cannot fit refuses IA-CORE-SESSION-LIMIT before anything is removed or written.
 */
export function appendSessionEvent(
  home: string,
  sessionId: string,
  event: Record<string, unknown>,
  client?: SessionClient,
  now: Date = new Date(),
): string {
  if (!SESSION_ID.test(sessionId)) throw new MethodError(`not a session id: ${sessionId}`, 'IA-CORE-USAGE');
  const line = JSON.stringify({ sessionId, ...event }) + '\n',
    bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > SESSION_EVENT_LIMIT)
    throw limited(
      `a session event takes ${bytes} bytes; at most ${SESSION_EVENT_LIMIT} are written, and nothing was written`,
    );
  const name = `${sessionId}.jsonl`,
    opens = client !== undefined && !client.own.has(sessionId);
  if (client !== undefined && opens && client.sessions + 1 > SESSION_RETENTION.clientSessions)
    throw limited(
      `this client has opened ${client.sessions} sessions, the most one client opens; restart it to open more`,
    );
  if (client !== undefined && client.bytes + bytes > SESSION_RETENTION.clientBytes)
    throw limited(
      `this client has written ${client.bytes} bytes of session logs and may write ${SESSION_RETENTION.clientBytes}; restart it to write more`,
    );
  const dir = homeFolder(home, 'sessions');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory())
    throw limited(`${dir} is not a directory; remove the link or file there so session logs can be written`);
  const logs = sessionLogs(dir),
    exists = logs.some((log) => log.name === name);
  let files = logs.length + (exists ? 0 : 1),
    total = logs.reduce((sum, log) => sum + log.bytes, 0) + bytes;
  // The oldest first; a log written within the active window, or one of this client's sessions, is never removed.
  const removable = logs
    .filter(
      (log) =>
        log.name !== name &&
        now.getTime() - log.written >= SESSION_RETENTION.activeMs &&
        !client?.own.has(log.name.slice(0, -'.jsonl'.length)),
    )
    .sort((a, b) => a.written - b.written || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const remove: SessionLog[] = [];
  for (const log of removable) {
    if (files <= SESSION_RETENTION.homeFiles && total <= SESSION_RETENTION.homeBytes) break;
    remove.push(log);
    files -= 1;
    total -= log.bytes;
  }
  if (files > SESSION_RETENTION.homeFiles || total > SESSION_RETENTION.homeBytes)
    throw limited(
      `the IA home keeps at most ${SESSION_RETENTION.homeFiles} session logs and ${SESSION_RETENTION.homeBytes} bytes of them, and every log that would make room was written within the active window of ${SESSION_RETENTION.activeMs / 3_600_000} hours; nothing was removed or written. Remove old logs from ${dir}, or open the session later`,
    );
  for (const log of remove)
    try {
      unlinkSync(join(dir, log.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  const path = join(dir, name);
  appendFileSync(path, line);
  if (client !== undefined) {
    if (opens) client.sessions += 1;
    client.own.add(sessionId);
    client.bytes += bytes;
  }
  return path;
}
