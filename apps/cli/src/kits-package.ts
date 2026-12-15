/**
 * An npm package of IA kits (contract C7b, ia-kb `dec-133`): `ia install --package <name>[@<version>]` records it as
 * one `package` entry in `.ia/distributions.lock.json` and installs the kit archives it carries as ordinary releases;
 * `ia restore` refetches them by digest. npm is transport only: no kit is ever read from the npm package folder.
 *
 * The package carries, for each kit `package.json` `ia.kits` lists (`{id, version, archive, manifest}`), the IA archive
 * `archives/<archive>.ia.tgz`. Reading one:
 * - `npm view <name>@<version> --json` gives the exact version, `dist.integrity` and `ia.kits`;
 * - the tarball is read from npm's content-addressed cache, `<npm cache>/_cacache/content-v2/sha512/<h[0:2]>/<h[2:4]>/<h[4:]>`,
 *   where `h` is the hex of the integrity's SHA-512 and `<npm cache>` is `npm_config_cache`, else `npm config get cache`,
 *   else npm's default (`%LocalAppData%\npm-cache` on Windows, `~/.npm` elsewhere); its size is checked against the 64 MiB
 *   archive limit before any byte is read, and its bytes must hash to the integrity;
 * - when it is not cached and the run is not `--offline`, IA downloads it itself from the `dist.tarball` npm view names,
 *   counting its bytes against the same limit, and gives the verified bytes to npm's cache (`npm cache add <file>`);
 * - each archive is verified against its archive and manifest digests and written to the workspace archive cache.
 *
 * `IA_NPM` names a Node script to run instead of `npm`; it exists for tests and is not a user-facing setting. `npm`
 * itself is found on qualified PATH entries and run from the home directory (program.ts).
 */
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  canonicalDistributionJson,
  decodeDistributionLock,
  DISTRIBUTION_ENGINE_VERSION,
  DISTRIBUTION_LIMITS,
  hash as sha256Digest,
  lockEngineMarker,
  lockEntryKey,
  packageId,
  version as exactSemver,
} from '@inventarch/db/distribution';
import type { DistributionLock, HostedEntry, LockEntry, PackageEntry, PackageKit } from '@inventarch/db/distribution';
import { inspectArchiveMetadata } from '@inventarch/distribution/archive';
import { cacheArchive, cachePath } from '@inventarch/distribution/install';
import { fetchBounded } from '@inventarch/distribution/internal/bounded-fetch';
import type { DestinationPolicy } from '@inventarch/distribution/registry';
import { Refusal } from './consumer.js';
import { OWN_GROUP, stopTree } from './process-tree.js';
import { cmdArgument, findProgram, programEnv, programHome, windowsShell, windowsShellArgs } from './program.js';
import { quote } from './render.js';

type Env = Readonly<Record<string, string | undefined>>;
/** `npm view`, `npm config get` and `npm cache add` each get two minutes. */
const NPM_TIMEOUT = 120_000;
/** What one npm command may print on each of its streams. It does not bound what npm downloads to print it. */
const NPM_OUTPUT_LIMIT = DISTRIBUTION_LIMITS.metadata;
/** The variables that steer a test's fake npm. Only the ones this invocation was given reach it. */
const FAKE_VARIABLE = /^(IA_NPM_|FAKE_NPM_)/;
const EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const SPEC = /^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@([0-9A-Za-z.+-]+))?$/;
const HOSTED_SPEC = /^([a-z][a-z0-9.-]*\/[a-z][a-z0-9-]*)@(.+)$/;
const INTEGRITY = /^sha512-([A-Za-z0-9+/]{86}==)$/;

