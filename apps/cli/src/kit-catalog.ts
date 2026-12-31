/**
 * Read-only offline kit catalog, installed-unit enrichment, and explicit unit removal planner (Stage B / M5, Decision 4).
 *
 * `collectKitsView` is strictly read-only and offline: it never spawns `npm`, `git`, or any subprocess and never makes
 * network calls, so the console worker pool can refresh it safely off-thread. Every mutating action emits explicit
 * `Step`s (`writesTo: ['repo']`) so `app.ts` routes writes through the Decision 2 preview/confirm flow.
 *
 * `planUnitRemoval` implements explicit removal semantics for all 4 unit kinds (`hosted`, `release`, `package`,
 * `collection`): preserving direct requests recorded in `KitCollections.named`, preserving shared members and shared
 * dependencies, and failing closed (`IA-DIST-COLLECTION-UNKNOWN`) on any collection in `unknownCollections`.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { DistributionLock, LockEntry, PackageEntry } from '@inventarch/db/distribution';
import {
  canonicalDistributionJson,
  decodeDistributionLock,
  DISTRIBUTION_ENGINE_VERSION,
  DISTRIBUTION_LIMITS,
  INSTALL_PATHS,
  lockEngineMarker,
  lockedHostedKits,
  lockedReleases,
  sha256,
} from '@inventarch/db/distribution';
import { inspectArchiveMetadata } from '@inventarch/distribution/archive';
import { resolveIaHome } from '@inventarch/distribution/ia-home';
import { ARCHIVE_CACHE, CACHED_ARCHIVE_NAME } from '@inventarch/distribution/install';
import type { KitCollections, UnknownCollection } from '@inventarch/distribution/kit-collections';
import {
  emptyRecord,
  intactCollections,
  KIT_COLLECTIONS,
  KIT_COLLECTIONS_FORMAT,
  mergeKitCollections,
  serializeKitCollections,
} from '@inventarch/distribution/kit-collections';
import type { InstalledUnit } from '@inventarch/distribution/kit-inventory';
import { installedUnits } from '@inventarch/distribution/kit-inventory';
import {
  decodeCollectionIndex,
  decodePackageIndex,
  decodeRegistryInfo,
  parseRegistryBase,
  REGISTRY_LIMITS,
  userConfigDir,
} from '@inventarch/distribution/registry';
import { pruneLockRequest, readWorkspaceLock } from '@inventarch/distribution/services';
import { compareVersions as compareVersionsAsc, readUpdateCheck } from '@inventarch/distribution/updates';
import type { Step } from './console/offers.js';
import { Refusal } from './consumer.js';
import type { Flow, WritesTo } from './fix.js';
import { iaFix } from './fix.js';
import type { BindingEntry, BindingsDocument, KitBindingMetadata, KitRecommendation } from './kit-bind.js';
import { captureBindingsSnapshot, extractKitBindingMetadata } from './kit-bind.js';
import { quote } from './render.js';

export type KitUnitKind = 'package' | 'collection' | 'release' | 'hosted';
export type KitRowStatus = 'ok' | 'warn' | 'fail' | 'info' | 'unknown';
export type KitCatalogOrigin = 'public-kits' | 'home' | 'cache' | 'registry';
export type KitActionKind = 'install' | 'install-and-bind' | 'bind' | 'update' | 'remove' | 'check-folder';

export interface KitAction {
  readonly id: string;
  readonly kind: KitActionKind;
  readonly targetId: string;
  readonly title: string;
  readonly explain: string;
  readonly recommended: boolean;
  readonly steps: readonly Step[];
  readonly writesTo: readonly WritesTo[];
  readonly changes: readonly string[];
}

export interface KitMemberSummary {
  readonly id: string;
  readonly version: string;
  readonly hosted: boolean;
  readonly boundKeys: readonly string[];
  readonly recommendedKeys: readonly string[];
  readonly conflictKeys: readonly string[];
  readonly warning: string | null;
}

export interface KitUnitRow {
  readonly id: string;
  readonly version: string;
  readonly kind: KitUnitKind;
  readonly status: KitRowStatus;
  readonly summary: string;
  readonly members: readonly KitMemberSummary[];
  readonly sourceDetail: string;
  readonly updateAvailable: string | null;
  readonly actions: readonly KitAction[];
}

export interface KitCatalogRow {
  readonly id: string;
  readonly title: string;
  readonly version: string | null;
  readonly origin: KitCatalogOrigin;
  readonly installed: boolean;
  readonly installSpec: string;
  readonly kind: 'package' | 'release' | 'collection';
  readonly summary: string;
  readonly recommendedKeys: readonly string[];
  readonly actions: readonly KitAction[];
}

export interface KitBindingSummaryRow {
  readonly key: string;
  readonly entries: readonly BindingEntry[];
  readonly conflict: boolean;
  readonly uninstalledKits: readonly string[];
}

export interface KitsView {
  readonly root: string | null;
  readonly home: string;
  readonly units: readonly KitUnitRow[];
  readonly catalog: readonly KitCatalogRow[];
  readonly unknownCollections: readonly UnknownCollection[];
  readonly bindings: {
    readonly exists: boolean;
    readonly path: string | null;
    readonly rows: readonly KitBindingSummaryRow[];
    readonly conflictCount: number;
    readonly error: string | null;
  };
  readonly problems: readonly string[];
  readonly attentionCount: number;
}

export interface UnitRemovalPlan {
  readonly kind: KitUnitKind;
  readonly id: string;
  readonly lock: DistributionLock;
  readonly removedMembers: readonly string[];
  readonly preservedDirect: readonly string[];
  readonly preservedShared: readonly string[];
  readonly writesCollections: boolean;
  readonly nextCollections: KitCollections | null;
}

const PUBLIC_KITS_PACKAGE = '@inventarch/public-kits';
const LANGUAGE_ID = 'inventarch/language';
const HOSTED_NO_ARCHIVE_WARNING = 'hosted kit has no local archive for recommendations';
const WORKSPACE_REGISTRIES = '.ia/registries.json';
const BINDING_KEY_RE = /^(?:work|delivery|knowledge)\.(?:[a-z][a-z0-9-]*|\*)$/;
const REGISTRY_CONFIG_LIMIT = 64 * 1024;
const SMALL_JSON_LIMIT = 1024 * 1024;
const MAX_CACHE_ENTRIES = 1000;
const MAX_HOME_FOLDERS = 256;
const MAX_REGISTRY_FILES = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function resolveRealDirectory(path: string | null): string | null {
  if (path === null) return null;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return null;
    return realpathSync(path);
  } catch {
    return null;
  }
}

function safeReadBytes(path: string, maxBytes: number, refuseSymlink: boolean): Buffer | null {
  try {
    const stat = refuseSymlink ? lstatSync(path, { throwIfNoEntry: false }) : statSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return null;
    if (refuseSymlink && stat.isSymbolicLink()) return null;
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const data = readFileSync(path);
    return data.byteLength <= maxBytes ? data : null;
  } catch {
    return null;
  }
}

function safeReadJson(path: string, maxBytes: number, refuseSymlink: boolean): unknown | null {
  const raw = safeReadBytes(path, maxBytes, refuseSymlink);
  if (raw === null) return null;
  try {
    return JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function kitStep(argv: readonly string[], writesTo: WritesTo, fallbackFlow: Flow = 'preview-apply'): Step {
  const derived = iaFix(argv, writesTo).fix;
  if (derived !== null) return derived;
  return { program: 'ia', argv: [...argv], flow: fallbackFlow, writesTo };
}

function specToArgv(installSpec: string): readonly string[] {
  const trimmed = installSpec.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('--package ')) {
    const pkg = trimmed.slice('--package '.length).trim();
    return pkg === '' ? [] : ['--package', pkg];
  }
  return trimmed.split(/\s+/u).filter((token) => token !== '');
}

function isUnorderedByPrecedence(entries: readonly BindingEntry[], precedence: readonly string[]): boolean {
  if (entries.length <= 1) return false;
  const ranked = entries
    .map((entry) => precedence.indexOf(entry.kit))
    .filter((rank) => rank >= 0)
    .sort((a, b) => a - b);
  return ranked.length === 0 || (ranked.length > 1 && ranked[0] === ranked[1]);
}

function sameBindingTarget(entry: BindingEntry, rec: KitRecommendation): boolean {
  const existingProfile = entry.profile ?? undefined;
  const proposedProfile = rec.profile ?? undefined;
  return entry.kit === rec.kit && entry.capability === rec.capability && existingProfile === proposedProfile;
}

function recommendationMatchesExisting(existing: readonly BindingEntry[] | undefined, rec: KitRecommendation): boolean {
  return existing !== undefined && existing.length === 1 && sameBindingTarget(existing[0]!, rec);
}

function recommendationConflictsExisting(
  existing: readonly BindingEntry[] | undefined,
  rec: KitRecommendation,
): boolean {
  if (existing === undefined || existing.length === 0) return false;
  return !recommendationMatchesExisting(existing, rec);
}

function buildMemberActions(
  unitId: string,
  kind: KitUnitKind,
  members: readonly KitMemberSummary[],
  memberMeta: ReadonlyMap<string, KitBindingMetadata>,
  bindingsDoc: BindingsDocument | null,
  updateAvailable: string | null,
  unitVersion: string,
): readonly KitAction[] {
  const actions: KitAction[] = [];

  for (const member of members) {
    if (member.hosted) continue;
    const meta = memberMeta.get(member.id);
    const recommendations = meta?.recommendations ?? [];
    const hasRecommendations = recommendations.length > 0 || member.recommendedKeys.length > 0;
    if (!hasRecommendations) continue;

    let unboundCount = 0;
    if (recommendations.length > 0) {
      for (const rec of recommendations) {
        const existing = bindingsDoc?.bindings[rec.key];
        if (existing === undefined || existing.length === 0) unboundCount += 1;
      }
    } else {
      const boundSet = new Set(member.boundKeys);
      const conflictSet = new Set(member.conflictKeys);
      for (const key of member.recommendedKeys) {
        if (!boundSet.has(key) && !conflictSet.has(key)) unboundCount += 1;
      }
    }

    if (unboundCount === 0 && member.conflictKeys.length === 0) continue;

    const title = members.length === 1 ? 'Bind recommendations' : `Bind ${member.id} recommendations`;
    let explain: string;
    if (unboundCount > 0 && member.conflictKeys.length > 0) {
      explain = `Binds ${unboundCount} available recommended ${unboundCount === 1 ? 'key' : 'keys'} for ${member.id} into .ia/bindings.json while preserving existing conflicting keys (${member.conflictKeys.join(', ')}; pass explicit --replace <key> to overwrite). Previews before applying.`;
    } else if (unboundCount > 0) {
      explain = `Binds ${unboundCount} recommended ${unboundCount === 1 ? 'key' : 'keys'} for ${member.id} into .ia/bindings.json. Previews before applying.`;
    } else {
      explain = `Previews recommended bindings for ${member.id}; occupied keys (${member.conflictKeys.join(', ')}) are preserved unless explicitly replaced with --replace <key>.`;
    }

    actions.push({
      id: `bind:${member.id}`,
      kind: 'bind',
      targetId: member.id,
      title,
      explain,
      recommended: unboundCount > 0,
      steps: [kitStep(['kit', 'bind', member.id], 'repo')],
      writesTo: ['repo'],
      changes: ['this repo (.ia/bindings.json)'],
    });
  }

  const lockChanges =
    kind === 'collection'
      ? ['this repo (.ia/distributions.lock.json)', 'this repo (.ia/kit-collections.json)']
      : ['this repo (.ia/distributions.lock.json)'];

  if (kind !== 'hosted') {
    actions.push({
      id: `update:${unitId}`,
      kind: 'update',
      targetId: unitId,
      title: updateAvailable !== null ? `Update to ${updateAvailable}` : 'Update',
      explain:
        updateAvailable !== null
          ? `Updates ${unitId} from ${unitVersion} to ${updateAvailable}. Previews before applying.`
          : `Checks for and plans an update to ${unitId}. Previews before applying.`,
      recommended: updateAvailable !== null,
      steps: [kitStep(['kit', 'update', unitId], 'repo')],
      writesTo: ['repo'],
      changes: lockChanges,
    });
  }

  const removeExplain =
    kind === 'package'
      ? `Removes npm kits package ${unitId} and prunes dependencies no longer required by remaining installs. Previews before applying.`
      : kind === 'collection'
        ? `Removes collection ${unitId} and its exclusive members while preserving direct requests and shared members. Previews before applying.`
        : kind === 'hosted'
          ? `Removes hosted kit pin ${unitId} from .ia/distributions.lock.json. Previews before applying.`
          : `Removes release ${unitId} and any orphaned dependencies from .ia/distributions.lock.json. Previews before applying.`;

  actions.push({
    id: `remove:${unitId}`,
    kind: 'remove',
    targetId: unitId,
    title: 'Remove',
    explain: removeExplain,
    recommended: false,
    steps: [kitStep(['kit', 'remove', unitId], 'repo')],
    writesTo: ['repo'],
    changes: lockChanges,
  });

  return actions;
}

function buildCatalogActions(
  item: Pick<KitCatalogRow, 'id' | 'installed' | 'installSpec' | 'kind' | 'origin'>,
  options: { readonly hasWorkspace: boolean; readonly folderPath?: string | undefined },
): readonly KitAction[] {
  const actions: KitAction[] = [];
  const specArgs = specToArgv(item.installSpec);

  if (options.hasWorkspace && specArgs.length > 0) {
    const lockChanges =
      item.kind === 'collection'
        ? ['this repo (.ia/distributions.lock.json)', 'this repo (.ia/kit-collections.json)']
        : ['this repo (.ia/distributions.lock.json)'];

    if (!item.installed) {
      actions.push({
        id: `install-and-bind:${item.id}`,
        kind: 'install-and-bind',
        targetId: item.id,
        title: 'Install & Bind (two-phase)',
        explain: `Installs ${item.id} and binds its verified recommendations into .ia/bindings.json without overwriting occupied keys. Previews before applying.`,
        recommended: true,
        steps: [kitStep(['kit', 'install', ...specArgs, '--bind'], 'repo')],
        writesTo: ['repo'],
        changes: [...lockChanges, 'this repo (.ia/bindings.json)'],
      });
      actions.push({
        id: `install:${item.id}`,
        kind: 'install',
        targetId: item.id,
        title: 'Install only',
        explain: `Installs ${item.id} into this workspace without modifying .ia/bindings.json. Previews before applying.`,
        recommended: false,
        steps: [kitStep(['kit', 'install', ...specArgs], 'repo')],
        writesTo: ['repo'],
        changes: lockChanges,
      });
    } else {
      actions.push({
        id: `update:${item.id}`,
        kind: 'update',
        targetId: item.id,
        title: 'Update',
        explain: `Updates installed ${item.id} in this workspace. Previews before applying.`,
        recommended: false,
        steps: [kitStep(['kit', 'update', item.id], 'repo')],
        writesTo: ['repo'],
        changes: lockChanges,
      });
      actions.push({
        id: `install:${item.id}`,
        kind: 'install',
        targetId: item.id,
        title: 'Reinstall',
        explain: `Reinstalls ${item.id} in this workspace without modifying .ia/bindings.json. Previews before applying.`,
        recommended: false,
        steps: [kitStep(['kit', 'install', ...specArgs], 'repo')],
        writesTo: ['repo'],
        changes: lockChanges,
      });
    }
  }

  if (options.folderPath !== undefined) {
    actions.push({
      id: `check-folder:${item.id}`,
      kind: 'check-folder',
      targetId: item.id,
      title: 'Check kit folder',
      explain: `Validates local kit folder ${options.folderPath} against the kit specification (read-only).`,
      recommended: false,
      steps: [kitStep(['kit', 'check', options.folderPath], 'none', 'immediate')],
      writesTo: ['none'],
      changes: ['writes nothing'],
    });
  }

  return actions;
}

/** Returns the actions for an installed kit unit row, deriving them cleanly if the row has none attached. */
export function actionsForKitUnit(unit: KitUnitRow): readonly KitAction[] {
  if (unit.actions.length > 0) return unit.actions;
  return buildMemberActions(unit.id, unit.kind, unit.members, new Map(), null, unit.updateAvailable, unit.version);
}

