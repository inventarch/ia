/**
 * Decision 4 safe `.ia/bindings.json` parser, metadata extractor, bind planner, and concurrency-guarded writer.
 *
 * Design invariants:
 * - Lossless round-trip: preserves all occupied keys, multi-candidate arrays (`singleKeys`), `defaults` (including
 *   unknown entry fields), `precedence`, unknown top-level fields (`extraTopLevel`), and unknown fields on every
 *   binding entry.
 * - Safe filesystem I/O: rejects symlinks/junctions on `.ia` or `.ia/bindings.json`, non-regular files, hard-linked
 *   aliases, and files exceeding `BINDINGS_LIMIT` (`IA-CLI-BINDINGS-UNSAFE`, exit 3). Rejects malformed JSON and the
 *   retired `development` entry point (`IA-CLI-BINDINGS-MALFORMED`, exit 3).
 * - Hosted kits without local archives NEVER fabricate recommendations and refuse explicit key/capability bindings
 *   without a verified local capability source (`IA-CLI-HOSTED-NO-CAPABILITY-SOURCE`, exit 3).
 * - Verified capability and profile enforcement: every recommended binding, explicit `--key`/`--capability`/`--profile`,
 *   and `--replace <key>` must be declared by the kit's `@capability` / `@agent-profile` records
 *   (`IA-CLI-BIND-UNDECLARED`, exit 3).
 * - Optimistic concurrency guard: exclusive `.ia/.bindings.lock` (`O_CREAT | O_EXCL`, always unlinked in `finally`),
 *   Windows-safe snapshot comparison even when `ino === 0n`, and atomic temp-file rename. Competing edits are left
 *   completely intact (`IA-CLI-BINDINGS-CHANGED`, exit 3).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  decodeDistributionJson,
  decodeDistributionLock,
  DISTRIBUTION_LIMITS,
  INSTALL_PATHS,
  lockedHostedKits,
  lockedReleases,
} from '@inventarch/db/distribution';
import type { DistributionLock } from '@inventarch/db/distribution';
import { verifyArchive, verifySelectedArchiveClosure } from '@inventarch/distribution/archive';
import type { VerifiedArchive } from '@inventarch/distribution/archive';
import { resolveIaHome } from '@inventarch/distribution/ia-home';
import { ARCHIVE_CACHE } from '@inventarch/distribution/install';
import { KIT_COLLECTIONS } from '@inventarch/distribution/kit-collections';
import { Refusal } from './consumer.js';
import { quote } from './render.js';

export const BINDING_ENTRIES = ['work', 'delivery', 'knowledge'] as const;
export type BindingEntryPoint = (typeof BINDING_ENTRIES)[number];
export const BINDINGS_LIMIT = 4 * 1024 * 1024;

export interface BindingEntry {
  readonly kit: string;
  readonly capability: string;
  readonly profile?: string | undefined;
  readonly [extra: string]: unknown;
}

export interface BindingsDocument {
  readonly format: 1;
  readonly bindings: Readonly<Record<string, readonly BindingEntry[]>>;
  readonly singleKeys: ReadonlySet<string>;
  readonly precedence: readonly string[];
  readonly defaults: Readonly<Record<string, BindingEntry>>;
  readonly hasPrecedence: boolean;
  readonly hasDefaults: boolean;
  readonly extraTopLevel: Readonly<Record<string, unknown>>;
}

export interface FileStatSummary {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface BindingsSnapshot {
  readonly exists: boolean;
  readonly path: string;
  readonly sha256: string | null;
  readonly stat: FileStatSummary | null;
  readonly rawBytes: Buffer | null;
  readonly doc: BindingsDocument | null;
}

export interface LockSnapshot {
  readonly exists: boolean;
  readonly lockPath: string;
  readonly lockSha256: string | null;
  readonly collectionsPath: string;
  readonly collectionsSha256: string | null;
}

export interface KitRecommendation {
  readonly key: string;
  readonly kit: string;
  readonly capability: string;
  readonly profile?: string | undefined;
}

export interface KitBindingMetadata {
  readonly kitId: string;
  readonly hosted: boolean;
  readonly source: 'archive' | 'home' | 'hosted' | 'unavailable';
  readonly recommendations: readonly KitRecommendation[];
  readonly capabilities: readonly string[];
  readonly profiles: readonly string[];
  readonly warning: string | null;
}

export interface BindingConflict {
  readonly key: string;
  readonly existing: readonly BindingEntry[];
  readonly proposed: KitRecommendation;
}

export interface KitBindPlan {
  readonly root: string;
  readonly kitId: string;
  readonly hosted: boolean;
  readonly metadata: KitBindingMetadata;
  readonly beforeBindings: BindingsSnapshot;
  readonly beforeLock: LockSnapshot;
  readonly additions: readonly KitRecommendation[];
  readonly replacements: readonly {
    readonly key: string;
    readonly previous: readonly BindingEntry[];
    readonly proposed: KitRecommendation;
  }[];
  readonly unchanged: readonly KitRecommendation[];
  readonly conflicts: readonly BindingConflict[];
  readonly nextDoc: BindingsDocument | null;
  readonly wouldWrite: boolean;
}

export interface KitBindWriteHooks {
  readonly beforeWrite?: (() => void) | undefined;
}

export interface KitBindResult {
  readonly plan: KitBindPlan;
  readonly applied: boolean;
  readonly path: string | null;
}

const HOSTED_WARNING = 'hosted kit has no local archive for recommendations';
const RETIRED_ENTRIES: Readonly<Record<string, BindingEntryPoint>> = { development: 'delivery' };
const ANY_BINDING_KEY = /^([a-z]+)\.(?:[a-z][a-z0-9-]*|\*)$/;
const ACTIVE_BINDING_KEY = /^(?:work|delivery|knowledge)\.(?:[a-z][a-z0-9-]*|\*)$/;
const DEFAULT_ENTRY_KEY = /^[a-z]+$/;
const RECORD_DECLARATION = /^@(capability|agent-profile)[ \t]+([a-z0-9][a-z0-9-]*)(?=$|[ \t\r])/gm;
const HOME_WALK_FILE_LIMIT = 4096;

const READ_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
const EXCLUSIVE_CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0) | (constants.O_NOCTTY ?? 0);

const NO_INODE_UINT64: ReadonlySet<bigint> = new Set([0n, 0xffff_ffff_ffff_ffffn, 0xffff_ffffn]);

function hasRealInode(ino: bigint): boolean {
  return !NO_INODE_UINT64.has(BigInt.asUintN(64, ino));
}

function sameFileIdentity(
  a: { readonly dev: bigint; readonly ino: bigint },
  b: { readonly dev: bigint; readonly ino: bigint },
): boolean {
  if (hasRealInode(a.ino) && hasRealInode(b.ino)) return a.dev === b.dev && a.ino === b.ino;
  return true;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { readonly code: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) setDataProperty(out, key, cloneJsonValue(item));
  return out;
}

function cloneRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) setDataProperty(out, key, cloneJsonValue(value));
  return out;
}

function cloneBindingEntry(entry: BindingEntry): BindingEntry {
  const out: Record<string, unknown> = { kit: entry.kit, capability: entry.capability };
  if (entry.profile !== undefined) setDataProperty(out, 'profile', entry.profile);
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'kit' || key === 'capability' || key === 'profile') continue;
    setDataProperty(out, key, cloneJsonValue(value));
  }
  return out as BindingEntry;
}

function cloneDefaults(defaults: Readonly<Record<string, BindingEntry>>): Record<string, BindingEntry> {
  const out: Record<string, BindingEntry> = {};
  for (const [key, entry] of Object.entries(defaults)) setDataProperty(out, key, cloneBindingEntry(entry));
  return out;
}

function decodeUtf8Strict(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function rootSuffix(root: string, rooted?: boolean | undefined): string {
  return rooted === true ? ` --root ${quote(root)}` : '';
}

function unsafeBindings(path: string, detail: string, rootFlag = ''): Refusal {
  return new Refusal(
    'IA-CLI-BINDINGS-UNSAFE',
    `${path} is not a safe workspace file (${detail}); replace it or any link or junction on its path with a regular file or folder inside the workspace within ${BINDINGS_LIMIT} bytes`,
    3,
    { path },
    `Replace .ia or .ia/bindings.json with a regular directory and file within ${BINDINGS_LIMIT} bytes, then run "ia doctor${rootFlag}".`,
  );
}

function malformedBindings(path: string, message: string, rootFlag = ''): Refusal {
  return new Refusal(
    'IA-CLI-BINDINGS-MALFORMED',
    message,
    3,
    { path },
    `Fix ${path}, then run "ia doctor${rootFlag}".`,
  );
}

function bindingsChanged(path: string, message: string): Refusal {
  return new Refusal(
    'IA-CLI-BINDINGS-CHANGED',
    message,
    3,
    { path },
    'Run "ia doctor" or re-plan the bind operation against the updated workspace state.',
  );
}

function bindingsLocked(lockPath: string): Refusal {
  return new Refusal(
    'IA-CLI-BINDINGS-LOCKED',
    `Bindings lock is held by another process: ${lockPath}`,
    3,
    { path: lockPath },
    `Wait for the other process to finish (or remove ${lockPath} if no process is running), then run "ia doctor".`,
  );
}

function kitNotInstalled(kitId: string, lockPath: string, rootFlag: string): Refusal {
  return new Refusal(
    'IA-CLI-KIT-NOT-INSTALLED',
    `Kit ${kitId} is not installed in this workspace lock`,
    3,
    { path: lockPath },
    `Install the kit first with "ia install ${quote(kitId)}${rootFlag}".`,
  );
}

function hostedNoCapabilitySource(kitId: string, lockPath: string, rootFlag: string): Refusal {
  return new Refusal(
    'IA-CLI-HOSTED-NO-CAPABILITY-SOURCE',
    `Hosted kit ${kitId} has no verified local capability source; explicit binding is refused`,
    3,
    { path: lockPath },
    `Run "ia doctor${rootFlag}" to inspect installed hosted kits.`,
  );
}

function undeclaredBinding(kitId: string, detail: string, path: string, rootFlag: string): Refusal {
  return new Refusal(
    'IA-CLI-BIND-UNDECLARED',
    `${kitId}: ${detail}`,
    3,
    { path },
    `Run "ia doctor${rootFlag}" to inspect declared kit capabilities and profiles.`,
  );
}

function lstatOrNull(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function readSized(fd: number, expectedSize: bigint, limit: number): Buffer {
  const maxBytes = Math.min(Number(expectedSize), limit);
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, null);
    if (count === 0) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}

function syncDirectoryBestEffort(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort on filesystems that reject O_RDONLY directory sync.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only directory descriptor.
      }
    }
  }
}

interface RawFileRead {
  readonly rawBytes: Buffer;
  readonly stat: FileStatSummary;
}

/**
 * Safely reads a workspace-relative regular file through non-symlink/non-junction directory segments, verifying
 * regular-file kind, single hard link, byte ceiling, and post-read file identity stability (tolerating `ino === 0n`
 * volumes without failing).
 */
