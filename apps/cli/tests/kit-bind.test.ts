/**
 * Decision 4 tests for `apps/cli/src/kit-bind.ts`:
 * - Lossless `.ia/bindings.json` round-trip (occupied keys, multi-candidate arrays, `defaults`, `precedence`,
 *   unknown top-level and entry fields)
 * - Retired `development` entry point refusal, malformed JSON refusal, unsafe path/symlink/junction/oversize refusal
 * - Archive-backed metadata extraction from real `buildArchive` fixtures and `<IA home>/kits` fallback
 * - Hosted kits never fabricate recommendations and refuse explicit key binding without a verified capability source
 * - Conflict preservation vs explicit capability/profile-verified `--replace`
 * - Undeclared capability/profile refusal (`IA-CLI-BIND-UNDECLARED`) and uninstalled kit refusal (`IA-CLI-KIT-NOT-INSTALLED`)
 * - Optimistic snapshot (`ino === 0n` Windows safety), exclusive `.ia/.bindings.lock`, concurrent edit preservation
 *   via `beforeWrite` hook (`IA-CLI-BINDINGS-CHANGED`), and idempotent retry
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  canonicalDistributionJson,
  decodeBundleManifest,
  decodeDistributionLock,
  DISTRIBUTION_ENGINE_VERSION,
  INSTALL_PATHS,
  lockEngineMarker,
  sha256,
} from '@inventarch/db/distribution';
import type { DistributionLock, HostedEntry } from '@inventarch/db/distribution';
import { buildArchive, verifyArchive } from '@inventarch/distribution/archive';
import { ARCHIVE_CACHE } from '@inventarch/distribution/install';
import { Refusal } from '../src/consumer.js';
import {
  applyKitBind,
  BINDINGS_LIMIT,
  bindingsPath,
  captureBindingsSnapshot,
  captureLockSnapshot,
  extractKitBindingMetadata,
  planKitBind,
  sameBindingsSnapshot,
  sameLockSnapshot,
  serializeBindingsDocument,
  writeBindingsGuarded,
} from '../src/kit-bind.js';
import type { BindingsDocument, BindingsSnapshot } from '../src/kit-bind.js';
import { cleanup, scratch } from './scratch-fixture.js';

afterAll(cleanup);

function putFile(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

function catchRefusal(action: () => unknown): Refusal {
  try {
    action();
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
  throw new Error('Expected a Refusal to be thrown');
}

interface BuiltKitFixture {
  readonly id: string;
  readonly version: string;
  readonly archiveBytes: Buffer;
  readonly archiveDigest: string;
  readonly manifestDigest: string;
}

function buildKitArchiveFixture(input: {
  readonly id: string;
  readonly version?: string;
  readonly systemName: string;
  readonly iaContent: string;
  readonly bindingsJson?: unknown;
}): BuiltKitFixture {
  const version = input.version ?? '1.0.0';
  const systemFile = `.ia/src/systems/${input.systemName}/system.ia`;
  const recordsFile = `.ia/src/systems/${input.systemName}/records/capabilities.ia`;
  const systemText = `#! ia 1.0\n\n@system ${input.systemName}\n`;

  const fileEntries: [string, Buffer, 'source' | 'asset'][] = [
    [systemFile, Buffer.from(systemText, 'utf8'), 'source'],
    [recordsFile, Buffer.from(input.iaContent, 'utf8'), 'source'],
  ];
  if (input.bindingsJson !== undefined) {
    const raw =
      typeof input.bindingsJson === 'string' ? input.bindingsJson : `${JSON.stringify(input.bindingsJson, null, 2)}\n`;
    fileEntries.push(['bindings.json', Buffer.from(raw, 'utf8'), 'asset']);
  }
  fileEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const filesMap = new Map<string, Uint8Array>(fileEntries.map(([path, bytes]) => [path, bytes]));
  const manifest = decodeBundleManifest({
    formatVersion: 1,
    id: input.id,
    version,
    distribution: `workspace-system/definition/distribution/${input.systemName}-distribution`,
    roots: [`floor/definition/system/${input.systemName}`],
    engine: '^0.1.1',
    language: ['1.0'],
    source: {
      repository: null,
      commit: null,
      recipe: 'ustar-v1',
      epoch: 1_700_000_000,
    },
    license: 'Apache-2.0',
    description: `Fixture kit ${input.id}`,
    systems: [
      {
        name: input.systemName,
        provider: 'acme',
        version,
        path: `.ia/src/systems/${input.systemName}`,
      },
    ],
    dependencies: [],
    files: fileEntries.map(([path, bytes, role]) => ({
      path,
      role,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })),
  });

  const archiveBytes = buildArchive(manifest, filesMap);
  const verified = verifyArchive(archiveBytes);
  return {
    id: input.id,
    version,
    archiveBytes,
    archiveDigest: verified.archiveDigest,
    manifestDigest: verified.manifestDigest,
  };
}

function writeReleaseLock(
  root: string,
  fixtures: readonly BuiltKitFixture[],
  options: { readonly cacheArchives?: boolean; readonly hosted?: readonly HostedEntry[] } = {},
): DistributionLock {
  const hosted = options.hosted ?? [];
  const baseLock = {
    formatVersion: 1 as const,
    engine: lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, hosted),
    requests: fixtures
      .map((item) => ({ id: item.id, range: `^${item.version}` }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    packages: fixtures
      .map((item) => ({
        id: item.id,
        version: item.version,
        archive: item.archiveDigest,
        manifest: item.manifestDigest,
        location: `sha256:${item.archiveDigest}`,
        dependencies: [],
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    ...(hosted.length > 0 ? { entries: hosted } : {}),
  };
  const lock = decodeDistributionLock(baseLock);
  putFile(join(root, INSTALL_PATHS.lock), canonicalDistributionJson(lock));
  if (options.cacheArchives !== false) {
    for (const item of fixtures) {
      putFile(join(root, ARCHIVE_CACHE, `${item.archiveDigest}.ia.tgz`), item.archiveBytes);
    }
  }
  return lock;
}

describe('lossless .ia/bindings.json parsing and round-trip', () => {
  it('preserves occupied keys, single vs array shapes, defaults, precedence, and unknown top-level & entry fields', () => {
    const root = scratch('kit-bind-roundtrip');
    const original = {
      format: 1,
      bindings: {
        'work.existing': {
          kit: 'acme/alpha-kit',
          capability: 'alpha-cap',
          profile: 'alpha-profile',
          customNote: 'preserve-me',
          nestedMeta: { weight: 0.75, tags: ['x', 'y'] },
        },
        'work.multi': [
          { kit: 'acme/alpha-kit', capability: 'alpha-one', priority: 1 },
          { kit: 'acme/beta-kit', capability: 'beta-one', flag: true },
        ],
        'delivery.single-array': [{ kit: 'acme/gamma-kit', capability: 'gamma-cap', keepArray: 'yes' }],
      },
      precedence: ['acme/alpha-kit', 'acme/beta-kit'],
      defaults: {
        knowledge: {
          kit: 'inventarch/ia-kb-kit',
          capability: 'kb-knowledge',
          defaultExtra: { owner: 'kb-team', count: 3 },
        },
      },
      extraString: 'top-level-value',
      extraObject: { ratio: 1.5, items: [1, 'two', null] },
    };

    putFile(bindingsPath(root), `${JSON.stringify(original, null, 2)}\n`);
    const snapshot = captureBindingsSnapshot(root);

    expect(snapshot.exists).toBe(true);
    expect(snapshot.doc).not.toBeNull();
    expect(snapshot.sha256).toBe(sha256(readFileSync(bindingsPath(root))));
    expect(snapshot.doc!.singleKeys.has('work.existing')).toBe(true);
    expect(snapshot.doc!.singleKeys.has('work.multi')).toBe(false);
    expect(snapshot.doc!.singleKeys.has('delivery.single-array')).toBe(false);
    expect(snapshot.doc!.hasPrecedence).toBe(true);
    expect(snapshot.doc!.hasDefaults).toBe(true);
    expect(snapshot.doc!.extraTopLevel).toEqual({
      extraString: 'top-level-value',
      extraObject: { ratio: 1.5, items: [1, 'two', null] },
    });

    const roundTrippedText = serializeBindingsDocument(snapshot.doc!);
    expect(JSON.parse(roundTrippedText)).toEqual(original);
  });

  it('omits precedence and defaults when absent in source, and preserves them when explicitly empty', () => {
    const rootMinimal = scratch('kit-bind-minimal');
    const minimal = {
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/plan-kit', capability: 'plan-cap' },
      },
    };
    putFile(bindingsPath(rootMinimal), `${JSON.stringify(minimal, null, 2)}\n`);
    const minSnap = captureBindingsSnapshot(rootMinimal);
    expect(minSnap.doc!.hasPrecedence).toBe(false);
    expect(minSnap.doc!.hasDefaults).toBe(false);
    expect(JSON.parse(serializeBindingsDocument(minSnap.doc!))).toEqual(minimal);

    const rootExplicitEmpty = scratch('kit-bind-empty-sections');
    const withEmpty = {
      format: 1,
      bindings: {},
      precedence: [],
      defaults: {},
    };
    putFile(bindingsPath(rootExplicitEmpty), `${JSON.stringify(withEmpty, null, 2)}\n`);
    const emptySnap = captureBindingsSnapshot(rootExplicitEmpty);
    expect(emptySnap.doc!.hasPrecedence).toBe(true);
    expect(emptySnap.doc!.hasDefaults).toBe(true);
    expect(JSON.parse(serializeBindingsDocument(emptySnap.doc!))).toEqual(withEmpty);
  });

  it('returns absent snapshot when .ia or .ia/bindings.json does not exist', () => {
    const root = scratch('kit-bind-absent');
    const snap = captureBindingsSnapshot(root);
    expect(snap).toEqual({
      exists: false,
      path: bindingsPath(root),
      sha256: null,
      stat: null,
      rawBytes: null,
      doc: null,
    });
  });
});

describe('safety and malformed bindings refusals', () => {
  it('rejects retired development entry point in bindings, defaults, and explicit keys naming delivery', () => {
    const rootBindings = scratch('kit-bind-dev-key');
    putFile(
      bindingsPath(rootBindings),
      JSON.stringify({
        format: 1,
        bindings: { 'development.probe': { kit: 'acme/dev-kit', capability: 'probe' } },
      }),
    );
    const errKey = catchRefusal(() => captureBindingsSnapshot(rootBindings));
    expect(errKey.code).toBe('IA-CLI-BINDINGS-MALFORMED');
    expect(errKey.exit).toBe(3);
    expect(errKey.message).toContain('development');
    expect(errKey.message).toContain('delivery');

    const rootDefaults = scratch('kit-bind-dev-default');
    putFile(
      bindingsPath(rootDefaults),
      JSON.stringify({
        format: 1,
        bindings: {},
        defaults: { development: { kit: 'acme/dev-kit', capability: 'probe' } },
      }),
    );
    const errDef = catchRefusal(() => captureBindingsSnapshot(rootDefaults));
    expect(errDef.code).toBe('IA-CLI-BINDINGS-MALFORMED');
    expect(errDef.exit).toBe(3);
    expect(errDef.message).toContain('development');
    expect(errDef.message).toContain('delivery');

    const rootPlan = scratch('kit-bind-dev-explicit');
    const kit = buildKitArchiveFixture({
      id: 'acme/sample-kit',
      systemName: 'sample-kit',
      iaContent: '#! ia 1.0\n\n@capability sample-cap\n',
    });
    writeReleaseLock(rootPlan, [kit]);
    const errExplicit = catchRefusal(() =>
      planKitBind({
        root: rootPlan,
        kitId: kit.id,
        env: { IA_HOME: scratch('kit-bind-empty-home') },
        key: 'development.probe',
        capability: 'sample-cap',
      }),
    );
    expect(errExplicit.code).toBe('IA-CLI-BINDINGS-MALFORMED');
    expect(errExplicit.exit).toBe(3);
    expect(errExplicit.message).toContain('delivery');
  });

  it('rejects malformed JSON, wrong format, invalid UTF-8, non-regular file, and oversize files', () => {
    const rootBadJson = scratch('kit-bind-bad-json');
    putFile(bindingsPath(rootBadJson), '{ not valid json');
    expect(catchRefusal(() => captureBindingsSnapshot(rootBadJson))).toMatchObject({
      code: 'IA-CLI-BINDINGS-MALFORMED',
      exit: 3,
    });

    const rootWrongFormat = scratch('kit-bind-wrong-format');
    putFile(bindingsPath(rootWrongFormat), JSON.stringify({ format: 2, bindings: {} }));
    expect(catchRefusal(() => captureBindingsSnapshot(rootWrongFormat))).toMatchObject({
      code: 'IA-CLI-BINDINGS-MALFORMED',
      exit: 3,
    });

    const rootBadUtf8 = scratch('kit-bind-bad-utf8');
    putFile(bindingsPath(rootBadUtf8), Buffer.from([0xff, 0xfe, 0x00]));
    expect(catchRefusal(() => captureBindingsSnapshot(rootBadUtf8))).toMatchObject({
      code: 'IA-CLI-BINDINGS-MALFORMED',
      exit: 3,
    });

    const rootDir = scratch('kit-bind-dir-as-file');
    mkdirSync(bindingsPath(rootDir), { recursive: true });
    expect(catchRefusal(() => captureBindingsSnapshot(rootDir))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });

    const rootOversize = scratch('kit-bind-oversize');
    const oversized = Buffer.alloc(BINDINGS_LIMIT + 1, ' ');
    putFile(bindingsPath(rootOversize), oversized);
    expect(catchRefusal(() => captureBindingsSnapshot(rootOversize))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });

    const rootWriteOversize = scratch('kit-bind-write-oversize');
    const before = captureBindingsSnapshot(rootWriteOversize);
    const hugeDoc: BindingsDocument = {
      format: 1,
      bindings: {},
      singleKeys: new Set(),
      precedence: [],
      defaults: {},
      hasPrecedence: false,
      hasDefaults: false,
      extraTopLevel: { blob: 'x'.repeat(BINDINGS_LIMIT + 64) },
    };
    expect(catchRefusal(() => writeBindingsGuarded(rootWriteOversize, hugeDoc, before))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });
    expect(existsSync(bindingsPath(rootWriteOversize))).toBe(false);
  });

  it('rejects symlink or Windows junction on .ia and on .ia/bindings.json (including concurrent swap)', () => {
    const root = scratch('kit-bind-junction');
    const realTarget = scratch('kit-bind-junction-target');
    putFile(join(realTarget, 'bindings.json'), JSON.stringify({ format: 1, bindings: {} }));
    symlinkSync(realTarget, join(root, '.ia'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(catchRefusal(() => captureBindingsSnapshot(root))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });

    const emptyDoc: BindingsDocument = {
      format: 1,
      bindings: {},
      singleKeys: new Set(),
      precedence: [],
      defaults: {},
      hasPrecedence: false,
      hasDefaults: false,
      extraTopLevel: {},
    };
    const fakeBefore: BindingsSnapshot = {
      exists: false,
      path: bindingsPath(root),
      sha256: null,
      stat: null,
      rawBytes: null,
      doc: null,
    };
    expect(catchRefusal(() => writeBindingsGuarded(root, emptyDoc, fakeBefore))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });

    // Junction/symlink directly at .ia/bindings.json.
    const rootFileLink = scratch('kit-bind-file-junction');
    const linkDest = scratch('kit-bind-file-junction-dest');
    mkdirSync(join(rootFileLink, '.ia'), { recursive: true });
    symlinkSync(linkDest, bindingsPath(rootFileLink), process.platform === 'win32' ? 'junction' : 'dir');
    expect(catchRefusal(() => captureBindingsSnapshot(rootFileLink))).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });

    // Concurrent swap of .ia/bindings.json into a junction inside beforeWrite.
    const rootSwapLink = scratch('kit-bind-swap-junction');
    const beforeSwap = captureBindingsSnapshot(rootSwapLink);
    expect(
      catchRefusal(() =>
        writeBindingsGuarded(rootSwapLink, emptyDoc, beforeSwap, {
          beforeWrite: () => {
            symlinkSync(linkDest, bindingsPath(rootSwapLink), process.platform === 'win32' ? 'junction' : 'dir');
          },
        }),
      ),
    ).toMatchObject({
      code: 'IA-CLI-BINDINGS-UNSAFE',
      exit: 3,
    });
    expect(existsSync(join(rootSwapLink, '.ia', '.bindings.lock'))).toBe(false);
  });
});

describe('archive-backed metadata extraction and home fallback', () => {
  it('extracts capabilities, profiles, and recommendations from a verified buildArchive fixture', () => {
    const root = scratch('kit-bind-archive');
    const emptyHome = scratch('kit-bind-home-empty');
    const fixture = buildKitArchiveFixture({
      id: 'acme/dispatch-kit',
      version: '1.2.0',
      systemName: 'dispatch-kit',
      iaContent: [
        '#! ia 1.0',
        '',
        '@capability dispatch-plan',
        '  meaning',
        '    says "Plan bounded checkpoints."',
        '',
        '@capability dispatch-verify',
        '  meaning',
        '    says "Verify checkpoints."',
        '',
        '@agent-profile dispatch-planner',
        '  meaning',
        '    says "Planner profile."',
        '',
      ].join('\n'),
      bindingsJson: {
        format: 1,
        recommend: {
          'work.dispatch': {
            capability: 'dispatch-plan',
            profile: 'dispatch-planner',
          },
          'work.dispatch-verify': {
            kit: 'acme/dispatch-kit',
            capability: 'dispatch-verify',
          },
        },
      },
    });

    const lock = writeReleaseLock(root, [fixture]);
    const meta = extractKitBindingMetadata(root, fixture.id, lock, { IA_HOME: emptyHome });

    expect(meta).toEqual({
      kitId: 'acme/dispatch-kit',
      hosted: false,
      source: 'archive',
      capabilities: ['dispatch-plan', 'dispatch-verify'],
      profiles: ['dispatch-planner'],
      recommendations: [
        {
          key: 'work.dispatch',
          kit: 'acme/dispatch-kit',
          capability: 'dispatch-plan',
          profile: 'dispatch-planner',
        },
        {
          key: 'work.dispatch-verify',
          kit: 'acme/dispatch-kit',
          capability: 'dispatch-verify',
        },
      ],
      warning: null,
    });
  });

  it('refuses to trust a tampered cached archive', () => {
    const root = scratch('kit-bind-tampered');
    const emptyHome = scratch('kit-bind-tampered-home');
    const fixture = buildKitArchiveFixture({
      id: 'acme/tamper-kit',
      systemName: 'tamper-kit',
      iaContent: '#! ia 1.0\n\n@capability tamper-cap\n',
      bindingsJson: { format: 1, recommend: { 'work.tamper': { capability: 'tamper-cap' } } },
    });
    const lock = writeReleaseLock(root, [fixture]);
    const cachedFile = join(root, ARCHIVE_CACHE, `${fixture.archiveDigest}.ia.tgz`);
    const altered = Buffer.from(readFileSync(cachedFile));
    altered[altered.length - 1] = altered[altered.length - 1]! ^ 0xff;
    writeFileSync(cachedFile, altered);

    const meta = extractKitBindingMetadata(root, fixture.id, lock, { IA_HOME: emptyHome });
    expect(meta.source).toBe('unavailable');
    expect(meta.recommendations).toEqual([]);
    expect(meta.capabilities).toEqual([]);
    expect(meta.warning).toContain('failed verification');
  });

  it('falls back to <IA home>/kits/<folder>/<version> and accepts .ia/bindings.recommend.json with bindings shape', () => {
    const root = scratch('kit-bind-home-fallback');
    const iaHome = scratch('kit-bind-home-dir');
    const fixture = buildKitArchiveFixture({
      id: 'acme/home-kit',
      version: '2.1.0',
      systemName: 'home-kit',
      iaContent: '#! ia 1.0\n\n@capability home-cap\n@agent-profile home-prof\n',
    });
    const lock = writeReleaseLock(root, [fixture], { cacheArchives: false });

    const homeKitDir = join(iaHome, 'kits', 'home', '2.1.0');
    putFile(
      join(homeKitDir, '.ia', 'release.json'),
      JSON.stringify({ id: 'acme/home-kit', version: '2.1.0' }, null, 2),
    );
    putFile(
      join(homeKitDir, '.ia', 'src', 'systems', 'home-kit', 'records.ia'),
      '#! ia 1.0\n\n@capability home-cap\n@agent-profile home-prof\n',
    );
    putFile(
      join(homeKitDir, '.ia', 'bindings.recommend.json'),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'delivery.home': {
              kit: 'acme/home-kit',
              capability: 'home-cap',
              profile: 'home-prof',
            },
          },
        },
        null,
        2,
      ),
    );

    const meta = extractKitBindingMetadata(root, 'acme/home-kit', lock, { IA_HOME: iaHome });
    expect(meta).toEqual({
      kitId: 'acme/home-kit',
      hosted: false,
      source: 'home',
      capabilities: ['home-cap'],
      profiles: ['home-prof'],
      recommendations: [
        {
          key: 'delivery.home',
          kit: 'acme/home-kit',
          capability: 'home-cap',
          profile: 'home-prof',
        },
      ],
      warning: null,
    });
  });
  it('extracts metadata and binds kits installed via a package lock entry', () => {
    const root = scratch('kit-bind-package-entry');
    const emptyHome = scratch('kit-bind-package-home');
    const fixture = buildKitArchiveFixture({
      id: 'acme/packaged-kit',
      version: '1.0.0',
      systemName: 'packaged-kit',
      iaContent: '#! ia 1.0\n\n@capability pkg-cap\n@agent-profile pkg-profile\n',
      bindingsJson: {
        format: 1,
        recommend: { 'knowledge.pkg': { capability: 'pkg-cap', profile: 'pkg-profile' } },
      },
    });
    const lock = decodeDistributionLock({
      formatVersion: 1,
      engine: lockEngineMarker(DISTRIBUTION_ENGINE_VERSION, true),
      requests: [],
      packages: [],
      entries: [
        {
          kind: 'package',
          name: '@acme/public-kits',
          version: '1.0.0',
          integrity: `sha512-${'A'.repeat(86)}==`,
          kits: [
            {
              id: fixture.id,
              version: fixture.version,
              archive: fixture.archiveDigest,
              manifest: fixture.manifestDigest,
              dependencies: [],
            },
          ],
        },
      ],
    });
    putFile(join(root, INSTALL_PATHS.lock), canonicalDistributionJson(lock));
    putFile(join(root, ARCHIVE_CACHE, `${fixture.archiveDigest}.ia.tgz`), fixture.archiveBytes);

    const meta = extractKitBindingMetadata(root, fixture.id, lock, { IA_HOME: emptyHome });
    expect(meta.source).toBe('archive');
    expect(meta.capabilities).toEqual(['pkg-cap']);
    expect(meta.profiles).toEqual(['pkg-profile']);
    expect(meta.recommendations).toEqual([
      { key: 'knowledge.pkg', kit: fixture.id, capability: 'pkg-cap', profile: 'pkg-profile' },
    ]);

    // Explicit --key / --capability / --profile addition, conflict without replace, and replace with verification.
    const addPlan = planKitBind({
      root,
      kitId: fixture.id,
      env: { IA_HOME: emptyHome },
      key: 'knowledge.custom',
      capability: 'pkg-cap',
      profile: 'pkg-profile',
    });
    expect(addPlan.wouldWrite).toBe(true);
    expect(addPlan.additions).toEqual([
      { key: 'knowledge.custom', kit: fixture.id, capability: 'pkg-cap', profile: 'pkg-profile' },
    ]);
    expect(applyKitBind(addPlan).applied).toBe(true);

    // Same key with different profile without replace -> conflict, no write.
    const conflictPlan = planKitBind({
      root,
      kitId: fixture.id,
      env: { IA_HOME: emptyHome },
      key: 'knowledge.custom',
      capability: 'pkg-cap',
    });
    expect(conflictPlan.wouldWrite).toBe(false);
    expect(conflictPlan.conflicts).toHaveLength(1);
    expect(applyKitBind(conflictPlan).applied).toBe(false);

    // Same key with explicit replace -> verified and applied.
    const replacePlan = planKitBind({
      root,
      kitId: fixture.id,
      env: { IA_HOME: emptyHome },
      key: 'knowledge.custom',
      capability: 'pkg-cap',
      replace: ['knowledge.custom'],
    });
    expect(replacePlan.wouldWrite).toBe(true);
    expect(replacePlan.replacements).toHaveLength(1);
    expect(applyKitBind(replacePlan).applied).toBe(true);
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8')).bindings['knowledge.custom']).toEqual({
      kit: fixture.id,
      capability: 'pkg-cap',
    });
  });
});

describe('hosted kits without local archives', () => {
  it('never fabricates recommendations and refuses explicit key binding cleanly', () => {
    const root = scratch('kit-bind-hosted');
    const iaHome = scratch('kit-bind-hosted-home');
    const hostedEntry: HostedEntry = {
      kind: 'hosted',
      id: 'acme/hosted-kit',
      version: '1.0.0',
      hosted: true,
      archive: 'a'.repeat(64),
      manifest: 'b'.repeat(64),
    };
    const lock = writeReleaseLock(root, [], { hosted: [hostedEntry] });

    // Even if a folder with the same id sits in IA_HOME, hosted metadata must never fabricate local recommendations.
    const decoyDir = join(iaHome, 'kits', 'hosted', '1.0.0');
    putFile(join(decoyDir, '.ia', 'release.json'), JSON.stringify({ id: 'acme/hosted-kit', version: '1.0.0' }));
    putFile(join(decoyDir, '.ia', 'src', 'records.ia'), '#! ia 1.0\n\n@capability decoy-cap\n');
    putFile(
      join(decoyDir, 'bindings.json'),
      JSON.stringify({ format: 1, recommend: { 'work.decoy': { capability: 'decoy-cap' } } }),
    );

    const meta = extractKitBindingMetadata(root, 'acme/hosted-kit', lock, { IA_HOME: iaHome });
    expect(meta).toEqual({
      kitId: 'acme/hosted-kit',
      hosted: true,
      source: 'hosted',
      recommendations: [],
      capabilities: [],
      profiles: [],
      warning: 'hosted kit has no local archive for recommendations',
    });

    const plan = planKitBind({ root, kitId: 'acme/hosted-kit', env: { IA_HOME: iaHome } });
    expect(plan.hosted).toBe(true);
    expect(plan.wouldWrite).toBe(false);
    expect(plan.nextDoc).toBeNull();
    expect(plan.additions).toEqual([]);
    expect(plan.metadata.warning).toBe('hosted kit has no local archive for recommendations');

    const explicitErr = catchRefusal(() =>
      planKitBind({
        root,
        kitId: 'acme/hosted-kit',
        env: { IA_HOME: iaHome },
        key: 'work.remote',
        capability: 'remote-cap',
        rooted: true,
      }),
    );
    expect(explicitErr.code).toBe('IA-CLI-HOSTED-NO-CAPABILITY-SOURCE');
    expect(explicitErr.exit).toBe(3);
  });
});

describe('conflict preservation, capability-checked replace, and undeclared/uninstalled refusals', () => {
  it('preserves occupied keys and multi-candidate arrays unless explicitly listed in replace', () => {
    const root = scratch('kit-bind-conflicts');
    const emptyHome = scratch('kit-bind-conflicts-home');
    const fixture = buildKitArchiveFixture({
      id: 'acme/work-kit',
      systemName: 'work-kit',
      iaContent: [
        '#! ia 1.0',
        '',
        '@capability work-alpha',
        '@capability work-beta',
        '@capability work-gamma',
        '@agent-profile work-runner',
      ].join('\n'),
      bindingsJson: {
        format: 1,
        recommend: {
          'work.alpha': { capability: 'work-alpha' },
          'work.beta': { capability: 'work-beta', profile: 'work-runner' },
          'work.gamma': { capability: 'work-gamma' },
        },
      },
    });
    writeReleaseLock(root, [fixture]);

    putFile(
      bindingsPath(root),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'work.alpha': { kit: 'other/kit', capability: 'other-cap', customTag: 'stay' },
            'work.beta': [
              { kit: 'acme/work-kit', capability: 'work-beta' },
              { kit: 'other/kit', capability: 'other-beta' },
            ],
          },
          precedence: ['other/kit', 'acme/work-kit'],
          defaults: { knowledge: { kit: 'other/kb', capability: 'kb-read', kept: 1 } },
          extraField: 'untouched',
        },
        null,
        2,
      ),
    );

    const planNoReplace = planKitBind({ root, kitId: fixture.id, env: { IA_HOME: emptyHome } });
    expect(planNoReplace.wouldWrite).toBe(true);
    expect(planNoReplace.additions).toEqual([{ key: 'work.gamma', kit: fixture.id, capability: 'work-gamma' }]);
    expect(planNoReplace.replacements).toEqual([]);
    expect(planNoReplace.conflicts.map((c) => c.key)).toEqual(['work.alpha', 'work.beta']);

    const appliedNoReplace = applyKitBind(planNoReplace);
    expect(appliedNoReplace.applied).toBe(true);
    const writtenNoReplace = JSON.parse(readFileSync(bindingsPath(root), 'utf8')) as Record<string, unknown>;
    const writtenBindings = writtenNoReplace['bindings'] as Record<string, unknown>;
    expect(writtenBindings['work.alpha']).toEqual({ kit: 'other/kit', capability: 'other-cap', customTag: 'stay' });
    expect(writtenBindings['work.beta']).toEqual([
      { kit: 'acme/work-kit', capability: 'work-beta' },
      { kit: 'other/kit', capability: 'other-beta' },
    ]);
    expect(writtenBindings['work.gamma']).toEqual({ kit: fixture.id, capability: 'work-gamma' });
    expect(writtenNoReplace['precedence']).toEqual(['other/kit', 'acme/work-kit']);
    expect(writtenNoReplace['defaults']).toEqual({
      knowledge: { kit: 'other/kb', capability: 'kb-read', kept: 1 },
    });
    expect(writtenNoReplace['extraField']).toBe('untouched');

    // Now explicitly replace work.alpha and work.beta with verified capabilities/profiles.
    const planWithReplace = planKitBind({
      root,
      kitId: fixture.id,
      env: { IA_HOME: emptyHome },
      replace: ['work.alpha', 'work.beta'],
    });
    expect(planWithReplace.wouldWrite).toBe(true);
    expect(planWithReplace.additions).toEqual([]);
    expect(planWithReplace.unchanged).toEqual([{ key: 'work.gamma', kit: fixture.id, capability: 'work-gamma' }]);
    expect(planWithReplace.conflicts).toEqual([]);
    expect(planWithReplace.replacements.map((r) => r.key)).toEqual(['work.alpha', 'work.beta']);
    expect(planWithReplace.replacements[1]!.previous).toHaveLength(2);

    const appliedReplace = applyKitBind(planWithReplace);
    expect(appliedReplace.applied).toBe(true);
    const writtenAfterReplace = JSON.parse(readFileSync(bindingsPath(root), 'utf8')) as {
      bindings: Record<string, unknown>;
    };
    expect(writtenAfterReplace.bindings['work.alpha']).toEqual({ kit: fixture.id, capability: 'work-alpha' });
    expect(writtenAfterReplace.bindings['work.beta']).toEqual({
      kit: fixture.id,
      capability: 'work-beta',
      profile: 'work-runner',
    });
  });

  it('refuses undeclared capability or profile in explicit bindings, replacements, and recommendations', () => {
    const root = scratch('kit-bind-undeclared');
    const emptyHome = scratch('kit-bind-undeclared-home');
    const validKit = buildKitArchiveFixture({
      id: 'acme/strict-kit',
      systemName: 'strict-kit',
      iaContent: '#! ia 1.0\n\n@capability real-cap\n@agent-profile real-prof\n',
    });
    const badRecKit = buildKitArchiveFixture({
      id: 'acme/badrec-kit',
      systemName: 'badrec-kit',
      iaContent: '#! ia 1.0\n\n@capability declared-cap\n',
      bindingsJson: {
        format: 1,
        recommend: { 'work.ghost': { capability: 'undeclared-cap' } },
      },
    });
    writeReleaseLock(root, [validKit, badRecKit]);
    putFile(
      bindingsPath(root),
      JSON.stringify({
        format: 1,
        bindings: { 'work.target': { kit: 'other/kit', capability: 'other-cap' } },
      }),
    );

    expect(
      catchRefusal(() =>
        planKitBind({
          root,
          kitId: validKit.id,
          env: { IA_HOME: emptyHome },
          key: 'work.target',
          capability: 'missing-cap',
          replace: ['work.target'],
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-BIND-UNDECLARED', exit: 3 });

    expect(
      catchRefusal(() =>
        planKitBind({
          root,
          kitId: validKit.id,
          env: { IA_HOME: emptyHome },
          key: 'work.target',
          capability: 'real-cap',
          profile: 'missing-prof',
          replace: ['work.target'],
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-BIND-UNDECLARED', exit: 3 });

    expect(catchRefusal(() => planKitBind({ root, kitId: badRecKit.id, env: { IA_HOME: emptyHome } }))).toMatchObject({
      code: 'IA-CLI-BIND-UNDECLARED',
      exit: 3,
    });
  });

  it('refuses uninstalled kit with IA-CLI-KIT-NOT-INSTALLED (missing lock or absent from lock)', () => {
    const emptyRoot = scratch('kit-bind-no-lock');
    expect(
      catchRefusal(() =>
        planKitBind({
          root: emptyRoot,
          kitId: 'acme/missing-kit',
          env: { IA_HOME: scratch('kit-bind-no-lock-home') },
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-KIT-NOT-INSTALLED', exit: 3 });

    const rootWithOther = scratch('kit-bind-other-lock');
    const otherKit = buildKitArchiveFixture({
      id: 'acme/other-kit',
      systemName: 'other-kit',
      iaContent: '#! ia 1.0\n\n@capability other-cap\n',
    });
    writeReleaseLock(rootWithOther, [otherKit]);
    expect(
      catchRefusal(() =>
        planKitBind({
          root: rootWithOther,
          kitId: 'acme/missing-kit',
          env: { IA_HOME: scratch('kit-bind-other-lock-home') },
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-KIT-NOT-INSTALLED', exit: 3 });
  });
});

describe('optimistic snapshots, Windows ino === 0n safety, and concurrent edit preservation', () => {
  it('compares snapshots safely when ino === 0n and still detects byte or metadata changes', () => {
    const root = scratch('kit-bind-zero-ino');
    putFile(
      bindingsPath(root),
      JSON.stringify({ format: 1, bindings: { 'work.a': { kit: 'acme/k', capability: 'c' } } }, null, 2) + '\n',
    );
    const snap = captureBindingsSnapshot(root);
    const zeroInoA: BindingsSnapshot = { ...snap, stat: { ...snap.stat!, ino: 0n } };
    const zeroInoB: BindingsSnapshot = { ...snap, stat: { ...snap.stat!, ino: 0n, dev: 999n } };
    expect(sameBindingsSnapshot(zeroInoA, zeroInoB)).toBe(true);

    const changedBytes: BindingsSnapshot = {
      ...zeroInoA,
      rawBytes: Buffer.from('{"format":1,"bindings":{}}\n'),
      sha256: sha256('{"format":1,"bindings":{}}\n'),
    };
    expect(sameBindingsSnapshot(zeroInoA, changedBytes)).toBe(false);

    const changedMtime: BindingsSnapshot = {
      ...zeroInoA,
      stat: { ...zeroInoA.stat!, mtimeNs: zeroInoA.stat!.mtimeNs + 1n },
    };
    expect(sameBindingsSnapshot(zeroInoA, changedMtime)).toBe(false);

    // writeBindingsGuarded also succeeds when before snapshot has ino === 0n and disk is untouched.
    const nextDoc: BindingsDocument = {
      ...snap.doc!,
      bindings: {
        ...snap.doc!.bindings,
        'work.b': [{ kit: 'acme/k', capability: 'c2' }],
      },
      singleKeys: new Set([...snap.doc!.singleKeys, 'work.b']),
    };
    const writtenPath = writeBindingsGuarded(root, nextDoc, zeroInoA);
    expect(writtenPath).toBe(bindingsPath(root));
    expect(existsSync(join(root, '.ia', '.bindings.lock'))).toBe(false);
  });

  it('preserves competing edit untouched via beforeWrite hook and allows idempotent retry without altering unrelated competing keys', () => {
    const root = scratch('kit-bind-concurrent');
    const emptyHome = scratch('kit-bind-concurrent-home');
    const fixture = buildKitArchiveFixture({
      id: 'acme/concurrent-kit',
      systemName: 'concurrent-kit',
      iaContent: '#! ia 1.0\n\n@capability cap-one\n@capability cap-two\n',
      bindingsJson: {
        format: 1,
        recommend: {
          'work.one': { capability: 'cap-one' },
          'work.two': { capability: 'cap-two' },
        },
      },
    });
    writeReleaseLock(root, [fixture]);

    const initialBindings = {
      format: 1,
      bindings: {
        'work.preexisting': { kit: 'acme/pre-kit', capability: 'pre-cap', keep: true },
      },
      extraRootMeta: 'keep-me',
    };
    putFile(bindingsPath(root), `${JSON.stringify(initialBindings, null, 2)}\n`);

    const plan1 = planKitBind({ root, kitId: fixture.id, env: { IA_HOME: emptyHome } });
    expect(plan1.additions.map((a) => a.key)).toEqual(['work.one', 'work.two']);

    // Competing writer edits `.ia/bindings.json` right before our guarded write:
    // adds an unrelated key `work.competing` AND claims `work.two` with another kit.
    const competingContent =
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'work.preexisting': { kit: 'acme/pre-kit', capability: 'pre-cap', keep: true },
            'work.competing': { kit: 'competitor/kit', capability: 'comp-cap', note: 'concurrent-edit' },
            'work.two': { kit: 'competitor/kit', capability: 'comp-two' },
          },
          extraRootMeta: 'keep-me',
        },
        null,
        2,
      ) + '\n';

    const changedErr = catchRefusal(() =>
      applyKitBind(plan1, {
        beforeWrite: () => {
          writeFileSync(bindingsPath(root), competingContent, 'utf8');
        },
      }),
    );
    expect(changedErr.code).toBe('IA-CLI-BINDINGS-CHANGED');
    expect(changedErr.exit).toBe(3);

    // Competing edit must remain byte-for-byte intact and the lockfile must be released.
    expect(readFileSync(bindingsPath(root), 'utf8')).toBe(competingContent);
    expect(existsSync(join(root, '.ia', '.bindings.lock'))).toBe(false);

    // Retry: re-plan against the updated file -> adds ONLY `work.one`, reports `work.two` as conflict,
    // and keeps `work.competing` and `work.preexisting` completely untouched.
    const plan2 = planKitBind({ root, kitId: fixture.id, env: { IA_HOME: emptyHome } });
    expect(plan2.additions).toEqual([{ key: 'work.one', kit: fixture.id, capability: 'cap-one' }]);
    expect(plan2.conflicts.map((c) => c.key)).toEqual(['work.two']);
    expect(plan2.wouldWrite).toBe(true);

    const retryResult = applyKitBind(plan2);
    expect(retryResult.applied).toBe(true);
    expect(retryResult.path).toBe(bindingsPath(root));
    expect(existsSync(join(root, '.ia', '.bindings.lock'))).toBe(false);

    const afterRetry = JSON.parse(readFileSync(bindingsPath(root), 'utf8')) as {
      bindings: Record<string, unknown>;
      extraRootMeta: string;
    };
    expect(afterRetry.bindings).toEqual({
      'work.preexisting': { kit: 'acme/pre-kit', capability: 'pre-cap', keep: true },
      'work.competing': { kit: 'competitor/kit', capability: 'comp-cap', note: 'concurrent-edit' },
      'work.two': { kit: 'competitor/kit', capability: 'comp-two' },
      'work.one': { kit: fixture.id, capability: 'cap-one' },
    });
    expect(afterRetry.extraRootMeta).toBe('keep-me');

    // Second retry is completely idempotent (no-op).
    const plan3 = planKitBind({ root, kitId: fixture.id, env: { IA_HOME: emptyHome } });
    expect(plan3.wouldWrite).toBe(false);
    expect(plan3.nextDoc).toBeNull();
    expect(plan3.unchanged).toEqual([{ key: 'work.one', kit: fixture.id, capability: 'cap-one' }]);
    expect(plan3.conflicts.map((c) => c.key)).toEqual(['work.two']);

    const noopResult = applyKitBind(plan3);
    expect(noopResult).toEqual({ plan: plan3, applied: false, path: null });
  });

  it('detects concurrent creation, concurrent deletion, lock drift, and held lockfile without touching competing state', () => {
    // 1. Concurrent creation when bindings.json was absent at plan time.
    const rootCreate = scratch('kit-bind-concurrent-create');
    const beforeAbsent = captureBindingsSnapshot(rootCreate);
    const createdByOther = '{"format":1,"bindings":{"work.other":{"kit":"other/k","capability":"c"}}}\n';
    const docToWrite: BindingsDocument = {
      format: 1,
      bindings: { 'work.mine': [{ kit: 'acme/k', capability: 'c' }] },
      singleKeys: new Set(['work.mine']),
      precedence: [],
      defaults: {},
      hasPrecedence: false,
      hasDefaults: false,
      extraTopLevel: {},
    };
    expect(
      catchRefusal(() =>
        writeBindingsGuarded(rootCreate, docToWrite, beforeAbsent, {
          beforeWrite: () => writeFileSync(bindingsPath(rootCreate), createdByOther, 'utf8'),
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-BINDINGS-CHANGED', exit: 3 });
    expect(readFileSync(bindingsPath(rootCreate), 'utf8')).toBe(createdByOther);
    expect(existsSync(join(rootCreate, '.ia', '.bindings.lock'))).toBe(false);

    // 2. Concurrent deletion when bindings.json existed at plan time.
    const rootDelete = scratch('kit-bind-concurrent-delete');
    putFile(bindingsPath(rootDelete), createdByOther);
    const beforePresent = captureBindingsSnapshot(rootDelete);
    expect(
      catchRefusal(() =>
        writeBindingsGuarded(rootDelete, docToWrite, beforePresent, {
          beforeWrite: () => rmSync(bindingsPath(rootDelete)),
        }),
      ),
    ).toMatchObject({ code: 'IA-CLI-BINDINGS-CHANGED', exit: 3 });
    expect(existsSync(bindingsPath(rootDelete))).toBe(false);
    expect(existsSync(join(rootDelete, '.ia', '.bindings.lock'))).toBe(false);

    // 3. Held lockfile `.ia/.bindings.lock` refuses and leaves existing lock untouched.
    const rootLocked = scratch('kit-bind-held-lock');
    const lockFile = join(rootLocked, '.ia', '.bindings.lock');
    putFile(lockFile, '{"pid":999999}\n');
    const beforeLocked = captureBindingsSnapshot(rootLocked);
    expect(catchRefusal(() => writeBindingsGuarded(rootLocked, docToWrite, beforeLocked))).toMatchObject({
      code: 'IA-CLI-BINDINGS-LOCKED',
      exit: 3,
    });
    expect(readFileSync(lockFile, 'utf8')).toBe('{"pid":999999}\n');

    // 4. Lock snapshot comparison and drift detection during applyKitBind.
    const rootDrift = scratch('kit-bind-lock-drift');
    const emptyHome = scratch('kit-bind-lock-drift-home');
    const kit = buildKitArchiveFixture({
      id: 'acme/drift-kit',
      systemName: 'drift-kit',
      iaContent: '#! ia 1.0\n\n@capability drift-cap\n',
      bindingsJson: { format: 1, recommend: { 'work.drift': { capability: 'drift-cap' } } },
    });
    writeReleaseLock(rootDrift, [kit]);
    const lockSnap1 = captureLockSnapshot(rootDrift);
    const lockSnap2 = captureLockSnapshot(rootDrift);
    expect(sameLockSnapshot(lockSnap1, lockSnap2)).toBe(true);
    expect(lockSnap1.exists).toBe(true);
    expect(lockSnap1.lockPath).toBe(resolve(rootDrift, INSTALL_PATHS.lock));

    const driftPlan = planKitBind({ root: rootDrift, kitId: kit.id, env: { IA_HOME: emptyHome } });
    // Mutate lock after planning (e.g. remove lock file).
    rmSync(join(rootDrift, INSTALL_PATHS.lock));
    const lockSnapAfter = captureLockSnapshot(rootDrift);
    expect(sameLockSnapshot(lockSnap1, lockSnapAfter)).toBe(false);

    expect(catchRefusal(() => applyKitBind(driftPlan))).toMatchObject({
      code: 'IA-CLI-BINDINGS-CHANGED',
      exit: 3,
    });
    expect(existsSync(bindingsPath(rootDrift))).toBe(false);
  });
});