/** Returns the actions for a catalog row, deriving them cleanly from `installSpec` if the row has none attached. */
export function actionsForCatalogItem(item: KitCatalogRow): readonly KitAction[] {
  if (item.actions.length > 0) return item.actions;
  return buildCatalogActions(item, { hasWorkspace: true });
}

function readRecommendedKeysFromFolder(kitDir: string): readonly string[] {
  const keys = new Set<string>();
  for (const rel of ['bindings.json', join('.ia', 'bindings.recommend.json')]) {
    const parsed = safeReadJson(join(kitDir, rel), SMALL_JSON_LIMIT, false);
    if (!isPlainObject(parsed)) continue;
    const container = isPlainObject(parsed['recommend'])
      ? parsed['recommend']
      : isPlainObject(parsed['bindings'])
        ? parsed['bindings']
        : null;
    if (container === null) continue;
    for (const key of Object.keys(container)) {
      if (BINDING_KEY_RE.test(key)) keys.add(key);
    }
  }
  return [...keys].sort();
}

interface CatalogDraft {
  readonly id: string;
  readonly title: string;
  readonly version: string | null;
  readonly origin: KitCatalogOrigin;
  readonly installed: boolean;
  readonly installSpec: string;
  readonly kind: 'package' | 'release' | 'collection';
  readonly summary: string;
  readonly recommendedKeys: readonly string[];
  readonly folderPath?: string | undefined;
}