/** One npm command's end: its exit, stdout, both streams for a refusal, and whether it printed more than it may. */
export interface NpmResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly output: string;
  readonly oversize?: boolean;
}
/** Runs one npm command; an abort of `signal` ends it with everything it started, and rejects with the signal's reason. */
export type Npm = (args: readonly string[], signal?: AbortSignal | undefined) => Promise<NpmResult>;
export function npmRunner(env: Env, timeout: number = NPM_TIMEOUT): Npm {
  const fake = env['IA_NPM'],
    failed = (output: string): NpmResult => ({ status: null, stdout: '', output });
  return async (asked, signal) => {
    // npm's weekly update check would be one more registry request, uncounted, and one an offline run must not make.
    const args = [...asked, '--no-update-notifier'];
    if (fake !== undefined)
      return bounded(
        process.execPath,
        [fake, ...args],
        {
          env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !FAKE_VARIABLE.test(name))),
            ...Object.fromEntries(Object.entries(env).filter(([name]) => FAKE_VARIABLE.test(name))),
          },
        },
        timeout,
        signal,
      );
    const options = { env: programEnv(env) };
    const program = findProgram('npm', env, 'program');
    if (program !== null) return bounded(program, args, options, timeout, signal);
    const script = findProgram('npm', env, 'script');
    if (script === null) return failed('npm was not found on a qualified PATH entry');
    const quoted = args.map(cmdArgument);
    if (quoted.some((value) => value === null)) return failed('cmd.exe cannot pass an argument of npm unchanged');
    return bounded(
      windowsShell(env),
      windowsShellArgs(script, quoted as string[]),
      { ...options, windowsVerbatimArguments: true },
      timeout,
      signal,
    );
  };
}
/**
 * One child in a process group of its own, from the home directory. Its whole tree is stopped when the caller aborts,
 * when it runs past `timeout`, when a stream passes `NPM_OUTPUT_LIMIT` and when this process exits, and its end is
 * awaited, so nothing it started still reads or writes a file once this settles.
 */
function bounded(
  file: string,
  args: readonly string[],
  options: SpawnOptions & { readonly env: NodeJS.ProcessEnv },
  timeout: number,
  signal: AbortSignal | undefined,
): Promise<NpmResult> {
  signal?.throwIfAborted();
  return new Promise((done, refuse) => {
    const child = spawn(file, [...args], {
      ...options,
      cwd: programHome(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: OWN_GROUP,
    });
    const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let why = '',
      oversize = false;
    const kill = (): void => stopTree(child, options.env);
    // The pipes are closed too: a process that left the tree would otherwise keep `close` from ever coming.
    const stop = (): void => {
      kill();
      child.stdout!.destroy();
      child.stderr!.destroy();
    };
    const timer = setTimeout(() => {
      why = `npm timed out after ${timeout / 1000} s and was stopped`;
      stop();
    }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    // First of the exit listeners, so npm has ended before its caller's removes the folder npm reads.
    process.prependListener('exit', kill);
    const settle = (status: number | null): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      process.off('exit', kill);
      if (signal?.aborted === true) return refuse(signal.reason);
      const [stdout, stderr] = [out.stdout, out.stderr].map((chunks) => Buffer.concat(chunks).toString('utf8'));
      const ended = why === '' ? status : null;
      done({ status: ended, stdout: stdout!, output: `${oversize ? '' : stdout}${stderr}${why}`.trim(), oversize });
    };
    for (const name of ['stdout', 'stderr'] as const) {
      let size = 0;
      child[name]!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= NPM_OUTPUT_LIMIT) out[name].push(chunk);
        else if (!oversize) {
          oversize = true;
          why = `npm printed more than ${NPM_OUTPUT_LIMIT} bytes and was stopped`;
          stop();
        }
      });
    }
    child.once('error', (error) => {
      why ||= error.message;
      if (child.pid === undefined) settle(null);
    });
    child.once('close', settle);
  });
}

/** A refusal for a package npm could not provide, naming the command that tries again. */
const unavailable = (
  spec: string,
  detail: string,
  again: string,
  fix = `Once ${spec} is published and npm can reach its registry`,
): Refusal =>
  new Refusal(
    'IA-CLI-KITS-PACKAGE-UNAVAILABLE',
    `The kits package ${spec} is unavailable: ${detail}`,
    3,
    null,
    `${fix}, run "${again}" again.`,
  );

/** `<name>[@<version>]`, the version `latest` when none is given. */
export function packageSpec(input: string, again: string): { readonly name: string; readonly version: string } {
  const match = SPEC.exec(input);
  if (match === null || Buffer.byteLength(match[1]!) > 214)
    throw new Refusal(
      'IA-CLI-USAGE',
      `--package takes <name>[@<version>]: ${input}`,
      2,
      null,
      `Run "${again.replace(input, '<name>@<version>')}".`,
    );
  return { name: match[1]!, version: match[2] ?? 'latest' };
}

