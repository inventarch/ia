import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import semver from 'semver';
import type { RevisionSource } from '@inventarch/graph';
import { eachEntry, eachName, lstatNamed, readOpened } from '../named.js';
import {
  canonicalDistributionJson,
  decodeDistributionJson,
  DISTRIBUTION_ENGINE_VERSION,
  DISTRIBUTION_LIMITS,
  InstallationError,
  metadataDigest,
  portablePath,
  requiredRelease,
  satisfies,
  supportsDistributionLockEngine,
  sha256,
} from './codec.js';
import {
  decodeActivationPointer,
  decodeBundleManifest,
  decodeDistributionLock,
  decodeGenerationInputs,
  generationDigest,
  lockedHostedKits,
  lockedReleases,
} from './contracts.js';
import type {
  ActivationPointer,
  BundleManifest,
  DistributionLock,
  GenerationInputs,
  HostedEntry,
  LockedPackage,
} from './contracts.js';
import { deriveGenerationInputs, installationWorkspace } from './membership.js';
import type { BundleMetadata } from './membership.js';
import { verifyReleaseControl } from './release-control.js';

export { DISTRIBUTION_ENGINE_VERSION } from './codec.js';
export const INSTALL_PATHS = Object.freeze({
  lock: '.ia/distributions.lock.json',
  active: '.ia/distributions/active.json',
  pending: '.ia/distributions/pending.json',
  store: '.ia/distributions/store',
  generations: '.ia/distributions/generations',
});
function corrupt(message: string): never {
  throw new InstallationError('corrupt-state', message);
}
const needs = (declared: string): string => {
  const release = requiredRelease(declared);
  return release === null ? '' : `It needs ${release}. `;
};
function requireEngine(
  declared: string,
  subject: string,
  lock = false,
  reader: string = DISTRIBUTION_ENGINE_VERSION,
): void {
  const compatible = lock ? supportsDistributionLockEngine(reader, declared) : satisfies(reader, declared);
  if (!compatible)
    throw new InstallationError(
      'engine-incompatible',
      `${subject} requires distribution engine ${declared}; this reader is ${reader}. ${needs(declared)}Use a compatible IA installation; preserve the lock and archive engine ranges.`,
    );
}
/** The root as `open` takes it: a link above the workspace is not a link inside the installation. */
function canonical(root: string): string {
  try {
    return realpathSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolve(root);
    throw error;
  }
}
/**
 * How a reader that holds a source budget (db Source budget) stops an installed read: its budget's checkpoint, which
 * throws the reason the read stops with once its signal asks. The read meets it before each listing and each open, the
 * probes for a name's case aliases included.
 */
export type SourceCheckpoint = () => void;
const unstopped: SourceCheckpoint = () => undefined;
/**
 * The absolute path of `path` under `root`, once no folder on the way is a link and none holds another case of the
 * next name. `checkpoint` is met before each folder is probed and once more before the path is returned, so before the
 * caller opens or lists it.
 */