function readSafeWorkspaceFile(
  root: string,
  segments: readonly string[],
  limit: number,
  reportPath: string,
): RawFileRead | null {
  const resolvedRoot = resolve(root);
  let rootStat: BigIntStats;
  try {
    rootStat = statSync(resolvedRoot, { bigint: true });
  } catch (error) {
    throw unsafeBindings(reportPath, `workspace root cannot be read: ${errnoCode(error) ?? errorMessage(error)}`);
  }
  if (!rootStat.isDirectory()) throw unsafeBindings(reportPath, 'workspace root is not a directory');

  const dirChecks: { readonly path: string; readonly label: string; readonly stat: BigIntStats }[] = [];
  let current = resolvedRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    const label = segments.slice(0, i + 1).join('/');
    let stat: BigIntStats | null;
    try {
      stat = lstatOrNull(current);
    } catch (error) {
      throw unsafeBindings(reportPath, `${label} cannot be read: ${errnoCode(error) ?? errorMessage(error)}`);
    }
    if (stat === null) return null;
    if (stat.isSymbolicLink()) throw unsafeBindings(reportPath, `${label} is a symlink or junction`);
    if (!stat.isDirectory()) throw unsafeBindings(reportPath, `${label} is not a directory`);
    dirChecks.push({ path: current, label, stat });
  }

  const targetPath = join(current, segments[segments.length - 1]!);
  let named: BigIntStats | null;
  try {
    named = lstatOrNull(targetPath);
  } catch (error) {
    throw unsafeBindings(reportPath, `target cannot be read: ${errnoCode(error) ?? errorMessage(error)}`);
  }
  if (named === null) return null;
  if (named.isSymbolicLink()) throw unsafeBindings(reportPath, 'target is a symlink or junction');
  if (!named.isFile()) throw unsafeBindings(reportPath, 'target is not a regular file');
  if (named.nlink !== 1n) throw unsafeBindings(reportPath, 'target has multiple hard links');
  if (named.size > BigInt(limit)) throw unsafeBindings(reportPath, `file exceeds ${limit} bytes`);

  let fd: number;
  try {
    fd = openSync(targetPath, READ_FLAGS);
  } catch (error) {
    const code = errnoCode(error);
    let afterFail: BigIntStats | null = null;
    try {
      afterFail = lstatOrNull(targetPath);
    } catch {
      afterFail = null;
    }
    if (afterFail !== null) {
      if (afterFail.isSymbolicLink()) throw unsafeBindings(reportPath, 'target is a symlink or junction');
      if (!afterFail.isFile()) throw unsafeBindings(reportPath, 'target is not a regular file');
      if (afterFail.nlink !== 1n) throw unsafeBindings(reportPath, 'target has multiple hard links');
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      for (const check of dirChecks) {
        const now = lstatOrNull(check.path);
        if (now === null || now.isSymbolicLink() || !now.isDirectory() || !sameFileIdentity(now, check.stat)) {
          throw unsafeBindings(reportPath, `${check.label} changed while opening target`);
        }
      }
      return null;
    }
    throw unsafeBindings(reportPath, `target cannot be opened: ${code ?? errorMessage(error)}`);
  }

  try {
    let opened: BigIntStats;
    let rawBytes: Buffer;
    let after: BigIntStats;
    let again: BigIntStats | null;
    let rootAgain: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
      const now = lstatOrNull(targetPath);
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        now === null ||
        now.isSymbolicLink() ||
        !now.isFile() ||
        !sameFileIdentity(opened, now)
      ) {
        throw unsafeBindings(reportPath, 'target changed while being opened');
      }
      for (const check of dirChecks) {
        const dirNow = lstatOrNull(check.path);
        if (
          dirNow === null ||
          dirNow.isSymbolicLink() ||
          !dirNow.isDirectory() ||
          !sameFileIdentity(dirNow, check.stat)
        ) {
          throw unsafeBindings(reportPath, `${check.label} changed while opening target`);
        }
      }
      if (opened.size > BigInt(limit)) throw unsafeBindings(reportPath, `file exceeds ${limit} bytes`);

      rawBytes = readSized(fd, opened.size, limit);
      if (rawBytes.length > limit) throw unsafeBindings(reportPath, `file exceeds ${limit} bytes`);

      after = fstatSync(fd, { bigint: true });
      again = lstatOrNull(targetPath);
      rootAgain = statSync(resolvedRoot, { bigint: true });
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw unsafeBindings(reportPath, `target cannot be read: ${errnoCode(error) ?? errorMessage(error)}`);
    }

    for (const check of dirChecks) {
      const dirAgain = lstatOrNull(check.path);
      if (
        dirAgain === null ||
        dirAgain.isSymbolicLink() ||
        !dirAgain.isDirectory() ||
        !sameFileIdentity(dirAgain, check.stat)
      ) {
        throw unsafeBindings(reportPath, `${check.label} changed while reading target`);
      }
    }
    if (
      BigInt(rawBytes.length) !== opened.size ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs ||
      after.nlink !== 1n ||
      again === null ||
      again.isSymbolicLink() ||
      !again.isFile() ||
      again.nlink !== 1n ||
      !sameFileIdentity(again, opened) ||
      !sameFileIdentity(rootAgain, rootStat)
    ) {
      throw unsafeBindings(reportPath, 'target changed while being read');
    }

    return {
      rawBytes,
      stat: {
        dev: after.dev,
        ino: after.ino,
        size: after.size,
        mtimeNs: after.mtimeNs,
        ctimeNs: after.ctimeNs,
      },
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Descriptor close errors do not override the read result or prior refusal.
    }
  }
}

