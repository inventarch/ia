/**
 * `ia floor` and the minimum `ia pack` enforces: the lowest `inventarch/language` base a kit's `.ia/src` records need,
 * the feature that sets it, how the kit's declared range compares with it, and (`--verify`) the proof on every carried
 * base from it to the newest.
 *
 * The kits here are written by this file, except the `--verify` one: the published `ia-kb` fixture kit the door's
 * method goldens use (`apps/mcp-door/tests/fixtures/method/plugin.json.gz`), locked on the published 3.2.0 base and
 * declaring `^3.2.0`. An agent profile's `execution.effort` field first appeared in 3.1.0.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, expect, it } from 'vitest';
import { provenFloor } from '../src/floor.js';
import { cleanup, cli, DESCRIPTOR, ownWord, repository, run, scratch, writeSource } from './workspace-fixture.js';

afterAll(() => cleanup());

const LANGUAGE = 'inventarch/language';
/** The bases this CLI carries, ascending (`assets/bases.json`, a build output). */
const CARRIED = (JSON.parse(readFileSync(resolve(cli, 'assets/bases.json'), 'utf8')) as { version: string }[]).map(
  (pin) => pin.version,
);
const NEWEST = CARRIED.at(-1)!;

const record = (execution: string): string =>
  [
    '#! ia 1.0',
    '',
    '@agent-profile note-profile',
    '  meaning',
    '    says "Bind the note writer to its capability."',
    '    answers "Which profile writes notes?"',
    '  composition',
    '    agent @agent note-writer',
    '    capabilities [@capability write-note]',
    '  execution',
    '    role writer',
    '    outcomes note-outcomes',
    '    mandate-contract note-contract',
    ...execution.split('\n').filter((line) => line !== ''),
    '',
  ].join('\n');
/** Uses nothing newer than the lowest base. */
const PLAIN = record('');
/** `execution.effort` first appeared in 3.1.0. */
const EFFORT = record('    effort high');
/** A field no base declares: invalid on the newest base too. */
const UNDECLARED = record('    bogus high');

interface Kit {
  /** The record, at `.ia/src/note.ia`. */
  readonly text: string;
  /** The language range `.ia/release.json` declares; no descriptor when absent. */
  readonly range?: string;
  /** The language range the lock requests; no lock when absent. */
  readonly requests?: string;
}
function kit(name: string, { text, range, requests }: Kit): string {
  const root = resolve(scratch('floor'), name);
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  writeFileSync(resolve(root, '.ia/src/note.ia'), text);
  if (range !== undefined) {
    writeFileSync(
      resolve(root, '.ia/release.json'),
      JSON.stringify({
        ...DESCRIPTOR,
        dependencies: [{ id: LANGUAGE, range, systems: ['agent-composition-system'] }],
      }) + '\n',
    );
    // The descriptor's one declared asset.
    writeFileSync(resolve(root, 'LICENSE'), 'Fixture only; no external publication.\n');
  }
  if (requests !== undefined)
    writeFileSync(
      resolve(root, '.ia/distributions.lock.json'),
      JSON.stringify({
        formatVersion: 1,
        engine: '^0.1.0',
        requests: [{ id: LANGUAGE, range: requests }],
        packages: [],
      }) + '\n',
    );
  return root;
}
async function floor(root: string, ...flags: string[]) {
  const result = await run(['floor', '--root', root, '--json', ...flags]);
  return {
    exitCode: result.exitCode,
    body: JSON.parse(result.stdout) as Record<string, unknown>,
    stderr: result.stderr,
  };
}

it('reports the minimum and the field that sets it', async () => {
  const root = kit('effort', { text: EFFORT, range: '^3.1.0' });
  const { exitCode, body } = await floor(root);
  expect(exitCode).toBe(0);
  expect(body).toEqual({
    version: 1,
    floor: '3.1.0',
    newest: NEWEST,
    declared: '^3.1.0',
    status: 'ok',
    gaps: [
      {
        base: '3.0.0',
        source: '.ia/src/note.ia',
        record: 'note-profile',
        word: 'agent-profile',
        kind: 'field',
        key: 'agent-profile.execution.effort',
      },
    ],
  });
  // The human report names the minimum and the field, in the base below it, that sets it.
  const human = await run(['floor', '--root', root]);
  expect(human.exitCode).toBe(0);
  const flat = human.stdout.replace(/\s+/g, ' ');
  expect(flat).toContain('inventarch/language 3.1.0');
  expect(flat).toContain('uses the field agent-profile.execution.effort, which 3.0.0 does not declare');
});

