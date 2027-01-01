import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  bindChecks,
  CHECK_EVIDENCE_WORD,
  EVIDENCE_DIRECTORY,
  evidenceText,
  open,
  readEvidence,
  reproducesEvidence,
  writeEvidence,
} from '@inventarch/db';
import type { CheckBinding, CheckCatalog, EvidenceWrite, Handle, LawStatus } from '@inventarch/db';
import {
  decodeDistributionJson,
  decodeDistributionLock,
  lockEngineMarker,
  lockedReleases,
  DISTRIBUTION_ENGINE_VERSION,
  DISTRIBUTION_LIMITS,
  INSTALL_PATHS,
  readInstalledGeneration,
} from '@inventarch/db/distribution';
import type {
  ActivationPointer,
  BundleMetadata,
  DistributionLock,
  GenerationInputs,
} from '@inventarch/db/distribution';
import { DraftError, formatDraft } from '@inventarch/authoring-system';
import type { DraftResult } from '@inventarch/authoring-system';
import { KERNEL_DIGEST, LANGUAGE_VERSION } from '@inventarch/language';
import { bindExecution, executionBindings } from '@inventarch/workspace-runtime/bind';
import type { BindingCatalog, BindingResult } from '@inventarch/workspace-runtime/bind';
import { acquireArtifact, readArtifactBytes } from './acquire.js';
import type { ArtifactRequest } from './acquire.js';
import type { DestinationPolicy } from './destination-policy.js';
import { inspectArchiveMetadata } from './archive.js';
import {
  ARCHIVE_CACHE,
  admitCatalogArchive,
  cacheArchive,
  cacheSelectedArchiveClosure,
  CACHED_ARCHIVE_NAME,
  cachePath,
  planInstallation,
} from './install.js';
import type { InstallationPlan } from './install.js';
import { packDistribution } from './pack.js';
import type { PackedDistribution } from './snapshot.js';
import type { ReleaseCandidate } from './resolve.js';
import {
  bytes,
  contained,
  createFile,
  DistributionError,
  fail,
  locate,
  object,
  portable,
  utf8,
  workspace,
} from './files.js';
import { observeHosts } from './host-observe.js';
import type { HostObservation, HostVerifier } from './host-observe.js';
import { joinedCatalog } from './implementations.js';
import type { HostTrust } from './implementations.js';

export { createFile, json, replace, sha256, DistributionError } from './files.js';
export { acquireArtifact } from './acquire.js';
export type { ArtifactRequest } from './acquire.js';
export type { HostObservation } from './host-observe.js';
/**
 * The language identity a compiled artifact is produced under. It travels as a service value because a
 * presentation host may not depend on @inventarch/language, and because the two constants belong together: a digest
 * without its version names nothing.
 */
export const LANGUAGE_IDENTITY: { readonly language: string; readonly kernelDigest: string } = Object.freeze({
  language: LANGUAGE_VERSION,
  kernelDigest: KERNEL_DIGEST,
});
export type { InstallationPlan } from './install.js';
export type { ReleaseCandidate } from './resolve.js';
export type { BundleMetadata } from '@inventarch/db/distribution';
export type { DraftResult } from '@inventarch/authoring-system';

type Findings = Handle['report']['findings'];
/**
 * Every exported service resolves its own `root` through workspace(), so no caller inherits an
 * unstated precondition about which of the two meanings a root string carries. The resolution is
 * idempotent, and services that compose re-resolve an already-resolved root rather than trusting it.
 */
export interface WorkspaceFileRequest {
  readonly root: string;
  readonly path: string;
  readonly limit?: number;
}
export function readWorkspaceFile(request: WorkspaceFileRequest): Buffer {
  const path = portable(request.path),
    root = workspace(request.root);
  return (
    bytes(root, path, request.limit ?? DISTRIBUTION_LIMITS.metadata) ??
    fail('INPUT-INVALID', `Missing input ${request.path}`)
  );
}
export function readWorkspaceJson(request: WorkspaceFileRequest): unknown {
  return decodeDistributionJson(utf8(readWorkspaceFile(request)));
}
export function readWorkspaceLock(options: { readonly root: string }): DistributionLock {
  return decodeDistributionLock(readWorkspaceJson({ root: options.root, path: INSTALL_PATHS.lock }));
}