function retiredEntryMessage(
  entry: string,
  replacement: BindingEntryPoint,
  location: string,
  suggested: string,
): string {
  return `${location}: the ${entry} entry point is retired and replaced by ${replacement}; write ${suggested} instead`;
}

function parseBindingEntry(raw: unknown, where: string, path: string): BindingEntry {
  if (!isPlainObject(raw)) throw malformedBindings(path, `${where} must be an object with kit and capability`);
  const kit = raw['kit'];
  const capability = raw['capability'];
  const profile = raw['profile'];
  if (typeof kit !== 'string' || kit.length === 0 || typeof capability !== 'string' || capability.length === 0) {
    throw malformedBindings(path, `${where} requires non-empty string kit and capability`);
  }
  if (profile !== undefined && (typeof profile !== 'string' || profile.length === 0)) {
    throw malformedBindings(path, `${where}.profile must be a non-empty string when present`);
  }
  const out: Record<string, unknown> = { kit, capability };
  if (profile !== undefined) setDataProperty(out, 'profile', profile);
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'kit' || key === 'capability' || key === 'profile') continue;
    setDataProperty(out, key, cloneJsonValue(value));
  }
  return out as BindingEntry;
}

function parseBindingsDocument(path: string, rawBytes: Buffer): BindingsDocument {
  let text: string;
  try {
    text = decodeUtf8Strict(rawBytes);
  } catch (error) {
    throw malformedBindings(path, `${path} is not valid UTF-8: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw malformedBindings(path, `${path} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isPlainObject(parsed)) throw malformedBindings(path, `${path} must be a JSON object`);
  if (parsed['format'] !== 1) throw malformedBindings(path, `${path} must have format 1`);
  const rawBindings = parsed['bindings'];
  if (!isPlainObject(rawBindings)) throw malformedBindings(path, `${path} requires a bindings object`);

  const hasPrecedence = Object.hasOwn(parsed, 'precedence');
  const rawPrecedence = parsed['precedence'];
  let precedence: readonly string[] = [];
  if (hasPrecedence) {
    if (!Array.isArray(rawPrecedence) || !rawPrecedence.every((item) => typeof item === 'string' && item.length > 0)) {
      throw malformedBindings(path, `${path}: precedence must be an array of non-empty kit id strings`);
    }
    precedence = [...(rawPrecedence as string[])];
  }

  const hasDefaults = Object.hasOwn(parsed, 'defaults');
  const rawDefaults = parsed['defaults'];
  const defaults: Record<string, BindingEntry> = {};
  if (hasDefaults) {
    if (!isPlainObject(rawDefaults)) throw malformedBindings(path, `${path}: defaults must be an object of bindings`);
    for (const [entry, value] of Object.entries(rawDefaults)) {
      const replacement = RETIRED_ENTRIES[entry];
      if (replacement !== undefined) {
        throw malformedBindings(
          path,
          retiredEntryMessage(entry, replacement, `${path}: defaults.${entry}`, `defaults.${replacement}`),
        );
      }
      if (!DEFAULT_ENTRY_KEY.test(entry)) {
        throw malformedBindings(path, `${path}: defaults.${entry} is not a valid entry point name`);
      }
      setDataProperty(defaults, entry, parseBindingEntry(value, `${path}: defaults.${entry}`, path));
    }
  }

  const bindings: Record<string, readonly BindingEntry[]> = {};
  const singleKeys = new Set<string>();
  for (const [key, value] of Object.entries(rawBindings)) {
    const match = ANY_BINDING_KEY.exec(key);
    if (match === null) throw malformedBindings(path, `${path}: key ${key} is not <entry>.<activity>`);
    const entry = match[1]!;
    const replacement = RETIRED_ENTRIES[entry];
    if (replacement !== undefined) {
      throw malformedBindings(
        path,
        retiredEntryMessage(entry, replacement, `${path}: key ${key}`, `${replacement}${key.slice(entry.length)}`),
      );
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        throw malformedBindings(path, `${path}: bindings.${key} must not be an empty array`);
      }
      const list = value.map((item, index) => parseBindingEntry(item, `${path}: bindings.${key}[${index}]`, path));
      setDataProperty(bindings, key, list);
    } else {
      const single = parseBindingEntry(value, `${path}: bindings.${key}`, path);
      setDataProperty(bindings, key, [single]);
      singleKeys.add(key);
    }
  }

  const extraTopLevel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'format' || key === 'bindings' || key === 'precedence' || key === 'defaults') continue;
    setDataProperty(extraTopLevel, key, cloneJsonValue(value));
  }

  return {
    format: 1,
    bindings,
    singleKeys,
    precedence,
    defaults,
    hasPrecedence,
    hasDefaults,
    extraTopLevel,
  };
}

