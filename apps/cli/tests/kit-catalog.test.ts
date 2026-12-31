/**
 * Decision 4 tests for `apps/cli/src/kit-catalog.ts`:
 * - Strictly read-only, offline `collectKitsView` across all 4 installed unit kinds (`package`, `collection`,
 *   `release`, `hosted`), archive-backed binding metadata enrichment, hosted no-archive warning (zero fabricated
 *   recommendations), binding conflict & uninstalled-kit detection, and offline catalog discovery (`@inventarch/public-kits`,
 *   `<IA home>/kits`, `.ia/distributions/cache` excluding `inventarch/language`, and local directory registries while
 *   skipping `https://` URLs).
 * - Explicit `planUnitRemoval` rules for `hosted`, `release`, `package` (pruning orphans while preserving shared deps),
 *   `collection` (preserving `named` direct requests, preserving members shared with another collection or package,
 *   preserving dependency-retained members), and fail-closed `IA-DIST-COLLECTION-UNKNOWN` on `unknownCollections`.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { BundleManifest, DistributionLock, LockedPackage, PackageEntry } from '@inventarch/db/distribution';
import {
  canonicalDistributionJson,
  decodeDistributionLock,
  INSTALL_PATHS,
  lockEntryKey,
  sha256,
} from '@inventarch/db/distribution';
import { buildArchive } from '@inventarch/distribution/archive';
import { ARCHIVE_CACHE } from '@inventarch/distribution/install';
import { KIT_COLLECTIONS, serializeKitCollections } from '@inventarch/distribution/kit-collections';
import { registryAddCollection } from '@inventarch/distribution/registry-build';
import { Refusal } from '../src/consumer.js';
import {
  actionsForCatalogItem,
  actionsForKitUnit,
  collectKitsView,
  kitsAttentionCount,
  planUnitRemoval,
} from '../src/kit-catalog.js';
import { buildFixtureRegistry } from './registry-fixture.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

const HEX = (char: string): string => char.repeat(64);
const INTEGRITY = (char: string): string => `sha512-${char.repeat(86)}==`;

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeWorkspace(tag: string): string {
  const root = realpathSync(scratch(tag));
  mkdirSync(join(root, '.ia', 'src'), { recursive: true });
  return root;
}

function makeIaHome(tag: string): string {
  const home = resolve(scratch(tag), '.ia-home');
  mkdirSync(home, { recursive: true });
  return home;
}

function writeLock(root: string, lock: DistributionLock): string {
  const normalized: DistributionLock =
    lock.entries === undefined
      ? lock
      : {
          ...lock,
          entries: [...lock.entries].sort((a, b) =>
            lockEntryKey(a) < lockEntryKey(b) ? -1 : lockEntryKey(a) > lockEntryKey(b) ? 1 : 0,
          ),
        };
  const text = canonicalDistributionJson(decodeDistributionLock(normalized));
  put(join(root, INSTALL_PATHS.lock), text);
  return text;
}

function lockedRow(
  id: string,
  version: string,
  archive: string,
  manifest: string,
  dependencies: readonly string[] = [],
): LockedPackage {
  return {
    id,
    version,
    archive,
    manifest,
    location: `sha256:${archive}`,
    dependencies,
  };
}

/** Builds a real verified `.ia.tgz` archive with declared capabilities, agent-profiles, and recommended bindings. */
function buildKitArchive(spec: {
  readonly id: string;
  readonly version: string;
  readonly systemName: string;
  readonly description?: string;
  readonly capabilities?: readonly string[];
  readonly profiles?: readonly string[];
  readonly recommend?: Readonly<Record<string, { readonly capability: string; readonly profile?: string }>>;
}): { readonly archive: string; readonly manifest: string; readonly bytes: Buffer } {
  const systemPath = `.ia/src/systems/${spec.systemName}`;
  const systemIa = `#! ia 1.0\n\n@system ${spec.systemName}\n  meaning\n    says "Fixture system for ${spec.id}."\n`;
  const recordsLines = ['#! ia 1.0', ''];
  for (const cap of spec.capabilities ?? []) {
    recordsLines.push(`@capability ${cap}`);
    recordsLines.push('  meaning');
    recordsLines.push(`    says "Capability ${cap}."`);
    recordsLines.push('');
  }
  for (const profile of spec.profiles ?? []) {
    recordsLines.push(`@agent-profile ${profile}`);
    recordsLines.push('  meaning');
    recordsLines.push(`    says "Profile ${profile}."`);
    recordsLines.push('');
  }

  const files = new Map<string, Buffer>([
    [`${systemPath}/system.ia`, Buffer.from(systemIa, 'utf8')],
    [`${systemPath}/records/kit.ia`, Buffer.from(recordsLines.join('\n'), 'utf8')],
  ]);

  if (spec.recommend !== undefined) {
    files.set(
      'bindings.json',
      Buffer.from(`${JSON.stringify({ format: 1, recommend: spec.recommend }, null, 2)}\n`, 'utf8'),
    );
  }

  const filePins = [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, content]) => ({
      path,
      bytes: content.byteLength,
      sha256: sha256(content),
      role: (path.endsWith('.ia') ? 'source' : 'asset') as 'source' | 'asset',
    }));

  const manifest: BundleManifest = {
    formatVersion: 1,
    id: spec.id,
    version: spec.version,
    distribution: `workspace-system/definition/distribution/${spec.systemName}-dist`,
    engine: '^0.1.0',
    language: ['1.0'],
    source: {
      repository: `https://fixture.example/${spec.id}`,
      commit: HEX('a'),
      recipe: 'ustar-v1',
      epoch: 1_700_000_000,
    },
    license: 'Apache-2.0',
    description: spec.description ?? `Fixture archive for ${spec.id}`,
    roots: [`floor/definition/system/${spec.systemName}`],
    systems: [
      {
        name: spec.systemName,
        provider: spec.id.split('/')[0]!,
        version: spec.version,
        path: systemPath,
      },
    ],
    dependencies: [],
    files: filePins,
  };

  const bytes = buildArchive(manifest, files);
  return {
    archive: sha256(bytes),
    manifest: sha256(canonicalDistributionJson(manifest)),
    bytes,
  };
}

