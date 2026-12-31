/**
 * Stage B / M5 CLI integration & Decision 4 acceptance tests (`apps/cli/tests/kit-cli.test.ts`):
 * - `commands.ts` / `fix.ts` action grammar (`forbids` & `owns`), `iaFix` flow derivation, and pre-FS action option guard
 * - `ia kit list` (human, `NO_COLOR`, strictly printable `--ascii`, `--json`, outside workspace, invalid `--root`)
 * - `ia kit bind` (preview/confirm/apply, conflict preservation, lossless multi-candidate/`defaults`/`precedence`/unknown
 *   fields round-trip, explicit capability/profile-checked `--replace` and `--key`, undeclared refusal, hosted
 *   no-archive message + explicit hosted refusal, `IA-CLI-BINDINGS-CHANGED` competing-edit preservation)
 * - `ia kit install [--bind] [--replace ...]` (pre-install stale lock -> `IA-DIST-STALE-PLAN` & 0 writes; pre-install
 *   stale bindings -> `IA-CLI-BINDINGS-CHANGED` & 0 writes; post-install competing edit -> competing edit preserved,
 *   `IA-CLI-INSTALLED-BUT-UNBOUND`, exact single idempotent retry `ia kit bind <kit> --apply ...` adds only approved
 *   unoccupied keys; post-install `AbortSignal` -> `IA-CLI-INSTALLED-BUT-UNBOUND`; hosted `--bind` no-archive notice)
 * - `ia kit update` (unit-aware across `release`, `collection`, `package`, and `hosted` refusal naming `--hosted`)
 * - `ia kit remove` (`release`, `hosted`, `package`, `collection` preserving `preservedDirect` shared requests &
 *   `preservedShared` deps, and `unknownCollections` fail-closed `IA-DIST-COLLECTION-UNKNOWN`)
 * - Bare `ia kit` and bare `ia install` TTY-gated picker eligibility matrix (`CI=1`, piped stdin/stdout, `TERM=dumb`,
 *   `IA_NO_CONSOLE=1`, `--json`, `--apply`), real `selectPrompt` TTY selection, Esc/Ctrl-C cancel, and `--ascii`
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  canonicalDistributionJson,
  decodeBundleManifest,
  decodeDistributionLock,
  INSTALL_PATHS,
  sha256,
} from '@inventarch/db/distribution';
import { buildArchive, verifyArchive } from '@inventarch/distribution/archive';
import { ARCHIVE_CACHE } from '@inventarch/distribution/install';
import { KIT_COLLECTIONS, serializeKitCollections } from '@inventarch/distribution/kit-collections';
import { registryAddCollection } from '@inventarch/distribution/registry-build';
import { parseArguments } from '../src/args.js';
import { findCommand } from '../src/commands.js';
import type { Context } from '../src/consumer.js';
import { Refusal } from '../src/consumer.js';
import type { DistributePromptSelect } from '../src/distribute.js';
import { runDistribute } from '../src/distribute.js';
import { actionGrammar, deriveFlow, iaFix } from '../src/fix.js';
import type { KitInstallHooks, KitPromptSelect } from '../src/kit.js';
import { runKit, runKitBindWithHooks, runKitInstallWithHooks } from '../src/kit.js';
import { bindingsPath } from '../src/kit-bind.js';
import type { KitCatalogRow } from '../src/kit-catalog.js';
import type { PromptStdin, SelectPromptOptions } from '../src/prompts.js';
import { selectPrompt } from '../src/prompts.js';
import { resolveCapabilities } from '../src/render.js';
import {
  closeHosts,
  kit as pkgKit,
  manifest as pkgManifest,
  run as pkgRun,
  workspace as pkgWorkspace,
} from './kits-package-fixture.js';
import { buildFixtureRegistry, fixtureArchive, registryOf } from './registry-fixture.js';
import { cleanup, makeHost, nextArgv, nextDefect, run, scratch } from './workspace-fixture.js';

vi.setConfig({ testTimeout: 180_000 });
afterAll(() => {
  closeHosts();
  cleanup();
}, 120_000);

const ANSI = /\u001b\[/;
const HEX = (ch: string): string => ch.repeat(64);

function put(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

function makeWorkspace(tag: string): string {
  const root = realpathSync(scratch(tag));
  mkdirSync(join(root, '.ia', 'src'), { recursive: true });
  return root;
}

function makeCommandContext(
  verb: 'kit' | 'install',
  argv: readonly string[],
  options: Parameters<typeof makeHost>[0] = {},
): { readonly context: Context; readonly prompts: string[] } {
  const prompts: string[] = [];
  const host = makeHost({ ...options, prompts });
  const command = findCommand(verb)!;
  const args = parseArguments(argv, command.grammar);
  const json = args.flag('json');
  const caps = resolveCapabilities(host.stdout, {
    ...(args.flag('color') ? { color: true } : args.flag('no-color') ? { color: false } : {}),
    ...(args.flag('ascii') ? { ascii: true } : {}),
    json,
  });
  return { context: { host, command, args, caps, json }, prompts };
}

interface BindableFixtureRelease {
  readonly id: string;
  readonly version: string;
  readonly archive: string;
  readonly manifest: string;
  readonly bytes: Buffer;
}

/**
 * Builds a real installable archive passing native admission that also carries valid `@capability` and `@agent-profile`
 * records under `agent-composition-system` plus a `bindings.json` recommendation asset.
 */
function buildBindableFixture(spec: {
  readonly id: string;
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly profiles?: readonly string[];
  readonly recommend?: Readonly<Record<string, { readonly capability: string; readonly profile?: string }>>;
}): BindableFixtureRelease {
  const base = fixtureArchive({ id: spec.id, version: spec.version });
  const verified = verifyArchive(base.bytes);
  const files = new Map<string, Uint8Array>(verified.files);

  const lines: string[] = ['#! ia 1.0', ''];
  for (const cap of spec.capabilities) {
    lines.push(`@capability ${cap}`);
    lines.push('  meaning');
    lines.push(`    says "Fixture capability ${cap}."`);
    lines.push(`    answers "When should ${cap} run?"`);
    lines.push('  execution');
    lines.push('    effects [read]');
    lines.push('');
  }
  const primaryCap = spec.capabilities[0];
  for (const profile of spec.profiles ?? []) {
    lines.push(`@agent-profile ${profile}`);
    lines.push('  meaning');
    lines.push(`    says "Fixture profile ${profile}."`);
    lines.push(`    answers "Which profile runs ${profile}?"`);
    lines.push('  composition');
    lines.push('    agent @agent public-agent-composition-system-steward');
    lines.push(`    capabilities [${primaryCap === undefined ? '' : `@capability ${primaryCap}`}]`);
    lines.push('  execution');
    lines.push('    role worker');
    lines.push('    outcomes standard');
    lines.push('    mandate-contract standard');
    lines.push('');
  }

  const recordPath = `.ia/src/systems/agent-composition-system/records/${spec.id.replace('/', '-')}-kit.ia`;
  files.set(recordPath, Buffer.from(lines.join('\n'), 'utf8'));

  if (spec.recommend !== undefined) {
    files.set(
      'bindings.json',
      Buffer.from(`${JSON.stringify({ format: 1, recommend: spec.recommend }, null, 2)}\n`, 'utf8'),
    );
  }

  const manifestFiles = [...files.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => ({
      path,
      role: (path.endsWith('.ia') ? 'source' : 'asset') as 'source' | 'asset',
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    }));

  const manifest = decodeBundleManifest({
    ...verified.manifest,
    files: manifestFiles,
  });
  const bytes = buildArchive(manifest, files);
  const checked = verifyArchive(bytes);
  return {
    id: spec.id,
    version: spec.version,
    archive: checked.archiveDigest,
    manifest: checked.manifestDigest,
    bytes: Buffer.from(bytes),
  };
}

