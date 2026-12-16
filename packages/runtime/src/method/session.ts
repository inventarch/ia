import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { BigIntStats, Dir, Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MethodError, objectAt } from './errors.js';
import { takeFolderLock } from './folder-lock.js';
import { homeFolder } from './kits.js';
import type { Kit, KitOrigin } from './kits.js';
import { RESTORE_NEEDED, STORE } from './installed-kits.js';
import type { LockedKit } from './installed-kits.js';
import { PIN_SCAN_LIMITS, pinProject, projectOf, readBounded } from './pin.js';
import { identical, workspaceIdentity } from './workspace-identity.js';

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
/**
 * The sessions folder's lock, a folder in it that a writer holds while it opens the log, counts the logs, sets aside,
 * appends and removes (`takeFolderLock`, by the task pin lock's rule), so writers in other processes take turns.
 */
const SESSION_LOCK = '.lock';
/**
 * The longest workspace-relative path a claim may name, in characters as the door's `ia_session` schema advertises them
 * (JSON Schema `maxLength`, which counts Unicode code points).
 */
export const CLAIM_PATH_LIMIT = 1024;
/** The most bytes one event may take in its session log, serialized as one JSON line with its newline. */
export const SESSION_EVENT_LIMIT = 64 * 1024;
/**
 * The storage budget of the session logs. An IA home keeps at most `homeFiles` logs and `homeBytes` bytes of them; to
 * make room for an event, the oldest logs last written before `activeMs` ago are removed, never one written since, nor
 * one of the writing client's own sessions, nor the log being written, nor one the volume reports no identity for.
 * Writers take turns under the sessions folder's lock. One client (a door process, for the MCP client it serves) opens
 * at most `clientSessions` sessions and writes at most `clientBytes` bytes. An event that cannot fit refuses before any
 * log is removed or written.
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
/** The clock a writer is given, which decides what is recent: a valid time, or IA-CORE-USAGE before anything is done. */
function checkedNow(now: unknown): Date {
  if (!(now instanceof Date) || Number.isNaN(now.getTime()))
    throw new MethodError('a session clock is a valid date', 'IA-CORE-USAGE');
  return now;
}
const unsafe = (message: string): MethodError => new MethodError(message, 'IA-CORE-SESSION-UNSAFE');

/** Whether `text` holds at most `limit` characters counted as JSON Schema `maxLength` counts them, in code points. */
function withinCodePoints(text: string, limit: number): boolean {
  if (text.length <= limit) return true;
  if (text.length > 2 * limit) return false;
  let count = 0;
  for (const _ of text) if (++count > limit) return false;
  return true;
}
/** Whether a path, split into segments at `separators`, climbs above the folder it starts in through `..`. */
function climbs(path: string, separators: RegExp): boolean {
  let depth = 0;
  for (const segment of path.split(separators))
    if (segment === '..') {
      if (--depth < 0) return true;
    } else if (segment !== '' && segment !== '.') depth += 1;
  return false;
}
/**
 * Whether a path leaves the workspace however a platform reads it, lexically (a claim path is recorded, never opened):
 * rooted (`/x`, `\x`, `\\server\share`, a drive letter and a separator), drive-qualified (`C:x`, which Windows reads on
 * that drive), or climbing above the root through `..` as POSIX reads it (only `/` separates) or as Windows does
 * (`\` too).
 */