export interface WorkOutputRequest {
  readonly root: string;
  readonly path: string;
  /** Authoring drafts accept an absolute path inside the explicit root; saved plans never do. */
  readonly acceptAbsolute?: boolean;
  /** The whole refusal message, used as given. Every absolute spelling is refused by portable() first. */
  readonly refusal?: string;
}
const placement = (root: string, request: WorkOutputRequest): string => {
  const supplied =
    request.acceptAbsolute === true && isAbsolute(request.path)
      ? relative(root, resolve(request.path)).replaceAll('\\', '/')
      : request.path;
  const path = portable(supplied);
  if (!path.startsWith('.ia/work/')) fail('PATH-UNSAFE', request.refusal ?? 'Saved plans require a new .ia/work file');
  return path;
};
export function workOutputPath(request: WorkOutputRequest): string {
  return placement(workspace(request.root), request);
}
/**
 * Newness is a separate rule from placement: createFile refuses an existing entry with
 * LOCAL-MODIFICATION. Content resolves after the placement check so serializing a value that can
 * itself refuse never preempts an unsafe destination.
 */
export function writeWorkOutput(request: WorkOutputRequest & { readonly content: Buffer | (() => Buffer) }): string {
  const root = workspace(request.root),
    path = placement(root, request);
  createFile(root, path, typeof request.content === 'function' ? request.content() : request.content);
  return path;
}

export interface InstalledState {
  readonly status: 'installed' | 'uninstalled';
  readonly pointer?: ActivationPointer;
  readonly lock?: DistributionLock;
  readonly inputs?: GenerationInputs;
  /**
   * Host registration spec §7: observed per host, only when the caller opts in via `hosts: true`. Absent — never
   * `[]` — when not requested, so a caller cannot mistake "didn't ask" for "asked, and none are registered".
   * Observation walks every managed file under `.ia/distributions/hosts/`, so callers that don't need it
   * (`distribute.ts`, `init.ts`, the native `list`/`doctor` body) must not pay for it.
   */
  readonly hosts?: readonly HostObservation[];
}
export function readInstalledState(options: {
  readonly root: string;
  readonly hosts?: boolean;
  readonly hostRelease?: string | null;
  /** The verification the caller shares across its report (`hostVerifier`); a fresh memo by default. */
  readonly verify?: HostVerifier;
}): InstalledState {
  const root = workspace(options.root),
    installed = readInstalledGeneration(root);
  const hosts =
    options.hosts === true ? { hosts: observeHosts(root, options.hostRelease ?? null, options.verify) } : {};
  if (installed)
    return {
      status: 'installed',
      pointer: installed.pointer,
      lock: installed.lock,
      inputs: installed.inputs,
      ...hosts,
    };
  const hostedLock =
    bytes(root, INSTALL_PATHS.lock, DISTRIBUTION_LIMITS.metadata) !== null ? readWorkspaceLock({ root }) : undefined;
  return { status: 'uninstalled', ...(hostedLock === undefined ? {} : { lock: hostedLock }), ...hosts };
}

export interface CatalogRequest {
  readonly root: string;
  readonly entries: unknown;
  readonly offline?: boolean;
  readonly signal?: AbortSignal | undefined;
  /** The command's destination policy; without one only `IA_PRIVATE_REGISTRIES` approves a private host. */
  readonly destination?: DestinationPolicy | undefined;
}
/** One catalog, read in entry order; `local` and `remote` own each entry's admission and any cache write. */
async function catalogRows<R extends BundleMetadata>(
  request: CatalogRequest,
  local: (root: string, content: Buffer) => R,
  remote: (artifact: ArtifactRequest) => Promise<R>,
): Promise<readonly ReleaseCandidate<R>[]> {
  request.signal?.throwIfAborted();
  const { entries } = request,
    offline = request.offline === true;
  if (!Array.isArray(entries) || entries.length > 1000) fail('INPUT-INVALID', 'Expected bounded release catalog');
  const root = workspace(request.root),
    result: ReleaseCandidate<R>[] = [];
  for (const entry of entries) {
    request.signal?.throwIfAborted();
    const row = object(
      entry,
      Object.hasOwn(entry ?? {}, 'path') ? ['path', 'withdrawn'] : ['url', 'digest', 'withdrawn'],
    );
    if (typeof row['withdrawn'] !== 'boolean') fail('INPUT-INVALID', 'Expected withdrawal flag');
    if (typeof row['path'] === 'string') {
      const content = bytes(root, portable(row['path']), DISTRIBUTION_LIMITS.compressed);
      if (!content) fail('ARTIFACT-UNAVAILABLE', 'Missing selected local archive');
      const release = local(root, content);
      result.push({ release, location: `sha256:${release.archiveDigest}`, withdrawn: row['withdrawn'] });
    } else {
      if (typeof row['url'] !== 'string' || typeof row['digest'] !== 'string')
        fail('INPUT-INVALID', 'Invalid remote catalog entry');
      const url = row['url'];
      result.push({
        release: await remote({
          root,
          url,
          digest: row['digest'],
          offline,
          signal: request.signal,
          destination: request.destination,
        }),
        location: url,
        withdrawn: row['withdrawn'],
      });
    }
  }
  return result;
}
/** Every entry is qualified alone before it is cached, so a dependent archive that carries authoring assets refuses. */
export async function resolveCatalog(request: CatalogRequest): Promise<readonly ReleaseCandidate[]> {
  return catalogRows(request, cacheArchive, async (artifact) => (await acquireArtifact(artifact)).release);
}
export interface CatalogCandidatesRequest extends CatalogRequest {
  /** Bytes an earlier read of the same catalog's remote entries already fetched, by archive digest; reused, not refetched. */
  readonly held?: ReadonlyMap<string, Uint8Array> | undefined;
}
export interface CatalogRead {
  readonly candidates: readonly ReleaseCandidate<BundleMetadata>[];
  /** Every entry's authenticated bytes, by archive digest, held for `cacheCatalogSelection`; none is cached yet. */
  readonly archives: ReadonlyMap<string, Buffer>;
}
/**
 * A catalog read for a selection that does not exist yet, which is how `install`, `update` and `restore` read one.
 * Nothing is written. Each entry is admitted by `admitCatalogArchive`: an archive that declares no dependency is
 * qualified alone, as `resolveCatalog` qualifies it, and a dependent archive is authenticated byte for byte, because its
 * authoring assets resolve only against the dependencies selected with it. Every entry's bytes are held in the result
 * until the caller has a selection, and `cacheCatalogSelection` (or `planRestore`) qualifies that selection as one
 * closure before caching any of them. Only manifest-level metadata is returned, as `cachedCandidates` returns it, so no
 * candidate reads as a verified archive.
 */
