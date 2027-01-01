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
  cpSync,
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

const RELEASE = '.ia/release.json';
const FURNITURE = '.ia/src/systems/furniture';
/** A workspace that `ia init` makes; with `--system`, it releases its system `furniture` as `local/furniture`. */
async function initialized(name: string, ...flags: string[]): Promise<string> {
  const root = resolve(scratch('floor-init'), name);
  const made = await run(['init', root, ...flags, '--host', 'none', '--apply', '--yes', '--json']);
  expect(made.exitCode, made.stdout).toBe(0);
  return root;
}
const releasing = (): Promise<string> => initialized('furniture', '--system');
/** Changes what the release descriptor of `root` asks of the language base. */
function requireBase(root: string, change: (base: { range: string; systems: string[] }) => void): void {
  const descriptor = JSON.parse(readFileSync(resolve(root, RELEASE), 'utf8')) as {
    dependencies: { range: string; systems: string[] }[];
  };
  change(descriptor.dependencies[0]!);
  writeFileSync(resolve(root, RELEASE), JSON.stringify(descriptor, null, 2) + '\n');
}
const pack = (root: string, ...flags: string[]) =>
  run(['pack', '--root', root, '--descriptor', RELEASE, '--force', ...flags]);
/** What `ia floor` and `ia pack` say of the words of `root`, and what `ia install` says of its archive elsewhere. */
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

it.each([
  ['that every base reads', 'capability', { effects: true }, 'system.ia'],
  ['that no base reads', 'observation', {}, 'system.ia'],
  [
    'with the schema of the base',
    'capability',
    { effects: true, gives: 'registration', base: 'agent-composition-system' },
    'system.ia',
  ],
  [
    'with the registration of the base',
    'capability',
    { effects: true, gives: 'schema', base: 'agent-composition-system' },
    'schemas/capability.schema.ia',
  ],
] as const)(
  'warns of a word of the release that keeps it from being installed beside its base: one %s',
  async (_name, word, options, file) => {
    const root = await releasing();
    ownWord(root, 'furniture', word, options);
    const redeclared = [{ word, source: `${FURNITURE}/${file}`, base: NEWEST }];
    expect(await released(root)).toMatchObject({
      floor: redeclared,
      pack: redeclared,
      install: 'IA-DIST-CLOSURE-INVALID',
    });
    const why = `cannot be installed beside ${LANGUAGE} ${NEWEST}, which ships the public one.`;
    for (const [human, warning] of [
      [
        await run(['floor', '--root', root]),
        `These records are measured with this workspace's own version of the word ${word}. A release that ships it ${why}`,
      ],
      [await pack(root), `This release ships its own version of the word ${word}, so it ${why}`],
    ] as const) {
      expect(human.exitCode, human.stderr).toBe(0);
      expect(human.stdout.replace(/\s+/g, ' ')).toContain(warning);
    }
    // The base is the newest one that the declared range admits, or the newest of all.
    for (const [range, version] of [
      ['~3.1.0', '3.1.2'],
      ['^4.0.0', NEWEST],
    ] as const) {
      requireBase(root, (base) => (base.range = range));
      expect((await floor(root)).body['redeclared']).toMatchObject([{ word, base: version }]);
    }
  },
  120_000,
);

it('floor says the same of a release that does not pack, such as a clone before its restore', async () => {
  const root = await releasing(),
    clone = resolve(scratch('floor-clone'), 'furniture');
  ownWord(root, 'furniture', 'observation');
  const store = resolve(root, '.ia/distributions');
  cpSync(root, clone, { recursive: true, filter: (path) => path !== store });
  const measured = await floor(clone);
  expect(measured).toEqual(await floor(root));
  expect(measured.body['redeclared']).toMatchObject([{ word: 'observation' }]);
  // Before the restore nothing says what ships, so `ia pack` asks for it and names no minimum.
  requireBase(clone, (base) => (base.range = '>=2.0.0'));
  const { stderr } = await pack(clone);
  expect(stderr).toContain('restore-required');
  expect(stderr.replace(/\s+/g, ' ')).toContain('ia restore --apply --yes');
}, 120_000);