function safe(root: string, path: string, checkpoint: SourceCheckpoint = unstopped): string {
  portablePath(path);
  const absolute = resolve(root, path),
    volume = parse(absolute).root;
  let current = volume;
  for (const piece of absolute.slice(volume.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, piece);
    try {
      if (lstatSync(current).isSymbolicLink()) corrupt('Installed path traverses a link/junction');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Each folder on the way is probed for another case of the next name, streamed, so a large folder such as the
  // workspace root is never listed whole.
  let parent = resolve(root);
  for (const piece of path.split('/')) {
    if (existsSync(parent)) {
      checkpoint();
      let alias = false;
      eachName(parent, (name) => {
        if (name !== piece && name.toLowerCase() === piece.toLowerCase()) alias = true;
      });
      if (alias) corrupt('Installed path has a case alias');
    }
    parent = join(parent, piece);
  }
  checkpoint();
  return absolute;
}
/**
 * How a reader that holds a source budget (db Source budget) meets each source an installed generation adds: by its
 * path and size, before any byte of it is read. It refuses by throwing.
 */
export type SourceCharge = (path: string, bytes: number | bigint) => void;
/**
 * The bytes of the installed file at `path`, or null when there is none. It must be a regular file with one link and at
 * most `max` bytes. It is opened before it is judged, so the judgment and the bytes are of one file (CodeQL
 * js/file-system-race), and it must still be that file, at that name and size, after the read. `judge`, when given,
 * meets the opened size too, before any byte is read.
 */
function read(
  root: string,
  path: string,
  max: number = DISTRIBUTION_LIMITS.metadata,
  judge?: (size: bigint) => void,
  checkpoint?: SourceCheckpoint,
): Buffer | null {
  const target = safe(root, path, checkpoint),
    unaliased = (): never => corrupt(`Expected bounded unaliased regular file: ${path}`);
  return readOpened(target, {
    unopened: (error) => {
      if (error.code === 'ENOENT') return null;
      // A link the open refused, a socket, or anything else whose open fails is judged by its name: refuse it as an
      // opened one is refused.
      const named = lstatSync(target, { bigint: true });
      if (!named.isFile() || named.nlink !== 1n || named.size > BigInt(max)) unaliased();
      throw error;
    },
    opened: (opened) => {
      if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(max)) unaliased();
      judge?.(opened.size);
    },
    grew: () => corrupt('Installed file grew beyond limit'),
    read: ({ opened, bytes, after }) => {
      // On Windows, which opens through a link, the name's identity is the only guard against a link placed after the
      // path check. A name that names nothing now, a parent turned file included, no longer names the file.
      const named = lstatNamed(target);
      if (
        BigInt(bytes.length) !== opened.size ||
        after.size !== opened.size ||
        after.nlink !== 1n ||
        named?.isFile() !== true ||
        named.nlink !== 1n ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino
      )
        unaliased();
      return bytes;
    },
  });
}
function utf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return corrupt('Invalid installed UTF-8');
  }
}
function required(
  root: string,
  path: string,
  max?: number,
  judge?: (size: bigint) => void,
  checkpoint?: SourceCheckpoint,
): Buffer {
  return (
    read(root, path, max, judge, checkpoint) ?? corrupt(`Missing installed file: ${path}; restore exact artifacts`)
  );
}
function decode<T>(bytes: Buffer, decoder: (value: unknown) => T): T {
  const value = decoder(utf8(bytes));
  if (canonicalDistributionJson(value) !== utf8(bytes)) corrupt('Installed metadata is not canonical');
  return value;
}
export interface ExpandedBundle extends BundleMetadata {
  readonly files: ReadonlyMap<string, Buffer>;
}
export function generationSources(
  pointer: ActivationPointer,
  lock: DistributionLock,
  inputs: GenerationInputs,
  bundles: ReadonlyMap<string, ExpandedBundle>,
): readonly RevisionSource[] {
  if (canonicalDistributionJson(deriveGenerationInputs(lock, bundles)) !== canonicalDistributionJson(inputs))
    corrupt('Generation membership differs from manifests');
  let total = 0;
  for (const bundle of bundles.values()) {
    const manifest = decodeBundleManifest(bundle.manifest);
    if (
      sha256(canonicalDistributionJson(manifest)) !== bundle.manifestDigest ||
      bundle.files.size !== manifest.files.length
    )
      corrupt('Bundle metadata/engine differs');
    requireEngine(manifest.engine, `Bundle ${manifest.id}@${manifest.version}`);
    for (const pin of manifest.files) {
      const content = bundle.files.get(pin.path);
      if (!content || content.length !== pin.bytes || sha256(content) !== pin.sha256)
        corrupt('Candidate payload pin differs');
      total += content.length;
      if (total > DISTRIBUTION_LIMITS.expanded) corrupt('Combined installation byte limit');
    }
    const control = bundle.files.get(`.ia/src/releases/${manifest.distribution.split('/')[3]}.ia`);
    if (control) verifyReleaseControl(manifest, utf8(control), corrupt);
  }
  const workspaceText = installationWorkspace(lock, inputs, bundles);
  if (generationDigest(lock, inputs, workspaceText) !== pointer.generation)
    corrupt('Candidate generation digest differs');
  const sources: RevisionSource[] = [];
  for (const system of inputs.systems) {
    const bundle = bundles.get(system.selected)!;
    for (const path of system.files)
      sources.push(
        Object.freeze({
          path: `${INSTALL_PATHS.store}/${bundle.archiveDigest}/${path}`,
          text: utf8(bundle.files.get(path)!),
          location: Object.freeze({
            placement: Object.freeze({ kind: 'adopted' as const, band: 90 as const, reach: '' }),
            provenance: 'methodology' as const,
          }),
        }),
      );
  }
  // Release controls are pinned root instances, separate from a system's vocabulary/source ownership.
  for (const bundle of bundles.values()) {
    const path = `.ia/src/releases/${bundle.manifest.distribution.split('/')[3]}.ia`;
    if (!bundle.manifest.files.some((file) => file.role === 'source' && file.path === path)) continue;
    sources.push(
      Object.freeze({
        path: `${INSTALL_PATHS.store}/${bundle.archiveDigest}/${path}`,
        text: utf8(bundle.files.get(path)!),
        location: Object.freeze({
          placement: Object.freeze({ kind: 'adopted' as const, band: 90 as const, reach: '' }),
          provenance: 'methodology' as const,
        }),
      }),
    );
  }
  if (workspaceText !== null)
    sources.push(
      Object.freeze({
        path: `${INSTALL_PATHS.generations}/${pointer.generation}/workspace.ia`,
        text: workspaceText,
        location: Object.freeze({
          placement: Object.freeze({ kind: 'authored' as const, band: 100 as const, reach: '' }),
          provenance: 'workspace' as const,
        }),
      }),
    );
  return Object.freeze(sources);
}
/** The entries an installed folder may list, in all for a bundle: each counts before anything of it is kept or skipped. */
const INVENTORY_ENTRIES = DISTRIBUTION_LIMITS.files * 8;
/** The verified manifest of a locked bundle: its digest, identity and pinned bytes, read before any payload file. */
function bundleManifest(
  root: string,
  pkg: LockedPackage,
  maximumBytes: number,
  checkpoint?: SourceCheckpoint,
): BundleManifest {
  const manifestBytes = required(
    root,
    `${INSTALL_PATHS.store}/${pkg.archive}/distribution.json`,
    undefined,
    undefined,
    checkpoint,
  );
  if (sha256(manifestBytes) !== pkg.manifest) corrupt(`Manifest digest differs for ${pkg.id}`);
  const manifest = decode(manifestBytes, decodeBundleManifest);
  if (manifest.id !== pkg.id || manifest.version !== pkg.version) corrupt('Selected release identity differs');
  if (manifest.files.reduce((sum, file) => sum + file.bytes, 0) > maximumBytes)
    corrupt('Combined installation byte limit');
  return manifest;
}
/**
 * The payload of a bundle whose manifest is verified. Each folder is streamed, every entry it lists counted against
 * the inventory limit before anything of it is kept or skipped, and walked once its listing is closed, so no listing
 * is held whole. Each pinned file is refused, as content that differs, when its opened size is not its pin, before any
 * byte of it is read, so no more than its pinned bytes are ever read.
 */