export async function catalogCandidates(request: CatalogCandidatesRequest): Promise<CatalogRead> {
  const archives = new Map<string, Buffer>();
  let total = 0;
  const hold = (content: Uint8Array, expectedDigest?: string): BundleMetadata => {
    const release = admitCatalogArchive(content, expectedDigest);
    if (!archives.has(release.archiveDigest)) {
      total += content.byteLength;
      if (total > DISTRIBUTION_LIMITS.expanded)
        fail('LIMIT-EXCEEDED', 'Combined catalog archives exceed their ceiling');
      archives.set(release.archiveDigest, Buffer.from(content));
    }
    return release;
  };
  const candidates = await catalogRows(
    request,
    (_root, content) => hold(content),
    async (artifact) => {
      const content = request.held?.get(artifact.digest) ?? (await readArtifactBytes(artifact));
      artifact.signal?.throwIfAborted();
      return hold(content, artifact.digest);
    },
  );
  return { candidates, archives };
}

export interface CachedCandidatesRequest {
  readonly root: string;
  /**
   * The ids to start from (a command's request ids and locked ids). Given, only cached releases whose id is in the dependency
   * closure of these ids over every cached manifest (all versions) are returned, so a stale duplicate of an unrelated
   * `id@version` never reaches resolution. Absent, every cached release is returned.
   */
  readonly reach?: readonly string[];
}
/**
 * Registry spec §5.4: `--offline` without a catalog resolves from the workspace cache. Every `<digest>.ia.tgz` file there,
 * in name order, passes canonical byte-integrity checks against the digest its name carries and is offered at `sha256:<digest>`; the cache holds no
 * withdrawal state, so none is withdrawn. Other names and subdirectories are ignored; a link or hard link refuses (`bytes`).
 * Only manifest-level metadata is kept: planning re-reads and re-verifies the selected archives, so holding up to 1,000
 * archives' files here would buy nothing. Every cached archive has its byte integrity checked, reachable or not. Authoring readiness belongs only to final selected-closure planning, not metadata enumeration.
 */