it('range-too-high suggests ^<floor> and exits 0', async () => {
  const { exitCode, body } = await floor(kit('plain', { text: PLAIN, range: '^3.2.0' }));
  expect(exitCode).toBe(0);
  expect(body).toEqual({
    version: 1,
    floor: CARRIED[0],
    newest: NEWEST,
    declared: '^3.2.0',
    status: 'range-too-high',
    suggested: `^${CARRIED[0]}`,
    gaps: [],
  });
});

it('range-too-low exits 1', async () => {
  const { exitCode, body } = await floor(kit('low', { text: EFFORT, range: '^3.0.0' }));
  expect(exitCode).toBe(1);
  expect(body).toMatchObject({ floor: '3.1.0', declared: '^3.0.0', status: 'range-too-low', suggested: '^3.1.0' });
  // Without a release descriptor, the declared range is the one the lock requests.
  const requested = await floor(kit('requested', { text: EFFORT, requests: '^3.0.0' }));
  expect(requested.exitCode).toBe(1);
  expect(requested.body).toMatchObject({ floor: '3.1.0', declared: '^3.0.0', status: 'range-too-low' });
});

it('no-floor for a kit invalid on the newest base', async () => {
  const { exitCode, body } = await floor(kit('invalid', { text: UNDECLARED, range: '^3.2.0' }));
  expect(exitCode).toBe(1);
  expect(body).toMatchObject({ floor: null, newest: NEWEST, declared: '^3.2.0', status: 'no-floor' });
  expect(body['suggested']).toBeUndefined();
  expect(body['gaps']).toEqual([
    {
      base: NEWEST,
      source: '.ia/src/note.ia',
      record: 'note-profile',
      word: 'agent-profile',
      kind: 'field',
      key: 'agent-profile.execution.bogus',
    },
  ]);
});

it('refuses a linked source root without exposing records from its target', async (context) => {
  const holder = scratch('floor-source-link'),
    root = resolve(holder, 'workspace'),
    outside = resolve(holder, 'outside'),
    source = resolve(root, '.ia/src');
  mkdirSync(resolve(root, '.ia'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(resolve(outside, 'secret.ia'), UNDECLARED.replace('note-profile', 'external-secret'));
  try {
    symlinkSync(outside, source, 'junction');
  } catch (error) {
    context.skip(`this platform cannot link a source root here: ${(error as Error).message}`);
    return;
  }
  expect(lstatSync(source).isSymbolicLink()).toBe(true);

  const result = await run(['floor', '--root', root, '--json']);
  expect(result.exitCode).toBe(3);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: 'IA-DB-PATH-UNSAFE' });
  expect(result.stdout).not.toContain('external-secret');
});