function discoverHomeKits(home: string, installedKitIds: ReadonlySet<string>): readonly CatalogDraft[] {
  const kitsDir = join(home, 'kits');
  if (!existsSync(kitsDir)) return [];
  let folderEntries: readonly string[];
  try {
    const stat = statSync(kitsDir, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) return [];
    folderEntries = readdirSync(kitsDir).sort().slice(0, MAX_HOME_FOLDERS);
  } catch {
    return [];
  }

  const byId = new Map<string, CatalogDraft>();
  for (const folder of folderEntries) {
    const folderPath = join(kitsDir, folder);
    let versionEntries: readonly string[];
    try {
      const folderStat = statSync(folderPath, { throwIfNoEntry: false });
      if (folderStat === undefined || !folderStat.isDirectory()) continue;
      versionEntries = readdirSync(folderPath).sort((a, b) => compareVersionsAsc(b, a));
    } catch {
      continue;
    }

    for (const versionName of versionEntries) {
      const versionDir = join(folderPath, versionName);
      try {
        const versionStat = statSync(versionDir, { throwIfNoEntry: false });
        if (versionStat === undefined || !versionStat.isDirectory()) continue;
      } catch {
        continue;
      }

      const descriptorRaw = safeReadJson(join(versionDir, '.ia', 'release.json'), SMALL_JSON_LIMIT, false);
      const releasesRaw = safeReadJson(join(versionDir, 'releases.json'), SMALL_JSON_LIMIT, false);
      const descriptor = isPlainObject(descriptorRaw) ? descriptorRaw : null;
      const releases = isPlainObject(releasesRaw) ? releasesRaw : null;
      if (descriptor === null && releases === null) continue;

      const id = nonEmptyString(descriptor?.['id']) ?? nonEmptyString(releases?.['kit']) ?? folder;
      if (id === LANGUAGE_ID) continue;
      const version =
        nonEmptyString(descriptor?.['version']) ?? nonEmptyString(releases?.['latest']) ?? nonEmptyString(versionName);
      const title = nonEmptyString(descriptor?.['title']) ?? nonEmptyString(descriptor?.['name']) ?? id;
      const description = nonEmptyString(descriptor?.['description']);
      const summary = description ?? `Local kit in IA home (${folder}/${version ?? versionName})`;
      const recommendedKeys = readRecommendedKeysFromFolder(versionDir);

      const prior = byId.get(id);
      if (
        prior !== undefined &&
        prior.version !== null &&
        version !== null &&
        compareVersionsAsc(prior.version, version) >= 0
      ) {
        continue;
      }

      byId.set(id, {
        id,
        title,
        version,
        origin: 'home',
        installed: installedKitIds.has(id),
        installSpec: version !== null ? `${id}@${version}` : id,
        kind: 'release',
        summary,
        recommendedKeys,
        folderPath: versionDir,
      });
    }
  }

  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function discoverCachedKits(realRoot: string, installedKitIds: ReadonlySet<string>): readonly CatalogDraft[] {
  const cacheDir = join(realRoot, ARCHIVE_CACHE);
  let names: readonly string[];
  try {
    const stat = lstatSync(cacheDir, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    names = readdirSync(cacheDir).sort();
  } catch {
    return [];
  }

  const matched = names
    .map((name) => ({ name, digest: CACHED_ARCHIVE_NAME.exec(name)?.[1] }))
    .filter((entry): entry is { readonly name: string; readonly digest: string } => entry.digest !== undefined);
  if (matched.length > MAX_CACHE_ENTRIES) return [];

  const byId = new Map<string, CatalogDraft>();
  for (const { name, digest } of matched) {
    const archiveBytes = safeReadBytes(join(cacheDir, name), DISTRIBUTION_LIMITS.compressed, true);
    if (archiveBytes === null) continue;
    try {
      const { manifest } = inspectArchiveMetadata(archiveBytes, digest).pending;
      if (manifest.id === LANGUAGE_ID) continue;
      const prior = byId.get(manifest.id);
      if (prior !== undefined && prior.version !== null && compareVersionsAsc(prior.version, manifest.version) >= 0) {
        continue;
      }
      byId.set(manifest.id, {
        id: manifest.id,
        title: manifest.id,
        version: manifest.version,
        origin: 'cache',
        installed: installedKitIds.has(manifest.id),
        installSpec: `${manifest.id}@${manifest.version}`,
        kind: 'release',
        summary: manifest.description !== '' ? manifest.description : `Cached archive (${digest.slice(0, 12)})`,
        recommendedKeys: [],
      });
    } catch {
      // Skip unreadable or invalid cache entries; collectKitsView stays error-tolerant.
    }
  }

  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function isContainedInWorkspace(realRoot: string, value: string, resolvedPath: string): boolean {
  if (isAbsolute(value) || /^[A-Za-z]:/u.test(value) || /^[\\/]{2}/u.test(value)) return false;
  const rel = relative(realRoot, resolvedPath);
  return rel !== '' && rel !== '..' && !/^\.\.[\\/]/u.test(rel) && !isAbsolute(rel);
}

function configuredLocalRegistryDirs(
  realRoot: string | null,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
): readonly string[] {
  const dirs = new Set<string>();
  const addDir = (candidate: string): void => {
    const resolved = resolveRealDirectory(candidate);
    if (resolved !== null) dirs.add(resolved);
  };

  // Optional IA_REGISTRY environment variable — local directories only, never HTTPS URLs.
  const envRegistry = env['IA_REGISTRY'];
  if (envRegistry !== undefined && envRegistry.trim() !== '') {
    try {
      const base = parseRegistryBase(envRegistry, cwd ?? realRoot ?? process.cwd());
      if (base.kind === 'dir') addDir(base.path);
    } catch {
      // Ignore invalid IA_REGISTRY in offline catalog discovery.
    }
  }

  // Workspace .ia/registries.json — relative local directories contained inside workspace ONLY.
  if (realRoot !== null) {
    const iaDirStat = lstatSync(join(realRoot, '.ia'), { throwIfNoEntry: false });
    if (iaDirStat !== undefined && !iaDirStat.isSymbolicLink() && iaDirStat.isDirectory()) {
      const parsed = safeReadJson(join(realRoot, WORKSPACE_REGISTRIES), REGISTRY_CONFIG_LIMIT, true);
      if (isPlainObject(parsed) && parsed['format'] === 'ia.registries.v1' && isPlainObject(parsed['registries'])) {
        for (const value of Object.values(parsed['registries'])) {
          if (typeof value !== 'string' || value.trim() === '') continue;
          try {
            const base = parseRegistryBase(value, realRoot);
            if (base.kind === 'dir' && isContainedInWorkspace(realRoot, value, base.path)) {
              addDir(base.path);
            }
          } catch {
            // Skip invalid registry entry or HTTPS URLs.
          }
        }
      }
    }
  }

  // Per-user registries.json — absolute local directories ONLY (skip https:// URLs).
  try {
    const configDir = userConfigDir(env, process.platform, homedir());
    const userFile = join(configDir, 'registries.json');
    const parsed = safeReadJson(userFile, REGISTRY_CONFIG_LIMIT, false);
    if (isPlainObject(parsed) && parsed['format'] === 'ia.registries.v1' && isPlainObject(parsed['registries'])) {
      for (const value of Object.values(parsed['registries'])) {
        if (typeof value !== 'string' || value.trim() === '' || !isAbsolute(value)) continue;
        try {
          const base = parseRegistryBase(value, configDir);
          if (base.kind === 'dir') addDir(base.path);
        } catch {
          // Skip invalid entries.
        }
      }
    }
  } catch {
    // Invalid IA_CONFIG_HOME or unreadable user config; skip cleanly.
  }

  return [...dirs].sort();
}

function scanStandardRegistryDirectory(
  dir: string,
  installedKitIds: ReadonlySet<string>,
  installedCollections: ReadonlySet<string>,
  out: Map<string, CatalogDraft>,
): void {
  const infoRaw = safeReadBytes(join(dir, 'ia-registry.json'), REGISTRY_LIMITS.indexBytes, false);
  let registryName = dir;
  if (infoRaw !== null) {
    try {
      registryName = decodeRegistryInfo(infoRaw.toString('utf8')).name;
    } catch {
      return;
    }
  }

  let filesRead = 0;

  // 1. Kit collections: kits/<provider>/<name>/index.json
  const kitsRoot = join(dir, 'kits');
  if (existsSync(kitsRoot)) {
    try {
      const providers = readdirSync(kitsRoot, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const provider of providers) {
        if (!provider.isDirectory() || filesRead >= MAX_REGISTRY_FILES) continue;
        const providerDir = join(kitsRoot, provider.name);
        const names = readdirSync(providerDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const item of names) {
          if (!item.isDirectory() || filesRead >= MAX_REGISTRY_FILES) continue;
          const indexPath = join(providerDir, item.name, 'index.json');
          const raw = safeReadBytes(indexPath, REGISTRY_LIMITS.indexBytes, false);
          if (raw === null) continue;
          filesRead += 1;
          const id = `${provider.name}/${item.name}`;
          try {
            const index = decodeCollectionIndex(raw.toString('utf8'), 'kit', id);
            const active = index.releases
              .filter((release) => !release.withdrawn)
              .sort((a, b) => compareVersionsAsc(b.version, a.version));
            const newest = active[0];
            if (newest === undefined) continue;
            const key = `collection:${index.id}`;
            const prior = out.get(key);
            if (
              prior !== undefined &&
              prior.version !== null &&
              compareVersionsAsc(prior.version, newest.version) >= 0
            ) {
              continue;
            }
            const memberCount = newest.distributions.length;
            out.set(key, {
              id: index.id,
              title: index.id,
              version: newest.version,
              origin: 'registry',
              installed: installedCollections.has(index.id),
              installSpec: `${index.id}@${newest.version}`,
              kind: 'collection',
              summary: `Collection in local registry ${registryName} (${memberCount} ${memberCount === 1 ? 'member' : 'members'})`,
              recommendedKeys: [],
            });
          } catch {
            // Skip malformed collection index.
          }
        }
      }
    } catch {
      // Skip unreadable kits directory.
    }
  }

  // 2. Package releases: packages/<provider>/<name>.json
  const packagesRoot = join(dir, 'packages');
  if (existsSync(packagesRoot)) {
    try {
      const providers = readdirSync(packagesRoot, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const provider of providers) {
        if (!provider.isDirectory() || filesRead >= MAX_REGISTRY_FILES) continue;
        const providerDir = join(packagesRoot, provider.name);
        const files = readdirSync(providerDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith('.json') || filesRead >= MAX_REGISTRY_FILES) continue;
          const raw = safeReadBytes(join(providerDir, file.name), REGISTRY_LIMITS.indexBytes, false);
          if (raw === null) continue;
          filesRead += 1;
          const id = `${provider.name}/${file.name.slice(0, -'.json'.length)}`;
          if (id === LANGUAGE_ID) continue;
          try {
            const index = decodePackageIndex(raw.toString('utf8'), id);
            const active = index.releases
              .filter((release) => !release.withdrawn)
              .sort((a, b) => compareVersionsAsc(b.version, a.version));
            const newest = active[0];
            if (newest === undefined) continue;
            const key = `release:${index.id}`;
            const prior = out.get(key);
            if (
              prior !== undefined &&
              prior.version !== null &&
              compareVersionsAsc(prior.version, newest.version) >= 0
            ) {
              continue;
            }
            out.set(key, {
              id: index.id,
              title: index.id,
              version: newest.version,
              origin: 'registry',
              installed: installedKitIds.has(index.id),
              installSpec: `${index.id}@${newest.version}`,
              kind: 'release',
              summary: `Release in local registry ${registryName} (${active.length} ${active.length === 1 ? 'release' : 'releases'})`,
              recommendedKeys: [],
            });
          } catch {
            // Skip malformed package index.
          }
        }
      }
    } catch {
      // Skip unreadable packages directory.
    }
  }

  // 3. Optional flat local index.json (simple directory registry listing)
  const flatIndex = safeReadJson(join(dir, 'index.json'), REGISTRY_LIMITS.indexBytes, false);
  if (isPlainObject(flatIndex)) {
    const groups: readonly {
      readonly rows: unknown;
      readonly defaultKind: 'package' | 'release' | 'collection';
    }[] = [
      { rows: flatIndex['collections'], defaultKind: 'collection' },
      { rows: flatIndex['kits'], defaultKind: 'release' },
      { rows: flatIndex['packages'], defaultKind: 'release' },
      { rows: flatIndex['entries'], defaultKind: 'release' },
    ];
    for (const { rows, defaultKind } of groups) {
      if (!Array.isArray(rows)) continue;
      for (const entry of rows.slice(0, MAX_REGISTRY_FILES)) {
        if (!isPlainObject(entry)) continue;
        const id = nonEmptyString(entry['id']);
        if (id === null || id === LANGUAGE_ID) continue;
        const rawKind = entry['kind'];
        const kind: 'package' | 'release' | 'collection' =
          rawKind === 'collection' || rawKind === 'package' || rawKind === 'release' ? rawKind : defaultKind;
        const version = nonEmptyString(entry['version']);
        const title = nonEmptyString(entry['title']) ?? id;
        const summary =
          nonEmptyString(entry['summary']) ??
          nonEmptyString(entry['description']) ??
          `Local registry entry in ${registryName}`;
        const key = `${kind}:${id}`;
        if (out.has(key)) continue;
        const recommendedKeys = Array.isArray(entry['recommendedKeys'])
          ? [
              ...new Set(
                entry['recommendedKeys'].filter((v): v is string => typeof v === 'string' && BINDING_KEY_RE.test(v)),
              ),
            ].sort()
          : [];
        const installed = kind === 'collection' ? installedCollections.has(id) : installedKitIds.has(id);
        const installSpec =
          kind === 'package'
            ? `--package ${version !== null ? `${id}@${version}` : id}`
            : version !== null
              ? `${id}@${version}`
              : id;
        out.set(key, {
          id,
          title,
          version,
          origin: 'registry',
          installed,
          installSpec,
          kind,
          summary,
          recommendedKeys,
        });
      }
    }
  }
}

function discoverLocalRegistryKits(
  realRoot: string | null,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
  installedKitIds: ReadonlySet<string>,
  installedCollections: ReadonlySet<string>,
): readonly CatalogDraft[] {
  const dirs = configuredLocalRegistryDirs(realRoot, env, cwd);
  const byKey = new Map<string, CatalogDraft>();
  for (const dir of dirs) {
    scanStandardRegistryDirectory(dir, installedKitIds, installedCollections, byKey);
  }
  return [...byKey.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.kind < b.kind ? -1 : 1));
}

function cachedUpdateForUnit(
  unit: InstalledUnit,
  home: string,
  updateHints: Readonly<Record<string, string>> | undefined,
): string | null {
  const hint = updateHints?.[unit.id];
  if (hint !== undefined && hint.trim() !== '') {
    try {
      if (compareVersionsAsc(hint, unit.version) > 0) return hint;
    } catch {
      // Ignore malformed hint strings.
    }
  }
  if (unit.source.kind === 'hosted') return null;
  const cached = readUpdateCheck(home);
  const entries = cached?.packages.entries;
  if (entries === undefined || entries.length === 0) return null;

  const matching = entries.filter((entry) => {
    if (entry.id !== unit.id || entry.kind !== unit.source.kind || entry.latest === null) return false;
    if (unit.source.kind === 'package') return entry.registry === 'npm';
    if (unit.source.kind === 'collection') return entry.registry === unit.source.registry;
    return true;
  });
  let newest: string | null = null;
  for (const entry of matching) {
    if (entry.latest === null) continue;
    try {
      if (
        compareVersionsAsc(entry.latest, unit.version) > 0 &&
        (newest === null || compareVersionsAsc(entry.latest, newest) > 0)
      ) {
        newest = entry.latest;
      }
    } catch {
      // Ignore non-semver cached entries.
    }
  }
  return newest;
}

function memberVersionInLock(lock: DistributionLock | null, unit: InstalledUnit, memberId: string): string {
  if (unit.source.kind === 'hosted') return unit.version;
  if (lock !== null) {
    if (unit.source.kind === 'package') {
      const pkgEntry = (lock.entries ?? []).find(
        (entry): entry is PackageEntry => entry.kind === 'package' && entry.name === unit.id,
      );
      const kit = pkgEntry?.kits.find((item) => item.id === memberId);
      if (kit !== undefined) return kit.version;
    }
    const locked = lock.packages.find((pkg) => pkg.id === memberId);
    if (locked !== undefined) return locked.version;
  }
  return unit.version;
}

function sourceDetailForUnit(unit: InstalledUnit): string {
  switch (unit.source.kind) {
    case 'package':
      return `npm package ${unit.source.name}@${unit.source.version} (${unit.members.length} ${unit.members.length === 1 ? 'kit' : 'kits'})`;
    case 'collection':
      return `collection from ${unit.source.registry} (${unit.members.length} ${unit.members.length === 1 ? 'member' : 'members'})`;
    case 'hosted':
      return `hosted pin (archive ${unit.source.archive.slice(0, 12)}, managed remotely)`;
    case 'release':
      return 'direct release lock pin';
  }
}

function unitSummaryText(
  unit: InstalledUnit,
  members: readonly KitMemberSummary[],
  updateAvailable: string | null,
): string {
  const parts: string[] = [];
  if (unit.source.kind === 'hosted') {
    parts.push('hosted, managed remotely');
  } else if (unit.source.kind === 'package') {
    parts.push(`${members.length} ${members.length === 1 ? 'kit' : 'kits'}`);
  } else if (unit.source.kind === 'collection') {
    parts.push(`${members.length} ${members.length === 1 ? 'member' : 'members'}`);
  } else {
    parts.push('direct release');
  }

  const boundCount = new Set(members.flatMap((m) => m.boundKeys)).size;
  const conflictCount = new Set(members.flatMap((m) => m.conflictKeys)).size;
  if (boundCount > 0) parts.push(`${boundCount} bound`);
  if (conflictCount > 0) parts.push(`${conflictCount} ${conflictCount === 1 ? 'conflict' : 'conflicts'}`);
  if (updateAvailable !== null) parts.push(`update ${updateAvailable}`);
  return parts.join(', ');
}

/** Counts kit units, binding issues, unknown collections, and problems requiring attention. */
export function kitsAttentionCount(view: KitsView | null): number {
  if (view === null) return 0;
  const unitIssues = view.units.filter((unit) => unit.status === 'warn' || unit.status === 'fail').length;
  const bindingIssues = view.bindings.error !== null ? 1 : view.bindings.conflictCount;
  return unitIssues + bindingIssues + view.unknownCollections.length + view.problems.length;
}

/**
 * Collects the strictly read-only, offline `KitsView` for a workspace (or catalog-only when `root` is `null`).
 * Never invokes npm, git, subprocesses, or network requests.
 */
export function collectKitsView(input: {
  readonly root: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string | undefined;
  readonly home?: string | undefined;
  readonly updateHints?: Readonly<Record<string, string>> | undefined;
}): KitsView {
  const problems: string[] = [];

  let home: string;
  let homeValid = true;
  if (input.home !== undefined) {
    home = resolve(input.home);
  } else {
    try {
      home = resolveIaHome(input.env, homedir()).home;
    } catch (error) {
      homeValid = false;
      home = join(homedir(), '.ia');
      problems.push(`IA home: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const effectiveEnv: Readonly<Record<string, string | undefined>> =
    input.home !== undefined ? { ...input.env, IA_HOME: home } : input.env;

  const realRoot = resolveRealDirectory(input.root);
  const units: KitUnitRow[] = [];
  let unknownCollections: readonly UnknownCollection[] = [];
  let lock: DistributionLock | null = null;
  const installedKitIds = new Set<string>();
  const installedCollections = new Set<string>();
  const installedPackages = new Map<string, string>();

  let bindingsExists = false;
  let bindingsFilePath: string | null = null;
  let bindingsDoc: BindingsDocument | null = null;
  let bindingsError: string | null = null;
  let bindingsRows: KitBindingSummaryRow[] = [];
  let conflictCount = 0;

  if (realRoot !== null) {
    const installed = installedUnits(realRoot);
    unknownCollections = installed.unknownCollections;
    problems.push(...installed.problems);

    if (existsSync(join(realRoot, INSTALL_PATHS.lock))) {
      try {
        lock = readWorkspaceLock({ root: realRoot });
      } catch (error) {
        // installedUnits already records lock decode failures; avoid duplicating identical messages.
        const msg = `${INSTALL_PATHS.lock}: ${error instanceof Error ? error.message : String(error)}`;
        if (!problems.some((existing) => existing.includes(INSTALL_PATHS.lock))) {
          problems.push(msg);
        }
      }
    }

    if (lock !== null) {
      for (const pkg of lockedReleases(lock)) installedKitIds.add(pkg.id);
      for (const hosted of lockedHostedKits(lock)) installedKitIds.add(hosted.id);
    }
    for (const unit of installed.units) {
      for (const member of unit.members) installedKitIds.add(member);
      if (unit.source.kind === 'collection') installedCollections.add(unit.id);
      if (unit.source.kind === 'package') installedPackages.set(unit.id, unit.version);
    }

    // Read .ia/bindings.json safely via captureBindingsSnapshot.
    const candidateBindingsPath = join(realRoot, '.ia', 'bindings.json');
    try {
      const snapshot = captureBindingsSnapshot(realRoot);
      bindingsExists = snapshot.exists;
      bindingsFilePath = snapshot.path;
      bindingsDoc = snapshot.doc;
    } catch (error) {
      bindingsExists = lstatSync(candidateBindingsPath, { throwIfNoEntry: false }) !== undefined;
      bindingsFilePath = candidateBindingsPath;
      bindingsDoc = null;
      bindingsError = error instanceof Error ? error.message : String(error);
    }

    if (bindingsDoc !== null) {
      bindingsRows = Object.keys(bindingsDoc.bindings)
        .sort()
        .map((key): KitBindingSummaryRow => {
          const entries = bindingsDoc!.bindings[key]!;
          const uninstalledKits = [
            ...new Set(entries.map((entry) => entry.kit).filter((kit) => !installedKitIds.has(kit))),
          ].sort();
          const conflict = isUnorderedByPrecedence(entries, bindingsDoc!.precedence) || uninstalledKits.length > 0;
          return { key, entries, conflict, uninstalledKits };
        });
      conflictCount = bindingsRows.filter((row) => row.conflict).length;

      for (const entryName of Object.keys(bindingsDoc.defaults).sort()) {
        const defaultEntry = bindingsDoc.defaults[entryName];
        if (defaultEntry !== undefined && !installedKitIds.has(defaultEntry.kit)) {
          problems.push(`defaults.${entryName} references uninstalled kit ${defaultEntry.kit}`);
        }
      }
    }

    // Enrich each installed unit and its members.
    const bindingRowByKey = new Map(bindingsRows.map((row) => [row.key, row]));
    for (const unit of installed.units) {
      const memberMeta = new Map<string, KitBindingMetadata>();
      const memberSummaries: KitMemberSummary[] = unit.members.map((memberId) => {
        const hosted = unit.source.kind === 'hosted';
        const memberVersion = memberVersionInLock(lock, unit, memberId);

        let meta: KitBindingMetadata;
        if (hosted) {
          // Never fabricate recommendations for hosted units without local archives.
          meta = {
            kitId: memberId,
            hosted: true,
            source: 'hosted',
            recommendations: [],
            capabilities: [],
            profiles: [],
            warning: HOSTED_NO_ARCHIVE_WARNING,
          };
        } else if (lock !== null) {
          try {
            meta = extractKitBindingMetadata(realRoot, memberId, lock, effectiveEnv);
          } catch (error) {
            meta = {
              kitId: memberId,
              hosted: false,
              source: 'unavailable',
              recommendations: [],
              capabilities: [],
              profiles: [],
              warning: error instanceof Error ? error.message : String(error),
            };
          }
        } else {
          meta = {
            kitId: memberId,
            hosted: false,
            source: 'unavailable',
            recommendations: [],
            capabilities: [],
            profiles: [],
            warning: null,
          };
        }
        memberMeta.set(memberId, meta);

        const boundKeys =
          bindingsDoc === null
            ? []
            : Object.keys(bindingsDoc.bindings)
                .filter((key) => bindingsDoc!.bindings[key]!.some((entry) => entry.kit === memberId))
                .sort();

        const recommendedKeys = hosted ? [] : [...new Set(meta.recommendations.map((rec) => rec.key))].sort();

        const conflicts = new Set<string>();
        if (bindingsDoc !== null) {
          if (!hosted) {
            for (const rec of meta.recommendations) {
              if (recommendationConflictsExisting(bindingsDoc.bindings[rec.key], rec)) {
                conflicts.add(rec.key);
              }
            }
          }
          for (const key of boundKeys) {
            const row = bindingRowByKey.get(key);
            if (row !== undefined && isUnorderedByPrecedence(row.entries, bindingsDoc.precedence)) {
              conflicts.add(key);
            }
          }
        }

        const conflictKeys = [...conflicts].sort();
        return {
          id: memberId,
          version: memberVersion,
          hosted,
          boundKeys,
          recommendedKeys,
          conflictKeys,
          warning: hosted ? (meta.warning ?? HOSTED_NO_ARCHIVE_WARNING) : meta.warning,
        };
      });

      const updateAvailable = homeValid ? cachedUpdateForUnit(unit, home, input.updateHints) : null;
      const hasConflict = memberSummaries.some((member) => member.conflictKeys.length > 0);
      const status: KitRowStatus =
        hasConflict || updateAvailable !== null ? 'warn' : unit.source.kind === 'hosted' ? 'info' : 'ok';

      const actions = buildMemberActions(
        unit.id,
        unit.source.kind,
        memberSummaries,
        memberMeta,
        bindingsDoc,
        updateAvailable,
        unit.version,
      );

      units.push({
        id: unit.id,
        version: unit.version,
        kind: unit.source.kind,
        status,
        summary: unitSummaryText(unit, memberSummaries, updateAvailable),
        members: memberSummaries,
        sourceDetail: sourceDetailForUnit(unit),
        updateAvailable,
        actions,
      });
    }
  }

  // Build offline catalog: (a) @inventarch/public-kits, (b) <IA home>/kits, (c) local registries, (d) workspace cache.
  const catalogByKey = new Map<string, KitCatalogRow>();
  const addCatalogDraft = (draft: CatalogDraft): void => {
    const key = `${draft.kind}:${draft.id}`;
    if (catalogByKey.has(key)) return;
    const actions = buildCatalogActions(draft, {
      hasWorkspace: realRoot !== null,
      folderPath: draft.folderPath,
    });
    catalogByKey.set(key, {
      id: draft.id,
      title: draft.title,
      version: draft.version,
      origin: draft.origin,
      installed: draft.installed,
      installSpec: draft.installSpec,
      kind: draft.kind,
      summary: draft.summary,
      recommendedKeys: draft.recommendedKeys,
      actions,
    });
  };

  // (a) Well-known @inventarch/public-kits offer
  const publicInstalledVersion = installedPackages.get(PUBLIC_KITS_PACKAGE) ?? null;
  const cachedPublicLatest =
    publicInstalledVersion ??
    input.updateHints?.[PUBLIC_KITS_PACKAGE] ??
    (homeValid
      ? (readUpdateCheck(home)?.packages.entries?.find(
          (entry) => entry.registry === 'npm' && entry.kind === 'package' && entry.id === PUBLIC_KITS_PACKAGE,
        )?.latest ?? null)
      : null);

  addCatalogDraft({
    id: PUBLIC_KITS_PACKAGE,
    title: 'InventArch Public Kits',
    version: cachedPublicLatest,
    origin: 'public-kits',
    installed: publicInstalledVersion !== null,
    installSpec: `--package ${PUBLIC_KITS_PACKAGE}`,
    kind: 'package',
    summary: 'Official InventArch public kits npm package (method, kb, authoring, repo, approval, dispatch)',
    recommendedKeys: [],
  });

  // (b) Local kits in <IA home>/kits/<folder>/<version>
  if (homeValid) {
    for (const draft of discoverHomeKits(home, installedKitIds)) addCatalogDraft(draft);
  }

  // (d) Local directory registries configured in .ia/registries.json or user registries.json (never HTTPS)
  for (const draft of discoverLocalRegistryKits(
    realRoot,
    effectiveEnv,
    input.cwd,
    installedKitIds,
    installedCollections,
  )) {
    addCatalogDraft(draft);
  }

  // (c) Workspace archive cache .ia/distributions/cache/*.ia.tgz (excluding inventarch/language)
  if (realRoot !== null) {
    for (const draft of discoverCachedKits(realRoot, installedKitIds)) addCatalogDraft(draft);
  }

  const catalog = [...catalogByKey.values()];

  const viewWithoutCount: Omit<KitsView, 'attentionCount'> = {
    root: realRoot,
    home,
    units,
    catalog,
    unknownCollections,
    bindings: {
      exists: bindingsExists,
      path: bindingsFilePath,
      rows: bindingsRows,
      conflictCount,
      error: bindingsError,
    },
    problems,
  };

  return {
    ...viewWithoutCount,
    attentionCount: kitsAttentionCount({ ...viewWithoutCount, attentionCount: 0 }),
  };
}

function readRawCollectionsFile(root: string): string | null {
  const raw = safeReadBytes(join(root, KIT_COLLECTIONS), DISTRIBUTION_LIMITS.metadata, true);
  return raw === null ? null : raw.toString('utf8');
}

function computeNextCollections(
  root: string,
  beforeLockSha: string,
  intact: ReturnType<typeof intactCollections>,
  nextLock: DistributionLock,
  droppedCollectionId: string | null,
): { readonly writesCollections: boolean; readonly nextCollections: KitCollections | null } {
  const beforeBytes = readRawCollectionsFile(root);
  const nextLockBytes = canonicalDistributionJson(nextLock);
  const hasCurrentRecord = intact.collections.length > 0 || intact.unknown.length > 0;
  const currentRecord: KitCollections | null = hasCurrentRecord
    ? {
        format: KIT_COLLECTIONS_FORMAT,
        lock: beforeLockSha,
        collections:
          droppedCollectionId === null
            ? intact.collections
            : intact.collections.filter((row) => row.id !== droppedCollectionId),
        unknown: intact.unknown,
        ...(intact.named.length > 0 ? { named: intact.named } : {}),
      }
    : null;
  const merged = mergeKitCollections(currentRecord, [], nextLock, nextLockBytes, intact.named);
  const nextCollections = emptyRecord(merged) ? null : merged;
  const afterBytes = nextCollections === null ? null : serializeKitCollections(nextCollections);
  return { writesCollections: afterBytes !== beforeBytes, nextCollections };
}

function reachablePackages(
  lock: DistributionLock,
  requests: DistributionLock['requests'],
  entries: readonly LockEntry[],
): Set<string> {
  const byId = new Map(lock.packages.map((pkg) => [pkg.id, pkg]));
  const keep = new Set<string>();
  const visit = (id: string): void => {
    if (keep.has(id) || !byId.has(id)) return;
    keep.add(id);
    byId.get(id)!.dependencies.forEach(visit);
  };
  for (const req of requests) visit(req.id);
  for (const entry of entries) {
    if (entry.kind === 'package') {
      for (const kit of entry.kits) {
        for (const dep of kit.dependencies) visit(dep);
      }
    }
  }
  return keep;
}

function dependencyClosure(lock: DistributionLock, seedIds: readonly string[]): Set<string> {
  const byId = new Map(lock.packages.map((pkg) => [pkg.id, pkg]));
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id) || !byId.has(id)) return;
    visited.add(id);
    byId.get(id)!.dependencies.forEach(visit);
  };
  for (const id of seedIds) visit(id);
  return visited;
}

/**
 * Plans the removal of one installed kit unit (`hosted`, `release`, `package`, or `collection`) without writing files.
 *
 * - `hosted`: delegates to `pruneLockRequest`.
 * - `release`: delegates to `pruneLockRequest` (refusing if still required), updates collection record if needed.
 * - `package`: removes the `package` entry, updates `engine` via `lockEngineMarker`, prunes orphaned dependencies,
 *   and records shared dependencies in `preservedShared`.
 * - `collection`: fails closed (`IA-DIST-COLLECTION-UNKNOWN`) for unknown collections; otherwise preserves direct
 *   requests (`intact.named` -> `preservedDirect`), members shared with other intact collections or packages
 *   (`preservedShared`), and dependencies still required by remaining installs (`preservedShared`), and drops the
 *   removed collection from `.ia/kit-collections.json`.
 */
export function planUnitRemoval(
  root: string,
  unitId: string,
  options?: { readonly kind?: KitUnitKind | undefined; readonly rooted?: boolean | undefined },
): UnitRemovalPlan {
  const rootedFlag = options?.rooted === true ? ` --root ${quote(root)}` : '';

  let lock: DistributionLock;
  let beforeLockSha: string;
  try {
    lock = readWorkspaceLock({ root });
    const rawLock = safeReadBytes(join(root, INSTALL_PATHS.lock), DISTRIBUTION_LIMITS.metadata, false);
    beforeLockSha = sha256(rawLock ?? canonicalDistributionJson(lock));
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'IA-DIST-INPUT-INVALID';
    const message = error instanceof Error ? error.message : String(error);
    throw new Refusal(
      code,
      `Cannot plan removal of ${unitId}: ${message}`,
      3,
      { path: INSTALL_PATHS.lock },
      `Run "ia doctor${rootedFlag}" to inspect the workspace lock state.`,
    );
  }

  const intact = intactCollections(root);
  const isUnknownCollection = intact.unknown.some((row) => row.id === unitId);

  // Fail closed for any collection whose identity is unknown.
  if (isUnknownCollection && (options?.kind === undefined || options.kind === 'collection')) {
    throw new Refusal(
      'IA-DIST-COLLECTION-UNKNOWN',
      `Collection ${unitId} has an unknown identity; refusing to guess which members to remove`,
      3,
      { path: KIT_COLLECTIONS },
      `Run "ia install ${quote(unitId)}${rootedFlag}" to restore collection identity before removing it.`,
    );
  }

  // Determine the unit kind when not explicitly specified.
  let kind: KitUnitKind;
  if (options?.kind !== undefined) {
    kind = options.kind;
  } else if ((lock.entries ?? []).some((entry) => entry.kind === 'package' && entry.name === unitId)) {
    kind = 'package';
  } else if ((lock.entries ?? []).some((entry) => entry.kind === 'hosted' && entry.id === unitId)) {
    kind = 'hosted';
  } else if (intact.collections.some((row) => row.id === unitId)) {
    kind = 'collection';
  } else if (lock.requests.some((req) => req.id === unitId)) {
    kind = 'release';
  } else {
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `${unitId} is not an installed kit unit in this workspace`,
      3,
      { path: INSTALL_PATHS.lock },
      `Run "ia inspect${rootedFlag}" to inspect the workspace's installed distributions.`,
    );
  }

  if (kind === 'hosted') {
    const exists = (lock.entries ?? []).some((entry) => entry.kind === 'hosted' && entry.id === unitId);
    if (!exists) {
      throw new Refusal(
        'IA-DIST-INPUT-INVALID',
        `Hosted kit ${unitId} is not installed in this workspace`,
        3,
        { path: INSTALL_PATHS.lock },
        `Run "ia inspect${rootedFlag}" to inspect the workspace's installed distributions.`,
      );
    }
    const nextLock = pruneLockRequest({ lock, id: unitId });
    const { writesCollections, nextCollections } = computeNextCollections(root, beforeLockSha, intact, nextLock, null);
    return {
      kind: 'hosted',
      id: unitId,
      lock: nextLock,
      removedMembers: [unitId],
      preservedDirect: [],
      preservedShared: [],
      writesCollections,
      nextCollections,
    };
  }

  if (kind === 'release') {
    if (!lock.requests.some((req) => req.id === unitId)) {
      throw new Refusal(
        'IA-DIST-INPUT-INVALID',
        `Release ${unitId} is not a direct request of this workspace`,
        3,
        { path: INSTALL_PATHS.lock },
        `Run "ia inspect${rootedFlag}" to inspect the workspace's installed distributions.`,
      );
    }
    let nextLock: DistributionLock;
    try {
      nextLock = pruneLockRequest({ lock, id: unitId });
    } catch (error) {
      const code =
        error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'IA-DIST-CONFLICT';
      const message = error instanceof Error ? error.message : String(error);
      throw new Refusal(
        code,
        message,
        3,
        { path: INSTALL_PATHS.lock },
        `Run "ia inspect${rootedFlag}" to inspect which installed distributions require ${unitId}.`,
      );
    }
    const afterIds = new Set(nextLock.packages.map((pkg) => pkg.id));
    const removedMembers = lock.packages
      .map((pkg) => pkg.id)
      .filter((id) => !afterIds.has(id))
      .sort();
    const removedPkg = lock.packages.find((pkg) => pkg.id === unitId);
    const deps = dependencyClosure(lock, removedPkg?.dependencies ?? []);
    const preservedShared = [...deps].filter((id) => afterIds.has(id)).sort();
    const { writesCollections, nextCollections } = computeNextCollections(root, beforeLockSha, intact, nextLock, null);
    return {
      kind: 'release',
      id: unitId,
      lock: nextLock,
      removedMembers,
      preservedDirect: [],
      preservedShared,
      writesCollections,
      nextCollections,
    };
  }

  if (kind === 'package') {
    const targetEntry = (lock.entries ?? []).find(
      (entry): entry is PackageEntry => entry.kind === 'package' && entry.name === unitId,
    );
    if (targetEntry === undefined) {
      throw new Refusal(
        'IA-DIST-INPUT-INVALID',
        `Package ${unitId} is not installed in this workspace`,
        3,
        { path: INSTALL_PATHS.lock },
        `Run "ia inspect${rootedFlag}" to inspect the workspace's installed packages.`,
      );
    }

    const remainingEntries = (lock.entries ?? []).filter(
      (entry) => !(entry.kind === 'package' && entry.name === unitId),
    );
    const removedKitIds = new Set(targetEntry.kits.map((kit) => kit.id));

    // Refuse if another remaining package entry directly depends on a kit provided by this package.
    for (const entry of remainingEntries) {
      if (entry.kind !== 'package') continue;
      for (const kit of entry.kits) {
        const needed = kit.dependencies.find((dep) => removedKitIds.has(dep));
        if (needed !== undefined) {
          throw new Refusal(
            'IA-DIST-CONFLICT',
            `Package ${unitId} provides ${needed}, which is still required by ${entry.name}`,
            3,
            { path: INSTALL_PATHS.lock },
            `Run "ia inspect${rootedFlag}" to inspect installed package dependencies.`,
          );
        }
      }
    }

    const keep = reachablePackages(lock, lock.requests, remainingEntries);
    const targetDeps = dependencyClosure(
      lock,
      targetEntry.kits.flatMap((kit) => kit.dependencies),
    );
    const preservedShared = [...targetDeps].filter((id) => keep.has(id)).sort();
    const prunedDeps = [...targetDeps].filter((id) => !keep.has(id));
    const removedMembers = [...new Set([...removedKitIds, ...prunedDeps])].sort();

    const { entries: _prior, ...lockRest } = lock;
    const nextPackages = lock.packages.filter((pkg) => keep.has(pkg.id));
    const nextEngine = lockEngineMarker(
      DISTRIBUTION_ENGINE_VERSION,
      remainingEntries.length === 0 ? false : remainingEntries,
    );
    const nextLock = decodeDistributionLock(
      remainingEntries.length === 0
        ? { ...lockRest, engine: nextEngine, packages: nextPackages }
        : { ...lockRest, engine: nextEngine, packages: nextPackages, entries: remainingEntries },
    );

    const { writesCollections, nextCollections } = computeNextCollections(root, beforeLockSha, intact, nextLock, null);
    return {
      kind: 'package',
      id: unitId,
      lock: nextLock,
      removedMembers,
      preservedDirect: [],
      preservedShared,
      writesCollections,
      nextCollections,
    };
  }

  // kind === 'collection'
  const targetCollection = intact.collections.find((row) => row.id === unitId);
  if (targetCollection === undefined) {
    throw new Refusal(
      'IA-DIST-INPUT-INVALID',
      `Collection ${unitId} is not an intact installed collection in this workspace`,
      3,
      { path: KIT_COLLECTIONS },
      `Run "ia inspect${rootedFlag}" to inspect the workspace's installed distributions.`,
    );
  }

  const namedSet = new Set(intact.named);
  const otherCollectionMembers = new Set<string>([
    ...intact.collections.filter((row) => row.id !== unitId).flatMap((row) => row.members.map((m) => m.id)),
    ...intact.unknown.flatMap((row) => row.members),
  ]);
  const packageMembers = new Set<string>(
    (lock.entries ?? []).flatMap((entry) => (entry.kind === 'package' ? entry.kits.map((kit) => kit.id) : [])),
  );

  const preservedDirectSet = new Set<string>();
  const preservedSharedSet = new Set<string>();
  const removableRequests = new Set<string>();

  for (const member of targetCollection.members) {
    if (namedSet.has(member.id)) {
      preservedDirectSet.add(member.id);
    } else if (otherCollectionMembers.has(member.id) || packageMembers.has(member.id)) {
      preservedSharedSet.add(member.id);
    } else {
      removableRequests.add(member.id);
    }
  }

  const nextRequests = lock.requests.filter((req) => !removableRequests.has(req.id));
  const keep = reachablePackages(lock, nextRequests, lock.entries ?? []);

  // Any collection-exclusive member (or its dependency) still required by another remaining request or package stays in `preservedShared`.
  const removableClosure = dependencyClosure(lock, [...removableRequests]);
  for (const id of removableClosure) {
    if (keep.has(id) && !preservedDirectSet.has(id)) {
      preservedSharedSet.add(id);
    }
  }

  const removedMembers = lock.packages
    .map((pkg) => pkg.id)
    .filter((id) => !keep.has(id))
    .sort();

  const nextLock = decodeDistributionLock({
    ...lock,
    requests: nextRequests,
    packages: lock.packages.filter((pkg) => keep.has(pkg.id)),
  });

  const { writesCollections, nextCollections } = computeNextCollections(root, beforeLockSha, intact, nextLock, unitId);
  return {
    kind: 'collection',
    id: unitId,
    lock: nextLock,
    removedMembers,
    preservedDirect: [...preservedDirectSet].sort(),
    preservedShared: [...preservedSharedSet].sort(),
    writesCollections,
    nextCollections,
  };
}