export function cachedCandidates(options: CachedCandidatesRequest): readonly ReleaseCandidate<BundleMetadata>[] {
  const { reach } = options;
  if (reach !== undefined && (!Array.isArray(reach) || !reach.every((id) => typeof id === 'string')))
    fail('INPUT-INVALID', 'Expected a list of distribution ids to reach');
  const root = workspace(options.root),
    directory = contained(root, ARCHIVE_CACHE);
  if (!existsSync(directory)) return [];
  if (!lstatSync(directory).isDirectory()) fail('PATH-UNSAFE', `Archive cache is not a directory: ${ARCHIVE_CACHE}`);
  const digests = readdirSync(directory, { withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => CACHED_ARCHIVE_NAME.exec(e.name)?.[1])
    .filter((d) => d !== undefined)
    .sort();
  // Checked before any archive is read, the same bound a catalog carries.
  if (digests.length > 1000) fail('LIMIT-EXCEEDED', 'Archive cache holds more than 1000 archives');
  const candidates = digests.map((digest): ReleaseCandidate<BundleMetadata> => {
    const path = cachePath(digest);
    return locate(path, () => {
      const content =
        bytes(root, path, DISTRIBUTION_LIMITS.compressed) ??
        fail('SOURCE-CHANGED', `Archive cache changed while reading: ${path}`);
      const { manifest, archiveDigest, manifestDigest } = inspectArchiveMetadata(content, digest).pending;
      return {
        release: Object.freeze({ manifest, archiveDigest, manifestDigest }),
        location: `sha256:${digest}`,
        withdrawn: false,
      };
    });
  });
  if (reach === undefined) return candidates;
  const closure = new Set(reach),
    pending = [...closure];
  while (pending.length) {
    const id = pending.pop()!;
    for (const c of candidates)
      if (c.release.manifest.id === id)
        for (const d of c.release.manifest.dependencies)
          if (!closure.has(d.id)) {
            closure.add(d.id);
            pending.push(d.id);
          }
  }
  return candidates.filter((c) => closure.has(c.release.manifest.id));
}

export interface RestoreRequest {
  readonly root: string;
  readonly lock?: DistributionLock;
  readonly catalog?: unknown;
  /** Bytes the caller already fetched for the catalog's remote entries (`CatalogCandidatesRequest.held`). */
  readonly held?: ReadonlyMap<string, Uint8Array> | undefined;
  /**
   * Registry spec §6.3: the locked `id@version` pins the registry marks withdrawn (`registryWithdrawals`). Supplied, it
   * replaces the catalog: no catalog is read or matched, and the pins name the refusal verbatim. It excludes `catalog`
   * (INPUT-INVALID when both are given), and offline ignores it as it ignores the catalog.
   */
  readonly withdrawn?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  /** The command's destination policy; without one only `IA_PRIVATE_REGISTRIES` approves a private host. */
  readonly destination?: DestinationPolicy | undefined;
  readonly offline?: boolean;
  readonly allowWithdrawn?: boolean;
  /** Prefix only; the service appends `: <ids>`. The caller owns it because it names its own opt-in. */
  readonly withdrawnRefusalPrefix?: string;
}
/** Withdrawal pins are distinct locked `id@version` strings, at most one per locked package. */
function registryPins(lock: DistributionLock, input: unknown): readonly string[] {
  const locked = new Set(lock.packages.map((p) => `${p.id}@${p.version}`));
  if (
    !Array.isArray(input) ||
    input.length > locked.size ||
    new Set(input).size !== input.length ||
    !input.every((pin) => typeof pin === 'string' && locked.has(pin))
  )
    fail('INPUT-INVALID', 'Expected distinct locked id@version withdrawal pins');
  return input as string[];
}
export interface RestorePlan {
  readonly plan: InstallationPlan;
  readonly withdrawn: readonly string[];
}
/** Planning only: acquisition and the withdrawal decision happen here, activation does not. */
export async function planRestore(request: RestoreRequest): Promise<RestorePlan> {
  request.signal?.throwIfAborted();
  const root = workspace(request.root),
    offline = request.offline === true;
  if (request.catalog !== undefined && request.withdrawn !== undefined)
    fail('INPUT-INVALID', 'Restore takes a catalog or registry withdrawals, not both');
  const lock = decodeDistributionLock(request.lock ?? readWorkspaceLock({ root })),
    withdrawn: string[] = [];
  let held: ReadonlyMap<string, Uint8Array> = new Map();
  if (!offline && request.withdrawn !== undefined) withdrawn.push(...registryPins(lock, request.withdrawn));
  else if (!offline) {
    // The catalog's bytes are held, not cached: each locked archive is judged below with the rest of the lock, so a
    // catalog may carry a dependent archive, and a lock that refuses caches none of them.
    const read = await catalogCandidates({
      root,
      entries: request.catalog,
      offline: false,
      signal: request.signal,
      destination: request.destination,
      held: request.held,
    });
    held = read.archives;
    const entries = read.candidates;
    for (const pkg of lock.packages) {
      const matches = entries.filter(
        (e) =>
          e.release.archiveDigest === pkg.archive &&
          e.release.manifestDigest === pkg.manifest &&
          e.release.manifest.id === pkg.id &&
          e.release.manifest.version === pkg.version,
      );
      if (!matches.length)
        fail(
          'RESTORE-REQUIRED',
          `Connected catalog lacks locked ${pkg.id}; use exact offline artifacts or supply the release entry`,
        );
      if (matches.some((e) => e.withdrawn)) withdrawn.push(pkg.id);
    }
  }
  if (withdrawn.length && request.allowWithdrawn !== true)
    fail(
      'RELEASE-WITHDRAWN',
      `${request.withdrawnRefusalPrefix ?? 'Explicit withdrawal acceptance is required for'}: ${withdrawn.join(', ')}`,
    );
  const archives = new Map<string, Uint8Array>();
  let total = 0;
  // A packaged kit is located by digest: the workspace cache holds its archive once the CLI fetched it from npm.
  for (const pkg of lockedReleases(lock)) {
    request.signal?.throwIfAborted();
    const content =
      held.get(pkg.archive) ??
      (pkg.location.startsWith('https:')
        ? await readArtifactBytes({
            root,
            url: pkg.location,
            digest: pkg.archive,
            offline,
            signal: request.signal,
            destination: request.destination,
          })
        : (bytes(root, cachePath(pkg.archive), DISTRIBUTION_LIMITS.compressed) ??
          fail('RESTORE-REQUIRED', `Missing cached archive ${pkg.archive}; supply its exact bytes`)));
    total += content.length;
    if (total > DISTRIBUTION_LIMITS.expanded)
      fail('LIMIT-EXCEEDED', 'Combined restore archive selection exceeds its ceiling');
    archives.set(pkg.archive, content);
  }
  request.signal?.throwIfAborted();
  cacheSelectedArchiveClosure(root, lock, archives);
  return { plan: planInstallation(root, lock, 'restore'), withdrawn };
}
export function pruneLockRequest(options: { readonly lock: DistributionLock; readonly id: string }): DistributionLock {
  const { lock, id } = options;
  const hasRequest = lock.requests.some((r) => r.id === id);
  const hasHosted = (lock.entries ?? []).some((entry) => entry.kind === 'hosted' && entry.id === id);
  if (!hasRequest && !hasHosted)
    fail('INPUT-INVALID', 'Removal must name a directly requested distribution or hosted kit');
  if (hasHosted) {
    const entries = (lock.entries ?? []).filter((entry) => !(entry.kind === 'hosted' && entry.id === id));
    const { entries: _prior, ...rest } = lock;
    return decodeDistributionLock(
      entries.length === 0
        ? { ...rest, engine: lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, false) }
        : { ...rest, engine: lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, entries), entries },
    );
  }
  const requests = lock.requests.filter((r) => r.id !== id),
    keep = new Set<string>(),
    byId = new Map(lock.packages.map((p) => [p.id, p]));
  const visit = (key: string): void => {
    if (keep.has(key)) return;
    keep.add(key);
    byId.get(key)!.dependencies.forEach(visit);
  };
  requests.forEach((r) => visit(r.id));
  for (const entry of lock.entries ?? [])
    if (entry.kind === 'package')
      for (const kit of entry.kits) kit.dependencies.forEach((dep) => byId.has(dep) && visit(dep));
  if (keep.has(id)) fail('CONFLICT', 'Distribution is still required by another direct request');
  return decodeDistributionLock({ ...lock, requests, packages: lock.packages.filter((p) => keep.has(p.id)) });
}