/** The published `ia-kb` fixture kit, written to a folder of its own. */
function publishedKit(): string {
  const published = JSON.parse(
    gunzipSync(readFileSync(resolve(repository, 'apps/mcp-door/tests/fixtures/method/plugin.json.gz'))).toString(
      'utf8',
    ),
  ) as Record<string, string>;
  const root = resolve(scratch('floor-kit'), 'ia-kb');
  for (const [path, text] of Object.entries(published))
    if (path.startsWith('config/kits/ia-kb/')) {
      const target = resolve(root, path.slice('config/kits/ia-kb/'.length));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
  return root;
}

it('--verify on the published ia-kb fixture kit passes on every base from its minimum', async () => {
  const root = publishedKit();
  const lock = readFileSync(resolve(root, '.ia/distributions.lock.json'), 'utf8');
  const { exitCode, body } = await floor(root, '--verify');
  expect(exitCode, JSON.stringify(body)).toBe(0);
  const minimum = body['floor'] as string;
  expect(CARRIED).toContain(minimum);
  expect(body).toMatchObject({ declared: '^3.2.0', newest: NEWEST });
  // Every carried base from the minimum to the newest validated with no error.
  expect(body['verified']).toEqual(CARRIED.slice(CARRIED.indexOf(minimum)).map((base) => ({ base, errors: 0 })));
  // Each run used a scratch copy: the kit's own folder is never written.
  expect(readFileSync(resolve(root, '.ia/distributions.lock.json'), 'utf8')).toBe(lock);
  expect(existsSync(resolve(root, '.ia/distributions'))).toBe(false);
  expect(existsSync(resolve(root, '.ia/work'))).toBe(false);
}, 300_000);

it('--verify succeeds when the temporary folder is reached through a link', async (context) => {
  // macOS keeps the per-user temporary folder under /var, a symlink to /private/var; the installer refuses any linked
  // ancestor (PATH-UNSAFE). The scratch copy must be made under the physical folder.
  const root = publishedKit();
  const holder = scratch('floor-link'),
    physical = resolve(holder, 'physical'),
    alias = resolve(holder, 'alias');
  mkdirSync(physical);
  try {
    symlinkSync(physical, alias, 'junction');
  } catch (error) {
    context.skip(`this platform cannot link a folder here: ${(error as Error).message}`);
    return;
  }
  expect(lstatSync(alias).isSymbolicLink()).toBe(true);
  // The host's homes are made before the switch, so only the verb itself sees the linked folder.
  const env = { IA_HOST_HOME: scratch('host-home'), IA_CONFIG_HOME: scratch('config-home') };
  const saved = { TMPDIR: process.env['TMPDIR'], TMP: process.env['TMP'], TEMP: process.env['TEMP'] };
  for (const name of ['TMPDIR', 'TMP', 'TEMP'] as const) process.env[name] = alias;
  let result: Awaited<ReturnType<typeof run>>;
  try {
    expect(tmpdir()).toBe(alias);
    result = await run(['floor', '--root', root, '--json', '--verify'], { env });
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
  const body = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(result.exitCode, result.stdout).toBe(0);
  expect(body).toMatchObject({ status: 'range-too-high', declared: '^3.2.0' });
  expect((body['verified'] as { errors: number }[]).every((row) => row.errors === 0)).toBe(true);
  // Every scratch copy was removed.
  expect(readdirSync(physical)).toEqual([]);
}, 300_000);

it('--verify raises the minimum past every base that reports errors and exits 1', async () => {
  // Two records of one identity validate with errors on every base, though every base's schema reads each of them: no
  // base is proven.
  const root = kit('unproven', { text: PLAIN, range: '^3.0.0' });
  writeFileSync(resolve(root, '.ia/src/again.ia'), PLAIN);
  const pins = JSON.parse(readFileSync(resolve(cli, 'assets/bases.json'), 'utf8')) as Record<string, string>[];
  const pin = pins.find((row) => row['version'] === '3.2.0')!;
  const row = {
    id: LANGUAGE,
    version: pin['version'],
    archive: pin['archive'],
    manifest: pin['manifest'],
    location: `sha256:${pin['archive']}`,
    dependencies: [],
  };
  writeFileSync(
    resolve(root, '.ia/distributions.lock.json'),
    JSON.stringify({
      formatVersion: 1,
      engine: '^0.1.0',
      requests: [{ id: LANGUAGE, range: '^3.2.0' }],
      packages: [row],
    }) + '\n',
  );
  const { exitCode, body } = await floor(root, '--verify');
  expect(exitCode, JSON.stringify(body)).toBe(1);
  expect(body).toMatchObject({ floor: null, status: 'no-floor', gaps: [] });
  const verified = body['verified'] as { base: string; errors: number }[];
  expect(verified.map((entry) => entry.base)).toEqual(CARRIED);
  expect(verified.every((entry) => entry.errors > 0)).toBe(true);
  const human = await run(['floor', '--root', root, '--verify']);
  expect(human.exitCode).toBe(1);
  expect(human.stdout.replace(/\s+/g, ' ')).toContain(
    `The newest base reports errors, so no base is proven: the static minimum was ${CARRIED[0]}.`,
  );
  // Without a lock there is nothing to restore on each base.
  const unlocked = await run([
    'floor',
    '--root',
    kit('unlocked', { text: PLAIN, range: '^3.0.0' }),
    '--verify',
    '--json',
  ]);
  expect(unlocked.exitCode).toBe(3);
  expect(JSON.parse(unlocked.stdout)).toMatchObject({ ok: false, code: 'IA-CLI-CONFLICT' });
  // The raised minimum is the lowest base from which every later base has no error.
  const rows = (errors: number[]) => errors.map((count, at) => ({ base: CARRIED[at]!, errors: count }));
  expect(provenFloor(rows([2, 0, 1, 0, 0, 0]))).toBe(CARRIED[3]);
  expect(provenFloor(rows([1, 0, 0, 0, 0, 0]))).toBe(CARRIED[1]);
  expect(provenFloor(rows([0, 0, 0, 0, 0, 3]))).toBeNull();
}, 300_000);

it('pack refuses a declared range below the minimum', async () => {
  const root = kit('pack-low', { text: EFFORT, range: '^3.0.0' });
  const refused = await run(['pack', '--root', root, '--descriptor', '.ia/release.json']);
  expect(refused.exitCode).toBe(3);
  const flat = refused.stderr.replace(/\s+/g, ' ');
  expect(flat).toContain('IA-CLI-CONFLICT');
  expect(flat).toContain('^3.0.0');
  expect(flat).toContain('minimum 3.1.0');
  expect(flat).toContain('agent-profile.execution.effort');
  expect(existsSync(resolve(root, '.ia/work'))).toBe(false);
  // A kit already invalid on the newest base has no minimum, and pack refuses it too.
  const invalid = kit('pack-invalid', { text: UNDECLARED, range: '^3.2.0' });
  const none = await run(['pack', '--root', invalid, '--descriptor', '.ia/release.json', '--json']);
  expect(none.exitCode).toBe(3);
  expect(JSON.parse(none.stdout)).toMatchObject({ ok: false, code: 'IA-CLI-CONFLICT' });
  expect(existsSync(resolve(invalid, '.ia/work'))).toBe(false);
});

/** The first carried base that registers `word`, by the compatibility index this CLI ships. */
function firstWith(word: string): string {
  const index = JSON.parse(readFileSync(resolve(cli, 'assets/language-compat.json'), 'utf8')) as {
    bases: { version: string; words: Record<string, unknown> }[];
  };
  const base = CARRIED.find((version) =>
    Object.hasOwn(index.bases.find((entry) => entry.version === version)?.words ?? {}, word),
  );
  if (base === undefined) throw new Error(`No carried base registers ${word}`);
  return base;
}
const RELEASE = '.ia/release.json';
const FURNITURE = '.ia/src/systems/furniture';
async function initialized(name: string, ...flags: string[]): Promise<string> {
  const root = resolve(scratch('floor-init'), name);
  const made = await run(['init', root, ...flags, '--host', 'none', '--apply', '--yes', '--json']);
  expect(made.exitCode, made.stdout).toBe(0);
  return root;
}
const releasing = (): Promise<string> => initialized('furniture', '--system');
function requireBase(root: string, change: (base: { range: string; systems: string[] }) => void): void {
  const descriptor = JSON.parse(readFileSync(resolve(root, RELEASE), 'utf8')) as {
    dependencies: { range: string; systems: string[] }[];
  };
  change(descriptor.dependencies[0]!);
  writeFileSync(resolve(root, RELEASE), JSON.stringify(descriptor, null, 2) + '\n');
}
const pack = (root: string, ...flags: string[]) =>
  run(['pack', '--root', root, '--descriptor', RELEASE, '--force', ...flags]);
async function released(root: string) {
  const measured = await floor(root),
    packed = await pack(root, '--json');
  expect({ floor: measured.exitCode, pack: packed.exitCode }, packed.stdout).toEqual({ floor: 0, pack: 0 });
  const release = JSON.parse(packed.stdout) as { path: string; redeclared?: unknown },
    archive = `.ia/work/dist/${release.path}`,
    shop = await initialized('shop');
  mkdirSync(dirname(resolve(shop, archive)), { recursive: true });
  copyFileSync(resolve(root, archive), resolve(shop, archive));
  writeFileSync(resolve(shop, '.ia/work/catalog.json'), JSON.stringify([{ path: archive, withdrawn: false }]) + '\n');
  const argv = ['install', 'local/furniture', '--root', shop, '--catalog', '.ia/work/catalog.json', '--json'];
  const installed = await run(argv);
  return {
    archive: release.path,
    floor: measured.body['redeclared'],
    pack: release.redeclared,
    install: installed.exitCode === 0 ? 'planned' : (JSON.parse(installed.stdout) as { code: string }).code,
  };
}

it('warns in floor and pack when a release ships its own version of work-kind or observation, and ignores application workspaces', async () => {
  const since = firstWith('work-kind');
  expect(CARRIED.indexOf(since)).toBeGreaterThan(0);

  // Release shipping its own `work-kind` packs with a `redeclared` warning naming the newest base in range.
  const root = await releasing();
  ownWord(root, 'furniture', 'work-kind');
  const redeclared = [{ word: 'work-kind', source: `${FURNITURE}/system.ia`, base: NEWEST }];
  expect(await released(root)).toMatchObject({
    floor: redeclared,
    pack: redeclared,
    install: 'IA-DIST-CLOSURE-INVALID',
  });
  const why = `cannot be installed beside ${LANGUAGE} ${NEWEST}, which ships the public one.`;
  const humanPack = await pack(root);
  expect(humanPack.exitCode, humanPack.stderr).toBe(0);
  expect(humanPack.stdout.replace(/\s+/g, ' ')).toContain(
    `This release ships its own version of the word work-kind, so it ${why}`,
  );
  // Application workspace (no `distribution` in `.ia/release.json`): local `work-kind` in `systems/shop` with a
  // record in `.ia/src/work.ia` exits 0 with no `redeclared` warning.
  const app = await initialized('app');
  ownWord(app, 'shop', 'work-kind');
  writeSource(app, '.ia/src/work.ia', [
    '@work-kind intake',
    '  meaning',
    '    says "Handles local intake."',
    '    answers "Who handles local intake?"',
  ]);
  expect((await run(['validate', '--root', app, '--json'])).exitCode).toBe(0);
  const appFloor = await floor(app);
  const purposeSince = firstWith('work-kind');
  const purposeGap = {
    base: CARRIED[CARRIED.indexOf(purposeSince) - 1]!,
    kind: 'section',
    word: 'workspace',
    key: 'workspace.purpose',
    source: '.ia/src/workspace.ia',
  };
  expect(appFloor.exitCode, JSON.stringify(appFloor.body)).toBe(0);
  expect(appFloor.body).toMatchObject({
    floor: purposeSince,
    gaps: [{ ...purposeGap, record: 'app' }],
  });
  expect(appFloor.body['redeclared']).toBeUndefined();
  // Application workspace declaring only `@schema observation` (no registration) matches `ia validate`.
  const schemaOnly = await initialized('schema-only');
  ownWord(schemaOnly, 'shop', 'observation', { gives: 'schema', base: 'learning-system' });
  writeSource(schemaOnly, '.ia/src/obs.ia', [
    '@observation note',
    '  meaning',
    '    says "Local observation."',
    '    answers "What was observed?"',
  ]);
  expect((await run(['validate', '--root', schemaOnly, '--json'])).exitCode).toBe(0);
  expect(await floor(schemaOnly)).toMatchObject({
    exitCode: 0,
    body: { floor: purposeSince, gaps: [{ ...purposeGap, record: 'schema-only' }] },
  });
}, 180_000);

it('pack measures only shipped files as one unit: ignores unshipped local work-kind and allows cross-system shipped releases', async () => {
  const since = firstWith('work-kind');
  const below = CARRIED[CARRIED.indexOf(since) - 1]!;
  // Case 1: `furniture` ships alone; private `shop` declares local `work-kind` and `.ia/src/local.ia` uses it.
  // `ia pack` measures only shipped `furniture` files and succeeds without warning.
  const unshipped = await releasing();
  requireBase(unshipped, (base) => (base.range = `^${below}`));
  ownWord(unshipped, 'shop', 'work-kind');
  writeSource(unshipped, '.ia/src/local.ia', [
    '@work-kind intake',
    '  meaning',
    '    says "Unshipped local work kind."',
    '    answers "What does local intake do?"',
  ]);
  expect((await run(['validate', '--root', unshipped, '--json'])).exitCode).toBe(0);
  const packedUnshipped = await pack(unshipped, '--json');
  expect(packedUnshipped.exitCode, packedUnshipped.stdout + packedUnshipped.stderr).toBe(0);
  expect(JSON.parse(packedUnshipped.stdout).redeclared).toBeUndefined();

  // Case 2: `furniture` requires `words`, `words` registers local `work-kind` + schema, `furniture` holds `@work-kind`,
  // and the range is `>=below <since`. Both folders ship together as one unit, so `ia pack` succeeds with no warning.
  const together = await releasing();
  requireBase(together, (base) => (base.range = `>=${below} <${since}`));
  ownWord(together, 'words', 'work-kind');
  writeSource(together, `${FURNITURE}/records/intake.ia`, [
    '@work-kind intake',
    '  meaning',
    '    says "Shipped work kind defined by words."',
    '    answers "What does intake do?"',
  ]);
  const sysPath = resolve(together, FURNITURE, 'system.ia');
  writeFileSync(sysPath, readFileSync(sysPath, 'utf8').replace('  requires\n', '  requires\n    - words\n'));
  expect((await run(['validate', '--root', together, '--json'])).exitCode).toBe(0);
  const packedTogether = await pack(together, '--json');
  expect(packedTogether.exitCode, packedTogether.stdout + packedTogether.stderr).toBe(0);
  expect(JSON.parse(packedTogether.stdout).redeclared).toBeUndefined();
  // Widening the range to admit `since` (`^below`) keeps packing and emits the `redeclared` warning naming `work-kind`.
  requireBase(together, (base) => (base.range = `^${below}`));
  const packedWarn = await pack(together, '--json');
  expect(packedWarn.exitCode, packedWarn.stdout + packedWarn.stderr).toBe(0);
  expect(JSON.parse(packedWarn.stdout).redeclared).toEqual([
    { word: 'work-kind', source: '.ia/src/systems/words/system.ia', base: NEWEST },
  ]);

  // Case 3: `furniture` ships `@observation elm` relying on an unshipped `workshop` schema -> `ia pack` refuses.
  const missingSchema = await releasing();
  ownWord(missingSchema, 'workshop', 'observation', { gives: 'schema', base: 'learning-system' });
  const elm = `${FURNITURE}/records/elm.ia`;
  writeSource(missingSchema, elm, [
    '@observation elm',
    '  meaning',
    '    says "Something made of elm."',
    '    answers "What is made of elm?"',
  ]);
  const sys3 = resolve(missingSchema, FURNITURE, 'system.ia');
  writeFileSync(sys3, readFileSync(sys3, 'utf8').replace('  requires\n', '  requires\n    - learning-system\n'));
  expect((await run(['validate', '--root', missingSchema, '--json'])).exitCode).toBe(0);
  const refused = await pack(missingSchema, '--json');
  expect(refused.exitCode, refused.stdout).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({ code: 'IA-CLI-CONFLICT', where: { path: elm } });

  // Case 4: A kit on `below` (3.4.0) registers `work-kind` with differently named `@schema local-x` and ships one
  // record. `ia pack` packs both `>=below <since` (no warning) and `^below` (redeclared warning), while `ia floor`
  // reports `schema-unreferenced` on `NEWEST` (even with no `@work-kind` record yet).
  const alt = resolve(scratch('floor-alt-schema'), 'kit');
  const madeAlt = await run(['init', alt, '--system', '--host', 'none', '--apply', '--yes', '--json']);
  expect(madeAlt.exitCode, madeAlt.stdout).toBe(0);
  // Restore `below` offline so `ia validate` and `ia pack` run on the 3.4.0 base.
  const pins = JSON.parse(readFileSync(resolve(cli, 'assets/bases.json'), 'utf8')) as {
    id: string;
    version: string;
    archive: string;
    manifest: string;
  }[];
  const belowPin = pins.find((p) => p.version === below)!;
  writeFileSync(
    resolve(alt, '.ia/distributions.lock.json'),
    JSON.stringify(
      {
        formatVersion: 1,
        engine: '^0.1.0',
        requests: [{ id: LANGUAGE, range: `>=${below} <${since}` }],
        packages: [
          {
            id: LANGUAGE,
            version: belowPin.version,
            archive: belowPin.archive,
            manifest: belowPin.manifest,
            location: `sha256:${belowPin.archive}`,
            dependencies: [],
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );
  // `below` (< `since`, 3.4.0) precedes `workspace.purpose`, so strip the 3.5.0 starter placeholder before restoring it.
  const altWsPath = resolve(alt, '.ia/src/workspace.ia');
  writeFileSync(
    altWsPath,
    readFileSync(altWsPath, 'utf8').replace(/\n  purpose\n    says "__IA_PURPOSE_UNSET__"\n/, '\n'),
    'utf8',
  );
  rmSync(resolve(alt, '.ia/distributions'), { recursive: true, force: true });
  expect((await run(['restore', '--root', alt, '--offline', '--apply', '--yes', '--json'])).exitCode).toBe(0);
  requireBase(alt, (base) => (base.range = `>=${below} <${since}`));
  writeSource(alt, '.ia/src/systems/kit/system.ia', [
    '@system kit',
    '  provider "example.local"',
    '  version "1.0.0"',
    '  describes "Local kit registering work-kind with local-x."',
    '  steward @agent kit-steward',
    '  requires',
    '    - agent-system',
    '    - workspace-system',
    '  discriminators',
    '    work-kind lowers to definition',
    '      category representation',
    '      facets [work-kind]',
    '      schema @schema local-x',
    '      artifact-set product-definition',
    '      primitive Attention',
    '      move Observation',
    '',
    '@agent kit-steward',
    '  meaning',
    '    says "Steward of kit."',
    '    answers "Who owns kit?"',
    '  governance',
    '    applies [work-kind]',
  ]);
  writeSource(alt, '.ia/src/systems/kit/schemas/local-x.schema.ia', [
    '@schema local-x',
    '  lowers to definition',
    '  sections',
    '    must have meaning',
    '    closed',
    '  fields',
    '    must have meaning.says as text',
    '    must have meaning.answers as text',
  ]);
  // Even BEFORE any `@work-kind` record exists, `ia floor` flags `schema-unreferenced` on NEWEST.
  const floorNoRec = await floor(alt);
  expect(floorNoRec.exitCode, JSON.stringify(floorNoRec.body)).toBe(1);
  expect(floorNoRec.body).toMatchObject({
    status: 'no-floor',
    gaps: [expect.objectContaining({ base: NEWEST, kind: 'schema-unreferenced', key: 'work-kind:work-kind' })],
  });
  const humanNoRec = await run(['floor', '--root', alt]);
  expect(humanNoRec.stdout.replace(/\s+/g, ' ')).toContain(
    `The newest ${LANGUAGE} base (${NEWEST}) cannot read these records.`,
  );
  expect(humanNoRec.stdout.replace(/\s+/g, ' ')).toContain(
    `registers work-kind with another schema, leaving ${NEWEST}'s @schema work-kind without a word`,
  );
  // Adding a `@work-kind` record still packs cleanly on `>=below <since` (no warning) and `^below` (redeclared warning).
  writeSource(alt, '.ia/src/systems/kit/records/intake.ia', [
    '@work-kind intake',
    '  meaning',
    '    says "Local intake."',
    '    answers "What is local intake?"',
  ]);
  expect((await run(['validate', '--root', alt, '--json'])).exitCode).toBe(0);
  const packAltClosed = await pack(alt, '--json');
  expect(packAltClosed.exitCode, packAltClosed.stdout + packAltClosed.stderr).toBe(0);
  expect(JSON.parse(packAltClosed.stdout).redeclared).toBeUndefined();
  // Case 4b: When packing is unadmitted because of an unrelated bad record (`bad.ia` with `@nosuchword x`),
  // `ia pack`'s fallback keeps `unit` on every source so `bad.ia` is named instead of blaming `work-kind -> local-x`.
  writeSource(alt, '.ia/src/bad.ia', ['@nosuchword x', '  meaning', '    says "Bad."', '    answers "Bad?"']);
  const packAltBad = await pack(alt, '--json');
  expect(packAltBad.exitCode, packAltBad.stdout + packAltBad.stderr).toBe(3);
  expect(packAltBad.stdout).toContain('bad.ia');
  expect(packAltBad.stdout).not.toContain('leaving 3.5.0');
  rmSync(resolve(alt, '.ia/src/bad.ia'), { force: true });
  requireBase(alt, (base) => (base.range = `^${below}`));
  const packAltOpen = await pack(alt, '--json');
  expect(packAltOpen.exitCode, packAltOpen.stdout + packAltOpen.stderr).toBe(0);
  expect(JSON.parse(packAltOpen.stdout).redeclared).toEqual([
    { word: 'work-kind', source: '.ia/src/systems/kit/system.ia', base: NEWEST },
  ]);

  // Case 5: Reverse case — registering `job-kind` with `@schema work-kind` (no `@job-kind` record yet) -> `ia floor`
  // reports `schema-multiple` on NEWEST (matching `ia update`'s `IA-COMP-SCHEMA-MULTIPLE`).
  writeSource(alt, '.ia/src/systems/kit/system.ia', [
    '@system kit',
    '  provider "example.local"',
    '  version "1.0.0"',
    '  describes "Local kit registering job-kind with @schema work-kind."',
    '  steward @agent kit-steward',
    '  requires',
    '    - agent-system',
    '    - workspace-system',
    '  discriminators',
    '    job-kind lowers to definition',
    '      category representation',
    '      facets [job-kind]',
    '      schema @schema work-kind',
    '      artifact-set product-definition',
    '      primitive Attention',
    '      move Observation',
    '',
    '@agent kit-steward',
    '  meaning',
    '    says "Steward of kit."',
    '    answers "Who owns kit?"',
    '  governance',
    '    applies [job-kind]',
  ]);
  rmSync(resolve(alt, '.ia/src/systems/kit/records/intake.ia'), { force: true });
  rmSync(resolve(alt, '.ia/src/systems/kit/schemas/local-x.schema.ia'), { force: true });
  writeSource(alt, '.ia/src/systems/kit/schemas/work-kind.schema.ia', [
    '@schema work-kind',
    '  lowers to definition',
    '  sections',
    '    must have meaning',
    '    closed',
    '  fields',
    '    must have meaning.says as text',
    '    must have meaning.answers as text',
  ]);
  const floorRev = await floor(alt);
  expect(floorRev.exitCode, JSON.stringify(floorRev.body)).toBe(1);
  expect(floorRev.body).toMatchObject({
    status: 'no-floor',
    gaps: [expect.objectContaining({ base: NEWEST, kind: 'schema-multiple', key: 'job-kind:work-kind' })],
  });

  // Case 6: Fresh clone with a lock (`.ia/distributions.lock.json`) and NO `.ia/distributions`, range `^below`, and a
  // private `@work-kind` record in `.ia/src/private.ia`: `ia pack` refuses with `restore-required` instead of telling
  // the author to raise their range to `^since`.
  const fresh = await releasing();
  requireBase(fresh, (base) => (base.range = `^${below}`));
  writeSource(fresh, '.ia/src/private.ia', [
    '@work-kind private-intake',
    '  meaning',
    '    says "Private unshipped work kind."',
    '    answers "What does private-intake do?"',
    '  owner',
    '    workspace @workspace furniture',
    '    local-id private-intake',
    '  knowledge',
    '    reads [decision]',
    '    keeps []',
    '  delivery',
    '    words [decision]',
    '    destination "decision log"',
    '    acceptance "Accepted."',
  ]);
  // With `.ia/distributions` installed, packing succeeds (private file is not shipped).
  expect((await pack(fresh, '--json')).exitCode).toBe(0);
  // Deleting `.ia/distributions` (fresh clone before `ia restore`) must refuse with `restore-required`, NOT `^since`,
  // and its next action must name `ia restore --apply --yes` (matching `ia validate`), not `ia doctor`.
  rmSync(resolve(fresh, '.ia/distributions'), { recursive: true, force: true });
  const beforeRestore = await pack(fresh, '--json');
  expect(beforeRestore.exitCode, beforeRestore.stdout + beforeRestore.stderr).toBe(3);
  const beforeRestoreBody = JSON.parse(beforeRestore.stdout) as { code: string; next: string };
  expect(beforeRestoreBody.code).toBe('IA-DB-SOURCE-UNAVAILABLE');
  expect(beforeRestoreBody.next).toContain('ia restore --apply --yes');
  expect(beforeRestoreBody.next).not.toContain('ia doctor');
  expect(beforeRestore.stdout).not.toContain(`Declare ${LANGUAGE} ^${since}`);
}, 180_000);

it('pack adds the minimum to its JSON when the declared range is higher than needed', async () => {
  const root = publishedKit();
  const restored = await run(['restore', '--root', root, '--offline', '--apply', '--yes', '--json']);
  expect(restored.exitCode, restored.stdout + restored.stderr).toBe(0);
  const packed = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
  expect(packed.exitCode, packed.stdout + packed.stderr).toBe(0);
  const body = JSON.parse(packed.stdout) as { status: string; floor?: string; path: string };
  expect(body).toMatchObject({ version: 1, status: 'packed', floor: CARRIED[0] });
  expect(readdirSync(resolve(root, '.ia/work/dist'))).toEqual([body.path]);
  // The human report names the lower range.
  const human = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--force']);
  expect(human.exitCode).toBe(0);
  expect(human.stdout.replace(/\s+/g, ' ')).toContain(`^${CARRIED[0]}`);
}, 120_000);