function leaves(path: string): boolean {
  if (isAbsolute(path) || /^[\\/]/.test(path) || /^[A-Za-z]:/.test(path)) return true;
  return climbs(path, /\//) || climbs(path, /[\\/]/);
}
/**
 * A claim as a session records it, or IA-CORE-USAGE: a path relative to the workspace root that stays inside it, of 1
 * to `CLAIM_PATH_LIMIT` characters counted in code points as the door's schema counts them, and a mode, read or write.
 * The door, `openSession` and `appendSessionEvent` all check a claim with it, so none writes a claim another would refuse.
 */
export function sessionClaim(claim: unknown): SessionClaim {
  const value = objectAt(claim),
    path = value?.['path'],
    mode = value?.['mode'];
  if (typeof path !== 'string' || path.length === 0 || !withinCodePoints(path, CLAIM_PATH_LIMIT) || leaves(path))
    throw new MethodError(
      `a claim path is relative to the workspace root and stays inside it, of 1 to ${CLAIM_PATH_LIMIT} characters (Unicode code points)`,
      'IA-CORE-USAGE',
    );
  if (mode !== 'read' && mode !== 'write') throw new MethodError('a claim mode is read or write', 'IA-CORE-USAGE');
  return { path, mode };
}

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
/** The refusal a session's start met when the session opened without logging it. */
export interface SessionUnlogged {
  readonly code: 'IA-CORE-SESSION-LIMIT' | 'IA-CORE-SESSION-LOCKED';
  readonly message: string;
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
  /**
   * Present only when the session opened without logging its start: the event would not fit the log budget, or another
   * process held the sessions folder's lock past the wait. The message says why, and what makes room.
   */
  readonly unlogged?: SessionUnlogged;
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

/** Up to `limit` names in a folder; none when it cannot be listed. */
function* entries(folder: string, limit: number): Generator<string> {
  let listing: Dir | undefined;
  try {
    listing = opendirSync(folder);
    for (let seen = 0; seen < limit; seen++) {
      const entry = listing.readSync();
      if (entry === null) return;
      yield entry.name;
    }
  } catch {
    return;
  } finally {
    listing?.closeSync();
  }
}
/** What is at a path itself, a link included; undefined when that cannot be told. */
function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The task pin most recently written for the workspace at root, under `<IA home>/work-v1/<project>/<task>/`, whatever
 * project it is under: the workspace's own keyed project is read first, and its pin of a task stands for the one the
 * folder-name project may still hold. It writes nothing, waits for no lock, and skips whatever is not a pin in a real
 * folder; `PIN_SCAN_LIMITS` bounds how much it looks at.
 */
export function currentPin(home: string, root: string): SessionPin | undefined {
  const workspace = workspaceIdentity(root);
  if (workspace === undefined) return undefined;
  const work = homeFolder(home, 'work');
  const keyed = pinProject(workspace.real),
    named = projectOf(workspace.real);
  const owners = new Map<string, boolean>();
  const owned = (pinned: string): boolean => {
    let own = owners.get(pinned);
    if (own === undefined) {
      const found = workspaceIdentity(pinned);
      own = found !== undefined && identical(found, workspace);
      owners.set(pinned, own);
    }
    return own;
  };
  const keyedTasks = new Set<string>();
  let found: { pin: SessionPin; at: number } | undefined;
  let tasks = PIN_SCAN_LIMITS.tasks;
  const scan = (project: string): void => {
    if (!entryAt(join(work, project))?.isDirectory()) return;
    for (const task of entries(join(work, project), tasks)) {
      tasks--;
      if (project === named && keyedTasks.has(task)) continue;
      const folder = join(work, project, task),
        path = join(folder, 'binding.json');
      const file = entryAt(folder)?.isDirectory() ? entryAt(path) : undefined;
      const bytes = file?.isFile() ? readBounded(path, PIN_SCAN_LIMITS.pinBytes) : undefined;
      if (bytes === undefined) continue;
      let pin: { workspace?: { root?: string }; revision?: number; keys?: Record<string, unknown> } | null;
      try {
        pin = JSON.parse(bytes.toString('utf8')) as typeof pin;
      } catch {
        continue;
      }
      const key = Object.keys(pin?.keys ?? {}).at(-1);
      if (key === undefined || !pin?.workspace?.root || !owned(pin.workspace.root)) continue;
      if (project === keyed) keyedTasks.add(task);
      const at = file!.mtimeMs;
      if (found === undefined || at > found.at)
        found = { pin: { task: `${project}/${task}`, key, revision: pin.revision ?? 0 }, at };
    }
  };
  scan(keyed);
  for (const project of entries(work, PIN_SCAN_LIMITS.projects)) if (project !== keyed) scan(project);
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
  // A start that was not logged is said last and kept whole: the rest is cut to leave room for it.
  const note =
    session.unlogged === undefined
      ? ''
      : `\nThis session's start was not logged (${session.unlogged.code}): ${session.unlogged.message}`;
  const room = BRIEFING_LIMIT - note.length;
  const all = (text.length <= room ? text : `${text.slice(0, Math.max(0, room - 1))}…`) + note;
  return all.length <= BRIEFING_LIMIT ? all : `${all.slice(0, BRIEFING_LIMIT - 1)}…`;
}

/**
 * Opens a session: its id, briefing and first log line. A parent names the session that started this one. A start the
 * log budget has no room for, or that waits past `LOCK_WAIT_MS` for another process's lock, is not logged, and the
 * session opens anyway, its `unlogged` saying why; any other refusal, an unsafe log or sessions folder included, refuses
 * the session.
 */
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
  checkedNow(now);
  if (context.parent !== undefined && !SESSION_ID.test(context.parent))
    throw new MethodError(`parent must be a session id: ${context.parent}`, 'IA-CORE-USAGE');
  const claim = context.claim === undefined ? undefined : sessionClaim(context.claim);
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
  try {
    appendSessionEvent(
      home,
      sessionId,
      {
        event: 'start',
        at: now.toISOString(),
        ...(context.parent === undefined ? {} : { parent: context.parent }),
        ...body,
        ...(claim === undefined ? {} : { claim: { ...claim, advisory: true } }),
      },
      context.client,
      now,
    );
  } catch (error) {
    const code = error instanceof MethodError ? error.code : undefined;
    if (code !== 'IA-CORE-SESSION-LIMIT' && code !== 'IA-CORE-SESSION-LOCKED') throw error;
    // Nothing in production reads the log back, so a full budget or a held lock costs the line, not the session.
    const unlogged: SessionUnlogged = { code, message: (error as MethodError).message };
    return { sessionId, ...body, unlogged, briefing: briefing({ ...body, unlogged }) };
  }
  return { sessionId, ...body, briefing: briefing(body) };
}

interface SessionLog {
  readonly name: string;
  readonly bytes: number;
  readonly written: number;
  readonly stat: BigIntStats;
}
/** The inode a volume reports, besides 0, for a file it cannot identify: all ones, which Node's bigint stats read as -1. */
const NO_INODE = (1n << 64n) - 1n;
/**
 * Whether the volume identifies a file: its inode, read as the unsigned 64-bit number it is, is neither 0 nor all ones.
 * Where it is either, two files can share one identity, so nothing is written through that file or removed as it.
 */
function identified(stat: BigIntStats): boolean {
  const ino = BigInt.asUintN(64, stat.ino);
  return ino !== 0n && ino !== NO_INODE;
}
/** Whether two looks found one file: the same device and inode, and an inode the volume identifies it by. */
const same = (a: BigIntStats, b: BigIntStats): boolean =>
  identified(a) && identified(b) && a.dev === b.dev && a.ino === b.ino;
const unidentified = (path: string): MethodError =>
  unsafe(
    `${path} is on a volume that reports no identity (inode) for it, so one session log there cannot be told from another; nothing was removed or written. Keep the IA home on a volume that reports file identities (IA_HOME names it)`,
  );
/** The session logs in `dir`: regular files with a session log's name, nothing else, as they stand now. */
function sessionLogs(dir: string): SessionLog[] {
  const logs: SessionLog[] = [];
  for (const name of readdirSync(dir)) {
    if (!SESSION_LOG.test(name)) continue;
    const stat = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
    if (stat?.isFile() === true) logs.push({ name, bytes: Number(stat.size), written: Number(stat.mtimeMs), stat });
  }
  return logs;
}

/**
 * How a session log is opened to append: at its end, never through a final link where the platform can refuse one
 * (O_NOFOLLOW; elsewhere the name is checked against the file opened), never waiting on a FIFO, and never making a
 * terminal the process's own. A new log is created exclusively, so nothing put at its name is followed.
 */
const APPEND =
  constants.O_WRONLY |
  constants.O_APPEND |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOCTTY ?? 0);