export interface PackRequest {
  readonly sourceRoot: string;
  readonly descriptorPath: string;
  /** Resolved after packing, so no destination is selected or created for an archive that never exists. */
  readonly outputRoot: string | (() => string);
}
export interface PackedArchive {
  readonly status: 'packed';
  readonly path: string;
  readonly archive: string;
  readonly manifestDigest: string;
  readonly manifest: PackedDistribution['manifest'];
  readonly sourceFingerprint: string;
}
export function packToDirectory(request: PackRequest): PackedArchive {
  const root = workspace(request.sourceRoot),
    path = request.descriptorPath,
    descriptor = readWorkspaceFile({ root, path });
  const packed = packDistribution(root, utf8(descriptor));
  const out = workspace(typeof request.outputRoot === 'function' ? request.outputRoot() : request.outputRoot);
  if (!readWorkspaceFile({ root, path }).equals(descriptor))
    fail('SOURCE-CHANGED', 'Release descriptor changed during packing');
  const name = `${packed.archiveDigest}.ia.tgz`;
  createFile(out, name, packed.bytes);
  return {
    status: 'packed',
    path: name,
    archive: packed.archiveDigest,
    manifestDigest: packed.manifestDigest,
    manifest: packed.manifest,
    sourceFingerprint: packed.sourceFingerprint,
  };
}

export interface WorkspaceAdmission {
  readonly status: 'admitted' | 'refused';
  readonly revision: string;
  /**
   * The authored revision (db `authoredRevision`): `revision` without runtime-placed sources, which names the
   * evidence a validation records. A session reads no evidence, so `revision` is the one every other reader reports
   * for the same workspace.
   */
  readonly authoredRevision: string;
  readonly findings: Findings;
  readonly records: number;
}
/**
 * Every admitted `@execution-binding` joined against the installed-implementation catalog this workspace's host joined
 * (`joinedCatalog`), with where that catalog came from.
 * `catalog` is null when there is no binding, and then nothing beyond the records is read.
 */