export function bindingsPath(root: string): string {
  return join(resolve(root), '.ia', 'bindings.json');
}

function captureRawBindingsSnapshot(root: string): Omit<BindingsSnapshot, 'doc'> {
  const path = bindingsPath(root);
  const read = readSafeWorkspaceFile(root, ['.ia', 'bindings.json'], BINDINGS_LIMIT, path);
  if (read === null) {
    return {
      exists: false,
      path,
      sha256: null,
      stat: null,
      rawBytes: null,
    };
  }
  return {
    exists: true,
    path,
    sha256: sha256Hex(read.rawBytes),
    stat: read.stat,
    rawBytes: read.rawBytes,
  };
}

export function captureBindingsSnapshot(root: string): BindingsSnapshot {
  const raw = captureRawBindingsSnapshot(root);
  if (!raw.exists || raw.rawBytes === null) return { ...raw, doc: null };
  return { ...raw, doc: parseBindingsDocument(raw.path, raw.rawBytes) };
}

function captureLockSnapshotWithBytes(root: string): {
  readonly snapshot: LockSnapshot;
  readonly lockBytes: Buffer | null;
} {
  const resolvedRoot = resolve(root);
  const lockPath = join(resolvedRoot, INSTALL_PATHS.lock);
  const collectionsPath = join(resolvedRoot, KIT_COLLECTIONS);
  const lockRead = readSafeWorkspaceFile(
    resolvedRoot,
    ['.ia', 'distributions.lock.json'],
    DISTRIBUTION_LIMITS.metadata,
    lockPath,
  );
  const collectionsRead = readSafeWorkspaceFile(
    resolvedRoot,
    ['.ia', 'kit-collections.json'],
    DISTRIBUTION_LIMITS.metadata,
    collectionsPath,
  );
  return {
    snapshot: {
      exists: lockRead !== null,
      lockPath,
      lockSha256: lockRead === null ? null : sha256Hex(lockRead.rawBytes),
      collectionsPath,
      collectionsSha256: collectionsRead === null ? null : sha256Hex(collectionsRead.rawBytes),
    },
    lockBytes: lockRead === null ? null : lockRead.rawBytes,
  };
}

export function captureLockSnapshot(root: string): LockSnapshot {
  return captureLockSnapshotWithBytes(root).snapshot;
}

export function sameLockSnapshot(a: LockSnapshot, b: LockSnapshot): boolean {
  return a.exists === b.exists && a.lockSha256 === b.lockSha256 && a.collectionsSha256 === b.collectionsSha256;
}

function sameRawSnapshot(a: Omit<BindingsSnapshot, 'doc'>, b: Omit<BindingsSnapshot, 'doc'>): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (a.sha256 !== b.sha256) return false;
  if (a.rawBytes === null || b.rawBytes === null) return false;
  if (!a.rawBytes.equals(b.rawBytes)) return false;
  if (a.stat === null || b.stat === null) return a.stat === b.stat;
  if (a.stat.size !== b.stat.size || a.stat.mtimeNs !== b.stat.mtimeNs || a.stat.ctimeNs !== b.stat.ctimeNs) {
    return false;
  }
  return sameFileIdentity(a.stat, b.stat);
}

export function sameBindingsSnapshot(a: BindingsSnapshot, b: BindingsSnapshot): boolean {
  return sameRawSnapshot(a, b);
}