describe('collectKitsView', () => {
  it('inventories all 4 installed unit types, enriches archive-backed members, and never fabricates hosted recommendations', () => {
    const root = makeWorkspace('kits-all-four');
    const home = makeIaHome('kits-all-four-home');
    const configHome = scratch('kits-all-four-cfg');

    const pkgKit = buildKitArchive({
      id: 'acme/pkg-kit',
      version: '1.0.0',
      systemName: 'pkg-sys',
      capabilities: ['task-run', 'review-run'],
      profiles: ['default-worker'],
      recommend: {
        'work.task': { capability: 'task-run', profile: 'default-worker' },
        'delivery.review': { capability: 'review-run' },
      },
    });
    const collKit = buildKitArchive({
      id: 'acme/coll-member',
      version: '1.2.0',
      systemName: 'coll-sys',
      capabilities: ['coll-cap'],
      recommend: {
        'knowledge.find': { capability: 'coll-cap' },
      },
    });
    const relKit = buildKitArchive({
      id: 'acme/direct-kit',
      version: '2.0.0',
      systemName: 'rel-sys',
      capabilities: ['direct-cap'],
      recommend: {
        'work.plan': { capability: 'direct-cap' },
      },
    });

    for (const built of [pkgKit, collKit, relKit]) {
      put(join(root, ARCHIVE_CACHE, `${built.archive}.ia.tgz`), built.bytes);
    }

    const pkgEntry: PackageEntry = {
      kind: 'package',
      name: '@inventarch/public-kits',
      version: '1.0.0',
      integrity: INTEGRITY('A'),
      kits: [
        {
          id: 'acme/pkg-kit',
          version: '1.0.0',
          archive: pkgKit.archive,
          manifest: pkgKit.manifest,
          dependencies: [],
        },
      ],
    };

    const lockText = writeLock(root, {
      formatVersion: 1,
      engine: '^0.1.3',
      requests: [
        { id: 'acme/coll-member', range: '^1.0.0' },
        { id: 'acme/direct-kit', range: '^2.0.0' },
      ],
      packages: [
        lockedRow('acme/coll-member', '1.2.0', collKit.archive, collKit.manifest),
        lockedRow('acme/direct-kit', '2.0.0', relKit.archive, relKit.manifest),
      ],
      entries: [
        pkgEntry,
        {
          kind: 'hosted',
          id: 'inventarch/hosted-studio',
          version: '0.5.0',
          hosted: true,
          archive: HEX('9'),
          manifest: HEX('8'),
        },
      ],
    });

    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: createHash('sha256').update(lockText).digest('hex'),
        collections: [
          {
            id: 'acme/suite',
            version: '1.0.0',
            registry: join(root, 'vendor/reg'),
            members: [{ id: 'acme/coll-member', version: '1.2.0', archive: collKit.archive }],
          },
        ],
        unknown: [],
      }),
    );

    // Bind one key from acme/pkg-kit already; leave delivery.review unbound.
    put(
      join(root, '.ia', 'bindings.json'),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'work.task': { kit: 'acme/pkg-kit', capability: 'task-run', profile: 'default-worker' },
          },
        },
        null,
        2,
      ),
    );

    const view = collectKitsView({
      root,
      env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
      updateHints: { 'acme/direct-kit': '2.1.0' },
    });

    expect(view.root).toBe(root);
    expect(view.home).toBe(home);
    expect(view.problems).toEqual([]);
    expect(view.unknownCollections).toEqual([]);

    const byId = new Map(view.units.map((u) => [u.id, u]));
    expect([...byId.keys()].sort()).toEqual([
      '@inventarch/public-kits',
      'acme/direct-kit',
      'acme/suite',
      'inventarch/hosted-studio',
    ]);

    // 1. Package unit
    const pkgUnit = byId.get('@inventarch/public-kits')!;
    expect(pkgUnit.kind).toBe('package');
    expect(pkgUnit.status).toBe('ok');
    expect(pkgUnit.members).toHaveLength(1);
    expect(pkgUnit.members[0]).toMatchObject({
      id: 'acme/pkg-kit',
      version: '1.0.0',
      hosted: false,
      boundKeys: ['work.task'],
      recommendedKeys: ['delivery.review', 'work.task'],
      conflictKeys: [],
      warning: null,
    });
    expect(pkgUnit.actions.map((a) => a.kind)).toEqual(['bind', 'update', 'remove']);
    expect(pkgUnit.actions[0]!.steps[0]).toMatchObject({
      program: 'ia',
      argv: ['kit', 'bind', 'acme/pkg-kit'],
      flow: 'preview-apply',
      writesTo: 'repo',
    });

    // 2. Collection unit
    const collUnit = byId.get('acme/suite')!;
    expect(collUnit.kind).toBe('collection');
    expect(collUnit.status).toBe('ok');
    expect(collUnit.members[0]).toMatchObject({
      id: 'acme/coll-member',
      version: '1.2.0',
      hosted: false,
      boundKeys: [],
      recommendedKeys: ['knowledge.find'],
      conflictKeys: [],
    });
    expect(collUnit.actions.map((a) => a.kind)).toEqual(['bind', 'update', 'remove']);

    // 3. Direct release unit with updateHint
    const relUnit = byId.get('acme/direct-kit')!;
    expect(relUnit.kind).toBe('release');
    expect(relUnit.updateAvailable).toBe('2.1.0');
    expect(relUnit.status).toBe('warn');
    expect(relUnit.actions.find((a) => a.kind === 'update')).toMatchObject({
      recommended: true,
      writesTo: ['repo'],
    });

    // 4. Hosted unit: strictly no fabricated recommendations, explicit no-archive warning, no bind/update actions
    const hostedUnit = byId.get('inventarch/hosted-studio')!;
    expect(hostedUnit.kind).toBe('hosted');
    expect(hostedUnit.status).toBe('info');
    expect(hostedUnit.updateAvailable).toBeNull();
    expect(hostedUnit.members).toEqual([
      {
        id: 'inventarch/hosted-studio',
        version: '0.5.0',
        hosted: true,
        boundKeys: [],
        recommendedKeys: [],
        conflictKeys: [],
        warning: 'hosted kit has no local archive for recommendations',
      },
    ]);
    expect(hostedUnit.actions.map((a) => a.kind)).toEqual(['remove']);
    expect(hostedUnit.actions[0]!.steps[0]).toMatchObject({
      program: 'ia',
      argv: ['kit', 'remove', 'inventarch/hosted-studio'],
      flow: 'preview-apply',
      writesTo: 'repo',
    });

    // Well-known @inventarch/public-kits catalog item marked installed: true
    const publicCatalog = view.catalog.find((item) => item.id === '@inventarch/public-kits')!;
    expect(publicCatalog).toMatchObject({
      origin: 'public-kits',
      kind: 'package',
      installed: true,
      installSpec: '--package @inventarch/public-kits',
    });

    // Only the direct-kit update needs attention (hosted is info, no conflicts).
    expect(view.attentionCount).toBe(1);
    expect(kitsAttentionCount(view)).toBe(1);
    expect(kitsAttentionCount(null)).toBe(0);
  });

  it('discovers offline catalog from @inventarch/public-kits, IA home kits, workspace cache (excluding inventarch/language), and local registries (skipping https://)', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('collectKitsView must never call fetch');
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const root = makeWorkspace('kits-catalog-discovery');
      const home = makeIaHome('kits-catalog-home');
      const configHome = scratch('kits-catalog-config');

      // (b) Local kit in <IA home>/kits/<folder>/<version> + a corrupt sibling that must be skipped cleanly
      const homeKitDir = join(home, 'kits', 'local-alpha', '0.3.0');
      put(
        join(homeKitDir, '.ia', 'release.json'),
        JSON.stringify({
          id: 'acme/local-alpha-kit',
          version: '0.3.0',
          description: 'Local IA home alpha kit',
        }),
      );
      put(
        join(homeKitDir, 'bindings.json'),
        JSON.stringify({
          format: 1,
          recommend: {
            'work.task': { capability: 'alpha-task' },
            'development.legacy': { capability: 'ignored' },
          },
        }),
      );
      // Malformed folder in IA home: must be tolerated without throwing
      put(join(home, 'kits', 'broken-kit', '0.1.0', '.ia', 'release.json'), '{not-json');

      // (c) Workspace cache: one regular kit archive + inventarch/language (must be excluded) + corrupt .ia.tgz
      const cachedKit = buildKitArchive({
        id: 'acme/cached-kit',
        version: '0.4.0',
        systemName: 'cached-sys',
        description: 'Cached workspace kit',
      });
      const languageArchive = buildKitArchive({
        id: 'inventarch/language',
        version: '3.2.0',
        systemName: 'lang-sys',
        description: 'Language base',
      });
      put(join(root, ARCHIVE_CACHE, `${cachedKit.archive}.ia.tgz`), cachedKit.bytes);
      put(join(root, ARCHIVE_CACHE, `${languageArchive.archive}.ia.tgz`), languageArchive.bytes);
      put(join(root, ARCHIVE_CACHE, `${HEX('e')}.ia.tgz`), Buffer.from('corrupt-bytes'));

      // (d) Local directory registry inside workspace (.ia/registries.json) + https:// entry (must be skipped)
      const localReg = buildFixtureRegistry([{ id: 'acme/reg-release', version: '1.1.0' }]);
      registryAddCollection(localReg, 'kit', {
        format: 'ia.registry-kit.v1',
        id: 'acme/reg-collection',
        releases: [
          {
            version: '2.0.0',
            withdrawn: false,
            distributions: [{ id: 'acme/reg-release', range: '^1.0.0' }],
          },
        ],
      });
      // Workspace relative registry directory + remote HTTPS URL that must be skipped
      const wsRegRel = 'vendor/local-reg';
      put(
        join(root, wsRegRel, 'index.json'),
        JSON.stringify({
          kits: [{ id: 'acme/flat-index-kit', version: '0.2.0', summary: 'Flat index local kit' }],
        }),
      );
      put(
        join(root, '.ia', 'registries.json'),
        JSON.stringify({
          format: 'ia.registries.v1',
          registries: {
            acme: wsRegRel,
            remote: 'https://registry.example.invalid/ia',
          },
        }),
      );
      // User registries.json with absolute local registry directory + https:// URL
      put(
        join(configHome, 'registries.json'),
        JSON.stringify({
          format: 'ia.registries.v1',
          registries: {
            acme: localReg,
            cloud: 'https://cloud.example.invalid/registry',
          },
        }),
      );

      const view = collectKitsView({
        root,
        env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
      });

      expect(fetchSpy).not.toHaveBeenCalled();

      const byId = new Map(view.catalog.map((row) => [row.id, row]));
      // (a) public-kits present and not installed
      expect(byId.get('@inventarch/public-kits')).toMatchObject({
        origin: 'public-kits',
        kind: 'package',
        installed: false,
        installSpec: '--package @inventarch/public-kits',
      });
      expect(byId.get('@inventarch/public-kits')!.actions.map((a) => a.kind)).toEqual(['install-and-bind', 'install']);
      expect(byId.get('@inventarch/public-kits')!.actions[0]!.steps[0]).toMatchObject({
        program: 'ia',
        argv: ['kit', 'install', '--package', '@inventarch/public-kits', '--bind'],
        flow: 'preview-apply',
        writesTo: 'repo',
      });

      // (b) home kit discovered with recommendedKeys and check-folder action
      expect(byId.get('acme/local-alpha-kit')).toMatchObject({
        origin: 'home',
        version: '0.3.0',
        installed: false,
        recommendedKeys: ['work.task'],
      });
      const homeActions = byId.get('acme/local-alpha-kit')!.actions;
      expect(homeActions.map((a) => a.kind)).toEqual(['install-and-bind', 'install', 'check-folder']);
      expect(homeActions[2]!.writesTo).toEqual(['none']);
      expect(homeActions[2]!.steps[0]).toMatchObject({
        program: 'ia',
        argv: ['kit', 'check', homeKitDir],
        flow: 'immediate',
        writesTo: 'none',
      });

      // (c) cached kit discovered; inventarch/language excluded
      expect(byId.get('acme/cached-kit')).toMatchObject({
        origin: 'cache',
        version: '0.4.0',
        installed: false,
        installSpec: 'acme/cached-kit@0.4.0',
      });
      expect(byId.has('inventarch/language')).toBe(false);

      // (d) local registry entries discovered (standard + flat index.json)
      expect(byId.get('acme/reg-release')).toMatchObject({
        origin: 'registry',
        kind: 'release',
        version: '1.1.0',
      });
      expect(byId.get('acme/reg-collection')).toMatchObject({
        origin: 'registry',
        kind: 'collection',
        version: '2.0.0',
      });
      expect(byId.get('acme/flat-index-kit')).toMatchObject({
        origin: 'registry',
        kind: 'release',
        version: '0.2.0',
      });

      // Works outside a workspace (root: null): still discovers public-kits & IA home kits with no repo-write actions
      const noWorkspaceView = collectKitsView({
        root: null,
        env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
      });
      expect(noWorkspaceView.root).toBeNull();
      expect(noWorkspaceView.units).toEqual([]);
      expect(noWorkspaceView.bindings).toEqual({
        exists: false,
        path: null,
        rows: [],
        conflictCount: 0,
        error: null,
      });
      expect(noWorkspaceView.catalog.find((row) => row.id === '@inventarch/public-kits')?.actions).toEqual([]);
      expect(
        noWorkspaceView.catalog.find((row) => row.id === 'acme/local-alpha-kit')?.actions.map((a) => a.kind),
      ).toEqual(['check-folder']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('detects unordered multi-candidate conflicts, precedence-ordered multi-candidates, uninstalled kit references, recommendation collisions, and malformed bindings', () => {
    const root = makeWorkspace('kits-bindings-conflicts');
    const home = makeIaHome('kits-bindings-conflicts-home');
    const configHome = scratch('kits-bindings-conflicts-cfg');

    const kitA = buildKitArchive({
      id: 'acme/kit-a',
      version: '1.0.0',
      systemName: 'sys-a',
      capabilities: ['cap-a'],
      recommend: {
        'work.occupied': { capability: 'cap-a' },
      },
    });
    const kitB = buildKitArchive({
      id: 'acme/kit-b',
      version: '1.0.0',
      systemName: 'sys-b',
      capabilities: ['cap-b'],
    });
    put(join(root, ARCHIVE_CACHE, `${kitA.archive}.ia.tgz`), kitA.bytes);
    put(join(root, ARCHIVE_CACHE, `${kitB.archive}.ia.tgz`), kitB.bytes);

    writeLock(root, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [
        { id: 'acme/kit-a', range: '1.0.0' },
        { id: 'acme/kit-b', range: '1.0.0' },
      ],
      packages: [
        lockedRow('acme/kit-a', '1.0.0', kitA.archive, kitA.manifest),
        lockedRow('acme/kit-b', '1.0.0', kitB.archive, kitB.manifest),
      ],
    });

    put(
      join(root, '.ia', 'bindings.json'),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            // Unordered multi-candidate -> conflict: true
            'work.unordered': [
              { kit: 'acme/kit-a', capability: 'cap-a' },
              { kit: 'acme/kit-b', capability: 'cap-b' },
            ],
            // Ordered by precedence -> conflict: false
            'delivery.ordered': [
              { kit: 'acme/kit-b', capability: 'cap-b' },
              { kit: 'acme/kit-a', capability: 'cap-a' },
            ],
            // References an uninstalled kit -> conflict: true
            'knowledge.missing': { kit: 'acme/ghost-kit', capability: 'ghost-cap' },
            // Occupied by kit-b while kit-a recommends it -> member conflictKey on kit-a
            'work.occupied': { kit: 'acme/kit-b', capability: 'cap-b' },
          },
          precedence: ['acme/kit-b'],
        },
        null,
        2,
      ),
    );

    const view = collectKitsView({
      root,
      env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
    });

    expect(view.bindings.exists).toBe(true);
    expect(view.bindings.error).toBeNull();
    const rowMap = new Map(view.bindings.rows.map((r) => [r.key, r]));

    // Precedence names only acme/kit-b, so delivery.ordered resolves cleanly (1 ranked candidate),
    // wait: work.unordered ALSO has acme/kit-b in precedence! Let's verify using a key with NO kit in precedence.
    expect(rowMap.get('delivery.ordered')).toMatchObject({
      conflict: false,
      uninstalledKits: [],
    });
    expect(rowMap.get('knowledge.missing')).toMatchObject({
      conflict: true,
      uninstalledKits: ['acme/ghost-kit'],
    });

    // Now write an explicitly unordered key where neither candidate is in precedence (or tie):
    put(
      join(root, '.ia', 'bindings.json'),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'work.unordered': [
              { kit: 'acme/kit-a', capability: 'cap-a' },
              { kit: 'acme/kit-b', capability: 'cap-b' },
            ],
            'knowledge.missing': { kit: 'acme/ghost-kit', capability: 'ghost-cap' },
            'work.occupied': { kit: 'acme/kit-b', capability: 'cap-b' },
          },
        },
        null,
        2,
      ),
    );

    const conflictView = collectKitsView({
      root,
      env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
    });
    const conflictMap = new Map(conflictView.bindings.rows.map((r) => [r.key, r]));
    expect(conflictMap.get('work.unordered')).toMatchObject({ conflict: true, uninstalledKits: [] });
    expect(conflictMap.get('knowledge.missing')).toMatchObject({
      conflict: true,
      uninstalledKits: ['acme/ghost-kit'],
    });
    expect(conflictMap.get('work.occupied')).toMatchObject({ conflict: false, uninstalledKits: [] });
    expect(conflictView.bindings.conflictCount).toBe(2);

    const unitA = conflictView.units.find((u) => u.id === 'acme/kit-a')!;
    expect(unitA.status).toBe('warn');
    expect(unitA.members[0]!.conflictKeys).toEqual(['work.occupied', 'work.unordered']);
    expect(conflictView.attentionCount).toBeGreaterThanOrEqual(3);

    // Malformed .ia/bindings.json surfaces bindings.error without throwing
    put(
      join(root, '.ia', 'bindings.json'),
      JSON.stringify({ format: 1, bindings: { 'development.build': { kit: 'acme/kit-a', capability: 'cap-a' } } }),
    );
    const brokenView = collectKitsView({
      root,
      env: { IA_HOME: home, IA_CONFIG_HOME: configHome },
    });
    expect(brokenView.bindings.exists).toBe(true);
    expect(brokenView.bindings.error).toContain('delivery');
    expect(brokenView.attentionCount).toBeGreaterThanOrEqual(1);
  });

  it('derives actions cleanly via actionsForKitUnit and actionsForCatalogItem', () => {
    const unitActions = actionsForKitUnit({
      id: 'acme/my-kit',
      version: '1.0.0',
      kind: 'release',
      status: 'warn',
      summary: 'direct release',
      members: [
        {
          id: 'acme/my-kit',
          version: '1.0.0',
          hosted: false,
          boundKeys: [],
          recommendedKeys: ['work.task'],
          conflictKeys: [],
          warning: null,
        },
      ],
      sourceDetail: 'direct release lock pin',
      updateAvailable: '1.1.0',
      actions: [],
    });
    expect(unitActions.map((a) => a.kind)).toEqual(['bind', 'update', 'remove']);

    const catalogActions = actionsForCatalogItem({
      id: '@inventarch/public-kits',
      title: 'InventArch Public Kits',
      version: null,
      origin: 'public-kits',
      installed: false,
      installSpec: '--package @inventarch/public-kits',
      kind: 'package',
      summary: 'Official kits',
      recommendedKeys: [],
      actions: [],
    });
    expect(catalogActions.map((a) => a.kind)).toEqual(['install-and-bind', 'install']);
  });
});