const CREATE = APPEND | constants.O_CREAT | constants.O_EXCL;
/** How a log is opened again to cut a failed event's bytes where an append handle may not change its length. */
const REWRITE = APPEND & ~constants.O_APPEND;
interface OpenedLog {
  readonly fd: number;
  readonly created: boolean;
  readonly opened: BigIntStats;
}
/**
 * Opens the log at `path` to append: the regular file there under that one name, or a new one. Anything else there (a
 * folder, a link, a FIFO, a file with a second name), or a file the volume reports no identity for, refuses
 * IA-CORE-SESSION-UNSAFE, and nothing is written through it.
 */
function openLog(path: string): OpenedLog {
  const refused = (what: string) =>
    unsafe(
      `${path} is ${what}, not a session log the IA home holds under one name; nothing was removed or written. Remove it, and the session's events can be written`,
    );
  // An open that failed is judged by what is at the name, whatever code the platform gave: Windows answers a folder
  // opened to write with a permission error, POSIX a link with ELOOP and a FIFO with ENXIO.
  const failed = (error: unknown): unknown => {
    let there: BigIntStats | undefined;
    try {
      there = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    } catch {
      return error;
    }
    if (there === undefined || (there.isFile() && there.nlink === 1n)) return error;
    return refused(
      there.isSymbolicLink()
        ? 'a link'
        : there.isDirectory()
          ? 'a folder'
          : there.isFile()
            ? 'a file with another name'
            : 'not a regular file',
    );
  };
  let fd: number | undefined,
    created = false;
  // One open per attempt, its flags chosen by the attempt: the exclusive create, then the log already there, then the
  // create again when that log was removed meanwhile, at most three creates in all. What an open gives is judged below;
  // what a failed one implied is never trusted.
  for (let create = true, creates = 0; fd === undefined; ) {
    if (create) creates += 1;
    try {
      fd = openSync(path, create ? CREATE : APPEND, 0o666);
      created = create;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (create && code === 'EEXIST') create = false;
      else if (!create && code === 'ENOENT' && creates < 3) create = true;
      else throw failed(error);
    }
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw refused('not a regular file');
    if (opened.nlink !== 1n) throw refused('a file with another name');
    if (!identified(opened)) throw unidentified(path);
    const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (named === undefined || !named.isFile() || !same(named, opened)) throw refused('not the file its name opened');
    return { fd, created, opened };
  } catch (error) {
    if (created) discard(path, fd);
    closeSync(fd);
    throw error;
  }
}
/**
 * Removes a log this writer created, once nothing is to be written to it, if its name still names that file; one the
 * volume reports no identity for stays, since nothing proves the file at its name is the one created.
 */