interface MockStdin extends PassThrough {
  isTTY: boolean;
  setRawMode: ReturnType<typeof vi.fn>;
}

function makeMockStdin(isTTY = true): MockStdin {
  const stream = new PassThrough() as MockStdin;
  stream.isTTY = isTTY;
  stream.setRawMode = vi.fn();
  return stream;
}

describe('kit action grammar, forbids enforcement, and iaFix flows', () => {
  it('enforces forbids & owns in actionGrammar and derives exact flows via iaFix', () => {
    const kitSpec = findCommand('kit')!;
    expect(kitSpec.catalog).toBeUndefined();

    const optionNames = (action: string): readonly string[] =>
      actionGrammar(kitSpec, action)!.options.map((o) => o.name);

    expect(optionNames('check')).not.toContain('root');
    expect(optionNames('check')).not.toContain('apply');
    expect(optionNames('check')).not.toContain('bind');
    expect(optionNames('check')).not.toContain('package');

    expect(optionNames('list')).toContain('root');
    expect(optionNames('list')).not.toContain('apply');
    expect(optionNames('list')).not.toContain('bind');
    expect(optionNames('list')).not.toContain('package');

    expect(optionNames('install')).toEqual(
      expect.arrayContaining(['root', 'apply', 'package', 'hosted', 'archive', 'manifest', 'bind', 'replace']),
    );
    expect(optionNames('install')).not.toContain('key');
    expect(optionNames('install')).not.toContain('to');

    expect(optionNames('bind')).toEqual(
      expect.arrayContaining(['root', 'apply', 'key', 'capability', 'profile', 'replace']),
    );
    expect(optionNames('bind')).not.toContain('package');
    expect(optionNames('bind')).not.toContain('bind');

    expect(optionNames('update')).toEqual(
      expect.arrayContaining(['root', 'apply', 'to', 'package', 'registry', 'catalog', 'offline']),
    );
    expect(optionNames('update')).not.toContain('bind');
    expect(optionNames('update')).not.toContain('replace');

    expect(optionNames('remove')).toEqual(expect.arrayContaining(['root', 'apply']));
    expect(optionNames('remove')).not.toContain('package');
    expect(optionNames('remove')).not.toContain('offline');

    expect(iaFix(['kit', 'install', 'acme/x', '--bind'], 'repo').fix?.flow).toBe('preview-apply');
    expect(iaFix(['kit', 'install', '--package', '@inventarch/public-kits', '--bind'], 'repo').fix?.flow).toBe(
      'preview-apply',
    );
    expect(iaFix(['kit', 'bind', 'acme/x'], 'repo').fix?.flow).toBe('preview-apply');
    expect(iaFix(['kit', 'update', 'acme/x'], 'repo').fix?.flow).toBe('preview-apply');
    expect(
      iaFix(['kit', 'update', '@inventarch/public-kits', '--package', '@inventarch/public-kits@1.1.0'], 'repo').fix
        ?.flow,
    ).toBe('preview-apply');
    expect(iaFix(['kit', 'remove', 'acme/x'], 'repo').fix?.flow).toBe('preview-apply');
    expect(iaFix(['kit', 'list'], 'repo').fix?.flow).toBe('immediate');

    expect(deriveFlow(['kit', 'list', '--apply'])).toBeNull();
    expect(deriveFlow(['kit', 'check', '--root', '/tmp'])).toBeNull();
    expect(deriveFlow(['kit', 'bind', 'acme/x', '--package', 'foo'])).toBeNull();
  });

  it('refuses disallowed action options at exit 2 before any filesystem or workspace read', async () => {
    const missingDir = resolve(scratch('kit-usage-missing'), 'does-not-exist');
    const cases: readonly (readonly string[])[] = [
      ['kit', 'check', '--root', missingDir],
      ['kit', 'check', '--apply', '--yes'],
      ['kit', 'check', '--bind'],
      ['kit', 'list', '--apply', '--yes'],
      ['kit', 'list', '--bind'],
      ['kit', 'list', '--package', '@inventarch/public-kits'],
      ['kit', 'list', 'extra-arg'],
      ['kit', 'bind', 'acme/x', '--package', '@inventarch/public-kits'],
      ['kit', 'bind', 'acme/x', '--bind'],
      ['kit', 'bind', 'acme/x', '--offline'],
      ['kit', 'bind'],
      ['kit', 'install', 'acme/x', '--key', 'work.plan'],
      ['kit', 'install', 'acme/x', '--to', '^1.0.0'],
      ['kit', 'install', 'acme/x', '--replace', 'work.plan'],
      ['kit', 'install'],
      ['kit', 'update', 'acme/x', '--bind'],
      ['kit', 'update', 'acme/x', '--replace', 'work.plan'],
      ['kit', 'update'],
      ['kit', 'remove', 'acme/x', '--offline'],
      ['kit', 'remove', 'acme/x', '--package', '@inventarch/public-kits'],
      ['kit', 'remove'],
    ];

    for (const argv of cases) {
      const res = await run([...argv, '--json']);
      expect(res.exitCode, `${argv.join(' ')}: ${res.stdout}`).toBe(2);
      expect(JSON.parse(res.stdout), argv.join(' ')).toMatchObject({ ok: false, code: 'IA-CLI-USAGE', exit: 2 });
    }
  });
});