describe('planUnitRemoval', () => {
  it('removes hosted units via pruneLockRequest and updates lock engine marker', () => {
    const root = makeWorkspace('remove-hosted');
    writeLock(root, {
      formatVersion: 1,
      engine: '^0.1.3',
      requests: [{ id: 'acme/base', range: '1.0.0' }],
      packages: [lockedRow('acme/base', '1.0.0', HEX('1'), HEX('2'))],
      entries: [
        {
          kind: 'hosted',
          id: 'inventarch/hosted-kit',
          version: '0.5.1',
          hosted: true,
          archive: HEX('a'),
          manifest: HEX('b'),
        },
      ],
    });

    const plan = planUnitRemoval(root, 'inventarch/hosted-kit');
    expect(plan.kind).toBe('hosted');
    expect(plan.id).toBe('inventarch/hosted-kit');
    expect(plan.removedMembers).toEqual(['inventarch/hosted-kit']);
    expect(plan.preservedDirect).toEqual([]);
    expect(plan.preservedShared).toEqual([]);
    expect(plan.lock.entries).toBeUndefined();
    expect(plan.lock.engine).toBe('0.1.1');
    expect(plan.writesCollections).toBe(false);
    expect(plan.nextCollections).toBeNull();
  });

  it('removes release units, prunes orphaned deps, preserves shared deps, and refuses if still required', () => {
    const root = makeWorkspace('remove-release');
    writeLock(root, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [
        { id: 'acme/app-a', range: '1.0.0' },
        { id: 'acme/app-b', range: '1.0.0' },
      ],
      packages: [
        lockedRow('acme/app-a', '1.0.0', HEX('1'), HEX('2'), ['acme/orphan-dep', 'acme/shared-dep']),
        lockedRow('acme/app-b', '1.0.0', HEX('3'), HEX('4'), ['acme/shared-dep']),
        lockedRow('acme/orphan-dep', '1.0.0', HEX('5'), HEX('6')),
        lockedRow('acme/shared-dep', '1.0.0', HEX('7'), HEX('8')),
      ],
    });

    const plan = planUnitRemoval(root, 'acme/app-a');
    expect(plan.kind).toBe('release');
    expect(plan.removedMembers).toEqual(['acme/app-a', 'acme/orphan-dep']);
    expect(plan.preservedShared).toEqual(['acme/shared-dep']);
    expect(plan.lock.requests).toEqual([{ id: 'acme/app-b', range: '1.0.0' }]);
    expect(plan.lock.packages.map((p) => p.id)).toEqual(['acme/app-b', 'acme/shared-dep']);

    // Refuses removing a direct request that another direct request still depends on
    const rootConflict = makeWorkspace('remove-release-conflict');
    writeLock(rootConflict, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [
        { id: 'acme/consumer', range: '1.0.0' },
        { id: 'acme/shared-dep', range: '1.0.0' },
      ],
      packages: [
        lockedRow('acme/consumer', '1.0.0', HEX('1'), HEX('2'), ['acme/shared-dep']),
        lockedRow('acme/shared-dep', '1.0.0', HEX('3'), HEX('4')),
      ],
    });
    expect(() => planUnitRemoval(rootConflict, 'acme/shared-dep')).toThrow(Refusal);
    try {
      planUnitRemoval(rootConflict, 'acme/shared-dep');
    } catch (error) {
      expect(error).toBeInstanceOf(Refusal);
      expect((error as Refusal).code).toBe('IA-DIST-CONFLICT');
    }
  });

  it('removes package entries, prunes orphaned deps, preserves shared deps, updates engine marker, and keeps other entries and intact collections', () => {
    const root = makeWorkspace('remove-package');
    const lockText = writeLock(root, {
      formatVersion: 1,
      engine: '^0.1.3',
      requests: [{ id: 'acme/col-member', range: '1.0.0' }],
      packages: [
        lockedRow('acme/col-member', '1.0.0', HEX('1'), HEX('2'), ['acme/shared-dep']),
        lockedRow('acme/orphan-dep', '1.0.0', HEX('3'), HEX('4')),
        lockedRow('acme/shared-dep', '1.0.0', HEX('5'), HEX('6')),
      ],
      entries: [
        {
          kind: 'package',
          name: '@acme/pkg-remove',
          version: '1.0.0',
          integrity: INTEGRITY('A'),
          kits: [
            {
              id: 'acme/pkg-kit-1',
              version: '1.0.0',
              archive: HEX('a'),
              manifest: HEX('b'),
              dependencies: ['acme/orphan-dep', 'acme/shared-dep'],
            },
          ],
        },
        {
          kind: 'hosted',
          id: 'inventarch/keep-hosted',
          version: '0.2.0',
          hosted: true,
          archive: HEX('c'),
          manifest: HEX('d'),
        },
      ],
    });

    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: createHash('sha256').update(lockText).digest('hex'),
        collections: [
          {
            id: 'acme/keep-col',
            version: '1.0.0',
            registry: join(root, 'vendor/reg'),
            members: [{ id: 'acme/col-member', version: '1.0.0', archive: HEX('1') }],
          },
        ],
        unknown: [],
      }),
    );

    const plan = planUnitRemoval(root, '@acme/pkg-remove', { kind: 'package' });
    expect(plan.kind).toBe('package');
    expect(plan.removedMembers).toEqual(['acme/orphan-dep', 'acme/pkg-kit-1']);
    expect(plan.preservedShared).toEqual(['acme/shared-dep']);
    expect(plan.lock.packages.map((p) => p.id)).toEqual(['acme/col-member', 'acme/shared-dep']);
    expect(plan.lock.entries).toEqual([
      {
        kind: 'hosted',
        id: 'inventarch/keep-hosted',
        version: '0.2.0',
        hosted: true,
        archive: HEX('c'),
        manifest: HEX('d'),
      },
    ]);
    // Hosted entry remains -> engine stays ^0.1.3
    expect(plan.lock.engine).toBe('^0.1.3');
    // Intact collection preserved with updated lock sha256
    expect(plan.writesCollections).toBe(true);
    expect(plan.nextCollections?.collections.map((c) => c.id)).toEqual(['acme/keep-col']);
    expect(plan.nextCollections?.lock).toBe(sha256(canonicalDistributionJson(plan.lock)));

    // Missing package refuses with IA-DIST-INPUT-INVALID
    expect(() => planUnitRemoval(root, '@acme/does-not-exist', { kind: 'package' })).toThrow(Refusal);
    try {
      planUnitRemoval(root, '@acme/does-not-exist', { kind: 'package' });
    } catch (error) {
      expect((error as Refusal).code).toBe('IA-DIST-INPUT-INVALID');
    }

    // Removing the sole package entry when no other entries exist drops `entries` and restores engine 0.1.1
    const rootSole = makeWorkspace('remove-package-sole');
    writeLock(rootSole, {
      formatVersion: 1,
      engine: '^0.1.2',
      requests: [{ id: 'acme/app', range: '1.0.0' }],
      packages: [
        lockedRow('acme/app', '1.0.0', HEX('1'), HEX('2'), ['acme/shared']),
        lockedRow('acme/orphan', '1.0.0', HEX('3'), HEX('4')),
        lockedRow('acme/shared', '1.0.0', HEX('5'), HEX('6')),
      ],
      entries: [
        {
          kind: 'package',
          name: '@acme/only-pkg',
          version: '1.0.0',
          integrity: INTEGRITY('B'),
          kits: [
            {
              id: 'acme/only-kit',
              version: '1.0.0',
              archive: HEX('e'),
              manifest: HEX('f'),
              dependencies: ['acme/orphan', 'acme/shared'],
            },
          ],
        },
      ],
    });
    const solePlan = planUnitRemoval(rootSole, '@acme/only-pkg');
    expect(solePlan.kind).toBe('package');
    expect(solePlan.lock.entries).toBeUndefined();
    expect(solePlan.lock.engine).toBe('0.1.1');
    expect(solePlan.removedMembers).toEqual(['acme/only-kit', 'acme/orphan']);
    expect(solePlan.preservedShared).toEqual(['acme/shared']);
    expect(solePlan.writesCollections).toBe(false);
    expect(solePlan.nextCollections).toBeNull();
  });

  it('refuses package removal with IA-DIST-CONFLICT when another remaining package depends on one of its kits', () => {
    const root = makeWorkspace('remove-package-conflict');
    writeLock(root, {
      formatVersion: 1,
      engine: '^0.1.2',
      requests: [],
      packages: [],
      entries: [
        {
          kind: 'package',
          name: '@acme/base-pkg',
          version: '1.0.0',
          integrity: INTEGRITY('A'),
          kits: [{ id: 'acme/base-kit', version: '1.0.0', archive: HEX('1'), manifest: HEX('2'), dependencies: [] }],
        },
        {
          kind: 'package',
          name: '@acme/ext-pkg',
          version: '1.0.0',
          integrity: INTEGRITY('B'),
          kits: [
            {
              id: 'acme/ext-kit',
              version: '1.0.0',
              archive: HEX('3'),
              manifest: HEX('4'),
              dependencies: ['acme/base-kit'],
            },
          ],
        },
      ],
    });
    expect(() => planUnitRemoval(root, '@acme/base-pkg', { kind: 'package' })).toThrow(Refusal);
    try {
      planUnitRemoval(root, '@acme/base-pkg', { kind: 'package' });
    } catch (error) {
      expect((error as Refusal).code).toBe('IA-DIST-CONFLICT');
    }
  });

  it('removes collection units while preserving named direct requests, members shared with another collection, and dependency-retained members', () => {
    const root = makeWorkspace('remove-collection-shared');
    const lockText = writeLock(root, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [
        { id: 'acme/direct-and-col', range: '^1.0.0' },
        { id: 'acme/exclusive', range: '^1.0.0' },
        { id: 'acme/needed-dep', range: '^1.0.0' },
        { id: 'acme/other-app', range: '^1.0.0' },
        { id: 'acme/shared-col', range: '^1.0.0' },
      ],
      packages: [
        lockedRow('acme/direct-and-col', '1.0.0', HEX('1'), HEX('a')),
        lockedRow('acme/exclusive', '1.0.0', HEX('2'), HEX('b')),
        lockedRow('acme/needed-dep', '1.0.0', HEX('3'), HEX('c')),
        lockedRow('acme/other-app', '1.0.0', HEX('4'), HEX('d'), ['acme/needed-dep']),
        lockedRow('acme/shared-col', '1.0.0', HEX('5'), HEX('e')),
      ],
    });

    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: createHash('sha256').update(lockText).digest('hex'),
        collections: [
          {
            id: 'acme/col-a',
            version: '1.0.0',
            registry: join(root, 'vendor/reg'),
            members: [
              { id: 'acme/direct-and-col', version: '1.0.0', archive: HEX('1') },
              { id: 'acme/exclusive', version: '1.0.0', archive: HEX('2') },
              { id: 'acme/needed-dep', version: '1.0.0', archive: HEX('3') },
              { id: 'acme/shared-col', version: '1.0.0', archive: HEX('5') },
            ],
          },
          {
            id: 'acme/col-b',
            version: '1.0.0',
            registry: join(root, 'vendor/reg'),
            members: [
              { id: 'acme/direct-and-col', version: '1.0.0', archive: HEX('1') },
              { id: 'acme/shared-col', version: '1.0.0', archive: HEX('5') },
            ],
          },
        ],
        unknown: [],
        named: ['acme/direct-and-col'],
      }),
    );

    const plan = planUnitRemoval(root, 'acme/col-a');
    expect(plan.kind).toBe('collection');
    expect(plan.id).toBe('acme/col-a');
    // Only acme/exclusive is removed from lock.packages; acme/needed-dep is dropped from requests but retained as dep of acme/other-app
    expect(plan.removedMembers).toEqual(['acme/exclusive']);
    expect(plan.preservedDirect).toEqual(['acme/direct-and-col']);
    expect(plan.preservedShared).toEqual(['acme/needed-dep', 'acme/shared-col']);

    expect(plan.lock.requests.map((r) => r.id)).toEqual(['acme/direct-and-col', 'acme/other-app', 'acme/shared-col']);
    expect(plan.lock.packages.map((p) => p.id)).toEqual([
      'acme/direct-and-col',
      'acme/needed-dep',
      'acme/other-app',
      'acme/shared-col',
    ]);

    // Collection record drops acme/col-a, keeps acme/col-b, and preserves named: ['acme/direct-and-col']
    expect(plan.writesCollections).toBe(true);
    expect(plan.nextCollections).not.toBeNull();
    expect(plan.nextCollections!.collections.map((c) => c.id)).toEqual(['acme/col-b']);
    expect(plan.nextCollections!.named).toEqual(['acme/direct-and-col']);
    expect(plan.nextCollections!.lock).toBe(sha256(canonicalDistributionJson(plan.lock)));
  });

  it('drops the removed collection from nextCollections even when all its members are preserved as named direct requests', () => {
    const root = makeWorkspace('remove-collection-all-named');
    const lockText = writeLock(root, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [{ id: 'acme/only-member', range: '^1.0.0' }],
      packages: [lockedRow('acme/only-member', '1.0.0', HEX('1'), HEX('a'))],
    });

    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: createHash('sha256').update(lockText).digest('hex'),
        collections: [
          {
            id: 'acme/col-only',
            version: '1.0.0',
            registry: join(root, 'vendor/reg'),
            members: [{ id: 'acme/only-member', version: '1.0.0', archive: HEX('1') }],
          },
        ],
        unknown: [],
        named: ['acme/only-member'],
      }),
    );

    const plan = planUnitRemoval(root, 'acme/col-only');
    expect(plan.kind).toBe('collection');
    expect(plan.removedMembers).toEqual([]);
    expect(plan.preservedDirect).toEqual(['acme/only-member']);
    expect(plan.lock.requests).toEqual([{ id: 'acme/only-member', range: '^1.0.0' }]);
    expect(plan.writesCollections).toBe(true);
    expect(plan.nextCollections).toBeNull();
  });

  it('fails closed with IA-DIST-COLLECTION-UNKNOWN when removing a collection in unknownCollections', () => {
    const root = makeWorkspace('remove-unknown-collection');
    const home = makeIaHome('remove-unknown-collection-home');
    const lockText = writeLock(root, {
      formatVersion: 1,
      engine: '0.1.1',
      requests: [{ id: 'acme/x', range: '1.0.0' }],
      packages: [lockedRow('acme/x', '1.0.0', HEX('1'), HEX('a'))],
    });

    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: createHash('sha256').update(lockText).digest('hex'),
        collections: [],
        unknown: [{ id: 'acme/uncertain-col', members: ['acme/x'] }],
      }),
    );

    // Also verify collectKitsView surfaces unknownCollections and increments attentionCount
    const view = collectKitsView({ root, env: { IA_CONFIG_HOME: scratch('unk-cfg') }, home });
    expect(view.unknownCollections).toEqual([{ id: 'acme/uncertain-col', members: ['acme/x'] }]);
    expect(view.attentionCount).toBeGreaterThanOrEqual(1);

    for (const options of [undefined, { kind: 'collection' as const }, { kind: 'collection' as const, rooted: true }]) {
      expect(() => planUnitRemoval(root, 'acme/uncertain-col', options)).toThrow(Refusal);
      try {
        planUnitRemoval(root, 'acme/uncertain-col', options);
      } catch (error) {
        expect(error).toBeInstanceOf(Refusal);
        expect((error as Refusal).code).toBe('IA-DIST-COLLECTION-UNKNOWN');
        expect((error as Refusal).exit).toBe(3);
        expect((error as Refusal).next).toContain('ia install acme/uncertain-col');
      }
    }
  });

  it('tolerates invalid relative IA_HOME in collectKitsView without throwing', () => {
    const view = collectKitsView({
      root: null,
      env: { IA_HOME: 'relative/path', IA_CONFIG_HOME: scratch('rel-home-cfg') },
    });
    expect(view.problems.length).toBeGreaterThanOrEqual(1);
    expect(view.attentionCount).toBeGreaterThanOrEqual(1);
  });
});