function discard(path: string, fd: number): void {
  try {
    const opened = fstatSync(fd, { bigint: true }),
      named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (named !== undefined && same(named, opened)) unlinkSync(path);
  } catch {
    // The refusal or failure that led here is what the caller is told.
  }
}

/**
 * Cuts the bytes a failed event wrote from an existing log, and gives the log back its own time, so a failed event
 * neither protects it from expiry nor makes it expire sooner. Only this writer's bytes are cut, and only while no other
 * has written after them. Windows opens a file to append without the right to change its length, so there the log is
 * opened again to write, without following a link or waiting on a FIFO, and cut only when it is the file opened first.
 */
function cutBack(path: string, log: OpenedLog, wrote: number): void {
  const cut = (fd: number): void => {
    if (fstatSync(fd, { bigint: true }).size !== log.opened.size + BigInt(wrote)) return;
    ftruncateSync(fd, Number(log.opened.size));
    futimesSync(fd, log.opened.atime, log.opened.mtime);
  };
  try {
    cut(log.fd);
    return;
  } catch {
    // An append-only handle: try once more through a handle that may change the length.
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, REWRITE);
    if (same(fstatSync(fd, { bigint: true }), log.opened)) cut(fd);
  } catch {
    // The failure that led here is what the caller is told.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A log set aside to make room: renamed to a session log's name of its own, so one a crash leaves behind still counts. */
interface SetAside {
  readonly entry: SessionLog;
  readonly at: string;
}
/** Puts each log set aside back under its own name, newest first, unless that name has been taken since. */
function putBack(dir: string, aside: readonly SetAside[]): void {
  for (const { entry, at } of [...aside].reverse())
    try {
      if (lstatSync(join(dir, entry.name), { throwIfNoEntry: false }) === undefined)
        renameSync(at, join(dir, entry.name));
    } catch {
      // Left under the name it was set aside as: still a session log, counted and expired as any other.
    }
}

/**
 * Appends one event line to a session's log, within the storage budget (`SESSION_EVENT_LIMIT`, `SESSION_RETENTION`):
 * the client's, when one is given, and the IA home's, making room by removing the oldest logs past the active window.
 * The record is checked as it serializes: its session id is the one given, and a claim it carries is one
 * `sessionClaim` accepts. Then, holding the sessions folder's lock (`SESSION_LOCK`), the writer opens the log, as the
 * regular file its name holds or a new one, and matches it to the logs counted; sets aside the logs that make room,
 * each checked to be the file counted; writes the line through the opened file; and only then removes those logs. A
 * lock another process holds for longer than `LOCK_WAIT_MS` refuses IA-CORE-SESSION-LOCKED, naming it; an event that
 * cannot fit refuses IA-CORE-SESSION-LIMIT; and a log or folder that is not a regular one of the IA home, or that the
 * volume reports no identity for, IA-CORE-SESSION-UNSAFE. On any refusal or failure the logs set aside are put back and
 * the log is left as it was, so no session log is removed or written.
 */
export function appendSessionEvent(
  home: string,
  sessionId: string,
  event: Record<string, unknown>,
  client?: SessionClient,
  now: Date = new Date(),
): string {
  checkedNow(now);
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId))
    throw new MethodError(`not a session id: ${String(sessionId)}`, 'IA-CORE-USAGE');
  // The session id given is the record's, whatever the event holds, and is written first.
  const text: unknown = JSON.stringify(Object.assign({ sessionId }, event, { sessionId }));
  if (typeof text !== 'string') throw new MethodError('a session event serializes to no record', 'IA-CORE-USAGE');
  const line = Buffer.from(`${text}\n`, 'utf8'),
    bytes = line.length;
  if (bytes > SESSION_EVENT_LIMIT)
    throw limited(
      `a session event takes ${bytes} bytes; at most ${SESSION_EVENT_LIMIT} are written, and nothing was written`,
    );
  // Judged as written: a value that serializes differently from how it reads is judged by what it serializes to.
  const record = objectAt(JSON.parse(text));
  if (record?.['sessionId'] !== sessionId)
    throw new MethodError(
      `a session event for ${sessionId} serializes to a record of another session`,
      'IA-CORE-USAGE',
    );
  if (record['claim'] !== undefined) sessionClaim(record['claim']);
  if (client !== undefined && client.bytes + bytes > SESSION_RETENTION.clientBytes)
    throw limited(
      `this client has written ${client.bytes} bytes of session logs and may write ${SESSION_RETENTION.clientBytes}; restart it to write more`,
    );
  const dir = homeFolder(home, 'sessions');
  const notFolder = () =>
    unsafe(`${dir} is not a directory; remove the link or file there so session logs can be written`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    const there = lstatSync(dir, { throwIfNoEntry: false });
    if (there !== undefined && !there.isDirectory()) throw notFolder();
    throw error;
  }
  const folder = lstatSync(dir, { bigint: true });
  if (!folder.isDirectory()) throw notFolder();
  if (!identified(folder)) throw unidentified(dir);
  const lock = join(dir, SESSION_LOCK);
  const mine = takeFolderLock(
    lock,
    () =>
      new MethodError(
        `${lock} is held: another IA process is writing a session event, or one stopped while it held the lock, which no writer takes over; nothing was removed or written. Try again, and if no IA process is writing a session event, remove ${lock}`,
        'IA-CORE-SESSION-LOCKED',
      ),
  );
  if (!identified(mine)) {
    // Just made, but nothing could ever prove it this writer's to let go: removed at once rather than left to stop
    // every later event.
    try {
      rmdirSync(lock);
    } catch {
      // Left in place: the next writer refuses IA-CORE-SESSION-LOCKED, naming it.
    }
    throw unidentified(lock);
  }
  try {
    return appendLocked(dir, folder, sessionId, line, client, now);
  } finally {
    letGo(lock, mine);
  }
}
/** How often a writer tries to remove its lock while the volume refuses for a moment, and how long it waits between. */
const LET_GO_TRIES = 25,
  LET_GO_WAIT_MS = 20;
