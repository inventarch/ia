/**
 * `ia floor` and the minimum `ia pack` enforces: the lowest `inventarch/language` base a kit's `.ia/src` records need,
 * the feature that sets it, how the kit's declared range compares with it, and (`--verify`) the proof on every carried
 * base from it to the newest.
 *
 * The kits here are written by this file, except the `--verify` one: the published `ia-kb` fixture kit the door's
 * method goldens use (`apps/mcp-door/tests/fixtures/method/plugin.json.gz`), locked on the published 3.2.0 base and
 * declaring `^3.2.0`. An agent profile's `execution.effort` field first appeared in 3.1.0.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, expect, it } from 'vitest';
import { provenFloor } from '../src/floor.js';
import { cleanup, cli, DESCRIPTOR, repository, run, scratch } from './workspace-fixture.js';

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
/** Where a work-kind kit writes each of its three parts; parts given the same path share one file. */
interface WorkKindKit {
  /** The `@system` that registers `work-kind` with `@schema work-kind`. */
  readonly registration: string;
  readonly schema: string;
  /** The `@work-kind` record, in the shape the public schema asks for. */
  readonly workKind: string;
}
/**
 * A kit that uses `work-kind` as a word of its own. Like the other kits of this file it is a static input to the
 * calculation, not an admitted workspace: what is tested is which records the minimum leaves to the kit, by where its
 * parts are written. The descriptor declares the lowest carried base.
 */
function workKindKit(name: string, at: WorkKindKit): string {
  const root = resolve(scratch('floor'), name);
  const files = new Map<string, string[]>();
  const write = (path: string, ...lines: string[]): void => {
    files.set(path, [...(files.get(path) ?? ['#! ia 1.0']), '', ...lines]);
  };
  write(
    at.registration,
    '@system shop-vocab',
    '  provider "example.local"',
    '  version "1.0.0"',
    '  describes "The words of one kit."',
    '  discriminators',
    '    work-kind lowers to definition',
    '      category thing',
    '      facets [work-kind]',
    '      schema @schema work-kind',
    '      artifact-set product-definition',
    '      primitive Attention',
    '      move Observation',
  );
  write(
    at.schema,
    '@schema work-kind',
    '  lowers to definition',
    '  sections',
    '    must have meaning',
    '  fields',
    '    must have meaning.says as text',
  );
  write(
    at.workKind,
    '@work-kind shop-intake',
    '  meaning',
    '    says "Handles intake requests for the shop."',
    '    answers "How are shop requests received?"',
    '  owner',
    '    workspace @workspace shop',
    '    local-id intake',
    '  knowledge',
    '    reads [workspace]',
    '  delivery',
    '    words [task]',
    '    destination ".ia/src/tasks.ia"',
    '    acceptance "The intake task is admitted."',
  );
  for (const [path, lines] of files) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), [...lines, ''].join('\n'));
  }
  writeFileSync(
    resolve(root, '.ia/release.json'),
    JSON.stringify({
      ...DESCRIPTOR,
      dependencies: [{ id: LANGUAGE, range: `^${CARRIED[0]}`, systems: ['agent-composition-system'] }],
    }) + '\n',
  );
  writeFileSync(resolve(root, 'LICENSE'), 'Fixture only; no external publication.\n');
  return root;
}

it('leaves a work-kind to its kit only where the registration and the schema would ship with it', async () => {
  const since = firstWith('work-kind');
  expect(CARRIED.indexOf(since)).toBeGreaterThan(0);
  const SHOP = '.ia/src/systems/shop',
    WORDS = '.ia/src/systems/words';
  const left = { status: 'ok', floor: CARRIED[0], gaps: [] };
  const measured = {
    status: 'range-too-low',
    floor: since,
    gaps: [{ record: 'shop-intake', word: 'work-kind', kind: 'word', key: 'work-kind' }],
  };
  const read = async (name: string, at: WorkKindKit) => (await floor(workKindKit(name, at))).body;
  // A release ships whole system folders. The three in one folder ship together, so the work-kind sets no minimum.
  expect(
    await read('wk-own', {
      registration: `${SHOP}/system.ia`,
      schema: `${SHOP}/schemas/work-kind.schema.ia`,
      workKind: `${SHOP}/records/work-kinds.ia`,
    }),
  ).toMatchObject(left);
  // The registration and the schema in another system's folder, or outside every system folder, can stay behind when
  // the work-kind ships, and then a base reads that record only once it registers the word. One of the two is not enough.
  const apart = workKindKit('wk-apart', {
    registration: `${WORDS}/system.ia`,
    schema: `${WORDS}/schemas/work-kind.schema.ia`,
    workKind: `${SHOP}/records/work-kinds.ia`,
  });
  expect((await floor(apart)).exitCode).toBe(1);
  expect((await floor(apart)).body).toMatchObject(measured);
  expect(
    await read('wk-loose-words', {
      registration: '.ia/src/words.ia',
      schema: '.ia/src/work-kind.schema.ia',
      workKind: `${SHOP}/records/work-kinds.ia`,
    }),
  ).toMatchObject(measured);
  expect(
    await read('wk-schema-apart', {
      registration: `${SHOP}/system.ia`,
      schema: `${WORDS}/schemas/work-kind.schema.ia`,
      workKind: `${SHOP}/records/work-kinds.ia`,
    }),
  ).toMatchObject(measured);
  // `ia pack` refuses such a release before it writes anything, and names the minimum.
  const refused = await run(['pack', '--root', apart, '--descriptor', '.ia/release.json']);
  expect(refused.exitCode).toBe(3);
  const flat = refused.stderr.replace(/\s+/g, ' ');
  expect(flat).toContain('IA-CLI-CONFLICT');
  expect(flat).toContain(`minimum ${since}`);
  expect(flat).toContain('uses the word work-kind');
  expect(existsSync(resolve(apart, '.ia/work'))).toBe(false);
  // A file outside every system folder is a unit of its own, since a release can ship one such file, its root release
  // control: a work-kind there is left to the kit only when that file declares the registration and the schema too.
  expect(
    await read('wk-loose-record', {
      registration: `${WORDS}/system.ia`,
      schema: `${WORDS}/schemas/work-kind.schema.ia`,
      workKind: '.ia/src/work-kinds.ia',
    }),
  ).toMatchObject(measured);
  expect(
    await read('wk-one-file', {
      registration: '.ia/src/work-kinds.ia',
      schema: '.ia/src/work-kinds.ia',
      workKind: '.ia/src/work-kinds.ia',
    }),
  ).toMatchObject(left);
  // The kit's own floor gives nothing, even in one file: an installed base is read above it.
  expect(
    await read('wk-floor-file', {
      registration: '.ia/src/floor/work-kinds.ia',
      schema: '.ia/src/floor/work-kinds.ia',
      workKind: '.ia/src/floor/work-kinds.ia',
    }),
  ).toMatchObject(measured);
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