/** What `npm view` reports for one version: the exact version, its tarball and integrity, and the kits `ia.kits` lists. */
export interface ViewedPackage {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  /** `dist.tarball`, or null when npm gave none. */
  readonly tarball: string | null;
  readonly kits: readonly {
    readonly id: string;
    readonly version: string;
    readonly archive: string;
    readonly manifest: string;
  }[];
}
export async function viewPackage(
  npm: Npm,
  name: string,
  version: string,
  again: string,
  signal?: AbortSignal | undefined,
): Promise<ViewedPackage> {
  const spec = `${name}@${version}`;
  const result = await npm(['view', spec, '--json'], signal);
  if (result.oversize === true)
    throw new Refusal(
      'IA-DIST-LIMIT-EXCEEDED',
      `What npm view prints for ${spec} exceeds ${NPM_OUTPUT_LIMIT} bytes`,
      3,
      null,
      `Publish a version of the kits package with a smaller package.json, then run "ia install --package ${name}@<version>".`,
    );
  if (result.status !== 0) throw unavailable(spec, result.output || `npm view exited ${String(result.status)}`, again);
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    // A range can answer with several versions; an exact version or a dist-tag answers with one object.
    const row = Array.isArray(parsed) ? parsed.at(-1) : parsed;
    if (row === null || typeof row !== 'object') throw new Error('not an object');
    manifest = row as Record<string, unknown>;
  } catch {
    throw unavailable(spec, 'npm view printed no JSON manifest', again);
  }
  const dist = manifest['dist'] as { integrity?: unknown; tarball?: unknown } | undefined;
  const integrity = dist?.integrity;
  const ia = manifest['ia'] as { format?: unknown; kits?: unknown } | undefined;
  if (manifest['name'] !== name || typeof manifest['version'] !== 'string' || !EXACT.test(manifest['version']))
    throw unavailable(spec, 'npm view named another package or no exact version', again);
  if (typeof integrity !== 'string' || !INTEGRITY.test(integrity))
    throw unavailable(spec, 'npm view gave no sha512 dist.integrity', again);
  if (ia?.format !== 1 || !Array.isArray(ia.kits) || ia.kits.length === 0)
    throw unavailable(spec, 'its package.json has no format 1 ia.kits list', again);
  const kits = (ia.kits as unknown[]).map((value) => {
    const row = (value ?? {}) as Record<string, unknown>;
    if (!['id', 'version', 'archive', 'manifest'].every((field) => typeof row[field] === 'string'))
      throw unavailable(spec, 'an ia.kits row lacks its id, version, archive or manifest', again);
    return {
      id: row['id'] as string,
      version: row['version'] as string,
      archive: row['archive'] as string,
      manifest: row['manifest'] as string,
    };
  });
  const tarball = typeof dist?.tarball === 'string' ? dist.tarball : null;
  return { name, version: manifest['version'], integrity, tarball, kits };
}

/** npm's cache folder: `npm_config_cache`, else `npm config get cache`, else npm's default. */
export async function npmCache(npm: Npm, env: Env, signal?: AbortSignal | undefined, offline = false): Promise<string> {
  const configured = env['npm_config_cache'] ?? env['NPM_CONFIG_CACHE'];
  if (configured !== undefined && isAbsolute(configured)) return configured;
  const asked = await npm(['config', 'get', 'cache', ...(offline ? ['--offline'] : [])], signal);
  const answer = asked.status === 0 ? asked.stdout.trim().split(/\r?\n/).at(-1) : undefined;
  if (answer !== undefined && isAbsolute(answer)) return answer;
  if (process.platform === 'win32' && env['LOCALAPPDATA']) return join(env['LOCALAPPDATA'], 'npm-cache');
  return join(env['HOME'] ?? homedir(), '.npm');
}
/** Where npm's content-addressed cache keeps the tarball whose integrity is `integrity`. */
export function cachedTarballPath(cache: string, integrity: string): string {
  const match = INTEGRITY.exec(integrity);
  if (match === null)
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `Not an npm sha512 integrity: ${integrity}`,
      3,
      null,
      'Restore the exact lock from source control, then run "ia restore".',
    );
  const hex = Buffer.from(match[1]!, 'base64').toString('hex');
  return join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}