/**
 * Lets go of the lock this writer took, retried for a moment's refusal, and only while `lock` still names the folder it
 * made: one gone already, as when the sessions folder was replaced meanwhile, is let go, and one another writer made
 * since, in a folder that replaced this one, is left to it. One that still cannot be removed stays, and the next writer
 * refuses, naming it.
 */
function letGo(lock: string, mine: BigIntStats): void {
  for (let tries = 1; ; tries++) {
    try {
      const there = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (there === undefined || !there.isDirectory() || !same(there, mine)) return;
      rmdirSync(lock);
      return;
    } catch (error) {
      // Windows refuses for a moment while another program holds the folder; anything else, or a refusal that lasts,
      // leaves the lock in place, and the next writer refuses IA-CORE-SESSION-LOCKED, naming it.
      const code = (error as NodeJS.ErrnoException).code;
      if (tries >= LET_GO_TRIES || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LET_GO_WAIT_MS);
    }
  }
}
/** The rest of `appendSessionEvent`, while this writer holds the sessions folder's lock. */
function appendLocked(
  dir: string,
  folder: BigIntStats,
  sessionId: string,
  line: Buffer,
  client: SessionClient | undefined,
  now: Date,
): string {
  const bytes = line.length;
  const path = join(dir, `${sessionId}.jsonl`);
  const log = openLog(path);
  const aside: SetAside[] = [];
  let wrote = 0,
    opens = false;
  try {
    const logs = sessionLogs(dir),
      target = logs.find((entry) => same(entry.stat, log.opened));
    // A name the folder lists under another spelling, such as a case alias, is not a log it counts.
    if (target === undefined)
      throw unsafe(
        `${path} opens a file the IA home does not list as a session log; nothing was removed or written. Rename or remove that file`,
      );
    // A client's sessions are the logs it wrote, by the name the folder lists: one log, one session, in any spelling.
    const key = (entry: SessionLog) => entry.name.slice(0, -'.jsonl'.length);
    opens = client !== undefined && !client.own.has(key(target));
    if (client !== undefined && opens && client.sessions + 1 > SESSION_RETENTION.clientSessions)
      throw limited(
        `this client has logged ${client.sessions} sessions, the most one client logs; restart it to log more`,
      );
    let files = logs.length,
      total = logs.reduce((sum, entry) => sum + entry.bytes, 0) + bytes;
    const isOwn = (entry: SessionLog) => client?.own.has(key(entry)) === true;
    // Within the active window either side of the clock: a log dated further ahead, as a clock set back or a restored
    // copy leaves one, is as old as one that far behind, and gives way.
    const isRecent = (entry: SessionLog) => Math.abs(now.getTime() - entry.written) < SESSION_RETENTION.activeMs;
    // The oldest first; the log being written, one written within the active window, the client's own and one the
    // volume reports no identity for (no check once it is set aside could prove it is the one counted) are kept.
    const oldestFirst = (a: SessionLog, b: SessionLog) =>
      a.written - b.written || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const removable = logs
      .filter((entry) => entry !== target && !isRecent(entry) && !isOwn(entry) && identified(entry.stat))
      .sort(oldestFirst);
    const remove: SessionLog[] = [];
    for (const entry of removable) {
      if (files <= SESSION_RETENTION.homeFiles && total <= SESSION_RETENTION.homeBytes) break;
      remove.push(entry);
      files -= 1;
      total -= entry.bytes;
    }
    if (files > SESSION_RETENTION.homeFiles || total > SESSION_RETENTION.homeBytes) {
      const kept = logs.filter((entry) => entry !== target && !remove.includes(entry)),
        // A log the volume reports no identity for is never removed, whatever its age, so it is named apart.
        unknown = kept.filter((entry) => !identified(entry.stat)).sort(oldestFirst),
        known = kept.filter((entry) => identified(entry.stat)),
        recent = known.filter(isRecent),
        recentOwn = recent.filter(isOwn).length,
        ownOld = known.filter((entry) => isOwn(entry) && !isRecent(entry)).length,
        hours = SESSION_RETENTION.activeMs / 3_600_000,
        reasons = [
          ...(recent.length === 0
            ? []
            : [
                `${recent.length} written within the active window of ${hours} hours, removable once older${recentOwn === 0 ? '' : ` (${recentOwn} of them this client's own, which it removes only after it restarts)`}`,
              ]),
          ...(ownOld === 0 ? [] : [`${ownOld} of this client's own sessions, removable once it restarts`]),
          ...(unknown.length === 0
            ? []
            : [
                `${unknown.length} that the volume reports no identity for, which a writer never removes (${unknown
                  .slice(0, 5)
                  .map((entry) => entry.name)
                  .join(', ')}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ''})`,
              ]),
          ...(target.bytes === 0
            ? []
            : [
                `this session's own log of ${target.bytes} bytes, which only another session's event removes${[
                  ...(isRecent(target) ? [', once it is older than the active window'] : []),
                  ...(isOwn(target) ? [', once this client restarts'] : []),
                ].join(' and')}`,
              ]),
        ];
      throw limited(
        `the IA home keeps at most ${SESSION_RETENTION.homeFiles} session logs and ${SESSION_RETENTION.homeBytes} bytes of them, and this event would make ${files} logs and ${total} bytes even with every log past the active window removed; kept: ${reasons.join('; ')}. Nothing was removed or written. Remove logs from ${dir} to make room`,
      );
    }
    if (!same(lstatSync(dir, { bigint: true }), folder))
      throw unsafe(`${dir} was replaced while a session event was written; nothing was removed or written`);
    // Oldest first, each log that makes room is set aside under a name of its own, then checked to be the file counted:
    // one written, replaced or held open since it was counted refuses, and every log set aside is put back. One that
    // cannot be set aside, as when another program holds it, gives way to the next; one gone already, or removed by
    // another process once set aside, has made its room.
    files = logs.length;
    total = logs.reduce((sum, entry) => sum + entry.bytes, 0) + bytes;
    const stuck: { readonly name: string; readonly code: string }[] = [];
    for (const entry of removable) {
      if (files <= SESSION_RETENTION.homeFiles && total <= SESSION_RETENTION.homeBytes) break;
      const from = join(dir, entry.name),
        at = join(dir, `expiring-${randomUUID()}.jsonl`);
      try {
        renameSync(from, at);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'an unknown error';
        if (code === 'ENOENT') {
          // Gone already: its room is made.
          files -= 1;
          total -= entry.bytes;
        } else stuck.push({ name: entry.name, code });
        continue;
      }
      // Counted as set aside at once, so a look that fails puts it back with the others.
      aside.push({ entry, at });
      const current = lstatSync(at, { bigint: true, throwIfNoEntry: false });
      if (current === undefined) {
        // Removed by another process once set aside: its room is made, and there is nothing to put back.
        aside.pop();
        files -= 1;
        total -= entry.bytes;
        continue;
      }
      if (!same(current, entry.stat) || current.size !== entry.stat.size || current.mtimeNs !== entry.stat.mtimeNs)
        throw limited(
          `${from} changed while room was being made for this event; nothing was removed or written. Write the event again`,
        );
      files -= 1;
      total -= entry.bytes;
    }
    if (files > SESSION_RETENTION.homeFiles || total > SESSION_RETENTION.homeBytes) {
      const codes = [...new Set(stuck.map((log) => log.code))].join(', '),
        named = stuck
          .slice(0, 5)
          .map((log) => log.name)
          .join(', ');
      throw limited(
        stuck.length === 1
          ? `${join(dir, stuck[0]!.name)} could not be set aside (${codes}) to make room, and no other log can give way; nothing was removed or written. Close what holds it, or remove it, and the session's events can be written`
          : `${stuck.length} logs in ${dir} could not be set aside (${codes}) to make room: ${named}${stuck.length > 5 ? ` and ${stuck.length - 5} more` : ''}; nothing was removed or written. Close what holds them, or remove them, and the session's events can be written`,
      );
    }
    while (wrote < bytes) wrote += writeSync(log.fd, line, wrote, bytes - wrote);
    if (client !== undefined) {
      if (opens) client.sessions += 1;
      client.own.add(key(target));
      client.bytes += bytes;
    }
  } catch (error) {
    putBack(dir, aside);
    if (log.created) discard(path, log.fd);
    else if (wrote > 0) cutBack(path, log, wrote);
    throw error;
  } finally {
    closeSync(log.fd);
  }
  for (const { at } of aside)
    try {
      unlinkSync(at);
    } catch {
      // Still a session log under the name it was set aside as: counted, and expired as any other.
    }
  return path;
}