function bundlePayload(
  root: string,
  pkg: LockedPackage,
  manifest: BundleManifest,
  checkpoint?: SourceCheckpoint,
): ExpandedBundle {
  const directory = `${INSTALL_PATHS.store}/${pkg.archive}`,
    expected = new Map(manifest.files.map((f) => [f.path, f])),
    files = new Map<string, Buffer>(),
    aliases = new Set<string>();
  let expanded = 0;
  const walk = (path: string): void => {
    const folders: string[] = [];
    eachEntry(safe(root, `${directory}${path ? '/' + path : ''}`, checkpoint), (entry) => {
      if (aliases.size >= INVENTORY_ENTRIES) corrupt('Installed directory inventory exceeds limit');
      const local = `${path ? path + '/' : ''}${entry.name}`,
        key = portablePath(local).toLowerCase();
      if (aliases.has(key) || entry.isSymbolicLink()) corrupt('Aliased installed inventory');
      aliases.add(key);
      if (entry.isDirectory()) {
        folders.push(local);
        return;
      }
      if (!entry.isFile()) corrupt('Nonregular installed payload');
      if (local === 'distribution.json') return;
      const pin = expected.get(local);
      if (!pin && platformDebris(entry.name)) return;
      if (!pin) corrupt(`Extra installed file: ${local}`);
      const content = required(
        root,
        `${directory}/${local}`,
        DISTRIBUTION_LIMITS.file,
        (size) => {
          if (size !== BigInt(pin.bytes)) corrupt(`Installed content differs: ${local}`);
        },
        checkpoint,
      );
      expanded += content.length;
      if (expanded > DISTRIBUTION_LIMITS.expanded || content.length !== pin.bytes || sha256(content) !== pin.sha256)
        corrupt(`Installed content differs: ${local}`);
      if (pin.role === 'source') utf8(content);
      files.set(local, content);
    });
    for (const folder of folders) walk(folder);
  };
  walk('');
  if (files.size !== expected.size) corrupt('Incomplete installed payload inventory');
  const control = files.get(`.ia/src/releases/${manifest.distribution.split('/')[3]}.ia`);
  if (control) verifyReleaseControl(manifest, utf8(control), corrupt);
  return { manifest, files, archiveDigest: pkg.archive, manifestDigest: pkg.manifest };
}
/** Complete immutable payload verification; no execution, writes or network. Its manifest is verified first. */
export function readExpandedBundle(
  workspace: string,
  pkg: LockedPackage,
  maximumBytes: number = DISTRIBUTION_LIMITS.expanded,
): ExpandedBundle {
  const root = canonical(workspace);
  return bundlePayload(root, pkg, bundleManifest(root, pkg, maximumBytes));
}
export interface InstalledGeneration {
  readonly pointer: ActivationPointer;
  readonly lock: DistributionLock;
  readonly inputs: GenerationInputs;
  readonly sources: readonly RevisionSource[];
  readonly fingerprint: string;
}
function hostedOnlyLock(
  portableBytes: Buffer,
  reader: string = DISTRIBUTION_ENGINE_VERSION,
): DistributionLock | undefined {
  let parsed: unknown;
  try {
    parsed = decodeDistributionJson(utf8(portableBytes));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const row = parsed as Record<string, unknown>;
  const declared = row['engine'];
  const unsupportedEngine =
    typeof declared === 'string' &&
    semver.validRange(declared) !== null &&
    !supportsDistributionLockEngine(reader, declared);
  if (!Object.hasOwn(row, 'entries') && !unsupportedEngine) return undefined;
  const lock = decode(portableBytes, (value) => decodeDistributionLock(value, reader));
  requireEngine(lock.engine, 'Installation lock', true, reader);
  return lockedReleases(lock).length === 0 && lockedHostedKits(lock).length > 0 ? lock : undefined;
}
/**
 * Every source a bundle pins, by path within the bundle and pinned size, in the order they are charged: the files of
 * each system the generation's inputs select from it and its release control, which its generation adds
 * (`generationSources`), then the files of each system another bundle provides, which its payload holds as well. Each
 * is read with the bundle's payload, so each counts, though a generation adds one copy of a system. They are read once
 * the inputs are verified against every manifest, so each is pinned.
 */
function bundleSources(inputs: GenerationInputs, pkg: LockedPackage, manifest: BundleManifest): [string, number][] {
  const pinned = new Map(manifest.files.map((file) => [file.path, file])),
    control = `.ia/src/releases/${manifest.distribution.split('/')[3]}.ia`,
    paths = new Set([
      ...inputs.systems.filter((system) => system.selected === pkg.id).flatMap((system) => system.files),
      ...(pinned.get(control)?.role === 'source' ? [control] : []),
      ...manifest.files.filter((file) => file.role === 'source').map((file) => file.path),
    ]);
  return [...paths].flatMap((path) => {
    const pin = pinned.get(path);
    return pin === undefined ? [] : [[path, pin.bytes] as [string, number]];
  });
}
/**
 * The verified installed generation, or undefined when there is none. Every bundle's manifest is read and verified, and
 * the generation's inputs and workspace are checked against the manifests alone, before any payload file is opened.
 * With `charge` (a reader's source budget), each source it reads is charged before any byte of it is read: the
 * generation's `workspace.ia` by its opened size, before the manifests are read, and then, once the inputs are
 * verified, every source each bundle pins by its pinned size before any payload is opened (`bundleSources`: a copy of a
 * system two bundles carry counts in each, as each payload holds it, though the generation adds one), a pinned file
 * whose opened size differs being refused unread. With `checkpoint` (a reader's stop), the read meets it before each
 * listing and each open, every payload file's and the probes on the way to each included, so a stop asked for while one
 * file is read is met before the next is listed or opened.
 */
export function readInstalledGeneration(
  workspace: string,
  candidate?: ActivationPointer,
  charge?: SourceCharge,
  checkpoint: SourceCheckpoint = unstopped,
): InstalledGeneration | undefined {
  const root = canonical(workspace),
    at = (path: string, max?: number, judge?: (size: bigint) => void): Buffer | null =>
      read(root, path, max, judge, checkpoint),
    must = (path: string): Buffer => required(root, path, undefined, undefined, checkpoint);
  if (!candidate && at(INSTALL_PATHS.pending))
    throw new InstallationError('recovery-required', 'Run explicit distribution recovery before reading');
  const activeBytes = at(INSTALL_PATHS.active),
    portableBytes = at(INSTALL_PATHS.lock);
  if (!candidate && !activeBytes && !portableBytes) return undefined;
  if (!candidate && !activeBytes) {
    if (hostedOnlyLock(portableBytes!) !== undefined) return undefined;
    throw new InstallationError('restore-required', 'Portable lock has no active installation');
  }
  const pointer = candidate ? decodeActivationPointer(candidate) : decode(activeBytes!, decodeActivationPointer),
    directory = `${INSTALL_PATHS.generations}/${pointer.generation}`;
  const lockBytes = must(`${directory}/lock.json`),
    lock = decode(lockBytes, decodeDistributionLock);
  if (!candidate && (!portableBytes || !portableBytes.equals(lockBytes)))
    throw new InstallationError('lock-drift', 'Portable lock differs from the active generation; restore explicitly');
  requireEngine(lock.engine, 'Installation lock', true);
  const inputs = decode(must(`${directory}/inputs.json`), decodeGenerationInputs),
    generated = `${directory}/workspace.ia`,
    workspaceBytes = at(
      generated,
      DISTRIBUTION_LIMITS.file,
      charge === undefined ? undefined : (size) => charge(generated, size),
    ),
    workspaceText = workspaceBytes === null ? null : utf8(workspaceBytes);
  if (generationDigest(lock, inputs, workspaceText) !== pointer.generation)
    corrupt('Generation inventory digest differs');
  // The generation folder holds its inventory files and platform debris alone. It is streamed, each entry counted
  // before it is judged, and nothing of it is kept but which of the names it must hold were met.
  const names = workspaceText === null ? ['inputs.json', 'lock.json'] : ['inputs.json', 'lock.json', 'workspace.ia'],
    met = new Set<string>();
  let listed = 0;
  eachEntry(safe(root, directory, checkpoint), (entry) => {
    if (++listed > INVENTORY_ENTRIES) corrupt('Installed directory inventory exceeds limit');
    if (entry.isFile() && platformDebris(entry.name)) return;
    if (!names.includes(entry.name)) corrupt('Extra generation files');
    met.add(entry.name);
  });
  if (met.size !== names.length) corrupt('Extra generation files');
  // Membership first: every bundle's manifest is verified, and the inputs and workspace derived from the manifests
  // alone, before a bundle's source is charged or any payload file opened, so the sources charged are the ones the
  // bundles pin.
  const releases = lockedReleases(lock),
    manifests = new Map<string, BundleMetadata>();
  let remaining = DISTRIBUTION_LIMITS.expanded as number;
  for (const pkg of releases) {
    const manifest = bundleManifest(root, pkg, remaining, checkpoint);
    remaining -= manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    manifests.set(pkg.id, { manifest, archiveDigest: pkg.archive, manifestDigest: pkg.manifest });
  }
  for (const { manifest } of manifests.values())
    requireEngine(manifest.engine, `Bundle ${manifest.id}@${manifest.version}`);
  if (
    canonicalDistributionJson(deriveGenerationInputs(lock, manifests)) !== canonicalDistributionJson(inputs) ||
    installationWorkspace(lock, inputs, manifests) !== workspaceText
  )
    corrupt('Generation membership/workspace differs from manifests');
  if (charge !== undefined)
    for (const pkg of releases)
      for (const [path, bytes] of bundleSources(inputs, pkg, manifests.get(pkg.id)!.manifest))
        charge(`${INSTALL_PATHS.store}/${pkg.archive}/${path}`, bytes);
  const bundles = new Map<string, ExpandedBundle>();
  for (const pkg of releases)
    bundles.set(pkg.id, bundlePayload(root, pkg, manifests.get(pkg.id)!.manifest, checkpoint));
  const sources = generationSources(pointer, lock, inputs, bundles);
  if (
    !candidate &&
    (!at(INSTALL_PATHS.active)?.equals(activeBytes!) ||
      !at(INSTALL_PATHS.lock)?.equals(portableBytes!) ||
      existsSync(safe(root, INSTALL_PATHS.pending, checkpoint)))
  )
    throw new InstallationError(
      'recovery-required',
      'Activation changed during read; reopen after transaction completion',
    );
  return Object.freeze({
    pointer,
    lock,
    inputs,
    sources: Object.freeze(sources),
    fingerprint: metadataDigest({ pointer, lock, inputs }),
  });
}
/**
 * Resolves the workspace's verified hosted kit pins (`HostedEntry` rows sorted by id), whether alongside an active
 * generation or from a hosted-only portable lock with no installed generation. Preserves `recovery-required`,
 * `restore-required`, `lock-drift`, `contract-invalid` and `engine-incompatible` checks for all non-hosted locks.
 */
export function readHostedPins(
  workspace: string,
  reader: string = DISTRIBUTION_ENGINE_VERSION,
): readonly HostedEntry[] {
  const root = canonical(workspace);
  if (read(root, INSTALL_PATHS.pending))
    throw new InstallationError('recovery-required', 'Run explicit distribution recovery before reading');
  const activeBytes = read(root, INSTALL_PATHS.active),
    portableBytes = read(root, INSTALL_PATHS.lock);
  if (!activeBytes && !portableBytes) return Object.freeze([]);
  if (!activeBytes) {
    const lock = hostedOnlyLock(portableBytes!, reader);
    if (lock === undefined) throw new InstallationError('restore-required', 'Portable lock has no active installation');
    return lockedHostedKits(lock);
  }
  const installed = readInstalledGeneration(workspace);
  if (!installed) return Object.freeze([]);
  const checked = decodeDistributionLock(installed.lock, reader);
  requireEngine(checked.engine, 'Installation lock', true, reader);
  return lockedHostedKits(checked);
}
/**
 * Files a platform writes into any directory it opens, which never belong to a payload: Finder's `.DS_Store`, and the
 * AppleDouble `._<name>` files macOS writes beside files on volumes without extended attributes (exFAT, SMB). A strict
 * inventory skips one only when it is not pinned; a pinned file of such a name is verified like any other.
 */
export const platformDebris = (name: string): boolean => name === '.DS_Store' || name.startsWith('._');