export function serializeBindingsDocument(doc: BindingsDocument): string {
  const out: Record<string, unknown> = { format: 1 };
  const bindingsObj: Record<string, unknown> = {};
  for (const [key, list] of Object.entries(doc.bindings)) {
    if (list.length === 1 && doc.singleKeys.has(key)) {
      setDataProperty(bindingsObj, key, cloneBindingEntry(list[0]!));
    } else {
      setDataProperty(
        bindingsObj,
        key,
        list.map((entry) => cloneBindingEntry(entry)),
      );
    }
  }
  setDataProperty(out, 'bindings', bindingsObj);
  if (doc.hasPrecedence || doc.precedence.length > 0) {
    setDataProperty(out, 'precedence', [...doc.precedence]);
  }
  if (doc.hasDefaults || Object.keys(doc.defaults).length > 0) {
    setDataProperty(out, 'defaults', cloneDefaults(doc.defaults));
  }
  for (const [key, value] of Object.entries(doc.extraTopLevel)) {
    if (key === 'format' || key === 'bindings' || key === 'precedence' || key === 'defaults') continue;
    setDataProperty(out, key, cloneJsonValue(value));
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

function assertSafeIaDirectory(
  resolvedRoot: string,
  reportPath: string,
): { readonly iaDir: string; readonly iaStat: BigIntStats } {
  let rootStat: BigIntStats;
  try {
    rootStat = statSync(resolvedRoot, { bigint: true });
  } catch (error) {
    throw unsafeBindings(reportPath, `workspace root cannot be read: ${errnoCode(error) ?? errorMessage(error)}`);
  }
  if (!rootStat.isDirectory()) throw unsafeBindings(reportPath, 'workspace root is not a directory');
  const iaDir = join(resolvedRoot, '.ia');
  let iaStat = lstatOrNull(iaDir);
  if (iaStat === null) {
    try {
      mkdirSync(iaDir);
    } catch (error) {
      if (errnoCode(error) !== 'EEXIST') {
        throw unsafeBindings(reportPath, `.ia cannot be created: ${errnoCode(error) ?? errorMessage(error)}`);
      }
    }
    iaStat = lstatOrNull(iaDir);
  }
  if (iaStat === null) throw unsafeBindings(reportPath, '.ia disappeared');
  if (iaStat.isSymbolicLink()) throw unsafeBindings(reportPath, '.ia is a symlink or junction');
  if (!iaStat.isDirectory()) throw unsafeBindings(reportPath, '.ia is not a directory');
  return { iaDir, iaStat };
}

function assertTargetSafeForWrite(targetPath: string): void {
  const existing = lstatOrNull(targetPath);
  if (existing === null) return;
  if (existing.isSymbolicLink()) throw unsafeBindings(targetPath, 'target is a symlink or junction');
  if (!existing.isFile()) throw unsafeBindings(targetPath, 'target is not a regular file');
  if (existing.nlink !== 1n) throw unsafeBindings(targetPath, 'target has multiple hard links');
}

export function writeBindingsGuarded(
  root: string,
  nextDoc: BindingsDocument,
  before: BindingsSnapshot,
  hooks?: KitBindWriteHooks,
): string {
  const resolvedRoot = resolve(root);
  const targetPath = bindingsPath(resolvedRoot);
  const serialized = serializeBindingsDocument(nextDoc);
  const nextBytes = Buffer.from(serialized, 'utf8');
  if (nextBytes.length > BINDINGS_LIMIT) {
    throw unsafeBindings(targetPath, `serialized bindings exceed ${BINDINGS_LIMIT} bytes`);
  }

  const { iaDir, iaStat } = assertSafeIaDirectory(resolvedRoot, targetPath);
  const lockPath = join(iaDir, '.bindings.lock');
  const existingLock = lstatOrNull(lockPath);
  if (existingLock !== null && existingLock.isSymbolicLink()) {
    throw unsafeBindings(lockPath, '.ia/.bindings.lock is a symlink or junction');
  }

  let lockFd: number;
  try {
    lockFd = openSync(lockPath, EXCLUSIVE_CREATE_FLAGS, 0o600);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') throw bindingsLocked(lockPath);
    throw unsafeBindings(lockPath, `could not acquire bindings lock: ${code ?? errorMessage(error)}`);
  }

  let lockAcquired = true;
  try {
    try {
      writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid })}\n`, 'utf8');
      fsyncSync(lockFd);
    } finally {
      closeSync(lockFd);
    }

    hooks?.beforeWrite?.();

    // Verify `.ia` did not become a symlink/junction and re-read `.ia/bindings.json` raw bytes under the lock.
    const iaNow = lstatOrNull(iaDir);
    if (iaNow === null || iaNow.isSymbolicLink() || !iaNow.isDirectory() || !sameFileIdentity(iaNow, iaStat)) {
      throw unsafeBindings(targetPath, '.ia changed before write');
    }
    const current = captureRawBindingsSnapshot(resolvedRoot);
    if (!sameRawSnapshot(before, current)) {
      const detail =
        !before.exists && current.exists
          ? `${targetPath} was created concurrently after planning; leaving competing edit intact`
          : before.exists && !current.exists
            ? `${targetPath} was removed concurrently after planning`
            : `${targetPath} changed concurrently after planning; leaving competing edit intact`;
      throw bindingsChanged(targetPath, detail);
    }

    assertTargetSafeForWrite(targetPath);

    const tempPath = join(iaDir, `.bindings.${process.pid}.${randomUUID()}.tmp`);
    let tempFd: number | undefined;
    try {
      tempFd = openSync(tempPath, EXCLUSIVE_CREATE_FLAGS, 0o666);
      writeFileSync(tempFd, nextBytes);
      fsyncSync(tempFd);
      closeSync(tempFd);
      tempFd = undefined;

      const iaBeforeRename = lstatOrNull(iaDir);
      if (
        iaBeforeRename === null ||
        iaBeforeRename.isSymbolicLink() ||
        !iaBeforeRename.isDirectory() ||
        !sameFileIdentity(iaBeforeRename, iaStat)
      ) {
        throw unsafeBindings(targetPath, '.ia changed before publishing bindings');
      }
      assertTargetSafeForWrite(targetPath);
      renameSync(tempPath, targetPath);
      syncDirectoryBestEffort(iaDir);
    } catch (error) {
      if (tempFd !== undefined) {
        try {
          closeSync(tempFd);
        } catch {
          // Ignore close error during cleanup.
        }
      }
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore temp cleanup error.
      }
      if (error instanceof Refusal) throw error;
      throw unsafeBindings(targetPath, `could not publish bindings: ${errnoCode(error) ?? errorMessage(error)}`);
    }

    return targetPath;
  } finally {
    if (lockAcquired) {
      lockAcquired = false;
      try {
        unlinkSync(lockPath);
        syncDirectoryBestEffort(iaDir);
      } catch {
        // Ignore lock cleanup failure if already unlinked or directory removed.
      }
    }
  }
}

function collectDeclarationsFromIaText(text: string, capabilities: Set<string>, profiles: Set<string>): void {
  RECORD_DECLARATION.lastIndex = 0;
  let match: RegExpExecArray | null = RECORD_DECLARATION.exec(text);
  while (match !== null) {
    const word = match[1]!;
    const name = match[2]!;
    if (word === 'capability') capabilities.add(name);
    else if (word === 'agent-profile') profiles.add(name);
    match = RECORD_DECLARATION.exec(text);
  }
}

interface ParsedRecommendations {
  readonly recommendations: readonly KitRecommendation[];
  readonly warnings: readonly string[];
}

function parseRecommendationsBytes(rawBytes: Buffer, kitId: string, sourceLabel: string): ParsedRecommendations {
  let text: string;
  try {
    text = decodeUtf8Strict(rawBytes);
  } catch (error) {
    return { recommendations: [], warnings: [`${sourceLabel} is not valid UTF-8: ${errorMessage(error)}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { recommendations: [], warnings: [`${sourceLabel} is not valid JSON: ${errorMessage(error)}`] };
  }
  if (!isPlainObject(parsed)) {
    return { recommendations: [], warnings: [`${sourceLabel} must be a JSON object`] };
  }
  if (parsed['format'] !== undefined && parsed['format'] !== 1) {
    return { recommendations: [], warnings: [`${sourceLabel} has unsupported format ${String(parsed['format'])}`] };
  }
  const mapSource = isPlainObject(parsed['recommend'])
    ? parsed['recommend']
    : isPlainObject(parsed['bindings'])
      ? parsed['bindings']
      : null;
  if (mapSource === null) return { recommendations: [], warnings: [] };

  const recommendations: KitRecommendation[] = [];
  const warnings: string[] = [];
  const keys = Object.keys(mapSource).sort();

  for (const key of keys) {
    const retired = key.startsWith('development.');
    if (retired) {
      warnings.push(
        retiredEntryMessage(
          'development',
          'delivery',
          `${sourceLabel}: key ${key}`,
          `delivery${key.slice('development'.length)}`,
        ),
      );
      continue;
    }
    if (!ACTIVE_BINDING_KEY.test(key)) {
      warnings.push(`${sourceLabel}: ignoring invalid binding key ${key}`);
      continue;
    }
    const rawValue = mapSource[key];
    const items = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const item of items) {
      if (!isPlainObject(item)) {
        warnings.push(`${sourceLabel}: ignoring malformed recommendation for ${key}`);
        continue;
      }
      const capability = item['capability'];
      if (typeof capability !== 'string' || capability.length === 0) {
        warnings.push(`${sourceLabel}: recommendation for ${key} lacks a valid capability`);
        continue;
      }
      const rawKit = item['kit'];
      if (rawKit !== undefined && (typeof rawKit !== 'string' || rawKit.length === 0)) {
        warnings.push(`${sourceLabel}: recommendation for ${key} has invalid kit`);
        continue;
      }
      const rawProfile = item['profile'];
      if (rawProfile !== undefined && (typeof rawProfile !== 'string' || rawProfile.length === 0)) {
        warnings.push(`${sourceLabel}: recommendation for ${key} has invalid profile`);
        continue;
      }
      const recKit = rawKit ?? kitId;
      recommendations.push(
        rawProfile !== undefined
          ? { key, kit: recKit, capability, profile: rawProfile }
          : { key, kit: recKit, capability },
      );
    }
  }

  return { recommendations, warnings };
}