export interface ValidationBindings {
  readonly catalog:
    | {
        readonly status: 'joined';
        readonly consumer: string;
        readonly release: string;
        readonly version: string;
        readonly digest: string;
      }
    | { readonly status: 'unavailable'; readonly reason: string }
    | {
        readonly status: 'damaged';
        readonly consumer: string;
        readonly release: string;
        readonly payload: string;
        readonly reason: string;
      }
    | null;
  readonly results: readonly BindingResult[];
}
/**
 * Every admitted `@check` bound at validate (`bindChecks` in db) against the evaluator catalog this workspace's host
 * joined (`joinedCatalog`, as for execution bindings), with where that catalog came from.
 * `catalog` is null when every check names a built-in evaluator, which needs no catalog, and then none is read.
 */
export interface ValidationChecks {
  readonly catalog: ValidationBindings['catalog'];
  readonly results: readonly CheckBinding[];
}
/**
 * How a session admits. Every existing caller takes the default; the validate request asks for structural admission. A
 * session never reads evidence: what a validation admits, binds and reports is the authored view's alone, and the
 * evidence file is read only for the times an unchanged observation keeps.
 */
export interface SessionOptions {
  readonly root: string;
  /** `structural` admits a check whatever evaluator it names, for binding; `strict`, the default, is unchanged. */
  readonly checks?: 'strict' | 'structural';
  /**
   * `verify` passes db `OpenOptions.conformance` (db D10a): the reader's report verifies COMP-KERNEL and COMP-FIXTURES
   * in-process, and only the report changes. `checks()` and `recordValidation` bind from that report, so evidence is
   * recorded from a session opened without it, as `ia validate --verify-conformance` does.
   */
  readonly conformance?: 'verify';
  /** Pure external workspace/host facts forwarded to `COMP-WORK-COMPAT` (`#155`), e.g. `hasGitTree` from `ia validate`. */
  readonly workspaceFacts?: import('@inventarch/db').WorkspaceFacts;
}
export interface WorkspaceSession {
  readonly reader: Handle;
  /** When the session read its inputs (ms since the epoch); evidence written after it is not this session's to prune. */
  readonly openedAt: number;
  /** The complete disclosed workspace scope; refuses while admission has errors. */
  within(): string;
  admission(): WorkspaceAdmission;
  /**
   * The admission as a validation reports it: admission's findings and an `IA-COMP-FIELD-VALUE` warning for each
   * declaration that declares nothing (db `inertDeclarations`), in the report's order (path, line, code, message). Status, revision and record count are admission's, since the warnings refuse
   * nothing. `ia validate` and `ia-distribution validate` report this one finding set from a structural session; `ia
   * capture` reports it from a strict one, so a check naming an evaluator that is not built in is a finding only there.
   */
  validation(): WorkspaceAdmission;
  /**
   * The execution bindings as a validation reports them (`ValidationBindings`). `ia validate` and `ia-distribution
   * validate` both report this one result. It reads the records, the join receipts, the host registration and the
   * materialized payload, and writes nothing; no implementation is loaded or executed. `trust` is the validating
   * installation's IA home and pinned release: only a join registered to exactly that payload binds, and with null
   * nothing does.
   */
  bindings(trust: HostTrust | null): ValidationBindings;
  /**
   * Every admitted `@check` bound as a validation reports it (`ValidationChecks`), a catalog evaluator through the
   * same `trust` and the same joined catalog as `bindings`. Reads only; never writes.
   */
  checks(trust: HostTrust | null): ValidationChecks;
  /**
   * Every admitted `@law` with its status (`LawStatus`), as a validation reports it: enforcement is resolved on the
   * graph and judged against the report's verdicts. A pending, not-evaluated or suspended law never refuses anything.
   */
  laws(): readonly LawStatus[];
  close(): void;
}
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/**
 * The declarations db D02a and D02b read that declare nothing (`inertDeclarations`): a `composition.sources` entry that
 * names no root, and a path selection the dialect reads as none. Each is an `IA-COMP-FIELD-VALUE` warning at the line
 * that states it, so a typo that silently re-roots records or claims no path is seen where it is authored. They are not
 * admission findings: admission, its report and the frozen Door routes do not change.
 */
