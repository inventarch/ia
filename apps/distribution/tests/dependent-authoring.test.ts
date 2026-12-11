import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  DISTRIBUTION_ENGINE_VERSION,
  canonicalDistributionJson,
  sha256,
  type BundleManifest,
} from '@inventarch/db/distribution';
import { buildLanguageBase } from '../../../tools/native/language-base.js';
import { languagePackageInputs } from '../../../tools/native/public-language.js';
import { buildArchive, verifyArchive, verifySelectedArchiveClosure } from '../src/archive.js';
import {
  distributionSnapshot,
  packSnapshot,
  packSnapshotWithDependencies,
  type PackedDistribution,
} from '../src/snapshot.js';
import { applyInstallation, cacheArchive, cacheCatalogSelection, planInstallation } from '../src/install.js';
import { planInstallationSnapshot } from '../src/installation-core.js';
import { resolveReleases } from '../src/resolve.js';
import { assessReleaseMinting, installedMintingFloor } from '../src/minting.js';
import { catalogCandidates, planRestore, resolveCatalog } from '../src/services.js';
import { repository } from './snapshot-fixture.js';

const own = '.ia/src/systems/qualification-system';
const guidePath = `${own}/guide.ia`,
  metadataPath = '.ia/authoring.resources.json';
let base: ReturnType<typeof buildLanguageBase>, packed: PackedDistribution;
let source: ReturnType<typeof distributionSnapshot>, assets: Map<string, Buffer>, descriptor: unknown;
let dependency: ReturnType<typeof resolveReleases>;
beforeAll(() => {
  base = buildLanguageBase(repository);
  const language = verifyArchive(base.bytes),
    native = languagePackageInputs(repository);
  dependency = resolveReleases(
    [{ id: language.manifest.id, range: language.manifest.version }],
    [{ release: language, location: `sha256:${language.archiveDigest}`, withdrawn: false }],
    DISTRIBUTION_ENGINE_VERSION,
  );
  const files = new Map([
    [
      `${own}/system.ia`,
      `#! ia 1.0\n@system qualification-system\n  provider "fixture"\n  version "0.1.0"\n  describes "Independent structural guide fixture"\n  steward @agent qualification-steward\n  requires\n    - agent-system\n    - compliance-system\n    - workspace-system\n    - authoring-system\n  discriminators\n    qualification-note lowers to definition\n      category thing\n      facets [qualification-note]\n      schema @schema qualification-note\n  edges\n    cite * using *\n`,
    ],
    [
      `${own}/schema.ia`,
      `#! ia 1.0\n@schema qualification-note\n  lowers to definition\n  sections\n    must have meaning\n    closed\n  fields\n    must have meaning.says as text\n`,
    ],
    [
      `${own}/steward.ia`,
      `#! ia 1.0\n@agent qualification-steward\n  meaning\n    says "Owns the original fixture word"\n    answers "Who maintains the fixture?"\n  governance\n    applies [qualification-note]\n    requires "Keep fixture structural"\n`,
    ],
    [
      guidePath,
      `#! ia 1.0\n@authoring-guide qualification-note-guide\n  meaning\n    says "Original fixture authoring guide"\n    answers "How is this fixture authored?"\n  reference\n    owner qualification-system\n    word qualification-note\n    schema @schema qualification-note\n    document "guide.md"\n  guidance\n    select-when "Testing installed structural guide resolution"\n    avoid-when "Authoring production data"\n    consider "Keep the fixture independent"\n  relationships\n    cites @schema qualification-note\n`,
    ],
    [
      `${own}/release.ia`,
      `#! ia 1.0\n@workspace qualification-workspace\n  meaning\n    says "Fixture structural release"\n    answers "Which fixture system is selected?"\n  composition\n    systems [@system qualification-system]\n@distribution qualification-release\n  meaning\n    says "Separate structural fixture"\n    answers "What is installed?"\n  distribution\n    records [@workspace qualification-workspace]\n`,
    ],
  ]);
  source = distributionSnapshot({
    sources: [
      ...native.inputs,
      ...[...files].map(([path, text]) => ({
        path,
        text,
        location: { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' },
      })),
    ],
    folders: [...native.folders, 'qualification-system'],
    floorOrigin: 'local',
  });
  const document = Buffer.from('# Original independent guide\n');
  assets = new Map([
    ['guide.md', document],
    [
      metadataPath,
      Buffer.from(
        JSON.stringify({
          format: 'ia.authoring-resources.v1',
          files: [
            {
              path: 'guide.md',
              bytes: document.length,
              sha256: sha256(document),
              mediaType: 'text/markdown',
              encoding: 'utf8',
            },
          ],
          associations: [
            {
              owner: {
                source: 'self',
                path: guidePath,
                identity: 'authoring-system/definition/authoring-guide/qualification-note-guide',
              },
              resources: [
                {
                  key: { source: 'self', path: 'guide.md' },
                  role: 'guide',
                  order: 0,
                  required: true,
                  delivery: 'inline',
                },
              ],
            },
          ],
          index: { systems: [], artifacts: [], profiles: [], documents: [], lifecycles: [] },
        }),
      ),
    ],
  ]);
  descriptor = {
    formatVersion: 1,
    id: 'fixture/qualified-structure',
    version: '0.1.0',
    distribution: 'workspace-system/definition/distribution/qualification-release',
    engine: '^0.1.0',
    language: ['1.0'],
    dependencies: [{ id: language.manifest.id, range: language.manifest.version, systems: [...native.folders].sort() }],
    assets: [
      { path: metadataPath, role: 'asset' },
      { path: 'guide.md', role: 'documentation' },
    ],
    source: { repository: null, commit: null, recipe: 'ustar-v1', epoch: 0 },
    license: 'UNLICENSED',
    description: 'Original qualification fixture',
  };
  packed = packSnapshotWithDependencies(
    source,
    descriptor,
    assets,
    dependency.lock,
    new Map([[base.pin.archive, base.bytes]]),
  );
});

function selected(bytes = packed.bytes, manifest = packed.manifest) {
  const archive = sha256(bytes);
  const lock = {
    ...dependency.lock,
    requests: [{ id: manifest.id, range: manifest.version }],
    packages: [
      ...dependency.lock.packages,
      {
        id: manifest.id,
        version: manifest.version,
        archive,
        manifest: sha256(canonicalDistributionJson(manifest)),
        location: `sha256:${archive}`,
        dependencies: manifest.dependencies.map((row) => row.id),
      },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  return {
    lock,
    archives: new Map([
      [base.pin.archive, base.bytes],
      [archive, bytes],
    ]),
  };
}
function rewritten(path: string, content: Buffer) {
  const files = new Map(packed.files);
  files.set(path, content);
  const manifest: BundleManifest = {
    ...packed.manifest,
    files: packed.manifest.files.map((pin) =>
      pin.path === path ? { ...pin, bytes: content.length, sha256: sha256(content) } : pin,
    ),
  };
  return selected(buildArchive(manifest, files), manifest);
}

it('preserves standalone refusal while explicitly verifying and installing exact selected guide closure', () => {
  expect(() => verifyArchive(packed.bytes)).toThrow(/authoring/i);
  expect(() => packSnapshot(source, descriptor, assets)).toThrow(/authoring/i);
  const input = selected();
  expect(verifySelectedArchiveClosure(input.lock, input.archives).get(packed.manifest.id)?.archiveDigest).toBe(
    packed.archiveDigest,
  );
  const installed = planInstallationSnapshot({
    base: distributionSnapshot({
      sources: source.sources.filter((row) => row.location.placement.kind === 'floor'),
      folders: [],
      floorOrigin: 'local',
    }),
    current: null,
    ...input,
    operation: 'install',
  });
  expect(installed.inputs.systems.some((system) => system.name === 'qualification-system')).toBe(true);
  expect(() => verifyArchive(packed.bytes)).toThrow(/authoring/i); // no selected-closure cache pollution
});

it('refuses missing/skewed dependency and complete but substituted resource/owner metadata', () => {
  const valid = selected();
  expect(() => verifySelectedArchiveClosure(valid.lock, new Map([[packed.archiveDigest, packed.bytes]]))).toThrow();
  expect(() =>
    verifySelectedArchiveClosure(valid.lock, new Map([...valid.archives, ['f'.repeat(64), base.bytes]])),
  ).toThrow();
  expect(() =>
    verifySelectedArchiveClosure(
      {
        ...valid.lock,
        packages: valid.lock.packages.map((pkg) =>
          pkg.id === base.pin.id ? { ...pkg, manifest: '0'.repeat(64) } : pkg,
        ),
      },
      valid.archives,
    ),
  ).toThrow();
  expect(() =>
    verifySelectedArchiveClosure(
      {
        ...valid.lock,
        packages: valid.lock.packages.map((pkg) => (pkg.id === base.pin.id ? { ...pkg, version: '0.2.0' } : pkg)),
      },
      valid.archives,
    ),
  ).toThrow();
  for (const candidate of [
    rewritten('guide.md', Buffer.from('substituted')),
    rewritten(metadataPath, Buffer.from('{}')),
    rewritten(
      guidePath,
      Buffer.from(
        packed.files.get(guidePath)!.toString().replace('owner qualification-system', 'owner workspace-system'),
      ),
    ),
  ]) {
    expect(() => verifySelectedArchiveClosure(candidate.lock, candidate.archives)).toThrow(/authoring/i);
  }
  expect(verifySelectedArchiveClosure(valid.lock, valid.archives).size).toBe(2);
});

it('authenticates every selected byte and pin again after the same exact closure verified', () => {
  const valid = selected();
  expect(verifySelectedArchiveClosure(valid.lock, valid.archives).size).toBe(2);
  // The remembered structural join is keyed by the exact lock; substituted bytes under a pinned digest still refuse.
  expect(() =>
    verifySelectedArchiveClosure(
      valid.lock,
      new Map(
        [...valid.archives].map(([archive, bytes]) => [
          archive,
          archive === base.pin.archive ? Buffer.from('substituted') : bytes,
        ]),
      ),
    ),
  ).toThrow();
  expect(() =>
    verifySelectedArchiveClosure(
      valid.lock,
      new Map(
        [...valid.archives].map(([archive, bytes]) => [archive, archive === packed.archiveDigest ? base.bytes : bytes]),
      ),
    ),
  ).toThrow();
  expect(verifySelectedArchiveClosure(valid.lock, valid.archives).get(packed.manifest.id)?.archiveDigest).toBe(
    packed.archiveDigest,
  );
  expect(() => verifyArchive(packed.bytes)).toThrow(/authoring/i);
});

it('cannot borrow undeclared dependencies or external asset-owner aliases from another selected root', () => {
  const manifest = { ...packed.manifest, dependencies: [] };
  const unrelated = selected(buildArchive(manifest, packed.files), manifest);
  unrelated.lock.requests.push({ id: base.pin.id, range: base.pin.version });
  unrelated.lock.requests.sort((a, b) => (a.id < b.id ? -1 : 1));
  expect(() => verifySelectedArchiveClosure(unrelated.lock, unrelated.archives)).toThrow();
  const metadata = packed.files.get(metadataPath)!.toString();
  const outside = rewritten(metadataPath, Buffer.from(metadata.replaceAll('"source":"self"', '"source":"dependency"')));
  expect(() => verifySelectedArchiveClosure(outside.lock, outside.archives)).toThrow(/authoring/i);
});

it('mints exact dependency-complete guides with separate archive provenance in baseline and candidate', () => {
  const candidate = selected();
  const request = {
    floor: installedMintingFloor().sources,
    baseline: { lock: dependency.lock, archives: new Map([[base.pin.archive, base.bytes]]) },
    candidate,
    policyRevision: 'a'.repeat(64),
  };
  const assessment = assessReleaseMinting(request);
  expect(assessment).toMatchObject({ ready: true, semantic: 'not-evaluated' });
  expect(assessment.changed).toContainEqual({
    key: 'qualification-system/qualification-note',
    change: 'added',
    status: 'resolved',
  });
  const unchanged = assessReleaseMinting({ ...request, baseline: candidate });
  expect(unchanged.ready).toBe(true);
  expect(unchanged.changed).toEqual([]);
  expect(unchanged.proof).not.toBe(assessment.proof);
  expect(() => verifyArchive(packed.bytes)).toThrow(/authoring/i);
}, 120_000);
it('minting rejects incomplete, substituted and externally owned closure inputs on either side', () => {
  const valid = selected();
  const broken = [
    { ...valid, archives: new Map([[packed.archiveDigest, packed.bytes]]) },
    { ...valid, archives: new Map([...valid.archives, ['f'.repeat(64), base.bytes]]) },
    {
      ...valid,
      archives: new Map(
        [...valid.archives].map(([id, bytes]) => [id, id === base.pin.archive ? Buffer.from('substituted') : bytes]),
      ),
    },
    rewritten('guide.md', Buffer.from('substituted')),
    rewritten(
      metadataPath,
      Buffer.from(packed.files.get(metadataPath)!.toString().replaceAll('"source":"self"', '"source":"dependency"')),
    ),
  ];
  const request = {
    floor: installedMintingFloor().sources,
    baseline: valid,
    candidate: valid,
    policyRevision: 'a'.repeat(64),
  };
  expect(assessReleaseMinting(request).ready).toBe(true);
  for (const selection of broken)
    for (const side of ['baseline', 'candidate'])
      expect(() => assessReleaseMinting({ ...request, [side]: selection })).toThrow();
  expect(assessReleaseMinting(request).ready).toBe(true);
}, 120_000);

it('keeps same-path guides owned by two selected archives distinct', () => {
  const rename = (value: string) =>
    value.replaceAll('qualification-', 'secondary-').replaceAll('qualified-structure', 'secondary-structure');
  const secondSource = distributionSnapshot({
    sources: source.sources.map((row) =>
      row.path.startsWith(own) ? { ...row, path: rename(row.path), text: rename(row.text) } : row,
    ),
    folders: source.folders.map(rename),
    floorOrigin: 'local',
  });
  const second = packSnapshotWithDependencies(
    secondSource,
    JSON.parse(rename(JSON.stringify(descriptor))),
    new Map([...assets].map(([path, bytes]) => [path, Buffer.from(rename(bytes.toString()))])),
    dependency.lock,
    new Map([[base.pin.archive, base.bytes]]),
  );
  const language = verifyArchive(base.bytes);
  const combined = resolveReleases(
    [packed, second].map((release) => ({ id: release.manifest.id, range: release.manifest.version })),
    [language, packed, second].map((release) => ({
      release,
      location: `sha256:${release.archiveDigest}`,
      withdrawn: false,
    })),
    DISTRIBUTION_ENGINE_VERSION,
  );
  const assessment = assessReleaseMinting({
    floor: installedMintingFloor().sources,
    baseline: { lock: dependency.lock, archives: new Map([[base.pin.archive, base.bytes]]) },
    candidate: {
      lock: combined.lock,
      archives: new Map([
        [base.pin.archive, base.bytes],
        [packed.archiveDigest, packed.bytes],
        [second.archiveDigest, second.bytes],
      ]),
    },
    policyRevision: 'a'.repeat(64),
  });
  expect(assessment.ready).toBe(true);
  for (const key of ['qualification-system/qualification-note', 'secondary-system/secondary-note'])
    expect(assessment.changed).toContainEqual({ key, change: 'added', status: 'resolved' });
}, 120_000);

it('refuses floor sources colliding with selected installed archive paths', () => {
  const candidate = selected();
  const floor = installedMintingFloor().sources;
  const sourceFile = packed.manifest.files.find((file) => file.role === 'source')!;
  const collision = { ...floor[0]!, path: `.ia/distributions/store/${packed.archiveDigest}/${sourceFile.path}` };
  expect(() =>
    assessReleaseMinting({
      floor: [...floor, collision],
      baseline: null,
      candidate,
      policyRevision: 'a'.repeat(64),
    }),
  ).toThrow();
}, 120_000);

// A catalog names archives before any selection exists, so each test below starts from an empty workspace that holds
// only the vendored files its catalog lists.
const temporary = mkdtempSync(join(tmpdir(), 'ia-dependent-catalog-'));
let serial = 0;
afterAll(() => {
  if (dirname(temporary) !== resolve(tmpdir()) || !temporary.includes('ia-dependent-catalog-'))
    throw new Error('Unsafe fixture cleanup');
  rmSync(temporary, { recursive: true, force: true });
});
function vendored(archives: readonly Uint8Array[]): { root: string; entries: { path: string; withdrawn: boolean }[] } {
  const root = join(temporary, `target-${serial++}`);
  mkdirSync(join(root, 'vendor/ia'), { recursive: true });
  return {
    root,
    entries: archives.map((bytes) => {
      const path = `vendor/ia/${sha256(Buffer.from(bytes))}.ia.tgz`;
      writeFileSync(join(root, path), bytes);
      return { path, withdrawn: false };
    }),
  };
}
const refusalCode = async (body: () => Promise<unknown>): Promise<string> => {
  try {
    await body();
  } catch (error) {
    return error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : String(error);
  }
  return 'no refusal';
};

it('restores a dependent guide archive from a local catalog, judged with its selected dependency', async () => {
  const { lock } = selected(),
    { root, entries } = vendored([base.bytes, packed.bytes]);
  const restored = await planRestore({ root, lock, catalog: entries });
  expect(restored.withdrawn).toEqual([]);
  expect(restored.plan).toMatchObject({ operation: 'restore', lock });
  expect(applyInstallation(restored.plan)).toMatchObject({ status: 'installed' });
  expect(() => verifyArchive(packed.bytes)).toThrow(/authoring/i); // the standalone guarantee is unchanged
}, 120_000);

const cached = (root: string): boolean => existsSync(join(root, '.ia/distributions/cache'));

it('installs a dependent guide archive from catalog candidates that carry only manifest metadata', async () => {
  const { root, entries } = vendored([base.bytes, packed.bytes]);
  const { candidates: choices, archives } = await catalogCandidates({ root, entries });
  // Reading a catalog caches nothing: its bytes are held until a selection qualifies.
  expect(cached(root)).toBe(false);
  expect([...archives.keys()]).toEqual([base.pin.archive, packed.archiveDigest]);
  expect(choices.map((choice) => [choice.release.manifest.id, choice.location, choice.withdrawn])).toEqual([
    [base.pin.id, `sha256:${base.pin.archive}`, false],
    [packed.manifest.id, `sha256:${packed.archiveDigest}`, false],
  ]);
  // A deferred archive never reads as verified: no candidate carries archive files.
  for (const choice of choices)
    expect(Object.keys(choice.release).sort()).toEqual(['archiveDigest', 'manifest', 'manifestDigest']);
  const { lock } = resolveReleases(
    [{ id: packed.manifest.id, range: packed.manifest.version }],
    choices,
    DISTRIBUTION_ENGINE_VERSION,
  );
  expect(lock.packages.map((pkg) => pkg.id).sort()).toEqual([base.pin.id, packed.manifest.id].sort());
  expect(cacheCatalogSelection(root, lock, archives).size).toBe(2);
  expect(applyInstallation(planInstallation(root, lock, 'install'))).toMatchObject({ status: 'installed' });
  // A selection of the base alone caches only the base; the unselected product is never cached.
  const narrow = vendored([base.bytes, packed.bytes]),
    read = await catalogCandidates(narrow);
  const only = resolveReleases(
    [{ id: base.pin.id, range: base.pin.version }],
    read.candidates,
    DISTRIBUTION_ENGINE_VERSION,
  );
  cacheCatalogSelection(narrow.root, only.lock, read.archives);
  expect(existsSync(join(narrow.root, `.ia/distributions/cache/${base.pin.archive}.ia.tgz`))).toBe(true);
  expect(existsSync(join(narrow.root, `.ia/distributions/cache/${packed.archiveDigest}.ia.tgz`))).toBe(false);
  // The standalone doors keep refusing an archive they cannot judge alone.
  const alone = vendored([base.bytes, packed.bytes]);
  expect(await refusalCode(() => resolveCatalog(alone))).toBe('IA-DIST-CLOSURE-INVALID');
  expect(() => cacheArchive(alone.root, packed.bytes)).toThrow(/authoring/i);
}, 120_000);

it('refuses a dependent guide archive from a catalog when its selected closure is missing or altered', async () => {
  const valid = selected();
  // The catalog omits the dependency: the restore names the locked archive it lacks.
  const lone = vendored([packed.bytes]);
  expect(await refusalCode(() => planRestore({ root: lone.root, lock: valid.lock, catalog: lone.entries }))).toBe(
    'IA-DIST-RESTORE-REQUIRED',
  );
  expect(cached(lone.root)).toBe(false);
  expect(() =>
    resolveReleases(
      [{ id: packed.manifest.id, range: packed.manifest.version }],
      [{ release: packed, location: `sha256:${packed.archiveDigest}`, withdrawn: false }],
      DISTRIBUTION_ENGINE_VERSION,
    ),
  ).toThrow();
  // Altered authoring assets are admitted as authentic bytes and refused when the selection is judged.
  for (const altered of [
    rewritten('guide.md', Buffer.from('substituted')),
    rewritten(metadataPath, Buffer.from('{}')),
  ]) {
    const { root, entries } = vendored([...altered.archives.values()]);
    expect(await refusalCode(() => planRestore({ root, lock: altered.lock, catalog: entries }))).toBe(
      'IA-DIST-CLOSURE-INVALID',
    );
    const { candidates, archives } = await catalogCandidates({ root, entries });
    expect(candidates).toHaveLength(2);
    expect(() => cacheCatalogSelection(root, altered.lock, archives)).toThrow(/authoring/i);
    // Neither refusal cached anything the catalog supplied, the independent base included.
    expect(cached(root)).toBe(false);
  }
  // Bytes that are not the archive a remote entry names never reach the cache.
  const { root } = vendored([]);
  const url = `https://example.invalid/releases/${packed.archiveDigest}.ia.tgz`;
  expect(
    await refusalCode(() =>
      catalogCandidates({ root, entries: [{ url, digest: packed.archiveDigest, withdrawn: false }], offline: true }),
    ),
  ).toBe('IA-DIST-RESTORE-REQUIRED');
}, 120_000);