export const integrityOf = (bytes: Uint8Array): string =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** An operator-owned file larger than the limit it was read under. */
class OperatorFileTooLarge extends Error {}
/** An operator-owned file that is not a regular file, or that grew while it was read. */
class OperatorFileUnreadable extends Error {}
/**
 * The bytes of an operator-owned file of at most `limit` bytes: open without blocking on a FIFO, `fstat` the opened
 * file, refuse anything but a regular file or a size over `limit` before any read, then read at most `limit + 1`
 * bytes and refuse growth. Links are followed: npm's cache is the operator's, as the user config is.
 */
export function boundedOperatorFile(path: string, limit: number): Buffer {
  const fd = openSync(realpathSync(path), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new OperatorFileUnreadable(`${path} is not a regular file`);
    if (stat.size > limit) throw new OperatorFileTooLarge(`${path} is larger than ${limit} bytes`);
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    for (let read = 1; read > 0 && length < bytes.length; length += read)
      read = readSync(fd, bytes, length, bytes.length - length, null);
    if (length !== stat.size) throw new OperatorFileUnreadable(`${path} changed while it was read`);
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/** How a command acquires package tarballs, beside npm itself. */
export interface AcquireOptions {
  readonly offline: boolean;
  readonly again: string;
  readonly signal?: AbortSignal | undefined;
  /** Where the download may connect; without one only `IA_PRIVATE_REGISTRIES` approves a private host. */
  readonly destination?: DestinationPolicy | undefined;
}
/** A package by the integrity its tarball must hash to; `tarball` is absent when only a lock names the package. */
interface PackagePin {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly tarball?: string | null;
}
const oversized = (pkg: PackagePin, what: string): Refusal =>
  new Refusal(
    'IA-DIST-LIMIT-EXCEEDED',
    `${what} of ${pkg.name}@${pkg.version} exceeds ${DISTRIBUTION_LIMITS.compressed} bytes`,
    3,
    null,
    `Publish a smaller version of the kits package (kit archives are limited to 64 MiB compressed), then run "ia install --package ${pkg.name}@<version>".`,
  );
/**
 * The answers of `fetchBounded` that npm might get past and IA does not: a status that asks for npm's credentials (a
 * registry also hides a private package behind 404), a redirect, and a certificate signed by a CA only npm knows.
 */
const NPM_ONLY =
  /returned (?:401|403|404)$|\((?:unexpected redirect|self-signed certificate[^()]*|unable to (?:verify|get)[^()]*certificate)\)/;
/**
 * Downloads a package's tarball by IA itself, so its bytes are counted exactly as they arrive: the transfer stops at
 * the first chunk past the limit, and only bytes that hash to the integrity are returned. A tarball IA cannot read that
 * way is refused; npm is never asked to download one, because its download cannot be counted.
 */
async function downloadTarball(
  pkg: PackagePin,
  url: string | null,
  { again, signal, destination }: AcquireOptions,
): Promise<Buffer> {
  const spec = `${pkg.name}@${pkg.version}`;
  const unbounded = (why: string): Refusal =>
    new Refusal(
      'IA-DIST-LIMIT-EXCEEDED',
      `The size of ${spec} cannot be bounded while it downloads: ${why}. ia reads a tarball only over HTTPS, without npm's credentials or certificate settings and without a redirect; a 404 means it needs credentials or does not exist`,
      3,
      null,
      `Publish ${pkg.name} where its tarball can be read that way, then run "${again}" again.`,
    );
  if (url === null) throw unbounded('npm view gave no dist.tarball');
  // Checked here too, so no message repeats a password the URL carries.
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed?.protocol !== 'https:' || parsed.username || parsed.password)
    throw unbounded('its dist.tarball is not a credential-free HTTPS URL');
  let bytes: Buffer;
  try {
    bytes = (await fetchBounded({
      url,
      limit: DISTRIBUTION_LIMITS.compressed,
      label: `The tarball of ${spec} at`,
      oversize: () => 'oversize',
      signal,
      destination,
      // npm had no cap on a download; two minutes, as each npm command gets, is 64 MiB at about 4.5 Mbit/s.
      timeout: NPM_TIMEOUT,
    }))!;
  } catch (error) {
    const { code, message } = error as { readonly code?: unknown; readonly message: string };
    // Only what follows the URL, which the registry chose, says how the transfer failed.
    const failure = message.slice(message.indexOf(url) + url.length);
    if (code === 'IA-DIST-LIMIT-EXCEEDED') throw oversized(pkg, 'The tarball');
    if (code !== 'IA-DIST-ARTIFACT-UNAVAILABLE') throw error;
    throw NPM_ONLY.test(failure)
      ? unbounded(message)
      : unavailable(
          spec,
          message,
          again,
          'Once ia itself, which does not read npm proxy settings, can reach that host',
        );
  }
  if (integrityOf(bytes) !== pkg.integrity)
    throw new Refusal(
      'IA-DIST-INTEGRITY-MISMATCH',
      `The tarball of ${spec} at ${url} does not hash to ${pkg.integrity}`,
      3,
      null,
      `Check that its registry serves the published tarball, then run "${again}" again.`,
    );
  return bytes;
}

const STAGING = 'ia-kits-tarball-',
  STAGED = new RegExp(`^${STAGING}[A-Za-z0-9]{6}$`);
/** Removes this user's staging folders that no live acquisition can still own, left by a process that was killed. */
function sweepStaging(): void {
  const dir = tmpdir(),
    expired = Date.now() - 2 * NPM_TIMEOUT,
    user = process.getuid?.();
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => STAGED.test(name));
  } catch {
    return;
  }
  for (const name of names)
    try {
      const path = join(dir, name),
        stat = lstatSync(path);
      if (stat.isDirectory() && stat.mtimeMs < expired && (user === undefined || stat.uid === user))
        rmSync(path, { recursive: true, force: true });
    } catch {
      // Another process removed it first, or Windows holds it: the next acquisition tries again.
    }
}
/**
 * Gives verified tarball bytes to npm's cache, where `--offline` looks for them, through a staging folder that is
 * removed however this ends: a process exit, which runs no `finally`, included.
 */