function inertFindings(reader: Handle): Findings {
  return reader.inertDeclarations().map((declaration) => ({
    code: 'IA-COMP-FIELD-VALUE',
    severity: 'warning',
    path: declaration.path,
    line: declaration.line,
    identity: declaration.identity,
    message: `${declaration.field} value ${JSON.stringify(declaration.value)} ${declaration.reason}${
      declaration.field === 'composition.sources' ? ', so it declares no root' : ''
    }`,
  }));
}
export function openWorkspaceSession(options: SessionOptions): WorkspaceSession {
  // Taken before the inputs are read, so evidence a validation of another revision writes, or touches, after that is
  // never pruned by this session.
  const openedAt = Date.now(),
    root = workspace(options.root),
    reader = open(root, {
      cache: false,
      ...(options.checks === 'structural' ? { checks: 'structural' as const } : {}),
      ...(options.conformance === 'verify' ? { conformance: 'verify' as const } : {}),
      ...(options.workspaceFacts === undefined ? {} : { workspaceFacts: options.workspaceFacts }),
    });
  // One read of the joined catalog per session and trust, shared by execution and check bindings.
  const joined = new Map<string, ReturnType<typeof joinedCatalog>>();
  const joinedOnce = (trust: HostTrust | null): ReturnType<typeof joinedCatalog> => {
    const key = trust === null ? '' : `${trust.home}\u0000${trust.release}`;
    let catalog = joined.get(key);
    if (catalog === undefined) joined.set(key, (catalog = joinedCatalog(root, trust)));
    return catalog;
  };
  const source = (catalog: ReturnType<typeof joinedCatalog>): NonNullable<ValidationBindings['catalog']> =>
    catalog.status === 'joined'
      ? {
          status: 'joined',
          consumer: catalog.consumer,
          release: catalog.release,
          version: catalog.version,
          digest: catalog.digest,
        }
      : catalog;
  // Nothing is captured. formatSource refreshes this same handle, and reader.report is a live getter
  // over the state refresh() replaces, so a captured verdict beside a live revision could report an
  // admitted status next to error findings. The scope token is minted per call for the same reason:
  // refresh() builds a new view, an older token stays bound to the records of the older one, and a
  // draft admitted against those is admitted against a workspace the handle no longer reports.
  const errors = (): Findings => reader.report.findings.filter((f) => f.severity === 'error');
  const admission = (): WorkspaceAdmission => {
    const findings = reader.report.findings;
    return {
      status: findings.some((f) => f.severity === 'error') ? 'refused' : 'admitted',
      revision: reader.revision,
      authoredRevision: reader.authoredRevision,
      findings,
      records: reader.records().length,
    };
  };
  return {
    reader,
    openedAt,
    within: (): string => {
      if (errors().length) fail('CLOSURE-INCOMPLETE', 'Workspace admission failed; run validate for diagnostics');
      return reader.resolveScope().token;
    },
    admission,
    validation: (): WorkspaceAdmission => {
      const admitted = admission();
      return {
        ...admitted,
        findings: [...admitted.findings, ...inertFindings(reader)].sort(
          (a, b) =>
            compareText(a.path, b.path) ||
            a.line - b.line ||
            compareText(a.code, b.code) ||
            compareText(a.message, b.message),
        ),
      };
    },
    bindings: (trust: HostTrust | null): ValidationBindings => {
      const bindings = executionBindings(reader);
      if (bindings.length === 0) return { catalog: null, results: [] };
      const joined = joinedOnce(trust);
      const catalog: BindingCatalog =
        joined.status === 'joined'
          ? { status: 'present', operations: joined.catalog.operations }
          : { status: joined.status, reason: joined.reason };
      return { catalog: source(joined), results: bindings.map((binding) => bindExecution(binding, catalog)) };
    },
    checks: (trust: HostTrust | null): ValidationChecks => {
      const records = reader.records(),
        report = reader.report;
      // Built-in evaluators are implicit: a workspace whose checks all name one binds without reading any catalog.
      const builtIn = bindChecks(records, report, { status: 'unavailable', reason: '' });
      if (builtIn.every((binding) => binding.runner === null || binding.implementation === 'built-in'))
        return { catalog: null, results: builtIn };
      const joined = joinedOnce(trust);
      const catalog: CheckCatalog =
        joined.status === 'joined'
          ? { status: 'present', evaluators: joined.catalog.evaluators }
          : { status: joined.status, reason: joined.reason };
      return { catalog: source(joined), results: bindChecks(records, report, catalog) };
    },
    laws: (): readonly LawStatus[] => reader.laws(),
    close: (): void => reader.close(),
  };
}
/** One workspace's validation (`WorkspaceSession.validation`): admission's findings and the inert-declaration warnings. */
export function validateWorkspace(options: { readonly root: string }): WorkspaceAdmission {
  const session = openWorkspaceSession(options);
  try {
    return session.validation();
  } finally {
    session.close();
  }
}
export type FormatOutcome =
  | {
      readonly status: 'draft';
      readonly path: string;
      readonly text: string;
      readonly baseRevision: string;
      readonly candidateRevision: string;
      readonly findings: DraftResult['evidence']['findings'];
    }
  | { readonly status: 'refused'; readonly diagnostics: readonly unknown[] };