it('pack measures only the files that ship, and floor the whole workspace', async () => {
  const root = await releasing(),
    system = resolve(root, FURNITURE, 'system.ia'),
    [behind, shipped, bad] = ['.ia/src/look-up.ia', `${FURNITURE}/records/look-up.ia`, '.ia/src/bad.ia'];
  /** Writes a record that needs 3.1.0: the public `capability` has had an `invocation` since. */
  const lookUp = (path: string): void =>
    writeSource(root, path, [
      '@capability look-up',
      '  meaning',
      '    says "Looks something up."',
      '    answers "What can be looked up?"',
      '  execution',
      '    effects [read]',
      '  invocation',
      '    use-when "Something must be looked up."',
    ]);
  const packed = async () => {
    const { exitCode, stdout } = await pack(root, '--json');
    return { exitCode, ...(JSON.parse(stdout) as { path?: string }) };
  };
  requireBase(root, (base) => (base.range = `^${CARRIED[0]}`));
  const { exitCode, path: archive } = await packed();
  expect(exitCode).toBe(0);
  lookUp(behind);
  expect(await floor(root)).toMatchObject({ exitCode: 1, body: { floor: '3.1.0', gaps: [{ source: behind }] } });
  expect(await packed()).toMatchObject({ exitCode: 0, path: archive });
  // A record that the packer refuses is named, not the one that asks nothing of the release.
  writeSource(root, bad, ['@nosuchword bad', '  meaning', '    says "No word."']);
  const refused = await pack(root, '--json');
  expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, code: 'IA-DIST-ADMISSION-FAILED' });
  expect(refused.stdout).toContain(bad);
  expect(refused.stdout).not.toContain(behind);
  for (const path of [behind, bad]) rmSync(resolve(root, path));
  // The same record in the release needs the newer base.
  lookUp(shipped);
  writeFileSync(
    system,
    readFileSync(system, 'utf8').replace('  requires\n', '  requires\n    - agent-composition-system\n'),
  );
  expect(await packed()).toMatchObject({ exitCode: 3, code: 'IA-CLI-CONFLICT', where: { path: RELEASE } });
  requireBase(root, (base) => (base.range = '^3.1.0'));
  expect(await packed()).toMatchObject({ exitCode: 0, status: 'packed' });
}, 120_000);

it('says nothing of a word that no base has or that the workspace does not release, nor pack of one that stays behind', async () => {
  const root = await releasing();
  ownWord(root, 'furniture', 'furnishing');
  const silent = { floor: undefined, pack: undefined, install: 'planned' };
  const { archive, ...first } = await released(root);
  expect(first).toEqual(silent);
  // A public word in a system that the release leaves out: the archive is the same one. Floor packs nothing, and warns.
  ownWord(root, 'workshop', 'capability', { effects: true });
  expect(await released(root)).toEqual({
    archive,
    ...silent,
    floor: [{ word: 'capability', source: '.ia/src/systems/workshop/system.ia', base: NEWEST }],
  });
  // A workspace that releases nothing: its own version replaces the public one there.
  const home = await initialized('home');
  ownWord(home, 'furniture', 'observation');
  const { exitCode, body } = await floor(home);
  expect(exitCode).toBe(0);
  expect(body).toMatchObject({ floor: CARRIED[0], gaps: [] });
  expect(body['redeclared']).toBeUndefined();
}, 120_000);

it('warns of the words of a system that the release takes from the base, once it differs from it', async () => {
  const root = await releasing(),
    system = '.ia/src/systems/learning-system',
    [stored] = readdirSync(resolve(root, '.ia/distributions/store'));
  cpSync(resolve(root, '.ia/distributions/store', stored!, system), resolve(root, system), { recursive: true });
  requireBase(root, (base) => (base.systems = base.systems.filter((name) => name !== 'learning-system')));
  const records = resolve(root, FURNITURE, 'records/distribution.ia');
  writeFileSync(
    records,
    readFileSync(records, 'utf8').replace('@system furniture', '@system furniture, @system learning-system'),
  );
  // With the bytes of the base, it is one system to the installer.
  expect(await released(root)).toMatchObject({ floor: undefined, pack: undefined, install: 'planned' });
  writeFileSync(resolve(root, system, 'system.ia'), readFileSync(resolve(root, system, 'system.ia'), 'utf8') + '\n');
  const redeclared = ['improvement', 'observation'].map((word) => ({
    word,
    source: `${system}/system.ia`,
    base: NEWEST,
  }));
  expect(await released(root)).toMatchObject({ floor: redeclared, pack: redeclared, install: 'IA-DIST-CONFLICT' });
}, 120_000);