async function promote(npm: Npm, cache: string, bytes: Buffer, signal: AbortSignal | undefined): Promise<NpmResult> {
  const staging = mkdtempSync(join(resolve(tmpdir()), STAGING));
  const clean = (): void => {
    try {
      rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows may still hold the file; a later acquisition sweeps the folder.
    }
  };
  process.on('exit', clean);
  try {
    const file = join(staging, 'package.tgz');
    writeFileSync(file, bytes);
    // Named, so npm writes where ia reads, whatever spelling of npm_config_cache a Windows environment also holds.
    return await npm(['cache', 'add', file, '--cache', cache], signal);
  } finally {
    clean();
    process.off('exit', clean);
  }
}

/**
 * The tarball of `name@version` with `integrity`: from npm's cache, read within the limit, or, when it is not there and
 * the run is not offline, downloaded within it and given to that cache. Its bytes must hash to the integrity.
 */
export async function packageTarball(npm: Npm, env: Env, pkg: PackagePin, options: AcquireOptions): Promise<Buffer> {
  const { again, signal } = options;
  const spec = `${pkg.name}@${pkg.version}`;
  const cache = await npmCache(npm, env, signal, options.offline),
    path = cachedTarballPath(cache, pkg.integrity);
  if (!existsSync(path)) {
    if (options.offline)
      throw new Refusal(
        'IA-DIST-RESTORE-REQUIRED',
        `The kits package ${spec} is not in npm's cache at ${path}, and this run is offline`,
        3,
        null,
        `Run "${again.replace(/ --offline\b/, '')}" with npm's registry reachable.`,
      );
    sweepStaging();
    const url =
      pkg.tarball === undefined ? (await viewPackage(npm, pkg.name, pkg.version, again, signal)).tarball : pkg.tarball;
    const downloaded = await downloadTarball(pkg, url, options);
    const added = await promote(npm, cache, downloaded, signal);
    if (added.status !== 0 || !existsSync(path))
      throw unavailable(spec, added.output || `npm cache add did not cache ${pkg.integrity}`, again);
    return downloaded;
  }
  let bytes: Buffer;
  try {
    bytes = boundedOperatorFile(path, DISTRIBUTION_LIMITS.compressed);
  } catch (error) {
    if (error instanceof OperatorFileTooLarge) throw oversized(pkg, "npm's cached tarball");
    if (error instanceof OperatorFileUnreadable)
      throw new Refusal(
        'IA-DIST-INTEGRITY-MISMATCH',
        `npm's cached tarball of ${spec} was not read: ${error.message}`,
        3,
        null,
        `Remove or repair that path in npm's cache, then run "${again}" again.`,
      );
    throw error;
  }
  if (integrityOf(bytes) !== pkg.integrity)
    throw new Refusal(
      'IA-DIST-INTEGRITY-MISMATCH',
      `npm's cached tarball of ${spec} at ${path} does not hash to ${pkg.integrity}`,
      3,
      null,
      `Repair npm's cache with npm cache verify, then run "${again}" again.`,
    );
  return bytes;
}