function summarizeMetadataWarnings(
  kitId: string,
  recommendations: readonly KitRecommendation[],
  capabilities: ReadonlySet<string>,
  profiles: ReadonlySet<string>,
  parseWarnings: readonly string[],
): string | null {
  const warnings = [...parseWarnings];
  for (const rec of recommendations) {
    if (rec.kit !== kitId) {
      warnings.push(`recommendation ${rec.key} names kit ${rec.kit} instead of ${kitId}`);
    }
    if (!capabilities.has(rec.capability)) {
      warnings.push(`recommendation ${rec.key} references undeclared capability ${rec.capability}`);
    }
    if (rec.profile !== undefined && !profiles.has(rec.profile)) {
      warnings.push(`recommendation ${rec.key} references undeclared profile ${rec.profile}`);
    }
  }
  return warnings.length === 0 ? null : warnings.join('; ');
}

function readCachedArchive(root: string, archiveDigest: string): Buffer | null {
  if (!/^[a-f0-9]{64}$/.test(archiveDigest)) return null;
  const cacheSegments = [...ARCHIVE_CACHE.split('/'), `${archiveDigest}.ia.tgz`];
  const reportPath = join(resolve(root), ...cacheSegments);
  const read = readSafeWorkspaceFile(root, cacheSegments, DISTRIBUTION_LIMITS.compressed, reportPath);
  return read === null ? null : read.rawBytes;
}

function verifyReleaseArchive(
  root: string,
  kitId: string,
  lock: DistributionLock,
  archiveDigest: string,
  archiveBytes: Buffer,
): VerifiedArchive {
  try {
    return verifyArchive(archiveBytes, archiveDigest);
  } catch (error) {
    if (errnoCode(error) !== 'IA-DIST-CLOSURE-INVALID') throw error;
    const allReleases = lockedReleases(lock);
    const map = new Map<string, Uint8Array>();
    for (const pkg of allReleases) {
      const bytes = pkg.archive === archiveDigest ? archiveBytes : readCachedArchive(root, pkg.archive);
      if (bytes === null) throw error;
      map.set(pkg.archive, bytes);
    }
    const verifiedMap = verifySelectedArchiveClosure(lock, map);
    const verified = verifiedMap.get(kitId);
    if (verified === undefined) throw error;
    return verified;
  }
}

function readSafeSubfile(baseDir: string, relSegments: readonly string[], limit: number): Buffer | null {
  let current = baseDir;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    current = join(current, relSegments[i]!);
    const stat = lstatOrNull(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  }
  const targetPath = join(current, relSegments[relSegments.length - 1]!);
  const stat = lstatOrNull(targetPath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile() || stat.size > BigInt(limit)) return null;
  const fd = openSync(targetPath, READ_FLAGS);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(limit)) return null;
    const bytes = readSized(fd, opened.size, limit);
    if (bytes.length > limit) return null;
    return bytes;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

function walkIaFilesUnderDir(dir: string, out: Buffer[], state: { count: number }): void {
  const dirStat = lstatOrNull(dir);
  if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (state.count >= HOME_WALK_FILE_LIMIT) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkIaFilesUnderDir(fullPath, out, state);
    } else if (entry.isFile() && entry.name.endsWith('.ia')) {
      state.count += 1;
      const bytes = readSafeSubfile(dir, [entry.name], BINDINGS_LIMIT);
      if (bytes !== null) out.push(bytes);
    }
  }
}

function inspectHomeKitDescriptor(kitDir: string): {
  readonly id?: string;
  readonly version?: string;
  readonly matchesKnownFile: boolean;
} {
  const releaseJson = readSafeSubfile(kitDir, ['.ia', 'release.json'], BINDINGS_LIMIT);
  if (releaseJson !== null) {
    try {
      const parsed: unknown = JSON.parse(decodeUtf8Strict(releaseJson));
      if (isPlainObject(parsed)) {
        const id = typeof parsed['id'] === 'string' ? parsed['id'] : undefined;
        const version = typeof parsed['version'] === 'string' ? parsed['version'] : undefined;
        return {
          ...(id === undefined ? {} : { id }),
          ...(version === undefined ? {} : { version }),
          matchesKnownFile: true,
        };
      }
    } catch {
      return { matchesKnownFile: true };
    }
  }
  const releasesJson = readSafeSubfile(kitDir, ['releases.json'], BINDINGS_LIMIT);
  if (releasesJson !== null) {
    try {
      const parsed: unknown = JSON.parse(decodeUtf8Strict(releasesJson));
      if (isPlainObject(parsed) && typeof parsed['kit'] === 'string') {
        return { id: parsed['kit'], matchesKnownFile: true };
      }
    } catch {
      return { matchesKnownFile: true };
    }
  }
  return { matchesKnownFile: false };
}

function findHomeKitDirectory(
  kitId: string,
  expectedVersion: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  let home: string;
  try {
    home = resolveIaHome(env, homedir()).home;
  } catch {
    return null;
  }
  const kitsDir = join(home, 'kits');
  const kitsStat = lstatOrNull(kitsDir);
  if (kitsStat === null || kitsStat.isSymbolicLink() || !kitsStat.isDirectory()) return null;

  const shortName = kitId.includes('/') ? kitId.slice(kitId.indexOf('/') + 1) : kitId;
  const trimmedShort = shortName.endsWith('-kit') ? shortName.slice(0, -'-kit'.length) : shortName;
  let folderFallback: string | null = null;

  const folders = readdirSync(kitsDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const folderEntry of folders) {
    if (folderEntry.isSymbolicLink() || !folderEntry.isDirectory()) continue;
    const folderPath = join(kitsDir, folderEntry.name);
    const versionNames =
      expectedVersion !== undefined
        ? [expectedVersion]
        : readdirSync(folderPath, { withFileTypes: true })
            .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory())
            .map((entry) => entry.name)
            .sort()
            .reverse();

    for (const versionName of versionNames) {
      const candidateDir = join(folderPath, versionName);
      const candidateStat = lstatOrNull(candidateDir);
      if (candidateStat === null || candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) continue;

      const descriptor = inspectHomeKitDescriptor(candidateDir);
      if (descriptor.id !== undefined) {
        if (descriptor.id !== kitId) continue;
        if (descriptor.version !== undefined && descriptor.version !== versionName) continue;
        return candidateDir;
      }
      if (!descriptor.matchesKnownFile && (folderEntry.name === shortName || folderEntry.name === trimmedShort)) {
        folderFallback ??= candidateDir;
      }
    }
  }
  return folderFallback;
}