export interface FormatRequest {
  readonly session: WorkspaceSession;
  readonly path: string;
  readonly text: string;
  /** Re-reads the caller's source; a differing value means the returned draft describes stale input. */
  readonly reread?: () => string;
  /**
   * Leaves the staleness check to the caller, who formats many sources against one session and then calls
   * `recheckFormat` once, before using any draft. The check is a full refresh, so making it per source rebuilt the
   * workspace once for every file. Callers that format one source leave this unset and keep the check here.
   */
  readonly defer?: boolean;
}
/**
 * The staleness check `formatSource` makes, for drafts it was asked to `defer`: the workspace still has the revision
 * the drafts were made at, and every drafted source still reads as it did. It refuses as `formatSource` refuses.
 */
export function recheckFormat(
  session: WorkspaceSession,
  baseRevision: string,
  sources: readonly { readonly text: string; readonly reread: () => string }[],
): void {
  if (session.reader.refresh().revision !== baseRevision || sources.some((source) => source.reread() !== source.text))
    fail('PLAN-STALE', 'Formatting inputs changed before returning the draft');
}
export function formatSource(request: FormatRequest): FormatOutcome {
  const reader = request.session.reader,
    within = request.session.within();
  const path = portable(request.path),
    baseRevision = reader.revision;
  let formatted: DraftResult;
  try {
    formatted = formatDraft({ reader, within, revision: baseRevision }, { path, text: request.text });
  } catch (error) {
    if (!(error instanceof DraftError)) throw error;
    if (error.code === 'IA-EXEC-OUTPUT-UNSAFE') fail('PATH-UNSAFE', error.message);
    return { status: 'refused', diagnostics: error.diagnostics };
  }
  if (
    request.defer !== true &&
    (reader.refresh().revision !== baseRevision || (request.reread?.() ?? request.text) !== request.text)
  )
    fail('PLAN-STALE', 'Formatting inputs changed before returning the draft');
  return {
    status: 'draft',
    path,
    text: formatted.artifacts[0]!.text,
    baseRevision,
    candidateRevision: formatted.candidateRevision,
    findings: formatted.evidence.findings,
  };
}

/**
 * The validate request, the one service that records evidence. `ia validate` and `ia-distribution validate` both call
 * it, with the session they validated (opened `structural`, reading no evidence) and the checks it bound, so the two
 * write the same file. When admission is refused it records and prunes nothing. It records each bound check whose
 * selected verdicts passed or failed as an `@observation` in `.ia/work/evidence/<authored revision>.ia` (db
 * `evidenceText`, `writeEvidence`): an observation recorded again unchanged keeps the time it was first made, so
 * validating twice at one authored revision writes the same bytes; a revision with nothing to record keeps no file;
 * files of other revisions are pruned. A workspace whose vocabulary has no `@observation` word records nothing. Nothing
 * else writes evidence: a session's `validation`, `bindings` and `checks` only read, and doctor, capture and every
 * other command never call this. Only writing this revision's file can refuse: a link, junction or misplaced entry on
 * the way refuses with the db's IA-DB-PATH-UNSAFE, and a directory or file the process cannot write as
 * IA-DIST-EVIDENCE-UNWRITABLE, located at the evidence directory, before anything is pruned; pruning other revisions'
 * files is best effort and never refuses.
 */
export function recordValidation(session: WorkspaceSession, checks: ValidationChecks): EvidenceWrite {
  const root = session.reader.root,
    revision = session.reader.authoredRevision,
    records = session.reader.records();
  if (session.admission().status === 'refused')
    return Object.freeze({ path: null, written: false, pruned: Object.freeze([]), observations: Object.freeze([]) });
  const vocabulary = records.some((record) => record.discriminator === 'schema' && record.name === CHECK_EVIDENCE_WORD);
  try {
    const path = `${EVIDENCE_DIRECTORY}/${revision}.ia`,
      found = vocabulary ? readEvidence(root, path) : null,
      // Prior times come only from a file the writer itself would have written, as a reader admits it.
      prior =
        found !== null &&
        reproducesEvidence({ authoredRevision: revision, bindings: checks.results, records, text: found })
          ? found
          : null,
      built = vocabulary
        ? evidenceText({ authoredRevision: revision, bindings: checks.results, records, prior })
        : { text: null, observations: [] };
    return {
      ...writeEvidence(root, revision, built.text, { pruneBefore: session.openedAt }),
      observations: built.observations,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === 'string' && ['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'ENOSPC', 'EISDIR', 'ENOTDIR'].includes(code))
      throw new DistributionError(
        'IA-DIST-EVIDENCE-UNWRITABLE',
        `Evidence cannot be written under ${EVIDENCE_DIRECTORY} (${code})`,
        EVIDENCE_DIRECTORY,
      );
    throw error;
  }
}