/** The regular files of an npm tarball, by path under its one top folder (npm writes `package/`). */
export function tarballFiles(input: Uint8Array): ReadonlyMap<string, Buffer> {
  let tar: Buffer;
  try {
    tar = gunzipSync(input, { maxOutputLength: DISTRIBUTION_LIMITS.expanded });
  } catch {
    throw new Refusal(
      'IA-DIST-ARCHIVE-INVALID',
      'The kits package tarball is not gzip within its limit',
      3,
      null,
      'Publish a fresh package build, then run "ia install --package <name>@<version>".',
    );
  }
  const files = new Map<string, Buffer>();
  const field = (at: number, length: number): string =>
    tar
      .subarray(at, at + length)
      .toString('utf8')
      .replace(/\0[\s\S]*$/, '');
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(at + 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > tar.length)
      throw new Refusal(
        'IA-DIST-ARCHIVE-INVALID',
        'The kits package tarball has a damaged entry',
        3,
        null,
        'Publish a fresh package build, then run "ia install --package <name>@<version>".',
      );
    const type = field(at + 156, 1);
    const prefix = field(at + 345, 155),
      path = (prefix ? `${prefix}/` : '') + field(at, 100);
    if (type === '0' || type === '') {
      const relative = path.split('/').slice(1).join('/');
      if (relative && !relative.split('/').some((part) => part === '..' || part === ''))
        files.set(relative, Buffer.from(tar.subarray(at + 512, at + 512 + size)));
      if (files.size > DISTRIBUTION_LIMITS.files)
        throw new Refusal(
          'IA-DIST-LIMIT-EXCEEDED',
          'The kits package tarball has too many files',
          3,
          null,
          'Publish a fresh package build, then run "ia install --package <name>@<version>".',
        );
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/**
 * The lock entry for a package and the archives that install it: each `ia.kits` row's `archives/<archive>.ia.tgz`,
 * verified against its archive and manifest digests and its id and version, with the dependency ids its manifest names.
 */
export function packageEntry(
  viewed: Omit<ViewedPackage, 'tarball'>,
  tarball: Uint8Array,
  again: string,
): { readonly entry: PackageEntry; readonly archives: ReadonlyMap<string, Buffer> } {
  const spec = `${viewed.name}@${viewed.version}`;
  const files = tarballFiles(tarball);
  const archives = new Map<string, Buffer>();
  const kits = viewed.kits.map((row): PackageKit => {
    const bytes = files.get(`archives/${row.archive}.ia.tgz`);
    if (bytes === undefined)
      throw unavailable(spec, `it carries no archives/${row.archive}.ia.tgz for ${row.id}@${row.version}`, again);
    let pending: ReturnType<typeof inspectArchiveMetadata>['pending'];
    try {
      ({ pending } = inspectArchiveMetadata(bytes, row.archive));
    } catch (error) {
      throw unavailable(spec, `archives/${row.archive}.ia.tgz: ${(error as Error).message}`, again);
    }
    if (
      pending.manifestDigest !== row.manifest ||
      pending.manifest.id !== row.id ||
      pending.manifest.version !== row.version
    )
      throw unavailable(
        spec,
        `archives/${row.archive}.ia.tgz is not ${row.id}@${row.version} with manifest ${row.manifest}`,
        again,
      );
    archives.set(row.archive, bytes);
    return {
      id: row.id,
      version: row.version,
      archive: row.archive,
      manifest: row.manifest,
      dependencies: pending.manifest.dependencies.map((dependency) => dependency.id).sort(),
    };
  });
  kits.sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    entry: { kind: 'package', name: viewed.name, version: viewed.version, integrity: viewed.integrity, kits },
    archives,
  };
}

export interface HostedPinInput {
  readonly spec: string;
  readonly archive: string;
  readonly manifest: string;
}

function parseHostedIdVersion(input: string): { readonly id: string; readonly version: string } | null {
  const match = HOSTED_SPEC.exec(input);
  if (match === null) return null;
  try {
    return { id: packageId(match[1]!), version: exactSemver(match[2]!) };
  } catch {
    return null;
  }
}

function validDigestOrPlaceholder(value: string | undefined): string {
  if (value === undefined) return '<sha256>';
  try {
    return sha256Digest(value);
  } catch {
    return '<sha256>';
  }
}

/** `<provider/name>@<exact-version>` with exact 64-hex `archive` and `manifest` digests for a hosted kit pin. */
export function hostedSpec(input: HostedPinInput, root?: string | undefined): HostedEntry {
  const parsed = parseHostedIdVersion(input.spec);
  if (parsed === null) {
    const archiveToken = validDigestOrPlaceholder(input.archive),
      manifestToken = validDigestOrPlaceholder(input.manifest);
    throw new Refusal(
      'IA-CLI-USAGE',
      `--hosted takes <provider/name>@<exact-version>: ${input.spec}`,
      2,
      null,
      `Run "ia install --hosted <provider/name>@<version> --archive ${archiveToken} --manifest ${manifestToken}${root === undefined ? '' : ` --root ${quote(root)}`}".`,
    );
  }
  const specToken = quote(`${parsed.id}@${parsed.version}`);
  let archive: string;
  try {
    archive = sha256Digest(input.archive);
  } catch {
    const manifestToken = validDigestOrPlaceholder(input.manifest);
    throw new Refusal(
      'IA-CLI-USAGE',
      `--archive takes a 64-character lowercase hex SHA-256 digest: ${input.archive}`,
      2,
      null,
      `Run "ia install --hosted ${specToken} --archive <sha256> --manifest ${manifestToken}${root === undefined ? '' : ` --root ${quote(root)}`}".`,
    );
  }
  let manifest: string;
  try {
    manifest = sha256Digest(input.manifest);
  } catch {
    throw new Refusal(
      'IA-CLI-USAGE',
      `--manifest takes a 64-character lowercase hex SHA-256 digest: ${input.manifest}`,
      2,
      null,
      `Run "ia install --hosted ${specToken} --archive ${archive} --manifest <sha256>${root === undefined ? '' : ` --root ${quote(root)}`}".`,
    );
  }
  return { kind: 'hosted', id: parsed.id, version: parsed.version, hosted: true, archive, manifest };
}

/** Validates `--hosted`, `--archive` and `--manifest` CLI lists at usage class (exit 2) before reading any workspace. */
export function parseHostedArguments(
  hosted: readonly string[],
  archives: readonly string[],
  manifests: readonly string[],
  root?: string | undefined,
): readonly HostedPinInput[] {
  if (hosted.length === 0 && archives.length === 0 && manifests.length === 0) return [];
  if (hosted.length === 0)
    throw new Refusal(
      'IA-CLI-USAGE',
      'Archive and manifest digests require a hosted kit specification',
      2,
      null,
      `Run "ia install --hosted <provider/name>@<version> --archive <sha256> --manifest <sha256>${root === undefined ? '' : ` --root ${quote(root)}`}".`,
    );
  if (archives.length !== hosted.length || manifests.length !== hosted.length) {
    const single = hosted.length === 1 ? parseHostedIdVersion(hosted[0]!) : null;
    const specToken = single === null ? '<provider/name>@<version>' : quote(`${single.id}@${single.version}`);
    const archiveToken = hosted.length === 1 ? validDigestOrPlaceholder(archives[0]) : '<sha256>';
    const manifestToken = hosted.length === 1 ? validDigestOrPlaceholder(manifests[0]) : '<sha256>';
    throw new Refusal(
      'IA-CLI-USAGE',
      'Each hosted kit pin requires matching archive and manifest SHA-256 digests',
      2,
      null,
      `Run "ia install --hosted ${specToken} --archive ${archiveToken} --manifest ${manifestToken}${root === undefined ? '' : ` --root ${quote(root)}`}".`,
    );
  }
  const inputs: HostedPinInput[] = hosted.map((spec, index) => ({
    spec,
    archive: archives[index]!,
    manifest: manifests[index]!,
  }));
  const seen = new Set<string>();
  for (const item of inputs) {
    const entry = hostedSpec(item, root);
    if (seen.has(entry.id))
      throw new Refusal(
        'IA-CLI-USAGE',
        `Duplicate --hosted kit id: ${entry.id}`,
        2,
        null,
        `Run "ia install --hosted ${quote(`${entry.id}@${entry.version}`)} --archive ${entry.archive} --manifest ${entry.manifest}${root === undefined ? '' : ` --root ${quote(root)}`}" specifying each hosted kit id at most once.`,
      );
    seen.add(entry.id);
  }
  return inputs;
}

/** `lock` with `entry` in place of any entry of its name: the engine an entry needs, every other byte kept. */
export function lockWithPackage(lock: DistributionLock | undefined, entry: PackageEntry): DistributionLock {
  const base = lock ?? { formatVersion: 1 as const, engine: DISTRIBUTION_ENGINE_VERSION, requests: [], packages: [] };
  const entries: LockEntry[] = [
    ...(base.entries ?? []).filter((row) => !(row.kind === 'package' && row.name === entry.name)),
    entry,
  ].sort((a, b) => (lockEntryKey(a) < lockEntryKey(b) ? -1 : lockEntryKey(a) > lockEntryKey(b) ? 1 : 0));
  const engine = lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, entries);
  return decodeDistributionLock({ ...base, engine, entries });
}