export function extractKitBindingMetadata(
  root: string,
  kitId: string,
  lock: DistributionLock,
  env: Readonly<Record<string, string | undefined>>,
): KitBindingMetadata {
  if (lockedHostedKits(lock).some((entry) => entry.id === kitId)) {
    return {
      kitId,
      hosted: true,
      source: 'hosted',
      recommendations: [],
      capabilities: [],
      profiles: [],
      warning: HOSTED_WARNING,
    };
  }

  const release = lockedReleases(lock).find((pkg) => pkg.id === kitId);
  if (release !== undefined) {
    let archiveBytes: Buffer | null = null;
    try {
      archiveBytes = readCachedArchive(root, release.archive);
    } catch (error) {
      return {
        kitId,
        hosted: false,
        source: 'unavailable',
        recommendations: [],
        capabilities: [],
        profiles: [],
        warning: `cached archive could not be read: ${errorMessage(error)}`,
      };
    }

    if (archiveBytes !== null) {
      let verified: VerifiedArchive;
      try {
        verified = verifyReleaseArchive(root, kitId, lock, release.archive, archiveBytes);
      } catch (error) {
        return {
          kitId,
          hosted: false,
          source: 'unavailable',
          recommendations: [],
          capabilities: [],
          profiles: [],
          warning: `cached archive failed verification: ${errorMessage(error)}`,
        };
      }
      if (verified.manifestDigest !== release.manifest || verified.manifest.id !== release.id) {
        return {
          kitId,
          hosted: false,
          source: 'unavailable',
          recommendations: [],
          capabilities: [],
          profiles: [],
          warning: 'cached archive manifest does not match workspace lock',
        };
      }

      const capabilities = new Set<string>();
      const profiles = new Set<string>();
      for (const [filePath, bytes] of verified.files) {
        if (!filePath.startsWith('.ia/src/') || !filePath.endsWith('.ia')) continue;
        try {
          collectDeclarationsFromIaText(decodeUtf8Strict(bytes), capabilities, profiles);
        } catch {
          // Non-UTF-8 files are skipped; verified source pins are already UTF-8 checked.
        }
      }

      const recommendEntry =
        verified.files.get('bindings.json') !== undefined
          ? { label: 'bindings.json', bytes: verified.files.get('bindings.json')! }
          : verified.files.get('.ia/bindings.recommend.json') !== undefined
            ? { label: '.ia/bindings.recommend.json', bytes: verified.files.get('.ia/bindings.recommend.json')! }
            : null;
      const parsedRecs =
        recommendEntry === null
          ? { recommendations: [], warnings: [] }
          : parseRecommendationsBytes(recommendEntry.bytes, kitId, recommendEntry.label);

      return {
        kitId,
        hosted: false,
        source: 'archive',
        recommendations: parsedRecs.recommendations,
        capabilities: [...capabilities].sort(),
        profiles: [...profiles].sort(),
        warning: summarizeMetadataWarnings(
          kitId,
          parsedRecs.recommendations,
          capabilities,
          profiles,
          parsedRecs.warnings,
        ),
      };
    }
  }

  const homeDir = findHomeKitDirectory(kitId, release?.version, env);
  if (homeDir !== null) {
    const capabilities = new Set<string>();
    const profiles = new Set<string>();
    const iaBuffers: Buffer[] = [];
    walkIaFilesUnderDir(join(homeDir, '.ia', 'src'), iaBuffers, { count: 0 });
    for (const bytes of iaBuffers) {
      try {
        collectDeclarationsFromIaText(decodeUtf8Strict(bytes), capabilities, profiles);
      } catch {
        // Ignore non-UTF-8 files in home kit tree.
      }
    }
    const homeBindings = readSafeSubfile(homeDir, ['bindings.json'], BINDINGS_LIMIT);
    const homeRecommend =
      homeBindings === null ? readSafeSubfile(homeDir, ['.ia', 'bindings.recommend.json'], BINDINGS_LIMIT) : null;
    const parsedRecs =
      homeBindings !== null
        ? parseRecommendationsBytes(homeBindings, kitId, join(homeDir, 'bindings.json'))
        : homeRecommend !== null
          ? parseRecommendationsBytes(homeRecommend, kitId, join(homeDir, '.ia', 'bindings.recommend.json'))
          : { recommendations: [], warnings: [] };

    return {
      kitId,
      hosted: false,
      source: 'home',
      recommendations: parsedRecs.recommendations,
      capabilities: [...capabilities].sort(),
      profiles: [...profiles].sort(),
      warning: summarizeMetadataWarnings(
        kitId,
        parsedRecs.recommendations,
        capabilities,
        profiles,
        parsedRecs.warnings,
      ),
    };
  }

  return {
    kitId,
    hosted: false,
    source: 'unavailable',
    recommendations: [],
    capabilities: [],
    profiles: [],
    warning: 'no verified local archive or home kit found for recommendations',
  };
}

function decodeWorkspaceLockBytes(rawBytes: Buffer, lockPath: string, rootFlag: string): DistributionLock {
  try {
    return decodeDistributionLock(decodeDistributionJson(decodeUtf8Strict(rawBytes)));
  } catch (error) {
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `${lockPath} could not be decoded: ${errorMessage(error)}`,
      3,
      { path: lockPath },
      `Run "ia doctor${rootFlag}" to inspect the workspace lock.`,
    );
  }
}

function validateRequestedKey(key: string, path: string, rootFlag: string): void {
  if (key === 'development' || key.startsWith('development.')) {
    const suggested = key === 'development' ? 'delivery' : `delivery${key.slice('development'.length)}`;
    throw malformedBindings(path, retiredEntryMessage('development', 'delivery', `key ${key}`, suggested), rootFlag);
  }
  if (!ACTIVE_BINDING_KEY.test(key)) {
    throw malformedBindings(
      path,
      `Invalid binding key ${key}: expected <entry>.<activity> with entry in ${BINDING_ENTRIES.join(', ')}`,
      rootFlag,
    );
  }
}

function recommendationToEntry(rec: KitRecommendation): BindingEntry {
  return rec.profile !== undefined
    ? { kit: rec.kit, capability: rec.capability, profile: rec.profile }
    : { kit: rec.kit, capability: rec.capability };
}

function matchesSingleBinding(existing: readonly BindingEntry[], proposed: KitRecommendation): boolean {
  if (existing.length !== 1) return false;
  const only = existing[0]!;
  return (
    only.kit === proposed.kit &&
    only.capability === proposed.capability &&
    (only.profile ?? undefined) === (proposed.profile ?? undefined)
  );
}