describe('ia kit list', () => {
  it('renders installed units, catalog, bindings/conflicts in human, strict printable --ascii, NO_COLOR, and --json', async () => {
    const root = makeWorkspace('kit-list');
    const kitA = buildBindableFixture({
      id: 'acme/alpha',
      version: '1.0.0',
      capabilities: ['plan-cap', 'ship-cap'],
      profiles: ['alpha-worker'],
      recommend: {
        'work.plan': { capability: 'plan-cap', profile: 'alpha-worker' },
        'delivery.ship': { capability: 'ship-cap' },
      },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);
    const installed = await run([
      'kit',
      'install',
      'acme/alpha',
      '--registry',
      regDir,
      '--root',
      root,
      '--apply',
      '--yes',
    ]);
    expect(installed.exitCode, installed.stderr).toBe(0);

    // Also pin a hosted kit and write a conflicting binding on work.plan.
    const hostedPin = await run([
      'kit',
      'install',
      '--hosted',
      'acme/hosted-studio@0.5.0',
      '--archive',
      HEX('1'),
      '--manifest',
      HEX('2'),
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(hostedPin.exitCode, hostedPin.stdout).toBe(0);

    put(
      bindingsPath(root),
      JSON.stringify(
        {
          format: 1,
          bindings: {
            'work.plan': { kit: 'acme/other', capability: 'other-plan' },
          },
        },
        null,
        2,
      ) + '\n',
    );

    const jsonRes = await run(['kit', 'list', '--root', root, '--json']);
    expect(jsonRes.exitCode, jsonRes.stdout).toBe(0);
    const body = JSON.parse(jsonRes.stdout) as {
      version: number;
      command: string;
      root: string;
      units: { id: string; kind: string }[];
      catalog: { id: string }[];
      bindings: { conflictCount: number; rows: { key: string }[] };
    };
    expect(body).toMatchObject({
      version: 1,
      command: 'kit list',
      root,
    });
    expect(body.units.map((u) => `${u.id}:${u.kind}`).sort()).toEqual([
      'acme/alpha:release',
      'acme/hosted-studio:hosted',
    ]);
    expect(body.catalog.some((c) => c.id === '@inventarch/public-kits')).toBe(true);
    expect(body.bindings.rows.map((r) => r.key)).toEqual(['work.plan']);
    expect(body.bindings.conflictCount).toBe(1);

    // Human output with NO_COLOR & --ascii: strictly printable ASCII, no ANSI escapes.
    const asciiRes = await run(['kit', 'list', '--root', root, '--ascii', '--no-color'], { env: { NO_COLOR: '1' } });
    expect(asciiRes.exitCode, asciiRes.stderr).toBe(0);
    expect(asciiRes.stdout).not.toMatch(ANSI);
    expect(/^[\x20-\x7e\r\n]*$/.test(asciiRes.stdout), `Non-ASCII in kit list:\n${asciiRes.stdout}`).toBe(true);
    expect(asciiRes.stdout).toContain('acme/alpha@1.0.0');
    expect(asciiRes.stdout).toContain('acme/hosted-studio@0.5.0');
    expect(asciiRes.stdout.replace(/\s+/g, ' ')).toContain('hosted kit has no local archive for recommendations');
    expect(asciiRes.stdout).toContain('work.plan');
    expect(asciiRes.stdout).toContain('@inventarch/public-kits');

    // Outside any workspace: succeeds with root: null and still lists catalog.
    const outside = scratch('kit-list-outside');
    const outsideJson = await run(['kit', 'list', '--json'], { cwd: outside });
    expect(outsideJson.exitCode, outsideJson.stdout).toBe(0);
    const outsideBody = JSON.parse(outsideJson.stdout) as { root: string | null; catalog: { id: string }[] };
    expect(outsideBody.root).toBeNull();
    expect(outsideBody.catalog.some((c) => c.id === '@inventarch/public-kits')).toBe(true);
  });
});

describe('ia kit bind', () => {
  it('preserves occupied conflicts, multi-candidate/defaults/precedence/unknown fields, verifies explicit --replace and --key, refuses undeclared/hosted, and preserves competing edits', async () => {
    const root = makeWorkspace('kit-bind-cli');
    const kitA = buildBindableFixture({
      id: 'acme/binder',
      version: '1.0.0',
      capabilities: ['plan-cap', 'ship-cap', 'alt-cap'],
      profiles: ['worker-prof'],
      recommend: {
        'work.plan': { capability: 'plan-cap', profile: 'worker-prof' },
        'delivery.ship': { capability: 'ship-cap' },
      },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);
    expect(
      (await run(['kit', 'install', 'acme/binder', '--registry', regDir, '--root', root, '--apply', '--yes'])).exitCode,
    ).toBe(0);
    expect(
      (
        await run([
          'kit',
          'install',
          '--hosted',
          'acme/hosted-only@1.0.0',
          '--archive',
          HEX('3'),
          '--manifest',
          HEX('4'),
          '--root',
          root,
          '--apply',
          '--yes',
        ])
      ).exitCode,
    ).toBe(0);

    // Existing .ia/bindings.json with occupied key, multi-candidate array, defaults, precedence, and unknown fields.
    const initialBindings = {
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/legacy', capability: 'legacy-plan', customTag: 'keep-me' },
        'knowledge.lookup': [
          { kit: 'acme/first', capability: 'cap-1', weight: 1 },
          { kit: 'acme/second', capability: 'cap-2', weight: 2 },
        ],
      },
      precedence: ['acme/first', 'acme/second'],
      defaults: {
        knowledge: { kit: 'acme/first', capability: 'cap-1', defaultMeta: { team: 'core' } },
      },
      extraTopLevel: { preserved: true },
    };
    put(bindingsPath(root), `${JSON.stringify(initialBindings, null, 2)}\n`);

    // 1. Preview surfaces conflict on work.plan and addition on delivery.ship without writing.
    const preview = await run(['kit', 'bind', 'acme/binder', '--root', root, '--json']);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      version: 1,
      command: 'kit bind',
      kitId: 'acme/binder',
      hosted: false,
      wouldWrite: true,
      applied: false,
      additions: [{ key: 'delivery.ship', kit: 'acme/binder', capability: 'ship-cap' }],
      conflicts: [{ key: 'work.plan' }],
    });
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual(initialBindings);

    // 2. Apply without --replace adds delivery.ship while preserving conflicting work.plan AND all extra fields!
    const declinedPrompts: string[] = [];
    const declined = await run(['kit', 'bind', 'acme/binder', '--root', root, '--apply'], {
      interactive: true,
      answers: [''],
      prompts: declinedPrompts,
    });
    expect(declined.exitCode).toBe(0);
    expect(declined.stdout).toContain('Nothing was applied.');
    expect(declinedPrompts.join('')).toContain('Apply these binding changes? [y/N]');
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual(initialBindings);

    const applied = await run(['kit', 'bind', 'acme/binder', '--root', root, '--apply', '--yes', '--json']);
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true, conflicts: [{ key: 'work.plan' }] });
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual({
      ...initialBindings,
      bindings: {
        ...initialBindings.bindings,
        'delivery.ship': { kit: 'acme/binder', capability: 'ship-cap' },
      },
    });

    // 3. Explicit --replace work.plan overwrites ONLY work.plan after verifying declared capability & profile!
    const replaced = await run([
      'kit',
      'bind',
      'acme/binder',
      '--replace',
      'work.plan',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(replaced.exitCode, replaced.stdout).toBe(0);
    expect(JSON.parse(replaced.stdout)).toMatchObject({
      applied: true,
      replacements: [
        { key: 'work.plan', proposed: { kit: 'acme/binder', capability: 'plan-cap', profile: 'worker-prof' } },
      ],
    });
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual({
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/binder', capability: 'plan-cap', profile: 'worker-prof' },
        'knowledge.lookup': initialBindings.bindings['knowledge.lookup'],
        'delivery.ship': { kit: 'acme/binder', capability: 'ship-cap' },
      },
      precedence: initialBindings.precedence,
      defaults: initialBindings.defaults,
      extraTopLevel: initialBindings.extraTopLevel,
    });

    // 4. Explicit --key/--capability with undeclared capability or profile refuses cleanly (0 writes).
    const beforeUndeclared = readFileSync(bindingsPath(root), 'utf8');
    const badCap = await run([
      'kit',
      'bind',
      'acme/binder',
      '--key',
      'work.custom',
      '--capability',
      'ghost-cap',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(badCap.exitCode).toBe(3);
    expect(JSON.parse(badCap.stdout)).toMatchObject({ code: 'IA-CLI-BIND-UNDECLARED' });
    const badProf = await run([
      'kit',
      'bind',
      'acme/binder',
      '--key',
      'work.custom',
      '--capability',
      'alt-cap',
      '--profile',
      'ghost-prof',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(badProf.exitCode).toBe(3);
    expect(JSON.parse(badProf.stdout)).toMatchObject({ code: 'IA-CLI-BIND-UNDECLARED' });
    expect(readFileSync(bindingsPath(root), 'utf8')).toBe(beforeUndeclared);

    // 5. Hosted kit never fabricates recommendations, and refuses explicit --key.
    const hostedPreview = await run(['kit', 'bind', 'acme/hosted-only', '--root', root, '--json']);
    expect(hostedPreview.exitCode, hostedPreview.stdout).toBe(0);
    expect(JSON.parse(hostedPreview.stdout)).toMatchObject({
      hosted: true,
      warning: 'hosted kit has no local archive for recommendations',
      additions: [],
      wouldWrite: false,
      applied: false,
    });
    const hostedExplicit = await run([
      'kit',
      'bind',
      'acme/hosted-only',
      '--key',
      'work.plan',
      '--capability',
      'plan-cap',
      '--root',
      root,
      '--json',
    ]);
    expect(hostedExplicit.exitCode).toBe(3);
    expect(JSON.parse(hostedExplicit.stdout)).toMatchObject({ code: 'IA-CLI-HOSTED-NO-CAPABILITY-SOURCE' });

    // 6. Concurrent edit during write -> IA-CLI-BINDINGS-CHANGED preserving competing edit!
    const competingDoc = {
      format: 1,
      bindings: {
        'work.competing': { kit: 'acme/human', capability: 'human-cap', note: 'do-not-clobber' },
      },
    };
    const { context } = makeCommandContext('kit', [
      'bind',
      'acme/binder',
      '--key',
      'work.extra',
      '--capability',
      'alt-cap',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    let caught: unknown;
    try {
      await runKitBindWithHooks(context, {
        beforeWrite: () => {
          put(bindingsPath(root), `${JSON.stringify(competingDoc, null, 2)}\n`);
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Refusal);
    expect((caught as Refusal).code).toBe('IA-CLI-BINDINGS-CHANGED');
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual(competingDoc);
  });
});

describe('ia kit install --bind two-phase concurrency and safety', () => {
  it('refuses with IA-DIST-STALE-PLAN and 0 writes when lock changes before install apply', async () => {
    const root = makeWorkspace('kit-install-stale-lock');
    const kitA = buildBindableFixture({
      id: 'acme/first',
      version: '1.0.0',
      capabilities: ['cap-a'],
      recommend: { 'work.a': { capability: 'cap-a' } },
    });
    const kitB = buildBindableFixture({
      id: 'acme/second',
      version: '1.0.0',
      capabilities: ['cap-b'],
      recommend: { 'work.b': { capability: 'cap-b' } },
    });
    const regDir = registryOf([
      [{ id: kitA.id, version: kitA.version }, kitA],
      [{ id: kitB.id, version: kitB.version }, kitB],
    ]);

    const { context } = makeCommandContext('kit', [
      'install',
      'acme/first',
      '--registry',
      regDir,
      '--bind',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);

    const competingLock = canonicalDistributionJson(
      decodeDistributionLock({ formatVersion: 1, engine: '^0.1.0', requests: [], packages: [] }),
    );
    const hooks: KitInstallHooks = {
      beforeInstallApply: () => {
        put(join(root, INSTALL_PATHS.lock), competingLock);
      },
    };

    let caught: unknown;
    try {
      await runKitInstallWithHooks(context, hooks);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Refusal);
    const refusal = caught as Refusal;
    expect(refusal.code).toBe('IA-DIST-STALE-PLAN');
    expect(refusal.exit).toBe(3);
    expect(nextDefect(refusal.next!)).toBeNull();
    // Zero writes: competing lock untouched, no active pointer, no bindings file!
    expect(readFileSync(join(root, INSTALL_PATHS.lock), 'utf8')).toBe(competingLock);
    expect(existsSync(join(root, INSTALL_PATHS.active))).toBe(false);
    expect(existsSync(bindingsPath(root))).toBe(false);
  });

  it('refuses with IA-CLI-BINDINGS-CHANGED and 0 writes when bindings change before install apply', async () => {
    const root = makeWorkspace('kit-install-stale-bindings');
    const kitA = buildBindableFixture({
      id: 'acme/alpha',
      version: '1.0.0',
      capabilities: ['cap-a'],
      recommend: { 'work.a': { capability: 'cap-a' } },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);

    const { context } = makeCommandContext('kit', [
      'install',
      'acme/alpha',
      '--registry',
      regDir,
      '--bind',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);

    const competingBindings = {
      format: 1,
      bindings: { 'work.a': { kit: 'acme/human', capability: 'manual' } },
    };
    let caught: unknown;
    try {
      await runKitInstallWithHooks(context, {
        beforeInstallApply: () => {
          put(bindingsPath(root), `${JSON.stringify(competingBindings, null, 2)}\n`);
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Refusal);
    const refusal = caught as Refusal;
    expect(refusal.code).toBe('IA-CLI-BINDINGS-CHANGED');
    expect(refusal.exit).toBe(3);
    expect(nextDefect(refusal.next!)).toBeNull();
    // Zero writes: lock NOT written, active NOT written, competing bindings preserved!
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(false);
    expect(existsSync(join(root, INSTALL_PATHS.active))).toBe(false);
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual(competingBindings);
  });

  it('preserves post-install competing edits, reports IA-CLI-INSTALLED-BUT-UNBOUND, and exact retry adds only approved keys idempotently', async () => {
    for (const stage of ['afterInstallBeforeBind', 'beforeBindingsWrite'] as const) {
      const root = makeWorkspace(`kit-install-competing-${stage}`);
      const kitMulti = buildBindableFixture({
        id: 'acme/multi',
        version: '1.0.0',
        capabilities: ['plan-cap', 'ship-cap'],
        profiles: ['multi-worker'],
        recommend: {
          'work.plan': { capability: 'plan-cap', profile: 'multi-worker' },
          'delivery.ship': { capability: 'ship-cap' },
        },
      });
      const regDir = registryOf([[{ id: kitMulti.id, version: kitMulti.version }, kitMulti]]);

      const competingBindings = {
        format: 1,
        bindings: {
          'work.plan': { kit: 'acme/competing', capability: 'their-plan', owner: 'human' },
          'work.custom': { kit: 'acme/competing', capability: 'custom-cap' },
        },
      };
      const competingText = `${JSON.stringify(competingBindings, null, 2)}\n`;

      const { context } = makeCommandContext('kit', [
        'install',
        'acme/multi',
        '--registry',
        regDir,
        '--bind',
        '--root',
        root,
        '--apply',
        '--yes',
        '--json',
      ]);

      let caught: unknown;
      try {
        await runKitInstallWithHooks(context, {
          ...(stage === 'afterInstallBeforeBind'
            ? {
                afterInstallBeforeBind: () => {
                  put(bindingsPath(root), competingText);
                },
              }
            : {
                beforeBindingsWrite: () => {
                  put(bindingsPath(root), competingText);
                },
              }),
        });
      } catch (error) {
        caught = error;
      }

      expect(caught, stage).toBeInstanceOf(Refusal);
      const refusal = caught as Refusal;
      expect(refusal.code, stage).toBe('IA-CLI-INSTALLED-BUT-UNBOUND');
      expect(refusal.exit, stage).toBe(3);
      expect(refusal.where, stage).toEqual({ path: '.ia/bindings.json' });
      expect(nextDefect(refusal.next!), stage).toBeNull();
      expect(refusal.details, stage).toMatchObject({
        phase: 'installed-but-unbound',
        competingEditPreserved: true,
        causeCode: 'IA-CLI-BINDINGS-CHANGED',
        unbound: ['acme/multi'],
      });
      const details = refusal.details as { readonly retryCommand: string };
      expect(details.retryCommand, stage).toContain('ia kit bind acme/multi --apply');

      // Phase 1 committed lock AND competing edit was left byte-for-byte untouched!
      expect(existsSync(join(root, INSTALL_PATHS.lock)), stage).toBe(true);
      expect(readFileSync(bindingsPath(root), 'utf8'), stage).toBe(competingText);

      // Run exact retry command from refusal.next!
      const retryArgv = nextArgv(refusal.next!);
      expect(retryArgv.slice(0, 3), stage).toEqual(['kit', 'bind', 'acme/multi']);
      const retried = await run([...retryArgv, '--json']);
      expect(retried.exitCode, `${stage}: ${retried.stdout}`).toBe(0);
      expect(JSON.parse(retried.stdout), stage).toMatchObject({
        applied: true,
        additions: [{ key: 'delivery.ship', kit: 'acme/multi', capability: 'ship-cap' }],
        conflicts: [{ key: 'work.plan' }],
      });

      // Competing keys (with custom field) untouched; ONLY approved unoccupied key delivery.ship added!
      const afterRetry = JSON.parse(readFileSync(bindingsPath(root), 'utf8'));
      expect(afterRetry, stage).toEqual({
        format: 1,
        bindings: {
          'work.plan': { kit: 'acme/competing', capability: 'their-plan', owner: 'human' },
          'work.custom': { kit: 'acme/competing', capability: 'custom-cap' },
          'delivery.ship': { kit: 'acme/multi', capability: 'ship-cap' },
        },
      });

      // Idempotent second retry writes nothing and keeps identical file.
      const beforeSecond = readFileSync(bindingsPath(root), 'utf8');
      const secondRetry = await run([...retryArgv, '--json']);
      expect(secondRetry.exitCode, stage).toBe(0);
      expect(JSON.parse(secondRetry.stdout), stage).toMatchObject({
        applied: false,
        wouldWrite: false,
        unchanged: [{ key: 'delivery.ship' }],
        conflicts: [{ key: 'work.plan' }],
      });
      expect(readFileSync(bindingsPath(root), 'utf8'), stage).toBe(beforeSecond);
    }
  });

  it('reports IA-CLI-INSTALLED-BUT-UNBOUND when AbortSignal fires after Phase 1 commit', async () => {
    const root = makeWorkspace('kit-install-phase2-abort');
    const kitA = buildBindableFixture({
      id: 'acme/abortable',
      version: '1.0.0',
      capabilities: ['cap-a'],
      recommend: { 'work.a': { capability: 'cap-a' } },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);
    const controller = new AbortController();

    const { context } = makeCommandContext(
      'kit',
      ['install', 'acme/abortable', '--registry', regDir, '--bind', '--root', root, '--apply', '--yes', '--json'],
      { signal: controller.signal },
    );

    let caught: unknown;
    try {
      await runKitInstallWithHooks(context, {
        afterInstallBeforeBind: () => {
          controller.abort();
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Refusal);
    const refusal = caught as Refusal;
    expect(refusal.code).toBe('IA-CLI-INSTALLED-BUT-UNBOUND');
    expect(refusal.details).toMatchObject({
      phase: 'installed-but-unbound',
      causeCode: 'IA-CLI-INTERRUPTED',
      competingEditPreserved: true,
    });
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(true);
    expect(existsSync(bindingsPath(root))).toBe(false);
  });

  it('previews, confirms once, installs and binds verified recommendations with --bind and explicit --replace', async () => {
    const root = makeWorkspace('kit-install-bind-happy');
    const kitA = buildBindableFixture({
      id: 'acme/happy',
      version: '1.0.0',
      capabilities: ['plan-cap', 'ship-cap'],
      profiles: ['happy-worker'],
      recommend: {
        'work.plan': { capability: 'plan-cap', profile: 'happy-worker' },
        'delivery.ship': { capability: 'ship-cap' },
      },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);

    const existingBindings = {
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/prior', capability: 'prior-plan' },
      },
      extraMeta: 'keep',
    };
    put(bindingsPath(root), `${JSON.stringify(existingBindings, null, 2)}\n`);

    // 1. Preview shows both lock and binding intent without writing.
    const preview = await run([
      'kit',
      'install',
      'acme/happy',
      '--registry',
      regDir,
      '--bind',
      '--root',
      root,
      '--json',
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      command: 'kit install',
      bind: {
        requested: true,
        additions: [{ key: 'delivery.ship', kit: 'acme/happy', capability: 'ship-cap' }],
        conflicts: [{ key: 'work.plan' }],
        wouldWrite: true,
        applied: false,
      },
    });
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(false);

    // 2. Decline §2.0 confirmation writes zero files.
    const declinedPrompts: string[] = [];
    const declined = await run(
      ['kit', 'install', 'acme/happy', '--registry', regDir, '--bind', '--root', root, '--apply'],
      {
        interactive: true,
        answers: ['n'],
        prompts: declinedPrompts,
      },
    );
    expect(declined.exitCode).toBe(0);
    expect(declined.stdout).toContain('Nothing was applied.');
    expect(declinedPrompts.join('')).toContain('Apply these changes? [y/N]');
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(false);

    // 3. Confirm with 'y' installs lock AND binds delivery.ship while preserving conflicting work.plan + extraMeta.
    const applied = await run(
      ['kit', 'install', 'acme/happy', '--registry', regDir, '--bind', '--root', root, '--apply'],
      { interactive: true, answers: ['y'] },
    );
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(true);
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual({
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/prior', capability: 'prior-plan' },
        'delivery.ship': { kit: 'acme/happy', capability: 'ship-cap' },
      },
      extraMeta: 'keep',
    });

    // 4. Re-running with explicit --replace work.plan replaces work.plan while keeping extraMeta!
    const replaced = await run([
      'kit',
      'install',
      'acme/happy',
      '--registry',
      regDir,
      '--bind',
      '--replace',
      'work.plan',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(replaced.exitCode, replaced.stdout).toBe(0);
    expect(JSON.parse(replaced.stdout).bind).toMatchObject({
      applied: true,
      replacements: [
        { key: 'work.plan', proposed: { kit: 'acme/happy', capability: 'plan-cap', profile: 'happy-worker' } },
      ],
    });
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8'))).toEqual({
      format: 1,
      bindings: {
        'work.plan': { kit: 'acme/happy', capability: 'plan-cap', profile: 'happy-worker' },
        'delivery.ship': { kit: 'acme/happy', capability: 'ship-cap' },
      },
      extraMeta: 'keep',
    });
  });

  it('installs hosted pin with --bind without fabricating recommendations', async () => {
    const root = makeWorkspace('kit-install-hosted-bind');
    const res = await run([
      'kit',
      'install',
      '--hosted',
      'acme/hosted@1.0.0',
      '--archive',
      HEX('5'),
      '--manifest',
      HEX('6'),
      '--bind',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(res.exitCode, res.stdout).toBe(0);
    const body = JSON.parse(res.stdout);
    expect(body.applied.status).toBe('installed');
    expect(body.bind).toMatchObject({
      requested: true,
      hostedSkipped: [{ kitId: 'acme/hosted', warning: 'hosted kit has no local archive for recommendations' }],
      additions: [],
      wouldWrite: false,
      applied: false,
    });
    expect(existsSync(bindingsPath(root))).toBe(false);
  });
});

describe('ia kit update and ia kit remove across all 4 unit kinds', () => {
  it('updates release, collection, and package units and refuses hosted updates naming --hosted replacement', async () => {
    const regDir = buildFixtureRegistry([
      { id: 'acme/x', version: '1.0.0' },
      { id: 'acme/x', version: '2.0.0' },
      { id: 'acme/y', version: '1.0.0' },
      { id: 'acme/z', version: '1.0.0' },
    ]);
    registryAddCollection(regDir, 'kit', {
      format: 'ia.registry-kit.v1',
      id: 'acme/suite',
      releases: [
        {
          version: '1.0.0',
          withdrawn: false,
          distributions: [
            { id: 'acme/x', range: '^1.0.0' },
            { id: 'acme/y', range: '^1.0.0' },
          ],
        },
        {
          version: '2.0.0',
          withdrawn: false,
          distributions: [
            { id: 'acme/x', range: '^2.0.0' },
            { id: 'acme/y', range: '^1.0.0' },
            { id: 'acme/z', range: '^1.0.0' },
          ],
        },
      ],
    });

    // 1. Release update
    const relRoot = makeWorkspace('kit-update-release');
    expect(
      (await run(['kit', 'install', 'acme/x@1.0.0', '--registry', regDir, '--root', relRoot, '--apply', '--yes']))
        .exitCode,
    ).toBe(0);
    const updRel = await run([
      'kit',
      'update',
      'acme/x',
      '--to',
      '^2.0.0',
      '--registry',
      regDir,
      '--root',
      relRoot,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(updRel.exitCode, updRel.stdout).toBe(0);
    expect(JSON.parse(updRel.stdout)).toMatchObject({ command: 'kit update', unitKind: 'release', unitId: 'acme/x' });
    const relLock = decodeDistributionLock(JSON.parse(readFileSync(join(relRoot, INSTALL_PATHS.lock), 'utf8')));
    expect(relLock.packages.find((p) => p.id === 'acme/x')?.version).toBe('2.0.0');

    // 2. Collection update
    const colRoot = makeWorkspace('kit-update-collection');
    expect(
      (await run(['kit', 'install', 'acme/suite@1.0.0', '--registry', regDir, '--root', colRoot, '--apply', '--yes']))
        .exitCode,
    ).toBe(0);
    const updCol = await run([
      'kit',
      'update',
      'acme/suite',
      '--to',
      '2.0.0',
      '--registry',
      regDir,
      '--root',
      colRoot,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(updCol.exitCode, updCol.stdout).toBe(0);
    expect(JSON.parse(updCol.stdout)).toMatchObject({
      command: 'kit update',
      unitKind: 'collection',
      unitId: 'acme/suite',
    });
    const colLock = decodeDistributionLock(JSON.parse(readFileSync(join(colRoot, INSTALL_PATHS.lock), 'utf8')));
    expect(colLock.packages.find((p) => p.id === 'acme/x')?.version).toBe('2.0.0');
    expect(colLock.packages.find((p) => p.id === 'acme/z')?.version).toBe('1.0.0');

    // 3. Hosted update refusal names --hosted replacement
    expect(
      (
        await run([
          'kit',
          'install',
          '--hosted',
          'acme/studio@0.5.0',
          '--archive',
          HEX('7'),
          '--manifest',
          HEX('8'),
          '--root',
          relRoot,
          '--apply',
          '--yes',
        ])
      ).exitCode,
    ).toBe(0);
    const updHosted = await run(['kit', 'update', 'acme/studio', '--to', '0.6.0', '--root', relRoot, '--json']);
    expect(updHosted.exitCode).toBe(3);
    const hostedBody = JSON.parse(updHosted.stdout) as { code: string; next: string };
    expect(hostedBody.code).toBe('IA-DIST-INPUT-INVALID');
    expect(hostedBody.next).toContain(
      'ia kit install --hosted acme/studio@0.6.0 --archive <sha256> --manifest <sha256>',
    );

    // 4. Package update & remove via real fake-npm fixture
    const { root: pRoot, env: pEnv } = await pkgWorkspace();
    const pkgInstall = await pkgRun(
      ['kit', 'install', '--package', `${pkgManifest.name}@1.0.0`, '--root', pRoot, '--apply', '--yes', '--json'],
      { env: pEnv },
    );
    expect(pkgInstall.exitCode, pkgInstall.stdout).toBe(0);
    const pkgUpdate = await pkgRun(
      ['kit', 'update', pkgManifest.name, '--package', `${pkgManifest.name}@1.0.0`, '--root', pRoot, '--json'],
      { env: pEnv },
    );
    expect(pkgUpdate.exitCode, pkgUpdate.stdout).toBe(0);
    expect(JSON.parse(pkgUpdate.stdout)).toMatchObject({
      command: 'kit update',
      unitKind: 'package',
      unitId: pkgManifest.name,
    });

    // Remove npm package unit: removes package kit while preserving shared inventarch/language dependency!
    const pkgRemovePreview = await pkgRun(['kit', 'remove', pkgManifest.name, '--root', pRoot, '--json'], {
      env: pEnv,
    });
    expect(pkgRemovePreview.exitCode, pkgRemovePreview.stdout).toBe(0);
    expect(JSON.parse(pkgRemovePreview.stdout)).toMatchObject({
      command: 'kit remove',
      unitKind: 'package',
      unitId: pkgManifest.name,
      removedMembers: [pkgKit.id],
      preservedShared: ['inventarch/language'],
    });
    const pkgRemoved = await pkgRun(
      ['kit', 'remove', pkgManifest.name, '--root', pRoot, '--apply', '--yes', '--json'],
      { env: pEnv },
    );
    expect(pkgRemoved.exitCode, pkgRemoved.stdout).toBe(0);
    const afterPkgLock = decodeDistributionLock(JSON.parse(readFileSync(join(pRoot, INSTALL_PATHS.lock), 'utf8')));
    expect(afterPkgLock.entries ?? []).toEqual([]);
    expect(afterPkgLock.packages.some((p) => p.id === 'inventarch/language')).toBe(true);
  });

  it('removes release, hosted, and collection (preserving shared direct requests) and fails closed on unknownCollections', async () => {
    const regDir = buildFixtureRegistry([
      { id: 'acme/x', version: '1.0.0' },
      { id: 'acme/y', version: '1.0.0' },
      { id: 'acme/solo', version: '1.0.0' },
    ]);
    registryAddCollection(regDir, 'kit', {
      format: 'ia.registry-kit.v1',
      id: 'acme/suite',
      releases: [
        {
          version: '1.0.0',
          withdrawn: false,
          distributions: [
            { id: 'acme/x', range: '^1.0.0' },
            { id: 'acme/y', range: '^1.0.0' },
          ],
        },
      ],
    });

    const root = makeWorkspace('kit-remove-units');
    // Install acme/x directly FIRST, then install collection acme/suite (shares acme/x + adds exclusive acme/y),
    // plus a standalone release acme/solo and a hosted kit acme/remote.
    expect(
      (await run(['kit', 'install', 'acme/x@^1.0.0', '--registry', regDir, '--root', root, '--apply', '--yes']))
        .exitCode,
    ).toBe(0);
    expect(
      (await run(['kit', 'install', 'acme/suite@1.0.0', '--registry', regDir, '--root', root, '--apply', '--yes']))
        .exitCode,
    ).toBe(0);
    expect(
      (await run(['kit', 'install', 'acme/solo', '--registry', regDir, '--root', root, '--apply', '--yes'])).exitCode,
    ).toBe(0);
    expect(
      (
        await run([
          'kit',
          'install',
          '--hosted',
          'acme/remote@1.0.0',
          '--archive',
          HEX('a'),
          '--manifest',
          HEX('b'),
          '--root',
          root,
          '--apply',
          '--yes',
        ])
      ).exitCode,
    ).toBe(0);

    // 1. Remove collection acme/suite: removes exclusive acme/y, PRESERVES direct request acme/x!
    const colPreview = await run(['kit', 'remove', 'acme/suite', '--root', root, '--json']);
    expect(colPreview.exitCode, colPreview.stdout).toBe(0);
    expect(JSON.parse(colPreview.stdout)).toMatchObject({
      command: 'kit remove',
      unitKind: 'collection',
      unitId: 'acme/suite',
      removedMembers: ['acme/y'],
      preservedDirect: ['acme/x'],
      writesCollections: true,
    });

    // Decline on interactive TTY writes nothing.
    const declined = await run(['kit', 'remove', 'acme/suite', '--root', root, '--apply'], {
      interactive: true,
      answers: ['n'],
    });
    expect(declined.exitCode).toBe(0);
    expect(declined.stdout).toContain('Nothing was applied.');
    expect(existsSync(join(root, KIT_COLLECTIONS))).toBe(true);

    // Apply removal.
    const colRemoved = await run(['kit', 'remove', 'acme/suite', '--root', root, '--apply', '--yes', '--json']);
    expect(colRemoved.exitCode, colRemoved.stdout).toBe(0);
    const lockAfterCol = decodeDistributionLock(JSON.parse(readFileSync(join(root, INSTALL_PATHS.lock), 'utf8')));
    expect(lockAfterCol.requests.map((r) => r.id)).toContain('acme/x');
    expect(lockAfterCol.requests.map((r) => r.id)).not.toContain('acme/y');
    expect(lockAfterCol.packages.map((p) => p.id)).toContain('acme/x');
    expect(lockAfterCol.packages.map((p) => p.id)).not.toContain('acme/y');
    expect(existsSync(join(root, KIT_COLLECTIONS))).toBe(false);

    // 2. Remove hosted unit acme/remote.
    const hostedRemoved = await run(['kit', 'remove', 'acme/remote', '--root', root, '--apply', '--yes', '--json']);
    expect(hostedRemoved.exitCode, hostedRemoved.stdout).toBe(0);
    expect(JSON.parse(hostedRemoved.stdout)).toMatchObject({ unitKind: 'hosted', removedMembers: ['acme/remote'] });

    // 3. Remove release unit acme/solo.
    const relRemoved = await run(['kit', 'remove', 'acme/solo', '--root', root, '--apply', '--yes', '--json']);
    expect(relRemoved.exitCode, relRemoved.stdout).toBe(0);
    expect(JSON.parse(relRemoved.stdout)).toMatchObject({ unitKind: 'release', removedMembers: ['acme/solo'] });

    // 4. Fail closed on unknownCollections (`IA-DIST-COLLECTION-UNKNOWN`, 0 writes).
    const lockBytes = readFileSync(join(root, INSTALL_PATHS.lock));
    const lockSha = createHash('sha256').update(lockBytes).digest('hex');
    put(
      join(root, KIT_COLLECTIONS),
      serializeKitCollections({
        format: 'ia-kit-collections-1',
        lock: lockSha,
        collections: [],
        unknown: [{ id: 'acme/mystery', members: ['acme/x'] }],
      }),
    );
    const unknownRes = await run(['kit', 'remove', 'acme/mystery', '--root', root, '--apply', '--yes', '--json']);
    expect(unknownRes.exitCode).toBe(3);
    expect(JSON.parse(unknownRes.stdout)).toMatchObject({ ok: false, code: 'IA-DIST-COLLECTION-UNKNOWN' });
    expect(readFileSync(join(root, INSTALL_PATHS.lock))).toEqual(lockBytes);
  });
});

describe('bare ia kit and bare ia install TTY-gated picker matrix and interactive flows', () => {
  it('NEVER launches a picker and exits 2 under CI, piped stdin/stdout, TERM=dumb, IA_NO_CONSOLE=1, --json, or --apply', async () => {
    const root = makeWorkspace('kit-picker-ineligible');
    const matrix: readonly {
      readonly name: string;
      readonly extraArgv?: readonly string[];
      readonly opts: Parameters<typeof makeHost>[0];
    }[] = [
      { name: 'CI=1', opts: { cwd: root, env: { CI: '1' }, isTTY: true, interactive: true } },
      { name: 'CI=true', opts: { cwd: root, env: { CI: 'true' }, isTTY: true, interactive: true } },
      { name: 'piped stdin', opts: { cwd: root, isTTY: true, interactive: false } },
      { name: 'piped stdout', opts: { cwd: root, isTTY: false, interactive: true } },
      { name: 'both piped', opts: { cwd: root, isTTY: false, interactive: false } },
      { name: 'TERM=dumb', opts: { cwd: root, env: { TERM: 'dumb' }, isTTY: true, interactive: true } },
      { name: 'IA_NO_CONSOLE=1', opts: { cwd: root, env: { IA_NO_CONSOLE: '1' }, isTTY: true, interactive: true } },
      { name: '--json on TTY', extraArgv: ['--json'], opts: { cwd: root, isTTY: true, interactive: true } },
      {
        name: '--apply --yes on TTY',
        extraArgv: ['--apply', '--yes'],
        opts: { cwd: root, isTTY: true, interactive: true },
      },
    ];

    for (const scenario of matrix) {
      const extra = scenario.extraArgv ?? [];

      // Bare `ia kit`
      const kitResult = await run(['kit', ...extra], scenario.opts);
      expect(kitResult.exitCode, `ia kit (${scenario.name})`).toBe(2);
      const kitSpy = vi.fn();
      const { context: kitCtx } = makeCommandContext('kit', extra, scenario.opts);
      await expect(runKit(kitCtx, { select: kitSpy }), `runKit (${scenario.name})`).rejects.toThrow();
      expect(kitSpy, `runKit spy (${scenario.name})`).not.toHaveBeenCalled();

      // Bare `ia install`
      const instResult = await run(['install', ...extra], scenario.opts);
      expect(instResult.exitCode, `ia install (${scenario.name})`).toBe(2);
      const instSpy = vi.fn();
      const { context: instCtx } = makeCommandContext('install', extra, scenario.opts);
      await expect(
        runDistribute('install', { select: instSpy })(instCtx),
        `runDistribute (${scenario.name})`,
      ).rejects.toThrow();
      expect(instSpy, `runDistribute spy (${scenario.name})`).not.toHaveBeenCalled();
    }
  });

  it('runs interactive TTY selection and Esc/Ctrl-C cancel for bare ia kit without silent writes', async () => {
    const root = makeWorkspace('kit-picker-tty');
    const kitA = buildBindableFixture({
      id: 'acme/interactive',
      version: '1.0.0',
      capabilities: ['cap-one'],
      recommend: { 'work.one': { capability: 'cap-one' } },
    });
    const regDir = registryOf([[{ id: kitA.id, version: kitA.version }, kitA]]);
    expect(
      (await run(['kit', 'install', 'acme/interactive', '--registry', regDir, '--root', root, '--apply', '--yes']))
        .exitCode,
    ).toBe(0);

    // 1. Real selectPrompt with mock TTY stdin: press Enter (selects installed acme/interactive) -> Enter (Bind recommendations),
    // then decline confirmation with bare Enter -> 0 writes!
    const stdin1 = makeMockStdin(true);
    const stderr1: string[] = [];
    const realSelect1: KitPromptSelect = (opts) =>
      selectPrompt({
        ...opts,
        stdin: stdin1 as unknown as PromptStdin,
        write: (t) => stderr1.push(t),
        escapeTimeoutMs: 10,
      });
    const declined = makeCommandContext('kit', ['--root', root, '--ascii'], {
      cwd: root,
      isTTY: true,
      interactive: true,
      answers: [''],
    });
    const p1 = runKit(declined.context, { select: realSelect1 });
    // First prompt (kit), then second prompt (action)
    setTimeout(() => stdin1.write('\r'), 5);
    setTimeout(() => stdin1.write('\r'), 30);
    const res1 = await p1;
    expect(res1.exitCode).toBe(0);
    expect(res1.stdout).toContain('Nothing was applied.');
    expect(existsSync(bindingsPath(root))).toBe(false);
    // Strict printable ASCII in stderr menu under --ascii (strip CSI escapes).
    const plainStderr = stderr1.join('').replace(/\x1b\[[?0-9;]*[A-Za-z]/g, '');
    expect(/^[\x20-\x7e\r\n]*$/.test(plainStderr), `Non-ASCII in kit picker: ${plainStderr}`).toBe(true);

    // 2. Confirm with 'y' -> writes bindings!
    const stdin2 = makeMockStdin(true);
    const realSelect2: KitPromptSelect = (opts) =>
      selectPrompt({ ...opts, stdin: stdin2 as unknown as PromptStdin, write: () => {}, escapeTimeoutMs: 10 });
    const confirmed = makeCommandContext('kit', ['--root', root], {
      cwd: root,
      isTTY: true,
      interactive: true,
      answers: ['y'],
    });
    const p2 = runKit(confirmed.context, { select: realSelect2 });
    setTimeout(() => stdin2.write('\r'), 5);
    setTimeout(() => stdin2.write('\r'), 30);
    const res2 = await p2;
    expect(res2.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(bindingsPath(root), 'utf8')).bindings).toEqual({
      'work.one': { kit: 'acme/interactive', capability: 'cap-one' },
    });

    // 3. Esc and Ctrl-C cancel cleanly with exit 0 and no changes.
    for (const key of ['\x1b', '\x03'] as const) {
      const stdinCancel = makeMockStdin(true);
      const cancelSelect: KitPromptSelect = (opts) =>
        selectPrompt({ ...opts, stdin: stdinCancel as unknown as PromptStdin, write: () => {}, escapeTimeoutMs: 10 });
      const { context } = makeCommandContext('kit', ['--root', root], {
        cwd: root,
        isTTY: true,
        interactive: true,
      });
      const promise = runKit(context, { select: cancelSelect });
      setTimeout(() => stdinCancel.write(key), 5);
      const res = await promise;
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('Cancelled. Nothing was changed.');
    }
  });

  it('runs interactive TTY catalog preview and Esc/Ctrl-C cancel for bare ia install without ever writing lock', async () => {
    const root = makeWorkspace('install-picker-tty');
    const kitA = buildBindableFixture({
      id: 'acme/cached-kit',
      version: '1.0.0',
      capabilities: ['cap-cache'],
    });
    // Place the archive in the workspace cache so collectKitsView discovers it offline!
    put(join(root, ARCHIVE_CACHE, `${kitA.archive}.ia.tgz`), kitA.bytes);

    // 1. Select the cached kit via real selectPrompt on mock TTY stdin -> previews plan, NEVER writes lock!
    const stdin1 = makeMockStdin(true);
    const stderr1: string[] = [];
    const selectCached: DistributePromptSelect = async <T>(opts: SelectPromptOptions<T>): Promise<T | null> => {
      // Find index of acme/cached-kit in catalog items so we drive real selectPrompt to it.
      const idx = opts.items.findIndex((i) => (i.value as unknown as KitCatalogRow).id === 'acme/cached-kit');
      expect(idx).toBeGreaterThanOrEqual(0);
      const promise = selectPrompt({
        ...opts,
        stdin: stdin1 as unknown as PromptStdin,
        write: (t) => stderr1.push(t),
        escapeTimeoutMs: 10,
      });
      setTimeout(() => {
        for (let step = 0; step < idx; step += 1) stdin1.write('\x1b[B');
        stdin1.write('\r');
      }, 5);
      return promise;
    };

    const { context } = makeCommandContext('install', ['--root', root], {
      cwd: root,
      isTTY: true,
      interactive: true,
    });
    const preview = await runDistribute('install', { select: selectCached })(context);
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('This is a preview. Nothing has been written.');
    expect(preview.stdout).toContain('acme/cached-kit');
    expect(stderr1.join('')).toContain('Select a kit or package to preview');
    // Strictly preview-only: zero writes to lock or active!
    expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(false);
    expect(existsSync(join(root, INSTALL_PATHS.active))).toBe(false);

    // 2. Esc and Ctrl-C cancel cleanly with exit 0 and 0 writes.
    for (const key of ['\x1b', '\x03'] as const) {
      const stdinCancel = makeMockStdin(true);
      const cancelSelect: DistributePromptSelect = (opts) =>
        selectPrompt({ ...opts, stdin: stdinCancel as unknown as PromptStdin, write: () => {}, escapeTimeoutMs: 10 });
      const { context: cancelCtx } = makeCommandContext('install', ['--root', root], {
        cwd: root,
        isTTY: true,
        interactive: true,
      });
      const promise = runDistribute('install', { select: cancelSelect })(cancelCtx);
      setTimeout(() => stdinCancel.write(key), 5);
      const res = await promise;
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('Cancelled. Nothing was changed.');
      expect(existsSync(join(root, INSTALL_PATHS.lock))).toBe(false);
    }
  });
});