/** `lock` with `hosted` entries replacing any existing `hosted` entries of the same ids. */
export function lockWithHosted(lock: DistributionLock | undefined, hosted: readonly HostedEntry[]): DistributionLock {
  const base = lock ?? { formatVersion: 1 as const, engine: DISTRIBUTION_ENGINE_VERSION, requests: [], packages: [] };
  const seen = new Set<string>();
  for (const row of hosted) {
    if (seen.has(row.id)) throw new Error(`Duplicate --hosted kit id: ${row.id}`);
    seen.add(row.id);
  }
  const entries: LockEntry[] = [
    ...(base.entries ?? []).filter((row) => !(row.kind === 'hosted' && seen.has(row.id))),
    ...hosted,
  ].sort((a, b) => (lockEntryKey(a) < lockEntryKey(b) ? -1 : lockEntryKey(a) > lockEntryKey(b) ? 1 : 0));
  const engine = lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, entries);
  return decodeDistributionLock({ ...base, engine, entries });
}
export const sameLock = (a: DistributionLock | undefined, b: DistributionLock): boolean =>
  a !== undefined && canonicalDistributionJson(a) === canonicalDistributionJson(b);

/**
 * Puts every archive a lock's package entries name into the workspace archive cache: from npm's cache by the entry's
 * integrity, or downloaded unless offline. An archive the workspace cache already holds is not fetched again.
 */
export async function acquirePackageArchives(
  root: string,
  lock: DistributionLock,
  options: AcquireOptions & { readonly npm: Npm; readonly env: Env },
): Promise<void> {
  for (const entry of lock.entries ?? []) {
    if (entry.kind !== 'package') continue;
    const missing = entry.kits.filter((kit) => !existsSync(join(root, cachePath(kit.archive))));
    if (missing.length === 0) continue;
    const files = tarballFiles(await packageTarball(options.npm, options.env, entry, options));
    for (const kit of missing) {
      const bytes = files.get(`archives/${kit.archive}.ia.tgz`);
      if (bytes === undefined)
        throw new Refusal(
          'IA-DIST-RESTORE-REQUIRED',
          `${entry.name}@${entry.version} carries no archives/${kit.archive}.ia.tgz for ${kit.id}@${kit.version}`,
          3,
          { path: '.ia/distributions.lock.json' },
          `Restore the exact lock from source control, then run "${options.again}" again.`,
        );
      cacheArchive(root, bytes, kit.archive);
    }
  }
}