export function planKitBind(input: {
  readonly root: string;
  readonly kitId: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly key?: string | undefined;
  readonly capability?: string | undefined;
  readonly profile?: string | undefined;
  readonly replace?: readonly string[] | undefined;
  readonly rooted?: boolean | undefined;
}): KitBindPlan {
  const root = resolve(input.root);
  const rootFlag = rootSuffix(input.root, input.rooted);
  const { snapshot: beforeLock, lockBytes } = captureLockSnapshotWithBytes(root);
  if (lockBytes === null) throw kitNotInstalled(input.kitId, beforeLock.lockPath, rootFlag);
  const lock = decodeWorkspaceLockBytes(lockBytes, beforeLock.lockPath, rootFlag);

  const isHosted = lockedHostedKits(lock).some((entry) => entry.id === input.kitId);
  const isRelease = lockedReleases(lock).some((pkg) => pkg.id === input.kitId);
  if (!isHosted && !isRelease) throw kitNotInstalled(input.kitId, beforeLock.lockPath, rootFlag);

  const beforeBindings = captureBindingsSnapshot(root);

  if (input.key !== undefined) validateRequestedKey(input.key, beforeBindings.path, rootFlag);
  for (const replaceKey of input.replace ?? []) validateRequestedKey(replaceKey, beforeBindings.path, rootFlag);

  const metadata = extractKitBindingMetadata(root, input.kitId, lock, input.env);

  if (isHosted) {
    if (input.key !== undefined || input.capability !== undefined || input.profile !== undefined) {
      throw hostedNoCapabilitySource(input.kitId, beforeLock.lockPath, rootFlag);
    }
    return {
      root,
      kitId: input.kitId,
      hosted: true,
      metadata,
      beforeBindings,
      beforeLock,
      additions: [],
      replacements: [],
      unchanged: [],
      conflicts: [],
      nextDoc: null,
      wouldWrite: false,
    };
  }

  if ((input.key !== undefined) !== (input.capability !== undefined)) {
    throw malformedBindings(beforeBindings.path, 'Explicit binding requires both key and capability', rootFlag);
  }
  if (input.profile !== undefined && input.key === undefined) {
    throw malformedBindings(beforeBindings.path, 'Explicit profile requires key and capability', rootFlag);
  }

  const proposedList: readonly KitRecommendation[] =
    input.key !== undefined && input.capability !== undefined
      ? [
          input.profile !== undefined
            ? { key: input.key, kit: input.kitId, capability: input.capability, profile: input.profile }
            : { key: input.key, kit: input.kitId, capability: input.capability },
        ]
      : metadata.recommendations;

  const declaredCapabilities = new Set(metadata.capabilities);
  const declaredProfiles = new Set(metadata.profiles);
  for (const proposed of proposedList) {
    if (proposed.kit !== input.kitId) {
      throw undeclaredBinding(
        input.kitId,
        `binding for ${proposed.key} targets ${proposed.kit} rather than ${input.kitId}`,
        beforeBindings.path,
        rootFlag,
      );
    }
    if (!declaredCapabilities.has(proposed.capability)) {
      throw undeclaredBinding(
        input.kitId,
        `capability ${proposed.capability} for ${proposed.key} is not declared by this kit`,
        beforeBindings.path,
        rootFlag,
      );
    }
    if (proposed.profile !== undefined && !declaredProfiles.has(proposed.profile)) {
      throw undeclaredBinding(
        input.kitId,
        `agent-profile ${proposed.profile} for ${proposed.key} is not declared by this kit`,
        beforeBindings.path,
        rootFlag,
      );
    }
  }

  const baseDoc: BindingsDocument = beforeBindings.doc ?? {
    format: 1,
    bindings: {},
    singleKeys: new Set<string>(),
    precedence: [],
    defaults: {},
    hasPrecedence: false,
    hasDefaults: false,
    extraTopLevel: {},
  };

  const replaceSet = new Set(input.replace ?? []);
  const nextBindings: Record<string, readonly BindingEntry[]> = {};
  for (const [key, entries] of Object.entries(baseDoc.bindings)) {
    setDataProperty(
      nextBindings,
      key,
      entries.map((entry) => cloneBindingEntry(entry)),
    );
  }
  const nextSingleKeys = new Set<string>(baseDoc.singleKeys);

  const additions: KitRecommendation[] = [];
  const replacements: {
    readonly key: string;
    readonly previous: readonly BindingEntry[];
    readonly proposed: KitRecommendation;
  }[] = [];
  const unchanged: KitRecommendation[] = [];
  const conflicts: BindingConflict[] = [];

  for (const proposed of proposedList) {
    const existing = Object.hasOwn(baseDoc.bindings, proposed.key) ? baseDoc.bindings[proposed.key] : undefined;
    if (existing === undefined) {
      additions.push(proposed);
      setDataProperty(nextBindings, proposed.key, [recommendationToEntry(proposed)]);
      nextSingleKeys.add(proposed.key);
      continue;
    }
    if (matchesSingleBinding(existing, proposed)) {
      unchanged.push(proposed);
      continue;
    }
    if (replaceSet.has(proposed.key)) {
      replacements.push({
        key: proposed.key,
        previous: existing.map((entry) => cloneBindingEntry(entry)),
        proposed,
      });
      setDataProperty(nextBindings, proposed.key, [recommendationToEntry(proposed)]);
      nextSingleKeys.add(proposed.key);
      continue;
    }
    conflicts.push({
      key: proposed.key,
      existing: existing.map((entry) => cloneBindingEntry(entry)),
      proposed,
    });
  }

  const wouldWrite = additions.length > 0 || replacements.length > 0;
  const nextDoc: BindingsDocument | null = wouldWrite
    ? {
        format: 1,
        bindings: nextBindings,
        singleKeys: nextSingleKeys,
        precedence: [...baseDoc.precedence],
        defaults: cloneDefaults(baseDoc.defaults),
        hasPrecedence: baseDoc.hasPrecedence,
        hasDefaults: baseDoc.hasDefaults,
        extraTopLevel: cloneRecord(baseDoc.extraTopLevel),
      }
    : null;

  return {
    root,
    kitId: input.kitId,
    hosted: false,
    metadata,
    beforeBindings,
    beforeLock,
    additions,
    replacements,
    unchanged,
    conflicts,
    nextDoc,
    wouldWrite,
  };
}

export function applyKitBind(plan: KitBindPlan, hooks?: KitBindWriteHooks): KitBindResult {
  if (!plan.wouldWrite || plan.nextDoc === null) {
    return { plan, applied: false, path: null };
  }
  const lockBefore = captureLockSnapshot(plan.root);
  if (!sameLockSnapshot(plan.beforeLock, lockBefore)) {
    throw bindingsChanged(
      plan.beforeLock.lockPath,
      'Workspace lock changed after bind plan was prepared; plan again before writing bindings',
    );
  }
  const path = writeBindingsGuarded(plan.root, plan.nextDoc, plan.beforeBindings, {
    beforeWrite: () => {
      hooks?.beforeWrite?.();
      const lockNow = captureLockSnapshot(plan.root);
      if (!sameLockSnapshot(plan.beforeLock, lockNow)) {
        throw bindingsChanged(
          plan.beforeLock.lockPath,
          'Workspace lock changed concurrently before bindings were written; plan again before writing bindings',
        );
      }
    },
  });
  return { plan, applied: true, path };
}