it('reads a record of the release with its own version of the word only when that ships too', async () => {
  const record = `${FURNITURE}/records/elm.ia`;
  /** `furniture` ships a record of `word` that no base reads. `workshop` has the word's own version, or its schema. */
  const release = async (word: string, options: Parameters<typeof ownWord>[3], requires: string): Promise<string> => {
    const root = await releasing(),
      system = resolve(root, FURNITURE, 'system.ia');
    ownWord(root, 'workshop', word, options);
    writeSource(root, record, [
      `@${word} elm`,
      '  meaning',
      '    says "Something made of elm."',
      '    answers "What is made of elm?"',
    ]);
    writeFileSync(system, readFileSync(system, 'utf8').replace('  requires\n', `  requires\n    - ${requires}\n`));
    expect((await run(['validate', '--root', root])).exitCode).toBe(0);
    return root;
  };
  // A release ships every system that one of its systems requires.
  const redeclared = [{ word: 'observation', source: '.ia/src/systems/workshop/system.ia', base: NEWEST }];
  expect(await released(await release('observation', {}, 'workshop'))).toMatchObject({
    floor: redeclared,
    pack: redeclared,
    install: 'IA-DIST-CLOSURE-INVALID',
  });
  // The schema alone stays behind: the base registers the word that `furniture` uses. It reads the record only here.
  for (const [word, base, builtIn] of [
    ['observation', 'learning-system', false],
    ['phase', 'taxonomy', true],
  ] as const) {
    const root = await release(word, { gives: 'schema', base, builtIn }, base),
      { exitCode, body } = await floor(root);
    expect(exitCode).toBe(0);
    // No package ships a word that is built into the language, so there is nothing to warn of.
    expect(body['redeclared']).toEqual(builtIn ? undefined : [expect.objectContaining({ word })]);
    const refused = await pack(root, '--json');
    expect(refused.exitCode).toBe(3);
    expect(JSON.parse(refused.stdout)).toMatchObject({ code: 'IA-CLI-CONFLICT', where: { path: record } });
  }
}, 120_000);

it('measures a record by the schema that its registration names, also one that the base gives another word', async () => {
  const root = await initialized('home'),
    record = resolve(root, FURNITURE, 'records/oak.ia');
  ownWord(root, 'furniture', 'observation', {
    effects: true,
    gives: 'registration',
    base: 'agent-composition-system',
    swaps: 'capability',
  });
  const admitted = async () => (await run(['validate', '--root', root, '--json'])).exitCode;
  expect(await admitted()).toBe(0);
  expect(await floor(root)).toMatchObject({ exitCode: 0, body: { floor: CARRIED[0], gaps: [] } });
  // The public `capability` has had an `invocation` since 3.1.0.
  writeFileSync(record, readFileSync(record, 'utf8') + '  invocation\n    mode none\n');
  expect(await admitted()).toBe(0);
  expect(await floor(root)).toMatchObject({
    exitCode: 0,
    body: { floor: '3.1.0', gaps: [{ base: CARRIED[0], word: 'observation', key: 'capability.invocation' }] },
  });
}, 120_000);

it('pack names a record that no base reads beside a word of its own, though the release does not pack', async () => {
  const root = await releasing(),
    path = `${FURNITURE}/records/elm.ia`;
  ownWord(root, 'furniture', 'capability', { effects: true });
  writeSource(root, path, ['@observation elm', '  meaning', '    says "Something made of elm."']);
  const refused = await pack(root, '--json');
  expect(refused.exitCode).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({ code: 'IA-CLI-CONFLICT', where: { path } });
}, 120_000);
