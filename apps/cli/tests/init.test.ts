/**
 * `ia init --apply`: the acceptance of docs/specs/workspace-initialization-apply/README.md §8 (the apply spec) and of
 * docs/specs/workspace-initialization/README.md §7 (the initialization spec).
 *
 * Every installed byte comes from the bundled base the root build generates (tools/native/language-base.ts), so
 * this suite needs that generator as a prerequisite, which tools/testing/tasks.json declares. The end state an
 * interrupted run reaches is compared with an uninterrupted run's byte for byte, over every file and directory:
 * the id is derived from the directory name, so every compared target is named `demo`.
 *
 * Interruption at an `applyInstallation` checkpoint is exercised twice. At every checkpoint it is a throw, after which
 * the installer's `finally` releases its lock, as it does for any failure inside the transaction. At the first
 * `store:`, `pending`, `active` and `complete` checkpoints it is also a hard kill in a child (tests/init-kill.ts),
 * which leaves the lock behind. Interruption at an init step boundary is the signal, observed where the apply spec §5
 * says.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';

import { dirname, resolve } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { INSTALL_PATHS, DISTRIBUTION_ENGINE_VERSION, RELEASE_ENGINE_VERSION } from '@inventarch/db/distribution';
import {
  applyInstallation,
  cacheArchive,
  planInstallation,
  recoverInstallation,
} from '@inventarch/distribution/install';
import { resolveReleases } from '@inventarch/distribution/resolve';
import { resolveCatalog } from '@inventarch/distribution/services';
import { ENTRIES, RENAMED } from '@inventarch/runtime/method';
import { runBounded } from '@tools/testing/subprocess.js';
import { dispatch, Interrupted } from '../src/consumer.js';
import type { Result } from '../src/consumer.js';
import {
  applyInit,
  collectInit,
  gitAnswer,
  gitIn,
  INSTALL_LOCK,
  normalizeName,
  PIN_PATH,
  readBase,
  readBases,
  readProvenance,
  resolveTarget,
  trackQuestion,
} from '../src/init.js';

import { GUARD_SCOPE, MACHINE_LOCAL, MCP_APPROVAL, rootedNext } from '../src/host.js';
import { renderProjectionFor } from '../src/host-projection.js';

import { quote as serviceQuote } from '../src/render.js';
import {
  quoteCommandRoot as quote,
  cleanup,
  cli,
  commandsIn,
  makeHost,
  nextArgv,
  repository,
  run,
  scratch,
} from './workspace-fixture.js';
import type { HostOptions } from './workspace-fixture.js';

afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(cleanup);

const base = readBase(cli);
const pin = base.pin;
/** The base package's id, read from the shipped pin, its only authority (the initialization spec §3). */
const BASE_ID = pin.id;

/** Every directory and file under `root`, with each file's bytes, so "byte-identical" is literal. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (relative: string): void => {
    for (const name of readdirSync(resolve(root, relative)).sort()) {
      const path = relative === '' ? name : `${relative}/${name}`,
        stat = lstatSync(resolve(root, path));
      if (stat.isDirectory()) {
        out[path + '/'] = 'directory';
        walk(path);
      } else
        out[path] = createHash('sha256')
          .update(readFileSync(resolve(root, path)))
          .digest('hex');
    }
  };
  if (existsSync(root)) walk('');
  return out;
}
/** A target named `demo` under a fresh scratch parent, so every run plans the same id, `local/demo`. */
const target = (name = 'demo', create = true): string => {
  const root = resolve(scratch('init'), name);
  if (create) mkdirSync(root);
  return root;
};
const json = (result: Result): any => JSON.parse(result.stdout);
const apply = (root: string, extra: readonly string[] = [], options: HostOptions = {}) =>
  run(['init', root, '--apply', '--yes', '--json', ...extra], options);
const plan = (root: string, extra: readonly string[] = [], options: HostOptions = {}) =>
  run(['init', root, '--json', ...extra], options);
const view = (root: string, system = false) =>
  collectInit({ root, host: 'none', system, packageRoot: cli, git: gitIn(root, {}) });
/** SPEC `init`'s three records, as admission compiles a starter named `demo`. */
const AUTHORED = [
  'workspace-system/definition/workspace/demo',
  'agent-system/binding/agent/demo',
  'agent-system/policy/mandate/demo-mandate',
];
const STEPS = ['install', 'author', 'admission', 'descriptor', 'capture'];

/** The uninterrupted run every interrupted one is compared with. */
let reference: Record<string, string> | undefined;
async function referenceTree(): Promise<Record<string, string>> {
  if (reference === undefined) {
    const root = target();
    expect((await apply(root)).exitCode).toBe(0);
    reference = tree(root);
  }
  return reference;
}
/** The checkpoint names one uninterrupted apply passes, in order. */
let checkpoints: readonly string[] | undefined;
async function checkpointNames(): Promise<readonly string[]> {
  if (checkpoints === undefined) {
    const root = target(),
      names: string[] = [];
    await applyInit(view(root), { packageRoot: cli, checkpoint: (name) => names.push(name) });
    checkpoints = names;
  }
  return checkpoints;
}

it('initializes an empty directory offline with no fetch and no cache, into exactly the specified end state', async () => {
  const fetch = vi.fn(() => {
    throw new Error('No network request is permitted');
  });
  vi.stubGlobal('fetch', fetch);
  const root = target();
  expect(existsSync(resolve(root, '.ia/distributions/cache'))).toBe(false);
  const result = await apply(root);
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.stderr).toBe('');
  const envelope = json(result);
  expect(envelope.plan.state).toBe('fresh');
  expect(envelope.plan.steps).toEqual(STEPS.map((id) => ({ id, status: 'pending' })));
  expect(envelope.plan.starter).toMatchObject({
    system: false,
    paths: ['.ia/src/workspace.ia', '.ia/release.json'],
    records: ['@workspace demo', '@agent demo', '@mandate demo-mandate'],
    ignore: { path: '.ia/.gitignore', status: 'create' },
  });
  // SPEC `init`: exactly three authored records, then the capture and project effects, reported apart.
  expect(envelope.applied).toEqual({
    status: 'initialized',
    resumed: false,
    id: 'local/demo',
    distribution: null,
    generation: expect.stringMatching(/^[a-f0-9]{64}$/),
    counter: 1,
    authored: AUTHORED,
    ignore: 'written',
    effects: {
      capture: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), records: expect.any(Number) },
      project: 'skipped',
    },
  });
  // Validate passes with no local @system, one package at the pinned version located by digest, generation 1 active.
  const validated = await run(['validate', '--root', root, '--json']);
  expect(validated.exitCode).toBe(0);
  expect(json(validated).status).toBe('admitted');
  expect(json(validated).revision).toBe(envelope.applied.effects.capture.revision);
  // The capture is `ia capture`'s own: the snapshot holds the revision reported, and a capture now changes nothing.
  const snapshot = JSON.parse(readFileSync(resolve(root, '.ia/work/snapshot/current.json'), 'utf8'));
  expect(snapshot.revision).toBe(envelope.applied.effects.capture.revision);
  expect(snapshot.records).toHaveLength(envelope.applied.effects.capture.records);
  expect(snapshot.records.filter((record: { identity: string }) => AUTHORED.includes(record.identity))).toHaveLength(3);
  expect(json(await run(['capture', '--preview', '--root', root, '--json']))).toMatchObject({
    prior: envelope.applied.effects.capture.revision,
    changed: 0,
    new: 0,
    removed: 0,
  });
  const lock = JSON.parse(readFileSync(resolve(root, INSTALL_PATHS.lock), 'utf8'));
  expect(lock.requests).toEqual([{ id: BASE_ID, range: `^${pin.version}` }]);
  expect(lock.packages).toEqual([
    {
      id: BASE_ID,
      version: pin.version,
      archive: pin.archive,
      manifest: pin.manifest,
      location: `sha256:${pin.archive}`,
      dependencies: [],
    },
  ]);
  const active = JSON.parse(readFileSync(resolve(root, INSTALL_PATHS.active), 'utf8'));
  expect(active).toMatchObject({ counter: 1, previous: null, generation: envelope.applied.generation });
  expect(fetch).not.toHaveBeenCalled();
  // Exactly the paths the initialization spec §5 lists and nothing else — no floor, no host configuration, no local
  // system. The one ignore file keeps the capture and the install state, which each clone makes for itself, out of
  // version control.
  expect(readdirSync(root).sort()).toEqual(['.ia']);
  expect(readdirSync(resolve(root, '.ia')).sort()).toEqual([
    '.gitignore',
    'distributions',
    'distributions.lock.json',
    'release.json',
    'src',
    'work',
  ]);
  expect(readFileSync(resolve(root, '.ia/.gitignore'), 'utf8')).toBe('work/\ndistributions/\n');
  expect(Object.keys(tree(resolve(root, '.ia/src'))).sort()).toEqual(['workspace.ia']);
  expect(Object.keys(tree(resolve(root, '.ia/work'))).sort()).toEqual(['snapshot/', 'snapshot/current.json']);
  // Only fields the schemas declare, each record at placement authored (band 100).
  expect(readFileSync(resolve(root, '.ia/src/workspace.ia'), 'utf8')).toBe(
    [
      '#! ia 1.0',
      '',
      '@workspace demo',
      '  meaning',
      '    says "The demo workspace and the public systems it composes."',
      '    answers "Which systems does this workspace compose?"',
      '  composition',
      `    systems [${base.systems.map((system) => `@system ${system}`).join(', ')}]`,
      '    sources [".ia/src @authored"]',
      '    steward @agent demo',
      '',
      '@agent demo',
      '  meaning',
      '    says "The IDE agent operating in the demo workspace, any vendor."',
      '    answers "Which participant acts in the demo workspace?"',
      '  governance',
      '    applies []',
      '',
      '@mandate demo-mandate',
      '  meaning',
      '    says "The bounded authority of the demo participant in the demo workspace."',
      '    answers "Which moves may the demo participant make, and in which workspace?"',
      '  governance',
      '    requires "Claim no host permission or execution from this mandate."',
      '  authority',
      '    participant @agent demo',
      '    moves [Observation, Verification, Synthesis, Delegation, Execution]',
      '    scope [@workspace demo]',
      '',
    ].join('\n'),
  );
  expect(snapshot.membership.filter((row: { identity: string }) => AUTHORED.includes(row.identity))).toEqual(
    AUTHORED.map((identity) => ({ identity, root: '.ia/src', band: 100, digest: expect.any(String) })).sort((a, b) =>
      a.identity < b.identity ? -1 : 1,
    ),
  );
  expect(readFileSync(resolve(root, `.ia/distributions/cache/${pin.archive}.ia.tgz`)).equals(base.bytes)).toBe(true);
  // A default starter authors no @distribution, so the descriptor names none.
  const descriptor = JSON.parse(readFileSync(resolve(root, '.ia/release.json'), 'utf8'));
  expect(descriptor).toEqual({
    formatVersion: 1,
    id: 'local/demo',
    version: '0.1.0',
    // The 0.1.1 marker every released 3.x engine reads: the package entry's engine bump leaves a starter unchanged.
    engine: `^${RELEASE_ENGINE_VERSION}`,
    language: ['1.0'],
    dependencies: [{ id: BASE_ID, range: `^${pin.version}`, systems: base.systems }],
    assets: [],
    license: 'UNLICENSED',
    description: 'The demo workspace.',
    source: { repository: null, commit: null, recipe: 'ustar-v1', epoch: 0 },
  });
  expect(base.systems).toHaveLength(11);
  // Two uninterrupted runs in different parents are the same bytes, which is what makes the comparison with an
  // interrupted run checkable.
  expect(tree(root)).toEqual(await referenceTree());
});

it('creates a target that did not exist yet, and renders what it applied', async () => {
  const root = target('demo', false);
  const human = await run(['init', root, '--apply', '--yes']);
  expect(human.exitCode, human.stderr).toBe(0);
  expect(human.stdout).toContain('Init  local/demo');
  expect(human.stdout).toContain('Initialized local/demo; release descriptor .ia/release.json.');
  expect(human.stdout).toContain('counter 1.');
  // SPEC `init` in the human layout: the records authored and the ignore file, then each effect apart,
  // and, with no distribution to pack, the position body as the way on.
  const text = human.stdout.replace(/\s+/g, ' '),
    snapshot = JSON.parse(readFileSync(resolve(root, '.ia/work/snapshot/current.json'), 'utf8'));
  expect(text).toContain(
    `Authored 3 records: ${AUTHORED.join(' ')} Wrote .ia/.gitignore, ignoring work/ and distributions/.`,
  );
  expect(text).toContain(`Captured ${snapshot.records.length} records at revision ${snapshot.revision.slice(0, 12)}`);
  expect(text).toContain(' to .ia/work/snapshot/current.json.');
  expect(text).toContain('Project skipped: no host was selected.');
  expect(text).toContain(
    'Run "ia validate" to check the workspace, or "ia position" for the position body an agent starts from.',
  );
  expect(text).not.toContain('ia pack');
  expect(tree(root)).toEqual(await referenceTree());
  // The plan says the same before anything is written: no distribution, so a pack refuses; --system adds the local
  // system, and its apply command carries --system.
  const planned = (await run(['init', target('demo', false)])).stdout.replace(/\s+/g, ' ');
  expect(planned).toContain('no distribution, so ia pack refuses until one is authored');
  expect(planned).not.toContain('Local system');
  const other = target('demo', false),
    system = (await run(['init', other, '--system'])).stdout.replace(/\s+/g, ' ');
  expect(system).toContain(
    'Local system @system demo, its steward @agent demo-steward and @mandate demo-stewardship; @distribution demo-distribution rooted at it',
  );
  expect(system).toContain('@workspace demo composing 11 systems and @system demo; its participant @agent demo');
  expect(system).not.toContain('no distribution');
  expect(system).toContain(`Apply with "ia init ${quote(other)} --system --apply --yes".`);
  const local = await run(['init', other, '--system', '--apply', '--yes']);
  expect(local.exitCode, local.stderr).toBe(0);
  expect(local.stdout.replace(/\s+/g, ' ')).toContain(
    'Run "ia validate" to check the workspace, or "ia pack --descriptor .ia/release.json" to build its release.',
  );
});

it('initializes a directory reached through a link, and a new one under a linked parent, at their real paths', async () => {
  // macOS /tmp and a linked checkout reach the target through a link; links below the root stay refused.
  const real = scratch('init-link-real'),
    linked = resolve(scratch('init-link-parent'), 'linked');
  symlinkSync(real, linked, 'junction');
  expect(resolveTarget(linked, undefined)).toBe(realpathSync(real));
  expect(resolveTarget(real, resolve(linked, 'demo'))).toBe(resolve(realpathSync(real), 'demo'));
  const applied = await run(['init', resolve(linked, 'demo'), '--apply', '--yes']);
  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(existsSync(resolve(real, 'demo/.ia/release.json'))).toBe(true);
  // A decline reports the target as typed; only its decision key is the real path.
  const declined = json(
    await run(['init', linked, '--decline', 'today', '--json'], {
      env: { IA_HOME: resolve(scratch('init-link-home'), '.ia') },
    }),
  );
  expect(declined.root).toBe(linked);
});

it('init --system authors the local system, its steward and a @distribution rooted at it, and its release packs', async () => {
  const root = target();
  const applied = await apply(root, ['--system']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const envelope = json(applied);
  expect(envelope.plan.owns).toContain('.ia/src/systems/demo/');
  expect(envelope.plan.starter).toMatchObject({
    system: true,
    paths: [
      '.ia/src/workspace.ia',
      '.ia/src/systems/demo/system.ia',
      '.ia/src/systems/demo/records/distribution.ia',
      '.ia/release.json',
    ],
    descriptor: { distribution: null },
  });
  // The three records, then the local system, its steward and stewardship mandate, then the release root.
  expect(envelope.applied).toMatchObject({
    distribution: 'workspace-system/definition/distribution/demo-distribution',
    authored: [
      ...AUTHORED,
      'floor/definition/system/demo',
      'agent-system/binding/agent/demo-steward',
      'agent-system/policy/mandate/demo-stewardship',
      'workspace-system/definition/distribution/demo-distribution',
    ],
    effects: { project: 'skipped' },
  });
  const systemSource = readFileSync(resolve(root, '.ia/src/systems/demo/system.ia'), 'utf8');
  // The stewardship mandate, the file's last record, covers the system folder alone and states no scope, either of
  // which would widen it to every source of the workspace.
  const stewardship = systemSource.slice(systemSource.indexOf('@mandate demo-stewardship\n'));
  expect(stewardship).toMatch(/^@mandate demo-stewardship\n/);
  expect(stewardship).toContain('    participant @agent demo-steward\n');
  expect(stewardship).toContain('  authority\n');
  expect(stewardship.slice(stewardship.indexOf('  authority\n'))).toBe(
    [
      '  authority',
      '    participant @agent demo-steward',
      '    moves [Observation, Verification, Synthesis, Delegation, Execution]',
      '    covers [".ia/src/systems/demo/"]',
      '',
    ].join('\n'),
  );
  const validatedSystem = await run(['validate', '--root', root, '--json']);
  expect(validatedSystem.exitCode, validatedSystem.stdout).toBe(0);
  expect(
    json(validatedSystem).findings.filter((finding: { severity: string }) => finding.severity === 'error'),
  ).toEqual([]);
  expect(readFileSync(resolve(root, '.ia/src/systems/demo/records/distribution.ia'), 'utf8')).toContain(
    '  distribution\n    records [@system demo]\n',
  );
  // SPEC `init --system`: a repository that owns vocabulary composes its own system, after the base's,
  // so the packet renders a pointer line for it.
  expect(readFileSync(resolve(root, '.ia/src/workspace.ia'), 'utf8')).toContain(
    `    systems [${[...base.systems, 'demo'].map((system) => `@system ${system}`).join(', ')}]\n`,
  );
  expect(renderProjectionFor(root, 'claude').files[0]!.text).toContain(
    '- `floor/definition/system/demo`: words none; band 100; steward `agent-system/binding/agent/demo-steward`; reach `ia position --seat floor/definition/system/demo`',
  );
  expect(JSON.parse(readFileSync(resolve(root, '.ia/release.json'), 'utf8')).distribution).toBe(
    'workspace-system/definition/distribution/demo-distribution',
  );
  // The packer releases only records inside system folders (apps/distribution/src/snapshot.ts): the root is the
  // system registration, so the archive holds the system folder alone and externalizes the base.
  const packed = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
  expect(packed.exitCode, packed.stderr).toBe(0);
  expect(json(packed).manifest).toMatchObject({
    distribution: 'workspace-system/definition/distribution/demo-distribution',
    roots: ['floor/definition/system/demo'],
    systems: [{ name: 'demo', path: '.ia/src/systems/demo' }],
    dependencies: [{ id: BASE_ID, range: `^${pin.version}` }],
  });
  expect(json(packed).manifest.files.map((file: { path: string }) => file.path)).toEqual([
    '.ia/src/systems/demo/records/distribution.ia',
    '.ia/src/systems/demo/system.ia',
  ]);
});

/**
 * A `--system` workspace whose own system registers `word` with `@schema <schema>` and declares that schema in its
 * folder, with one record of the word, `@<word> oak`, written at `record`; and what `ia validate` says of it.
 */
const localWord = async (
  word: string,
  schema: string,
  kind: 'definition' | 'binding' = 'definition',
  record = '.ia/src/systems/demo/records/furniture.ia',
) => {
  const root = target();
  expect((await apply(root, ['--system'])).exitCode).toBe(0);
  const system = resolve(root, '.ia/src/systems/demo/system.ia');
  const [category, artifactSet] =
    kind === 'binding' ? ['process', 'execution'] : ['representation', 'product-definition'];
  const declared = readFileSync(system, 'utf8')
    .replace(
      '    - workspace-system\n',
      `    - workspace-system\n  discriminators\n    ${word} lowers to ${kind}\n      category ${category}\n      facets [${word}]\n      schema @schema ${schema}\n      artifact-set ${artifactSet}\n      primitive Attention\n      move Observation\n`,
    )
    .replace('    applies []\n', `    applies [${word}]\n`);
  expect(declared).toContain(`    ${word} lowers to ${kind}\n`);
  expect(declared).toContain(`    applies [${word}]\n`);
  writeFileSync(system, declared);
  mkdirSync(resolve(root, '.ia/src/systems/demo/schemas'));
  writeFileSync(
    resolve(root, `.ia/src/systems/demo/schemas/${schema}.schema.ia`),
    `#! ia 1.0\n\n@schema ${schema}\n  lowers to ${kind}\n  sections\n    must have meaning\n    closed\n  fields\n    must have meaning.says as text\n    must have meaning.answers as text\n`,
  );
  writeFileSync(
    resolve(root, record),
    `#! ia 1.0\n\n@${word} oak\n  meaning\n    says "An oak desk."\n    answers "Which desk is made of oak?"\n`,
  );
  return { root, validated: await run(['validate', '--root', root, '--json']) };
};

it('records what a local word or schema named like a public word meets, with desk as the case', async () => {
  // The base registers `desk` with `@schema desk`. A local word and a local schema each replace the base's by name,
  // one without the other. A workspace that held only one of the two before this base holds it in one of the forms
  // below, and each is refused; a local pair named alike replaces the public pair. The release note for the `@desk`
  // word states this; change the note and this case together.

  // A local word `desk` with a schema of another name leaves the base's `@schema desk` with no word.
  const word = await localWord('desk', 'furniture-desk');
  expect(word.validated.exitCode, word.validated.stdout).toBe(1);
  expect(json(word.validated).findings).toContainEqual(
    expect.objectContaining({
      code: 'IA-COMP-SCHEMA-UNREFERENCED',
      severity: 'error',
      path: expect.stringMatching(/\/workspace-system\/schemas\/desk\.schema\.ia$/),
    }),
  );
  // A local `@schema desk` under a word of another name becomes the schema of the base's `desk` word as well.
  const schema = await localWord('workstation', 'desk');
  expect(schema.validated.exitCode, schema.validated.stdout).toBe(1);
  expect(json(schema.validated).message).toContain('IA-LANG-SCHEMA-KIND-MISMATCH');
  expect(json(schema.validated).message).toContain("'desk' lowers to binding but @schema desk lowers to definition");
  const binding = await localWord('workstation', 'desk', 'binding');
  expect(binding.validated.exitCode, binding.validated.stdout).toBe(1);
  expect(json(binding.validated).message).toContain('IA-COMP-SCHEMA-MULTIPLE');
  expect(json(binding.validated).message).toContain('@schema desk is enrolled 2 times');
  // A local word and schema that are both named `desk` replace the public pair: the record is the local system's.
  const pair = await localWord('desk', 'desk');
  expect(pair.validated.exitCode, pair.validated.stdout).toBe(0);
  expect(json(pair.validated).status).toBe('admitted');
  const read = await run(['read', 'demo/definition/desk/oak', '--root', pair.root, '--json']);
  expect(read.exitCode, read.stdout).toBe(0);
  expect(json(read)).toMatchObject({ identity: 'demo/definition/desk/oak', body: 'An oak desk.' });
  // The minimum base leaves such a record to the workspace too: no base's schema judges `@desk oak`, and the word,
  // the schema and the record sit in one system folder, so a package ships them together. The commands that ask for
  // the minimum go on as they do for a local word that no base registers: `ia floor`, `ia pack`, and `ia update`, run
  // here as an offline preview on the newest base, which is the base the workspace is locked on.
  const floor = await run(['floor', '--root', pair.root, '--json']);
  const updated = await run(['update', BASE_ID, '--offline', '--root', pair.root, '--json']);
  const packed = await run(['pack', '--root', pair.root, '--descriptor', '.ia/release.json', '--json']);
  expect(
    { floor: floor.exitCode, update: updated.exitCode, pack: packed.exitCode },
    [floor, updated, packed].map((result) => result.stdout + result.stderr).join('\n'),
  ).toEqual({ floor: 0, update: 0, pack: 0 });
  expect(json(floor)).toMatchObject({ newest: pin.version, gaps: [] });
  expect(json(floor).floor).not.toBeNull();
  expect(json(packed).status).toBe('packed');
}, 120_000);

it('leaves a desk outside its system folder to the workspace in an offline update preview on the newest base, and measures it for a release', async () => {
  // The local pair of the case above, with `@desk oak` in a file outside every system folder. `ia validate` admits the
  // workspace. A workspace that updates keeps every source beside its records, so the minimum `ia update` asks for
  // leaves the desk to the workspace wherever the word and its schema are declared. It is run here as an offline
  // preview on the newest base, which is the base the workspace is locked on, and its plan keeps that base.
  const { root, validated } = await localWord('desk', 'desk', 'definition', '.ia/src/furniture.ia');
  expect(validated.exitCode, validated.stdout).toBe(0);
  expect(json(validated).status).toBe('admitted');
  const preview = await run(['update', BASE_ID, '--offline', '--root', root, '--json']);
  expect(preview.exitCode, preview.stdout + preview.stderr).toBe(0);
  expect(json(preview).plan.lock.packages).toMatchObject([{ id: BASE_ID, version: pin.version }]);
  // A release is measured by what ships together: whole system folders, and a file outside them is a unit of its
  // own. That file declares neither the word nor its schema, so `ia floor` still measures the desk, and no base's
  // schema reads a desk that has a meaning alone.
  const floor = await run(['floor', '--root', root, '--json']);
  expect(floor.exitCode, floor.stdout + floor.stderr).toBe(1);
  expect(json(floor)).toMatchObject({
    status: 'no-floor',
    floor: null,
    newest: pin.version,
    gaps: [
      { source: '.ia/src/furniture.ia', record: 'oak', word: 'desk', kind: 'required-section', key: 'desk.seat' },
      { source: '.ia/src/furniture.ia', record: 'oak', word: 'desk', kind: 'required-section', key: 'desk.work' },
    ],
  });
});

it('holds a release to the base that has desk when its desk would ship without the registration and the schema', async () => {
  // `ia validate` admits each of these workspaces: it reads `@desk front` with a registration and a schema that the
  // workspace authors itself. A package ships whole system folders, though, and here the two sit outside the folder of
  // the system that holds the desk. So the desk would ship without them, and a base reads it only once it registers
  // the word: `ia floor` and `ia pack` hold the declared range to that base.
  const carried = readBases(cli).map((entry) => entry.pin.version);
  const words = (
    JSON.parse(readFileSync(resolve(cli, 'assets/language-compat.json'), 'utf8')) as {
      bases: { version: string; words: Record<string, unknown> }[];
    }
  ).bases;
  const since = carried.find((version) =>
    Object.hasOwn(words.find((entry) => entry.version === version)?.words ?? {}, 'desk'),
  )!;
  const below = carried[carried.indexOf(since) - 1]!;
  expect([since, below].every((version) => typeof version === 'string')).toBe(true);
  const stored = (root: string, path: string): string => {
    const store = resolve(root, '.ia/distributions/store');
    const digest = readdirSync(store).find((entry) => existsSync(resolve(store, entry, path)));
    return readFileSync(resolve(store, digest!, path), 'utf8');
  };
  const SYSTEM = '.ia/src/systems/workspace-system/system.ia',
    SCHEMA = '.ia/src/systems/workspace-system/schemas/desk.schema.ia';
  const arrangements: Record<string, (root: string) => void> = {
    // An authored copy of the installed `workspace-system`, whose folder the descriptor leaves to the language base.
    'a system left to a dependency': (root) => {
      mkdirSync(resolve(root, dirname(SCHEMA)), { recursive: true });
      writeFileSync(resolve(root, SYSTEM), stored(root, SYSTEM));
      writeFileSync(resolve(root, SCHEMA), stored(root, SCHEMA));
    },
    // A file outside every system folder, under a system named `floor`, which no system has to require.
    'a file outside every system folder': (root) => {
      const schema = stored(root, SCHEMA);
      writeFileSync(
        resolve(root, '.ia/src/local.ia'),
        [
          '#! ia 1.0',
          '',
          '@system floor',
          '  provider "example.local"',
          '  version "1.0.0"',
          '  describes "A local system that registers desk."',
          '  discriminators',
          '    desk lowers to binding',
          '      category process',
          '      facets [desk]',
          '      schema @schema desk',
          '      artifact-set execution',
          '      primitive Attention',
          '      move Delegation',
          '',
          schema.slice(schema.indexOf('@schema desk')),
        ].join('\n'),
      );
    },
  };
  for (const [name, arrange] of Object.entries(arrangements)) {
    const root = target();
    expect((await apply(root, ['--system'])).exitCode, name).toBe(0);
    arrange(root);
    writeFileSync(
      resolve(root, '.ia/src/systems/demo/records/desks.ia'),
      [
        '#! ia 1.0',
        '',
        '@workspace counter',
        '  meaning',
        '    says "The counter of the shop."',
        '    answers "Where is work received?"',
        '  composition',
        '    systems [@system agent-system, @system work-system, @system workspace-system, @system learning-system]',
        '',
        '@desk front',
        '  meaning',
        '    says "The front desk of the shop."',
        '    answers "Where does a request arrive?"',
        '  seat',
        '    workspace @workspace counter',
        '    entry true',
        '    occupant @agent demo-steward',
        '  work',
        '    takes [observation]',
        '    gives [task]',
        '    activities ["receive execution act"]',
        '',
      ].join('\n'),
    );
    const declare = (range: string): void => {
      const path = resolve(root, '.ia/release.json');
      const descriptor = JSON.parse(readFileSync(path, 'utf8'));
      descriptor.dependencies.find((row: { id: string }) => row.id === BASE_ID).range = range;
      writeFileSync(path, JSON.stringify(descriptor, null, 2) + '\n');
    };
    declare(`^${below}`);
    const validated = await run(['validate', '--root', root, '--json']);
    expect(validated.exitCode, `${name}: ${validated.stdout}`).toBe(0);
    expect(json(validated).status, name).toBe('admitted');
    const floor = await run(['floor', '--root', root, '--json']);
    expect(floor.exitCode, name).toBe(1);
    expect(json(floor), name).toMatchObject({
      status: 'range-too-low',
      floor: since,
      gaps: [{ source: '.ia/src/systems/demo/records/desks.ia', record: 'front', word: 'desk', kind: 'word' }],
    });
    const refused = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
    expect(refused.exitCode, name).toBe(3);
    expect(json(refused), name).toMatchObject({
      code: 'IA-CLI-CONFLICT',
      message: expect.stringContaining(`below the minimum ${since} its records need`),
    });
    expect(json(refused).message, name).toContain(`uses the word desk, which ${below} does not register`);
    // With the range the refusal asks for, the release packs: the archive holds the desk and neither of the two.
    declare(`^${since}`);
    const packed = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
    expect(packed.exitCode, `${name}: ${packed.stdout}${packed.stderr}`).toBe(0);
    expect(json(packed).manifest.dependencies, name).toEqual([{ id: BASE_ID, range: `^${since}` }]);
    expect(
      json(packed).manifest.files.map((file: { path: string }) => file.path),
      name,
    ).toEqual([
      '.ia/src/systems/demo/records/desks.ia',
      '.ia/src/systems/demo/records/distribution.ia',
      '.ia/src/systems/demo/system.ia',
    ]);
    rmSync(root, { recursive: true, force: true });
  }
}, 240_000);

it('warns about each desk rule an initialized workspace breaks, and refuses nothing', async () => {
  // Rules 1 to 4 of docs/specs/desks, section 3, are built-in checks that need no law, so they run in a workspace that
  // holds the language base only. The starter workspace names no public agent, so no occupant is compared.
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const desk = (name: string, seat: readonly string[], work: readonly string[], routes: readonly string[] = []) =>
    [
      `@desk ${name}`,
      '  meaning',
      `    says "The ${name} desk."`,
      `    answers "What is done at the ${name} desk?"`,
      '  seat',
      ...seat.map((row) => `    ${row}`),
      '    occupant @agent demo',
      '  work',
      ...work.map((row) => `    ${row}`),
      ...(routes.length === 0 ? [] : ['  relationships', ...routes.map((row) => `    ${row}`)]),
      '',
    ].join('\n');
  /** The structure warnings of one validation, which admits the workspace and exits 0 whatever they say. */
  const warnings = async (...records: readonly string[]): Promise<readonly string[]> => {
    writeFileSync(resolve(root, '.ia/src/desks.ia'), ['#! ia 1.0', '', ...records].join('\n'));
    const validated = await run(['validate', '--root', root, '--json']);
    expect(validated.exitCode, validated.stdout).toBe(0);
    expect(json(validated).status).toBe('admitted');
    const findings: { code: string; severity: string; message: string }[] = json(validated).findings;
    expect(findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    const structure = findings.filter((finding) => finding.code === 'IA-COMP-WORKSPACE-STRUCTURE');
    expect(structure.map((finding) => finding.severity)).toEqual(structure.map(() => 'warning'));
    return structure.map((finding) => finding.message);
  };

  // Two desks that keep every rule: one entry desk, words of systems the workspace composes, a route inside it.
  expect(
    await warnings(
      desk(
        'front',
        ['workspace @workspace demo', 'entry'],
        ['takes [observation]', 'gives [task]', 'activities ["triage context orient"]'],
        ['routes to @desk back'],
      ),
      desk(
        'back',
        ['workspace @workspace demo'],
        ['takes [task]', 'gives [decision]', 'activities ["decide governance plan"]'],
      ),
    ),
  ).toEqual([]);

  // A second workspace that composes two systems, and two desks that break each rule.
  const broken = await warnings(
    [
      '@workspace annex',
      '  meaning',
      '    says "A second workspace of this repository."',
      '    answers "What does the annex hold?"',
      '  composition',
      '    systems [@system agent-system, @system workspace-system]',
      '',
    ].join('\n'),
    desk(
      'Front',
      ['workspace @workspace demo'],
      ['takes [gizmo]', 'gives [task]', 'activities ["triage context orient"]'],
      ['routes to @desk archive'],
    ),
    desk(
      'archive',
      ['workspace @workspace annex'],
      ['takes [task]', 'gives [task]', 'activities ["file execution act"]'],
    ),
  );
  // Every structure warning of the run, in its order, and nothing beside them.
  expect(broken).toEqual([
    // The second workspace names no parent: a workspace structure warning, not a desk rule.
    ".ia/src/desks.ia:3: dangling-parent: annex has no governed-by row and is not the repository's own workspace; name its parent, or the directory must say it is a root.",
    // Rule 2: neither workspace has an entry desk.
    '.ia/src/desks.ia:3: no-entry-desk: annex declares 1 desk (archive) and no entry desk; a workspace that declares desks has exactly one, the desk whose seat.entry is true.',
    // Rule 4: the name as written.
    '.ia/src/desks.ia:10: desk-name: the desk name Front does not fit a binding key; a desk name is lowercase letters, with single hyphens allowed between them.',
    // Rule 1: a word no system registers.
    '.ia/src/desks.ia:18: unregistered-word: front lists gizmo in work.takes, and no system registers that word here; a desk takes and gives words of the systems its workspace composes.',
    // Rule 3: a route into another workspace that does not arrive at its entry desk.
    '.ia/src/desks.ia:22: past-the-front-desk: front of demo routes to archive, a desk of annex that is not its entry desk; work crosses between workspaces through the entry desk.',
    // Rule 1: a word of a system the desk's workspace does not compose, once for each field.
    '.ia/src/desks.ia:32: word-outside-workspace: archive lists task in work.takes; work-system registers that word, and annex does not compose work-system.',
    '.ia/src/desks.ia:33: word-outside-workspace: archive lists task in work.gives; work-system registers that word, and annex does not compose work-system.',
    '.ia/src/workspace.ia:3: no-entry-desk: demo declares 1 desk (front) and no entry desk; a workspace that declares desks has exactly one, the desk whose seat.entry is true.',
  ]);
}, 120_000);

it('reserves as a desk name every entry point the runtime names', async () => {
  // Rule 4 keeps a declared desk off the built-in entry points and the retired one. The desk checks repeat those names,
  // because the runtime that owns them depends on the compliance package through @inventarch/db. This case holds that
  // copy, and the message that lists it, to the runtime's own lists: an entry point added there fails here until the
  // desk checks reserve it.
  const names: readonly string[] = [...ENTRIES, ...Object.keys(RENAMED)];
  const listed = (words: readonly string[]): string =>
    words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const lines = [
    '#! ia 1.0',
    '',
    ...names.flatMap((name) => [
      `@desk ${name}`,
      '  meaning',
      `    says "A desk named ${name}."`,
      `    answers "What is done at the ${name} desk?"`,
      '  seat',
      '    workspace @workspace demo',
      '    occupant @agent demo',
      '  work',
      '    takes [task]',
      '    gives [task]',
      '    activities ["triage context orient"]',
      '',
    ]),
  ];
  writeFileSync(resolve(root, '.ia/src/desks.ia'), lines.join('\n'));
  const validated = await run(['validate', '--root', root, '--json']);
  expect(validated.exitCode, validated.stdout).toBe(0);
  expect(json(validated).status).toBe('admitted');
  const findings: { code: string; message: string }[] = json(validated).findings;
  // The other warnings these desks cause, such as the missing entry desk, are not this case's subject.
  expect(
    findings
      .filter((finding) => finding.code === 'IA-COMP-WORKSPACE-STRUCTURE')
      .map((finding) => finding.message)
      .filter((message) => message.includes(': reserved-name: ')),
    'RESERVED_NAMES in packages/compliance/src/desk-structure.ts reserves every entry point the runtime names',
  ).toEqual(
    names.map(
      (name) =>
        `.ia/src/desks.ia:${lines.indexOf(`@desk ${name}`) + 1}: reserved-name: the desk name ${name} is reserved; ${listed(ENTRIES)} are the built-in entry points, and ${listed(Object.keys(RENAMED))} is the retired one.`,
    ),
  );
}, 120_000);

/**
 * What an owner adds to protect the sources, as `ia doctor`'s `source-protection` row asks: a `@hook` over `.ia/src/**`
 * for every edit tool, and a subagent for the steward, whose capability renders it as a host agent.
 */
const SOURCE_HOOK = 'hook-authoring-system/binding/hook/source-edits';
const SOURCE_GUARD = `#! ia 1.0

@hook source-edits
  meaning
    says "Require a mandate for every source edit."
    answers "Who may change a source?"
  hook
    event PreToolUse
    tools [Write, Edit, MultiEdit]
    paths [".ia/src/**"]
    message "Use your mandate."

@capability system-stewardship
  meaning
    says "Reads and edits the demo system's records."
    answers "Which records may the steward change?"
  execution
    effects [read, local-write]

@agent-profile steward
  meaning
    says "The demo system's steward as a subagent."
    answers "Which profile acts as the demo steward?"
  composition
    agent @agent demo-steward
    mandate @mandate demo-stewardship
    capabilities [@capability system-stewardship]
  execution
    role steward
    outcomes steward-findings-v1
    mandate-contract steward-v1
`;

it('bounds the init --system steward to its system folder under a registered source guard', async () => {
  // The edit guard (runtime R22) as Claude Code runs it: the group `ia host claude --apply` registers for the owner's
  // `@hook`, its handler given the event on stdin. The steward's subagent may author its own system's records only;
  // a sibling system and `.ia/src/workspace.ia` are governed by demo-mandate alone, which binds @agent demo.
  const root = realpathSync(target()),
    env = { IA_HOST_HOME: scratch('init-host-home') };
  expect((await apply(root, ['--system'])).exitCode).toBe(0);
  writeFileSync(resolve(root, '.ia/src/guard.ia'), SOURCE_GUARD);
  const validated = await run(['validate', '--root', root, '--json']);
  expect(validated.exitCode, validated.stdout).toBe(0);
  const hosted = await run(['host', 'claude', '--root', root, '--apply', '--yes', '--json'], { env });
  expect(hosted.exitCode, hosted.stdout).toBe(0);
  // The profile renders a subagent, so `agent_type: steward` is what the host sends for its edits.
  expect(existsSync(resolve(root, '.claude/agents/steward.md'))).toBe(true);
  const groups: readonly { hooks: readonly { command: string; args: readonly string[] }[] }[] = JSON.parse(
    readFileSync(resolve(root, '.claude/settings.local.json'), 'utf8'),
  ).hooks.PreToolUse;
  const [handler] = groups.find((group) => group.hooks[0]!.args.at(-1) === SOURCE_HOOK)!.hooks;
  /** The handler's decision on one Write: undefined when it allows the edit, else its refusal reason. */
  const guarded = async (path: string, actor: Readonly<Record<string, string>> = {}): Promise<string | undefined> => {
    const result = await runBounded(handler!.command, [...handler!.args], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: resolve(root, path), content: 'x' },
        ...actor,
      }),
      timeoutMs: 60_000,
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    expect(result.status, result.stderr).toBe(0);
    return (JSON.parse(result.stdout) as { hookSpecificOutput?: { permissionDecisionReason?: string } })
      .hookSpecificOutput?.permissionDecisionReason;
  };
  const steward = { agent_id: 'subagent-1', agent_type: 'steward' };
  expect(await guarded('.ia/src/systems/demo/records/task.ia', steward)).toBeUndefined();
  for (const path of ['.ia/src/systems/other/records/task.ia', '.ia/src/workspace.ia']) {
    const refused = await guarded(path, steward);
    expect(refused?.split(':')[0], path).toBe('IA-HOOK-NOT-MANDATED');
    expect(refused, path).toContain(
      'subagent steward acts as agent-system/binding/agent/demo-steward (agent-composition-system/binding/agent-profile/steward)',
    );
    expect(refused, path).toContain(
      'no mandate that governs here binds the acting @agent: agent-system/policy/mandate/demo-mandate binds agent-system/binding/agent/demo',
    );
  }
  // The main session acts as the workspace's participant, whose workspace-wide mandate is unchanged.
  for (const path of [
    '.ia/src/systems/demo/records/task.ia',
    '.ia/src/systems/other/records/task.ia',
    '.ia/src/workspace.ia',
  ])
    expect(await guarded(path), path).toBeUndefined();
});

it('refuses to pack a default initialization, which names no distribution, before reading anything else', async () => {
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const before = tree(root);
  for (const machine of [true, false]) {
    const refused = await run([
      'pack',
      '--root',
      root,
      '--descriptor',
      '.ia/release.json',
      ...(machine ? ['--json'] : []),
    ]);
    expect(refused.exitCode).toBe(3);
    if (machine) {
      expect(json(refused)).toMatchObject({
        code: 'IA-CLI-CONFLICT',
        where: { path: '.ia/release.json' },
        message: 'The release descriptor .ia/release.json names no distribution, so this workspace has nothing to pack',
      });
      // The one next command prints the word's schema; a release needs a @distribution in a system folder.
      expect(commandsIn(json(refused).next)).toEqual(['ia vocabulary distribution']);
    } else expect(refused.stderr).toContain('IA-CLI-CONFLICT');
  }
  // Nothing was written, not even the default output directory the packer would create.
  expect(tree(root)).toEqual(before);
  const named = await run(['vocabulary', 'distribution', '--json']);
  expect(named.exitCode).toBe(0);
  // Before the packer reads anything else: a source that does not parse does not change the refusal.
  writeFileSync(resolve(root, '.ia/src/broken.ia'), '#! ia 1.0\n@agent\n');
  expect(json(await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']))).toMatchObject({
    code: 'IA-CLI-CONFLICT',
    where: { path: '.ia/release.json' },
  });
  // Only a release descriptor, as db decodes it, is the CLI's to classify: any other file is the packer's to refuse.
  writeFileSync(resolve(root, 'package.json'), JSON.stringify({ name: 'my-app', version: '1.0.0' }) + '\n');
  const other = json(await run(['pack', '--root', root, '--descriptor', 'package.json', '--json']));
  expect(other.code).not.toBe('IA-CLI-CONFLICT');
  expect(other.message).toContain('contract-invalid');
});

it('positions, projects and formats a default initialization with no local @system', async () => {
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  // K0 is the repository's @workspace; its mandates are the participant's, whose scope names that workspace.
  const position = json(await run(['position', '--root', root, '--json']));
  expect(position.ok).toBe(true);
  expect(position.body.mandates.map((row: { identity: string; band: number }) => [row.identity, row.band])).toEqual([
    ['agent-system/policy/mandate/demo-mandate', 100],
  ]);
  // The packet renders that one participant and its mandate, and no file for any system.
  const { files, receipt } = renderProjectionFor(root, 'claude');
  expect(receipt.participants).toEqual(['agent-system/binding/agent/demo']);
  expect(receipt.mandates).toEqual(['agent-system/policy/mandate/demo-mandate']);
  expect(files.map((file) => file.path)).toEqual([
    '.claude/rules/ia-workspace.md',
    '.claude/skills/ia-authoring/SKILL.md',
  ]);
  // The starter file sits under the workspace's authored root, outside every system folder, and the formatter takes
  // it (the authoring-system draft target).
  const checked = json(await run(['format', '--root', root, '--check', '--json']));
  expect(checked).toMatchObject({ mode: 'check', changed: 0 });
  expect(checked.files).toEqual([{ path: '.ia/src/workspace.ia', status: 'unchanged', findings: expect.any(Array) }]);
  const path = resolve(root, '.ia/src/workspace.ia'),
    text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace('    says "The IDE agent', '    says    "The IDE agent'));
  const differs = await run(['format', '--root', root, '--check', '--json']);
  expect(differs.exitCode).toBe(1);
  expect(json(differs).files).toEqual([
    { path: '.ia/src/workspace.ia', status: 'differs', findings: expect.any(Array) },
  ]);
  const written = await run(['format', '--root', root, '--write', '--json']);
  expect(written.exitCode).toBe(0);
  expect(json(written).changed).toBe(1);
  expect(readFileSync(path, 'utf8')).toBe(text);
});

it('packs a --system workspace with null provenance and installs that archive into a second one, offline', async () => {
  const fetch = vi.fn(() => {
    throw new Error('No network request is permitted');
  });
  vi.stubGlobal('fetch', fetch);
  const root = target();
  expect((await apply(root, ['--system'])).exitCode).toBe(0);
  // The packed manifest's provenance, the no-Git half.
  const packed = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
  expect(packed.exitCode, packed.stderr).toBe(0);
  const archive = json(packed);
  expect(archive.manifest.source).toEqual({ repository: null, commit: null, recipe: 'ustar-v1', epoch: 0 });
  expect(archive.manifest.roots).toEqual(['floor/definition/system/demo']);
  expect(archive.manifest.systems.map((system: { name: string }) => system.name)).toEqual(['demo']);
  expect(archive.manifest.dependencies).toEqual([{ id: BASE_ID, range: `^${pin.version}` }]);
  // A second freshly initialized workspace installs it from a local catalog, offline.
  const consumer = target('consumer');
  expect((await apply(consumer)).exitCode).toBe(0);
  mkdirSync(resolve(consumer, '.ia/work/dist'), { recursive: true });
  cpSync(resolve(root, '.ia/work/dist', archive.path), resolve(consumer, '.ia/work/dist', archive.path));
  writeFileSync(
    resolve(consumer, '.ia/work/catalog.json'),
    JSON.stringify([
      { path: `.ia/work/dist/${archive.path}`, withdrawn: false },
      { path: `.ia/distributions/cache/${pin.archive}.ia.tgz`, withdrawn: false },
    ]) + '\n',
  );
  const installed = await run([
    'install',
    'local/demo@^0.1.0',
    '--root',
    consumer,
    '--catalog',
    '.ia/work/catalog.json',
    '--offline',
    '--apply',
    '--yes',
    '--json',
  ]);
  expect(installed.exitCode, installed.stdout).toBe(0);
  expect(json(installed).plan.changes.added).toEqual(['local/demo']);
  expect((await run(['validate', '--root', consumer, '--json'])).exitCode).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

const GIT_TIMEOUT = Number(process.env['IA_TEST_SUBPROCESS_TIMEOUT_MS']) || 30_000;
/** A scratch Git checkout. Commit signing is disabled for this throwaway fixture repository only. */
async function git(root: string, ...args: string[]): Promise<string> {
  const got = await runBounded(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, timeoutMs: GIT_TIMEOUT },
  );
  if (got.status !== 0) throw new Error(`git ${args.join(' ')} failed (${String(got.status)}): ${got.stderr}`);
  return got.stdout.trim();
}
/** Git is looked for no higher than the scratch parent, so an enclosing checkout cannot change these results. */
const contained = (root: string): HostOptions => ({ env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) } });

it('sources provenance from an HTTPS remote and HEAD, and says which fact was missing otherwise', async () => {
  const root = target();
  expect(json(await plan(root, [], contained(root))).plan.starter.provenance).toEqual({
    status: 'local',
    missing: 'checkout',
  });
  await git(root, 'init', '--quiet');
  expect(json(await plan(root, [], contained(root))).plan.starter.provenance).toEqual({
    status: 'local',
    missing: 'commit',
  });
  await git(root, 'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  expect(json(await plan(root, [], contained(root))).plan.starter.provenance).toEqual({
    status: 'local',
    missing: 'https-remote',
  });
  // An SSH remote is not an HTTPS remote, and is never rewritten into a guessed one (the initialization spec §2).
  await git(root, 'remote', 'add', 'origin', 'git@example.invalid:fixture/demo.git');
  const ssh = json(await plan(root, [], contained(root)));
  expect(ssh.plan.starter.provenance).toEqual({ status: 'local', missing: 'https-remote' });
  expect(ssh.plan.starter.descriptor.source.repository).toBeNull();
  await git(root, 'remote', 'set-url', 'origin', 'https://token@example.invalid/fixture/demo.git');
  expect(json(await plan(root, [], contained(root))).plan.starter.provenance.missing).toBe('https-remote');
  const repository = 'https://example.invalid/fixture/demo.git';
  await git(root, 'remote', 'set-url', 'origin', repository);
  const commit = await git(root, 'rev-parse', 'HEAD'),
    epoch = Number(await git(root, 'log', '-1', '--format=%ct'));
  const human = await run(['init', root], contained(root));
  expect(human.stdout).toContain(`${repository} at ${commit.slice(0, 12)}`);
  // The Git half: the packed manifest of a --system release carries that remote and HEAD.
  expect((await apply(root, ['--system'], contained(root))).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(resolve(root, '.ia/release.json'), 'utf8')).source).toEqual({
    repository,
    commit,
    recipe: 'ustar-v1',
    epoch,
  });
  const packed = await run(['pack', '--root', root, '--descriptor', '.ia/release.json', '--json']);
  expect(packed.exitCode, packed.stderr).toBe(0);
  expect(json(packed).manifest.source).toEqual({ repository, commit, recipe: 'ustar-v1', epoch });
});

it('normalizes name edges without collapsing internal hyphens or changing Unicode normalization', () => {
  for (const [input, expected] of [
    ['', ''],
    ['---', ''],
    ['--My Project!--', 'my-project'],
    ['a--b', 'a--b'],
    ['a - _ b', 'a---b'],
    ['\u0130 / \u03a9 / B', 'i-b'],
    ['A💡B', 'a-b'],
    ['  A___B...C  ', 'a-b-c'],
  ] as const) {
    expect(normalizeName(input), input).toBe(expected);
  }
});

it('normalizes adversarial internal hyphen runs within a bounded subprocess', async () => {
  // An internal run followed by a letter makes the old suffix regex retry at every hyphen.
  // Keep the deadline outside that process so a regression cannot block the test runner.
  const source = new URL('../src/init.ts', import.meta.url).href;
  const child = await runBounded(
    process.execPath,
    [
      '--conditions=development',
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `import assert from 'node:assert/strict';
       import { normalizeName } from ${JSON.stringify(source)};
       const hyphens = '-'.repeat(1_000_000);
       const internal = 'a' + hyphens + 'b';
       assert.equal(normalizeName(internal), internal);
       assert.equal(normalizeName(hyphens + 'A' + hyphens), 'a');
       assert.equal(normalizeName(hyphens), '');
       assert.equal(normalizeName('a' + '_'.repeat(1_000_000) + 'b'), 'a-b');
       console.log('normalized');`,
    ],
    { cwd: repository, timeoutMs: 10_000 },
  );
  expect(child.timedOut, child.stderr).toBe(false);
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe('normalized');
});

it('normalizes the directory name into the id, asks for --id when it cannot, and never invents one', async () => {
  const spaced = target('My Project!');
  expect(json(await plan(spaced)).plan.starter.id).toBe('local/my-project');
  for (const name of ['123', '---', 'agent-system']) {
    const root = target(name);
    const planned = json(await plan(root));
    expect(planned.plan.state, name).toBe('conflict');
    expect(planned.plan.starter.id, name).toBeNull();
    expect(planned.plan.conflicts[0].reason, name).toContain('--id');
    const refused = await apply(root);
    expect(refused.exitCode, name).toBe(3);
    expect(json(refused).code, name).toBe('IA-CLI-CONFLICT');
    expect(readdirSync(root), name).toEqual([]);
  }
  // --id supplies the name segment; its provider is the user's. The record names are the workspace's, never prefixed
  // with the slug.
  const named = target('123');
  const applied = await apply(named, ['--id', 'acme/tools']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(json(applied).applied).toMatchObject({
    id: 'acme/tools',
    distribution: null,
    authored: [
      'workspace-system/definition/workspace/tools',
      'agent-system/binding/agent/tools',
      'agent-system/policy/mandate/tools-mandate',
    ],
  });
  expect(existsSync(resolve(named, '.ia/src/workspace.ia'))).toBe(true);
  expect(existsSync(resolve(named, '.ia/src/systems'))).toBe(false);
  const system = target('456');
  expect(json(await apply(system, ['--id', 'acme/tools', '--system'])).applied.distribution).toBe(
    'workspace-system/definition/distribution/tools-distribution',
  );
  expect(existsSync(resolve(system, '.ia/src/systems/tools/system.ia'))).toBe(true);
  // A malformed --id is usage, decided before the target is read.
  const malformed = await apply(target(), ['--id', 'Not/Valid']);
  expect(malformed.exitCode).toBe(2);
  expect(json(malformed).code).toBe('IA-CLI-USAGE');
});

it('admits a workspace with declared fields and refuses composition.owner', async () => {
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const valid = await run(['validate', '--root', root, '--json']);
  expect(valid.exitCode).toBe(0);
  expect(json(valid)).toMatchObject({ status: 'admitted', counts: { errors: 0 } });

  const source = resolve(root, '.ia/src/workspace.ia');
  const text = readFileSync(source, 'utf8');
  expect(text).toContain('  composition\n');
  writeFileSync(source, text.replace('  composition\n', '  composition\n    owner "Sample"\n'));
  expect((await run(['validate', '--root', root, '--json'])).exitCode).toBe(1);
  const report = await run(['report', '--root', root]);
  expect(report.exitCode).toBe(1);
  expect(json(report).result.findings).toContainEqual(
    expect.objectContaining({
      code: 'IA-COMP-FIELD-UNKNOWN',
      severity: 'error',
      path: '.ia/src/workspace.ia',
      message: expect.stringContaining("closed @schema workspace does not declare 'composition.owner'"),
    }),
  );
});

it('keeps the verified starter shape and its minimum refusals', async () => {
  // An equivalent of the shape check: each starter admits (above), and removing a section a schema requires,
  // `agent-system` from the local system's `requires`, or the steward's `governance`, is refused with the recorded
  // codes.
  const codes = async (system: boolean, path: string, edit: (text: string) => string): Promise<readonly string[]> => {
    const root = target(),
      controller = new AbortController();
    await expect(
      applyInit(view(root, system), {
        packageRoot: cli,
        signal: controller.signal,
        checkpoint: (name) => {
          if (name === 'init:author') controller.abort();
        },
      }),
    ).rejects.toBeInstanceOf(Interrupted);
    const text = readFileSync(resolve(root, path), 'utf8'),
      edited = edit(text);
    expect(edited).not.toBe(text);
    writeFileSync(resolve(root, path), edited);
    let result = json(await run(['validate', '--root', root, '--json']));
    // A starter @mandate that fails admission, or the starter @agent its mandate and workspace name, fails
    // `ia validate` closed at that record; the admission report its refusal names, which runs in that state, lists the
    // findings.
    if (result.ok === false) {
      expect(result).toMatchObject({ code: 'IA-RUNTIME-REQUEST-INVALID', where: { path } });
      expect([
        'agent-system/policy/mandate/demo-mandate',
        'agent-system/binding/agent/demo',
        'agent-system/policy/mandate/demo-stewardship',
        'agent-system/binding/agent/demo-steward',
      ]).toContain(result.where.identity);
      result = json(await run(nextArgv(result.next))).result;
    }
    return result.findings
      .filter((finding: { severity: string }) => finding.severity === 'error')
      .map((finding: { code: string }) => finding.code);
  };
  const workspace = '.ia/src/workspace.ia';
  // The participant @agent requires its governance section; the @mandate its governance section too.
  expect(await codes(false, workspace, (text) => text.replace('  governance\n    applies []\n', ''))).toContain(
    'IA-COMP-SECTION-MISSING',
  );
  expect(
    await codes(false, workspace, (text) =>
      text.replace('  governance\n    requires "Claim no host permission or execution from this mandate."\n', ''),
    ),
  ).toContain('IA-COMP-SECTION-MISSING');
  // The closed schemas declare no other field.
  expect(
    await codes(false, workspace, (text) =>
      text.replace('    scope [@workspace demo]\n', '    scope [@workspace demo]\n    granted-by "x"\n'),
    ),
  ).toContain('IA-COMP-FIELD-UNKNOWN');
  const local = '.ia/src/systems/demo/system.ia';
  expect(await codes(true, local, (text) => text.replace('    - agent-system\n', ''))).toContain(
    'IA-COMP-DISCRIMINATOR-FOREIGN',
  );
  const governance = await codes(true, local, (text) => text.replace('  governance\n    applies []\n', ''));
  expect(governance).toContain('IA-COMP-SECTION-MISSING');
  expect(governance).toContain('IA-COMP-STEWARD-MISSING');
});

it('admits one plan, milestone, task and decision in a fresh workspace with no edit to the starter', async () => {
  // The neutral public example records are admitted as written. In a default workspace they sit beside the starter
  // records, outside every system folder, where a record's word decides its system; in a --system workspace's folder
  // the local system requires work-system, without which each is IA-COMP-DISCRIMINATOR-FOREIGN.
  const example = resolve(repository, 'examples/public-language/records/work.ia');
  const identities = [
    'work-system/contract/spec/example-reference-spec',
    'work-system/contract/spec/example-spec',
    'work-system/definition/decision/example-decision',
    'work-system/definition/decision/example-split-decision',
    'work-system/definition/task/example-reference-review',
    ...['milestone', 'plan', 'task'].map((word) => `work-system/definition/${word}/example-${word}`),
  ].sort();
  const admitted = async (root: string, path: string): Promise<void> => {
    const validated = await run(['validate', '--root', root, '--json']);
    expect(validated.exitCode, validated.stdout).toBe(0);
    const result = json(validated);
    expect(result.status).toBe('admitted');
    expect(result.findings.filter((finding: { severity: string }) => finding.severity === 'error')).toEqual([]);
    // The example is self-contained: every field reference resolves inside the starter's closure.
    expect(result.findings.filter((finding: { code: string }) => finding.code === 'IA-COMP-FIELD-REF-MISSING')).toEqual(
      [],
    );
    const inspected = await run(['inspect', '--root', root, '--path', path, '--json']);
    expect(inspected.exitCode, inspected.stdout).toBe(0);
    expect(
      json(inspected)
        .records.map((record: { identity: string }) => record.identity)
        .sort(),
    ).toEqual(identities);
  };
  const plain = target();
  expect((await apply(plain)).exitCode).toBe(0);
  cpSync(example, resolve(plain, '.ia/src/work.ia'));
  await admitted(plain, '.ia/src/work.ia');

  const root = target();
  expect((await apply(root, ['--system'])).exitCode).toBe(0);
  expect(base.systems).toContain('work-system');
  const system = resolve(root, '.ia/src/systems/demo/system.ia'),
    starter = readFileSync(system, 'utf8');
  expect(starter).toContain('  requires\n    - agent-system\n    - work-system\n    - workspace-system\n');
  cpSync(example, resolve(root, '.ia/src/systems/demo/records/work.ia'));
  await admitted(root, '.ia/src/systems/demo/records/work.ia');
  expect(readFileSync(system, 'utf8')).toBe(starter);
  // The selected work example also contains two spec contracts, one partially superseding the other. The
  // requirement admits all eight; without it every definition and both spec contracts must refuse through the same
  // foreign-discriminator check.
  writeFileSync(system, starter.replace('    - work-system\n', ''));
  const refused = json(await run(['validate', '--root', root, '--json']));
  const errors = refused.findings.filter((finding: { severity: string }) => finding.severity === 'error');
  expect(errors.map((finding: { code: string }) => finding.code)).toEqual(
    Array(identities.length).fill('IA-COMP-DISCRIMINATOR-FOREIGN'),
  );
});

/** Interrupts one apply at `name`, recovers when a pending generation is left, and resumes to the uninterrupted end state. */
async function interruptAndResume(name: string): Promise<void> {
  const root = target();
  await expect(
    applyInit(view(root), {
      packageRoot: cli,
      checkpoint: (at) => {
        if (at === name) throw new Error(`interrupted at ${at}`);
      },
    }),
  ).rejects.toThrow(`interrupted at ${name}`);
  if (existsSync(resolve(root, INSTALL_PATHS.pending))) {
    // A pending install refuses before any write, naming the recovery command (the apply spec §1).
    const before = tree(root),
      refused = await plan(root);
    expect(refused.exitCode, name).toBe(3);
    expect(json(refused).next, name).toContain('ia recover');
    expect(tree(root), name).toEqual(before);
    recoverInstallation(root);
  }
  const resumed = await apply(root);
  expect(resumed.exitCode, `${name}: ${resumed.stdout}`).toBe(0);
  expect(tree(root), name).toEqual(await referenceTree());
}

it.each(['manifest:', 'generation:', 'pending', 'portable-lock', 'active', 'complete'])(
  'reaches the uninterrupted end state after an interruption at every %s checkpoint',
  async (prefix) => {
    const names = (await checkpointNames()).filter((name) => name.startsWith(prefix));
    expect(names.length, prefix).toBeGreaterThan(0);
    for (const name of names) await interruptAndResume(name);
  },
  120_000,
);

// One `store:` checkpoint per file of the base package: dozens, which together outran one case's budget on Windows CI.
// Each is its own case, named before collection by one uninterrupted apply, so the budget is per checkpoint and a
// failure names the file.
const storeCheckpoints = (await checkpointNames()).filter((name) => name.startsWith('store:'));
it('passes at least one store: checkpoint, one per file of the base package', () => {
  expect(storeCheckpoints.length).toBeGreaterThan(0);
});
it.each(storeCheckpoints)(
  'reaches the uninterrupted end state after an interruption at the %s checkpoint',
  interruptAndResume,
  120_000,
);

it.each(['install', 'author', 'admission'] as const)(
  'stops at the %s boundary on a signal, names the rerun, and the rerun finishes',
  async (step) => {
    const root = target(),
      controller = new AbortController();
    const interrupted = applyInit(
      { ...view(root), invocation: `ia init ${root}` },
      {
        packageRoot: cli,
        signal: controller.signal,
        checkpoint: (name) => {
          if (name === `init:${step}`) controller.abort();
        },
      },
    );
    await expect(interrupted).rejects.toBeInstanceOf(Interrupted);
    await expect(interrupted).rejects.toMatchObject({
      next: `Run "ia init ${root} --apply --yes" again to finish initializing.`,
    });
    const planned = json(await plan(root));
    expect(planned.plan.state).toBe('resumable');
    // Only the install and the author step write anything a rerun can find done; admission is read again.
    const done = ['install', 'author'].slice(0, ['install', 'author', 'admission'].indexOf(step) + 1);
    expect(planned.plan.steps).toEqual(
      STEPS.map((id) => ({
        id,
        status: done.includes(id) ? 'done' : 'pending',
      })),
    );
    const resumed = await apply(root);
    expect(resumed.exitCode).toBe(0);
    expect(json(resumed).applied).toMatchObject({
      resumed: true,
      authored: AUTHORED,
      ignore: step === 'install' ? 'written' : 'present',
    });
    expect(tree(root)).toEqual(await referenceTree());
  },
);

it('stops at the capture boundary on a signal once initialized, naming ia capture, which finishes it', async () => {
  const root = target(),
    controller = new AbortController();
  const interrupted = applyInit(view(root), {
    packageRoot: cli,
    signal: controller.signal,
    checkpoint: (name) => {
      if (name === 'init:descriptor') controller.abort();
    },
  });
  // The descriptor is the completion point, so a rerun of init would refuse the target: the effect names its own verb.
  await expect(interrupted).rejects.toMatchObject({
    next: `The workspace is initialized. Run "ia capture --root ${serviceQuote(root)}" to capture it.`,
  });
  expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
  expect(existsSync(resolve(root, '.ia/work'))).toBe(false);
  expect((await run(['capture', '--root', root, '--json'])).exitCode).toBe(0);
  expect(tree(root)).toEqual(await referenceTree());
});

/** A file where the snapshot directory goes: the capture's own path check refuses it before writing anything. */
const blockCapture = (root: string): void => {
  mkdirSync(resolve(root, '.ia'), { recursive: true });
  writeFileSync(resolve(root, '.ia/work'), 'not a directory\n');
};
/** `ia capture`'s own repair for a snapshot path it does not write through, then its rerun for `root`. */
const captureRepair = (root: string): string =>
  `Replace or remove the path named above, so .ia/work/snapshot is a plain directory holding plain files, then run "ia capture --root ${quote(root)}".`;

it('leaves the workspace initialized when its capture fails, with the location and repair ia capture gives', async () => {
  const root = target();
  blockCapture(root);
  const refused = await apply(root);
  expect(refused.exitCode, refused.stdout).toBe(3);
  // The capture's code and location are kept (contract §4), and its repair is `ia capture`'s own, for this root,
  // after the sentence saying what is done.
  expect(json(refused)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    where: { path: '.ia/work' },
    next: `The workspace is initialized. ${captureRepair(root)}`,
  });
  const captured = await run(['capture', '--root', root, '--json']);
  expect(json(captured)).toMatchObject({ code: 'IA-DB-PATH-UNSAFE', where: { path: '.ia/work' } });
  expect(json(captured).next).toBe(captureRepair(root));
  expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
  expect((await run(['validate', '--root', root, '--json'])).exitCode).toBe(0);
  expect(json(await plan(root)).plan.conflicts).toEqual([
    { path: '.ia/release.json', reason: 'The target is already initialized' },
  ]);
  // Following the repair and the one command named finishes the initialization.
  rmSync(resolve(root, '.ia/work'));
  expect((await run(nextArgv(json(refused).next))).exitCode).toBe(0);
  expect(tree(root)).toEqual(await referenceTree());
});

it('init --host claude still projects when its capture fails, and names the capture repair that finishes it', async () => {
  const root = target(),
    env = { IA_HOST_HOME: scratch('init-host-home') };
  blockCapture(root);
  const refused = await apply(root, ['--host', 'claude'], { env });
  expect(refused.exitCode, refused.stdout).toBe(3);
  // The packet reads the live revision, not the capture, so the project effect ran.
  expect(json(refused)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    where: { path: '.ia/work' },
    next: `The workspace is initialized and its claude projection is written. ${captureRepair(root)}`,
  });
  expect(existsSync(resolve(root, '.mcp.json'))).toBe(true);
  const receipt = JSON.parse(readFileSync(resolve(root, '.ia/distributions/hosts/claude-receipt.json'), 'utf8'));
  for (const file of receipt.files) expect(existsSync(resolve(root, file.path)), file.path).toBe(true);
  // The one command named, once its repair is made, is all that is left: the host is already registered.
  rmSync(resolve(root, '.ia/work'));
  expect((await run(nextArgv(json(refused).next), { env })).exitCode).toBe(0);
  expect(existsSync(resolve(root, '.ia/work/snapshot/current.json'))).toBe(true);
  expect(json(await run(['host', 'claude', '--root', root, '--json'], { env })).plan.elements).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'mcp', action: 'unchanged' })]),
  );
  // When the host step refuses as well, its refusal is the one reported, and it says the capture was not taken.
  const both = target('both');
  blockCapture(both);
  writeFileSync(
    resolve(both, '.mcp.json'),
    JSON.stringify({ mcpServers: { 'ia-workspace': { command: 'x' } } }) + '\n',
  );
  const twice = await apply(both, ['--host', 'claude'], { env });
  expect(twice.exitCode, twice.stdout).toBe(3);
  expect(json(twice)).toMatchObject({
    code: 'IA-DIST-LOCAL-MODIFICATION',
    where: { path: '.mcp.json' },
    next: `The workspace is initialized but not captured. Remove that entry, then run "ia host claude --root ${quote(both)} --apply".`,
  });
});

it('treats a completed workspace as initialized: the rerun refuses and changes nothing', async () => {
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const before = tree(root);
  const planned = json(await plan(root));
  expect(planned.plan.state).toBe('conflict');
  expect(planned.plan.conflicts).toEqual([{ path: '.ia/release.json', reason: 'The target is already initialized' }]);
  const refused = await apply(root);
  expect(refused.exitCode).toBe(3);
  expect(json(refused)).toMatchObject({
    code: 'IA-CLI-CONFLICT',
    exit: 3,
    message: 'The target is already initialized: .ia/release.json',
  });
  const human = await run(['init', root, '--apply', '--yes']);
  expect(human.stderr).toContain('already initialized');
  expect(tree(root)).toEqual(before);
});

/** A target interrupted after `step`, so the starter paths exist and a rerun would otherwise resume. */
async function interruptedAfter(step: 'install' | 'author', name = 'demo', system = false): Promise<string> {
  const root = target(name),
    controller = new AbortController();
  await expect(
    applyInit(view(root, system), {
      packageRoot: cli,
      signal: controller.signal,
      checkpoint: (at) => {
        if (at === `init:${step}`) controller.abort();
      },
    }),
  ).rejects.toBeInstanceOf(Interrupted);
  return root;
}
async function refusesUnchanged(root: string, extra: readonly string[] = []): Promise<any> {
  const before = tree(root),
    planned = json(await plan(root, extra));
  expect(planned.plan.state).toBe('conflict');
  const refused = await apply(root, extra);
  expect(refused.exitCode).toBe(3);
  expect(json(refused).code).toBe('IA-CLI-CONFLICT');
  expect(tree(root)).toEqual(before);
  return planned.plan;
}

it('makes an edited starter, a foreign system folder, another lock request and a different --id conflicts', async () => {
  const edited = await interruptedAfter('author');
  writeFileSync(
    resolve(edited, '.ia/src/workspace.ia'),
    readFileSync(resolve(edited, '.ia/src/workspace.ia'), 'utf8') + '\n',
  );
  expect((await refusesUnchanged(edited)).conflicts).toEqual([
    { path: '.ia/src/workspace.ia', reason: 'Differs from the starter this initialization writes' },
  ]);
  const local = await interruptedAfter('author', 'demo', true);
  writeFileSync(
    resolve(local, '.ia/src/systems/demo/system.ia'),
    readFileSync(resolve(local, '.ia/src/systems/demo/system.ia'), 'utf8') + '\n',
  );
  expect((await refusesUnchanged(local, ['--system'])).conflicts).toEqual([
    { path: '.ia/src/systems/demo/system.ia', reason: 'Differs from the starter this initialization writes' },
  ]);

  const foreign = await interruptedAfter('install');
  mkdirSync(resolve(foreign, '.ia/src/systems/other'), { recursive: true });
  writeFileSync(resolve(foreign, '.ia/src/systems/other/system.ia'), '#! ia 1.0\n');
  expect((await refusesUnchanged(foreign)).conflicts.map((row: { path: string }) => row.path)).toEqual(['.ia/src']);

  // The base installed under a request other than the one init plans.
  const locked = target();
  cacheArchive(locked, base.bytes, pin.archive);
  const choices = await resolveCatalog({
    root: locked,
    entries: [{ path: `.ia/distributions/cache/${pin.archive}.ia.tgz`, withdrawn: false }],
    offline: true,
  });
  applyInstallation(
    planInstallation(
      locked,
      resolveReleases([{ id: BASE_ID, range: '*' }], choices, DISTRIBUTION_ENGINE_VERSION).lock,
      'install',
    ),
  );
  expect((await refusesUnchanged(locked)).conflicts.map((row: { path: string }) => row.path)).toEqual([
    INSTALL_PATHS.lock,
    INSTALL_PATHS.active,
  ]);

  // A different --id plans other starter bytes at the same path; with --system, a different system folder too, which
  // makes the existing one foreign (the apply spec §1).
  const renamed = await interruptedAfter('author');
  expect((await refusesUnchanged(renamed, ['--id', 'local/other'])).conflicts).toEqual([
    { path: '.ia/src/workspace.ia', reason: 'Differs from the starter this initialization writes' },
  ]);
  const moved = await interruptedAfter('author', 'demo', true);
  const plan = await refusesUnchanged(moved, ['--id', 'local/other', '--system']);
  expect(plan.conflicts.map((row: { path: string }) => row.path)).toEqual(['.ia/src/workspace.ia', '.ia/src']);
  expect(plan.conflicts[1].reason).toContain('.ia/src/systems/demo/');
  // A default plan over a --system start finds the system folder foreign, and the starter file other bytes, because
  // the --system @workspace composes its local system, so --system cannot be dropped silently.
  const dropped = await interruptedAfter('author', 'demo', true);
  expect((await refusesUnchanged(dropped)).conflicts.map((row: { path: string }) => row.path)).toEqual([
    '.ia/src/workspace.ia',
    '.ia/src',
  ]);
});

it('refuses a linked .ia/src before listing names from outside the target', async () => {
  const root = target();
  mkdirSync(resolve(root, '.ia'));
  const outside = scratch('init-linked-source');
  writeFileSync(resolve(outside, 'external-name-must-not-be-listed.ia'), '#! ia 1.0\n');
  try {
    symlinkSync(outside, resolve(root, '.ia/src'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    return;
  }

  const result = await plan(root);
  expect(result.exitCode).toBe(3);
  expect(json(result).code).toBe('IA-CLI-INVENTORY');
  expect(result.stdout).not.toContain('external-name-must-not-be-listed.ia');
});

it('lists and removes leftover temporary files, and keeps any other extra file a conflict', async () => {
  const root = await interruptedAfter('install');
  const leftovers = [
    `.ia/src/workspace.ia.${randomUUID()}.tmp`,
    `.ia/.gitignore.${randomUUID()}.tmp`,
    `.ia/release.json.${randomUUID()}.tmp`,
  ];
  for (const path of leftovers) {
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), 'partial');
  }
  const planned = json(await plan(root));
  expect(planned.plan.state).toBe('resumable');
  expect(planned.plan.leftovers).toEqual(
    [...leftovers].sort().map((path) => ({ path, reason: 'leftover temporary file' })),
  );
  // The renderer wraps at 80 columns, so the words are compared with each break folded back to a space.
  expect((await run(['init', root])).stdout.replace(/\s+/g, ' ')).toContain('leftover temporary file');
  expect((await apply(root)).exitCode).toBe(0);
  expect(tree(root)).toEqual(await referenceTree());

  // --system's own leftovers are its folder's.
  const local = await interruptedAfter('install', 'demo', true),
    system = [
      `.ia/src/systems/demo/system.ia.${randomUUID()}.tmp`,
      `.ia/src/systems/demo/records/distribution.ia.${randomUUID()}.tmp`,
    ];
  for (const path of system) {
    mkdirSync(dirname(resolve(local, path)), { recursive: true });
    writeFileSync(resolve(local, path), 'partial');
  }
  expect(json(await plan(local, ['--system'])).plan.leftovers.map((row: { path: string }) => row.path)).toEqual(
    [...system].sort(),
  );

  // A temporary name beside no target of this initialization is no leftover of it.
  for (const extra of [
    '.ia/src/notes.txt',
    '.ia/src/workspace.ia.tmp',
    `.ia/src/workspace.ia.${randomUUID().toUpperCase()}.tmp`,
    `.ia/src/system.ia.${randomUUID()}.tmp`,
  ]) {
    const other = await interruptedAfter('install');
    mkdirSync(dirname(resolve(other, extra)), { recursive: true });
    writeFileSync(resolve(other, extra), 'extra');
    expect((await refusesUnchanged(other)).conflicts, extra).toEqual([
      {
        path: '.ia/src',
        reason: `The target already holds authored records this initialization did not write, starting with ${extra}`,
      },
    ]);
  }
  for (const extra of [
    '.ia/src/systems/demo/notes.txt',
    '.ia/src/systems/demo/system.ia.tmp',
    `.ia/src/systems/demo/system.ia.${randomUUID().toUpperCase()}.tmp`,
  ]) {
    const other = await interruptedAfter('install', 'demo', true);
    mkdirSync(dirname(resolve(other, extra)), { recursive: true });
    writeFileSync(resolve(other, extra), 'extra');
    expect((await refusesUnchanged(other, ['--system'])).conflicts, extra).toEqual([
      { path: extra, reason: 'A file this initialization does not write' },
    ]);
  }
});

it('leaves an existing .ia/.gitignore as it is and reports it', async () => {
  const root = target();
  mkdirSync(resolve(root, '.ia'), { recursive: true });
  writeFileSync(resolve(root, '.ia/.gitignore'), 'mine\n');
  const planned = json(await plan(root));
  expect(planned.plan.state).toBe('fresh');
  expect(planned.plan.conflicts).toEqual([]);
  expect(planned.plan.starter.ignore).toEqual({ path: '.ia/.gitignore', status: 'present' });
  expect((await run(['init', root])).stdout.replace(/\s+/g, ' ')).toContain(
    '.ia/.gitignore exists and is left as it is',
  );
  const applied = await run(['init', root, '--apply', '--yes']);
  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(applied.stdout.replace(/\s+/g, ' ')).toContain('.ia/.gitignore already exists and is left as it is.');
  expect(readFileSync(resolve(root, '.ia/.gitignore'), 'utf8')).toBe('mine\n');
});

it('leaves the directory byte-identical when the signal arrives before the first write', async () => {
  for (const create of [true, false]) {
    const root = target('demo', create),
      before = tree(root),
      controller = new AbortController();
    const host = makeHost({ interactive: true });
    const result = await dispatch(
      ['init', root, '--apply'],
      {
        ...host,
        signal: controller.signal,
        interaction: {
          ...host.interaction,
          read: async () => {
            controller.abort();
            return 'yes';
          },
        },
      },
      () => {
        throw new Error('Unexpected machine route');
      },
      [],
    );
    expect(result).toEqual({
      exitCode: 130,
      stdout: '',
      stderr: `Interrupted. Run "ia init ${quote(root)} --apply" again.\n`,
    });
    expect(existsSync(root)).toBe(create);
    expect(tree(root)).toEqual(before);
  }
});

it('asks once on a terminal, and a declined question writes nothing', async () => {
  const root = target(),
    prompts: string[] = [];
  const declined = await run(['init', root, '--apply'], { interactive: true, answers: ['n'], prompts });
  expect(declined.exitCode).toBe(0);
  expect(declined.stdout).toContain('Nothing was applied.');
  expect(prompts.join('')).toContain('Steps');
  expect(prompts.at(-1)).toBe('Apply these changes? [y/N] ');
  expect(readdirSync(root)).toEqual([]);
  const accepted = await run(['init', root, '--apply'], { interactive: true, answers: ['yes'] });
  expect(accepted.exitCode).toBe(0);
  expect(tree(root)).toEqual(await referenceTree());
});

/*
 * Consumer CLI contract §2.16: once the workspace is initialized, `ia init` offers to track it in the IA home's
 * tracked list. It asks on a terminal, prints the `ia workspaces add` hint without one, and says nothing under --json.
 */
const trackedFile = (home: string): string => resolve(home, 'tracked-workspaces.json');
it('init --apply on a terminal asks to track and tracks on yes', async () => {
  const root = target(),
    home = resolve(scratch('init-track-home'), '.ia'),
    prompts: string[] = [];
  const result = await run(['init', root, '--apply'], {
    env: { IA_HOME: home },
    interactive: true,
    answers: ['y', 'y'],
    prompts,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(prompts.filter((text) => text.endsWith('[y/N] '))).toEqual([
    'Apply these changes? [y/N] ',
    `Track ${realpathSync(root)} in your workspace list? [y/N] `,
  ]);
  expect(JSON.parse(readFileSync(trackedFile(home), 'utf8')).workspaces).toEqual([
    { id: 'demo', root: realpathSync(root), added: expect.any(String) },
  ]);
  expect(result.stderr).not.toContain('ia workspaces add');
  // A declined question tracks nothing, and init still succeeds.
  const declined = target('other'),
    other = await run(['init', declined, '--apply'], {
      env: { IA_HOME: home },
      interactive: true,
      answers: ['y', 'n'],
    });
  expect(other.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(trackedFile(home), 'utf8')).workspaces).toHaveLength(1);
});

it('a signal at the question to track declines it: init keeps its receipt and its exit code', async () => {
  // As the real prompt does, the read rejects when the signal fires; the second variant answers yes as it fires.
  for (const answer of [null, 'y']) {
    const root = target(),
      home = resolve(scratch('init-track-home'), '.ia'),
      controller = new AbortController(),
      prompts: string[] = [];
    const host = makeHost({ env: { IA_HOME: home }, interactive: true, prompts });
    let asked = 0;
    const result = await dispatch(
      ['init', root, '--apply'],
      {
        ...host,
        signal: controller.signal,
        interaction: {
          ...host.interaction,
          read: async () => {
            asked += 1;
            if (asked === 1) return 'y';
            controller.abort(new Error('Interrupted.'));
            if (answer === null) throw controller.signal.reason;
            return answer;
          },
        },
      },
      () => {
        throw new Error('Unexpected machine route');
      },
      [],
    );
    expect(prompts.filter((text) => text.endsWith('[y/N] '))).toEqual([
      'Apply these changes? [y/N] ',
      trackQuestion(realpathSync(root)),
    ]);
    // The line break ends the question the signal cut short, so the report starts on its own line.
    expect(prompts.at(-1)).toBe('\n');
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Initialized local/demo; release descriptor .ia/release.json.');
    expect(result.stderr).not.toContain('Interrupted.');
    expect(result.stderr).not.toContain('again');
    expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
    expect(existsSync(trackedFile(home))).toBe(false);
  }
});

it('a signal while the offer waits for a held tracked-list lock declines it: init keeps its receipt and its exit code', async () => {
  const root = target(),
    home = resolve(scratch('init-track-home'), '.ia'),
    lock = resolve(home, 'tracked-workspaces.json.lock'),
    controller = new AbortController(),
    owner = JSON.stringify({
      token: 'held',
      pid: process.pid,
      start: null,
      host: 'elsewhere',
      createdAt: '2026-01-01',
    });
  const host = makeHost({ env: { IA_HOME: home }, interactive: true });
  let asked = 0;
  const started = performance.now();
  const result = await dispatch(
    ['init', root, '--apply'],
    {
      ...host,
      signal: controller.signal,
      interaction: {
        ...host.interaction,
        read: async () => {
          asked += 1;
          if (asked === 2) {
            mkdirSync(home, { recursive: true });
            writeFileSync(lock, owner);
            setTimeout(() => controller.abort(new Error('Interrupted.')), 50);
          }
          return 'y';
        },
      },
    },
    () => {
      throw new Error('Unexpected machine route');
    },
    [],
  );
  expect(asked).toBe(2);
  expect(performance.now() - started).toBeLessThan(8_000);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('Initialized local/demo; release descriptor .ia/release.json.');
  expect(result.stderr).not.toContain('Not tracked');
  expect(readFileSync(lock, 'utf8')).toBe(owner);
  expect(existsSync(trackedFile(home))).toBe(false);
}, 30_000);

it('a question to track that cannot be read declines it: init keeps its receipt and its exit code', async () => {
  // No signal: the read itself fails (a closed stdin, a broken terminal). Tracking is never init's exit code (§2.16).
  const root = target(),
    home = resolve(scratch('init-track-home'), '.ia'),
    prompts: string[] = [];
  const host = makeHost({ env: { IA_HOME: home }, interactive: true, prompts });
  let asked = 0;
  const result = await dispatch(
    ['init', root, '--apply'],
    {
      ...host,
      interaction: {
        ...host.interaction,
        read: async () => {
          asked += 1;
          if (asked === 1) return 'y';
          throw new Error('stdin closed');
        },
      },
    },
    () => {
      throw new Error('Unexpected machine route');
    },
    [],
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('Initialized local/demo; release descriptor .ia/release.json.');
  expect(result.stderr).toMatch(/^Track it (with|from the workspace root with): ia workspaces add /m);
  expect(existsSync(trackedFile(home))).toBe(false);
});

it('init --apply --yes without a terminal prints the hint and tracks nothing', async () => {
  const root = target(),
    home = resolve(scratch('init-track-home'), '.ia');
  const result = await run(['init', root, '--apply', '--yes'], { env: { IA_HOME: home } });
  expect(result.exitCode, result.stderr).toBe(0);
  // An inert root is printed with forward slashes on Windows, so every shell there reads it alike.
  const real = realpathSync(root);
  expect(result.stderr).toBe(
    `Track it with: ia workspaces add ${serviceQuote(process.platform === 'win32' ? real.replaceAll('\\', '/') : real)}\n`,
  );
  expect(existsSync(trackedFile(home))).toBe(false);
});

it.each(['$(touch PWNED)', '`touch PWNED`', 'semi;colon'])(
  'init --apply --yes never prints a root holding %s in its track hint',
  async (name) => {
    const root = target(`b${name}`),
      home = resolve(scratch('init-track-home'), '.ia');
    const result = await run(['init', root, '--apply', '--yes', '--host', 'none'], { env: { IA_HOME: home } });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe(
      'Track it from the workspace root with: ia workspaces add . (its path is omitted because it contains shell syntax)\n',
    );
    expect(existsSync(trackedFile(home))).toBe(false);
  },
);

it('init --apply --json never asks and never prints the hint on stdout', async () => {
  const root = target(),
    home = resolve(scratch('init-track-home'), '.ia'),
    prompts: string[] = [];
  const result = await run(['init', root, '--apply', '--yes', '--json'], {
    env: { IA_HOME: home },
    interactive: true,
    prompts,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(prompts).toEqual([]);
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  expect(result.stdout).not.toContain('ia workspaces add');
  expect(result.stderr).toBe('');
  expect(existsSync(trackedFile(home))).toBe(false);
});

/*
 * Host plugin distribution spec §3: a workspace is never created in, around or inside the IA home. The plain
 * `ia init` in a new terminal targets the user's home directory, which holds `~/.ia`, so this is one command away.
 */
it('refuses to initialize a directory holding the IA home, the home itself or a directory inside it, and writes nothing', async () => {
  const parent = target('owner'),
    home = resolve(parent, '.ia'),
    inside = resolve(home, 'project');
  mkdirSync(inside, { recursive: true });
  const env = { IA_HOME: home };
  for (const root of [parent, home, inside]) {
    const before = tree(parent);
    for (const result of [await plan(root, [], { env }), await apply(root, [], { env })]) {
      expect(result.exitCode, `${root} ${result.stdout}`).toBe(3);
      expect(json(result)).toMatchObject({ ok: false, code: 'IA-DIST-PATH-UNSAFE', exit: 3 });
      // The one next command is the plan of this target again, once IA_HOME is moved outside it.
      expect(commandsIn(json(result).next), root).toEqual([`ia init ${quote(root)}`]);
    }
    expect(tree(parent), root).toEqual(before);
  }
  // A decline writes nothing into the target, so it stays available wherever the home is.
  expect((await run(['init', parent, '--decline', 'today', '--json'], { env })).exitCode).toBe(0);
});

/*
 * Host registration spec §4 "init --host". Every case points IA_HOST_HOME (the alias for IA_HOME) at
 * a scratch directory, so no test writes the real IA home. A root-level `.mcp.json` is not an init conflict — the
 * apply spec's conflicts (§1) concern only `.ia/`, the lock and the install state — so the refusal case seeds it
 * before the one apply.
 */
it.each(['claude', 'codex'] as const)('init --host %s --apply ends initialized and registered', async (selected) => {
  const root = target(),
    env = { IA_HOST_HOME: scratch('init-host-home') };
  const result = await apply(root, ['--host', selected], { env });
  expect(result.exitCode, result.stdout).toBe(0);
  const envelope = json(result);
  expect(envelope.plan.host).toEqual({ selected, status: 'planned' });
  expect(envelope.applied).toMatchObject({
    status: 'initialized',
    resumed: false,
    id: 'local/demo',
    host: { status: 'host-registered', observed: false },
  });
  // ia host registers no steward guard, so the host step has no hooks element.
  expect(envelope.applied.host.elements.map((row: { id: string }) => row.id)).toEqual(['mcp', 'context', 'projection']);
  expect(envelope.plan.steps.map((row: { id: string }) => row.id)).toEqual([...STEPS, 'project']);
  // The project effect is the position packet `applyHostProjection` wrote, as its receipt lists it: no agent file.
  const receipt = JSON.parse(readFileSync(resolve(root, `.ia/distributions/hosts/${selected}-receipt.json`), 'utf8'));
  expect(envelope.applied.authored).toEqual(AUTHORED);
  expect(envelope.applied.effects).toEqual({
    capture: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), records: expect.any(Number) },
    project: { host: selected, files: receipt.files, receipt: `.ia/distributions/hosts/${selected}-receipt.json` },
  });
  expect(receipt.files.map((file: { path: string }) => file.path)).toEqual(
    selected === 'claude'
      ? ['.claude/rules/ia-workspace.md', '.claude/skills/ia-authoring/SKILL.md']
      : ['AGENTS.md', '.agents/skills/ia-authoring/SKILL.md'],
  );
  expect(receipt.participants).toEqual(['agent-system/binding/agent/demo']);
  expect(receipt.mandates).toEqual(['agent-system/policy/mandate/demo-mandate']);
  expect(existsSync(resolve(root, '.claude/agents'))).toBe(false);
  expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
  expect(existsSync(resolve(root, selected === 'claude' ? '.mcp.json' : '.codex/config.toml'))).toBe(true);
  // The host step is the `ia host` path itself: planning it again finds its MCP entry already in place.
  const replanned = JSON.parse((await run(['host', selected, '--root', root, '--json'], { env })).stdout);
  expect(replanned.plan.elements.find((row: { id: string }) => row.id === 'mcp').action).toBe('unchanged');
});

it.each(['claude', 'codex'] as const)(
  'init --host %s --apply asks once on a terminal and renders the registration as written, with its machine-local notes',
  async (selected) => {
    const root = target(),
      env = { IA_HOST_HOME: scratch('init-host-home') },
      prompts: string[] = [];
    const result = await run(['init', root, '--host', selected, '--apply'], {
      env,
      interactive: true,
      answers: ['y'],
      prompts,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    // One question covers the host step, and its summary names it; the only other is §2.16's offer to track the
    // workspace, asked once it is initialized and declined here at EOF.
    expect(prompts.filter((text) => text.endsWith('[y/N] '))).toEqual([
      'Apply these changes? [y/N] ',
      trackQuestion(realpathSync(root)),
    ]);
    expect(prompts.join('').replace(/\s+/g, ' ')).toContain(
      `--host ${selected} selected; registered after initialization by ia host`,
    );
    // The renderer wraps at 80 columns, so the notes are compared with each break folded back to a space.
    const text = result.stdout.replace(/\s+/g, ' ');
    // The project effect as the receipt lists it: each file the packet wrote, then the receipt's own path.
    const receipt = `.ia/distributions/hosts/${selected}-receipt.json`,
      files = JSON.parse(readFileSync(resolve(root, receipt), 'utf8')).files.map((file: { path: string }) => file.path);
    expect(files.length).toBeGreaterThan(0);
    expect(text).toContain(
      `Projected the position packet for ${selected}: ${files.join(' ')} Receipt ${receipt}. Registered with ${selected}; written, not observed answering.`,
    );
    expect(text).not.toContain('Project skipped');
    // Spec §4's machine-local sentence for this host, and the approval note for Claude alone.
    expect(text).toContain(MACHINE_LOCAL[selected]);
    expect(text.includes(MCP_APPROVAL)).toBe(selected === 'claude');
    expect(text.includes(GUARD_SCOPE)).toBe(selected === 'claude');
    expect(existsSync(resolve(root, selected === 'claude' ? '.mcp.json' : '.codex/config.toml'))).toBe(true);
  },
);

it('init --host claude --apply stays initialized when the host step refuses, and names the rerun for its root', async () => {
  const root = target(),
    env = { IA_HOST_HOME: scratch('init-host-home') },
    cwd = dirname(root);
  const teammate = JSON.stringify({ mcpServers: { 'ia-workspace': { command: 'x' } } }) + '\n';
  writeFileSync(resolve(root, '.mcp.json'), teammate);
  expect(json(await plan(root)).plan.conflicts).toEqual([]);
  // The target is named relative to its parent, so a rerun from this cwd reaches it only through --root.
  const result = await run(['init', 'demo', '--apply', '--yes', '--json', '--host', 'claude'], { env, cwd });
  expect(result.exitCode, result.stdout).toBe(3);
  // The service's code and location are kept (contract §4). The next action is ia host's own remedy for an unowned
  // entry (spec §5), after the sentence saying initialization completed, with --root in the command it names.
  expect(json(result)).toMatchObject({
    ok: false,
    code: 'IA-DIST-LOCAL-MODIFICATION',
    exit: 3,
    where: { path: '.mcp.json' },
  });
  expect(json(result).next).toBe(
    `The workspace is initialized and captured. Remove that entry, then run "ia host claude --root ${quote(root)} --apply".`,
  );
  // Each earlier result stays in place: the descriptor and the capture before the host step.
  expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
  expect(existsSync(resolve(root, '.ia/work/snapshot/current.json'))).toBe(true);
  expect(readFileSync(resolve(root, '.mcp.json'), 'utf8')).toBe(teammate);
  // The host step refused while planning, before its payload or any host file was written.
  expect(existsSync(resolve(root, '.claude'))).toBe(false);
  expect(readdirSync(env.IA_HOST_HOME)).toEqual([]);
  // Initialization completed, so rerunning init is the already-initialized conflict; ia host is the way on.
  expect(json(await plan(root)).plan.conflicts).toEqual([
    { path: '.ia/release.json', reason: 'The target is already initialized' },
  ]);
  // Once the entry is removed, the named command, run from the same cwd, finishes the registration.
  writeFileSync(resolve(root, '.mcp.json'), JSON.stringify({ mcpServers: {} }) + '\n');
  const finished = await run(['host', 'claude', '--root', root, '--apply', '--yes', '--json'], { env, cwd });
  expect(finished.exitCode, finished.stdout).toBe(0);
  expect(json(finished).applied.status).toBe('host-registered');
});

it('init --host claude --apply interrupted after initialization names the rooted rerun and writes nothing host-side', async () => {
  // The rerun the verb supplies is the interruption's one next command, on stderr and in the --json object.
  // Past the descriptor, the completion point, the host step is the effect this invocation asked for, so it is the one
  // named, after a sentence saying whether the capture before it was taken.
  for (const [at, captured] of [
    ['.ia/release.json', false],
    ['.ia/work/snapshot/current.json', true],
  ] as const)
    for (const machine of [false, true]) {
      const root = target(),
        env = { IA_HOST_HOME: scratch('init-host-home') },
        written = resolve(root, at);
      // runInit exposes no checkpoint through dispatch, so this signal is aborted exactly when a step's write has
      // landed: it reads the existence of the descriptor, which is the moment the apply spec §5 calls completion, or
      // of the capture. Only `aborted` and `throwIfAborted` are read on this path (consumer.ts, init.ts, host.ts).
      const signal = {
        get aborted() {
          return existsSync(written);
        },
        get reason() {
          return new Error('Interrupted');
        },
        throwIfAborted() {
          if (existsSync(written)) throw new Error('Interrupted');
        },
      } as unknown as AbortSignal;
      const result = await dispatch(
        ['init', root, '--apply', '--yes', '--host', 'claude', ...(machine ? ['--json'] : [])],
        { ...makeHost({ env }), signal },
        () => {
          throw new Error('Unexpected machine route');
        },
        [],
      );
      const next = `The workspace is initialized ${captured ? 'and captured' : 'but not captured'}. Run "ia host claude --root ${quote(root)} --apply" to finish host registration.`;
      expect(result).toEqual({
        exitCode: 130,
        stdout: machine
          ? `${JSON.stringify({ version: 1, ok: false, code: 'IA-CLI-INTERRUPTED', message: 'Interrupted.', exit: 130, next })}
`
          : '',
        stderr: `Interrupted. ${next}
`,
      });
      expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
      expect(existsSync(resolve(root, '.ia/work/snapshot/current.json'))).toBe(captured);
      expect(existsSync(resolve(root, '.mcp.json'))).toBe(false);
      expect(existsSync(resolve(root, '.claude'))).toBe(false);
      expect(readdirSync(env.IA_HOST_HOME)).toEqual([]);
    }
});

it('roots every ia host command a remedy names, and only those', () => {
  const next =
    'Delete the ia-workspace entry, then run "ia host claude --remove --apply" and "ia host claude --apply".';
  expect(rootedNext(next, 'claude', 'C:/work/my demo')).toBe(
    'Delete the ia-workspace entry, then run "ia host claude --root "C:/work/my demo" --remove --apply" and "ia host claude --root "C:/work/my demo" --apply".',
  );
  const recover = 'Run "ia recover host --root /w", then rerun "ia host codex".';
  expect(rootedNext(recover, 'codex', '/w')).toBe(
    'Run "ia recover host --root /w", then rerun "ia host codex --root /w".',
  );
  expect(rootedNext('Run "ia host claude --root /w --apply".', 'claude', '/w')).toBe(
    'Run "ia host claude --root /w --apply".',
  );
});

/*
 * A recovery whose follow-up is "rerun" cannot follow init --host: the init has completed, and running it again refuses
 * the initialized target. The next action names `ia host`, which names that recovery itself and is what runs again.
 */
it('names ia host, which names the recovery, when a pending journal stops the host step of init --host', async () => {
  const root = target(),
    env = { IA_HOST_HOME: scratch('init-host-home') };
  mkdirSync(resolve(root, '.ia/distributions/hosts'), { recursive: true });
  writeFileSync(resolve(root, '.ia/distributions/hosts/guard-pending.json'), '{}\n');
  const refused = await apply(root, ['--host', 'claude'], { env });
  expect(refused.exitCode, refused.stdout).toBe(3);
  const host = `ia host claude --root ${quote(root)} --apply`;
  expect(json(refused)).toMatchObject({
    code: 'IA-DIST-RECOVERY-REQUIRED',
    next: `The workspace is initialized and captured. Run "${host}" for the recovery it names, then run it again to finish host registration.`,
  });
  expect(existsSync(resolve(root, '.ia/release.json'))).toBe(true);
  const named = await run([...nextArgv(json(refused).next), '--yes', '--json'], { env });
  expect(json(named)).toMatchObject({
    code: 'IA-DIST-RECOVERY-REQUIRED',
    next: `Run "ia recover guard --root ${quote(realpathSync(root))}", then rerun.`,
  });
});

/** tests/init-kill.ts: a child that runs the apply and calls `process.exit` inside one installer checkpoint. */
const KILL = resolve(import.meta.dirname, 'init-kill.ts');
it.each(['store:', 'pending', 'active', 'complete'])(
  'classifies a hard kill at the first %s checkpoint as recovery-required, and recovery then reaches the end state',
  async (prefix) => {
    const name = (await checkpointNames()).find((at) => at.startsWith(prefix))!,
      root = target();
    // A real kill: the installer's `finally` never runs, so its lock survives, with or without a journal.
    const child = await runBounded(
      process.execPath,
      ['--conditions=development', '--import', 'tsx', KILL, name, root, cli],
      { cwd: repository, timeoutMs: 120_000 },
    );
    expect(child.status, `${name}: ${child.stderr}`).toBe(86);
    expect(existsSync(resolve(root, INSTALL_LOCK)), name).toBe(true);
    const journal = existsSync(resolve(root, INSTALL_PATHS.pending));
    expect(journal, name).toBe(prefix === 'pending' || prefix === 'active');
    // A pending install: the plan and the apply both refuse at class 3 before any write, naming recovery.
    const before = tree(root);
    for (const refused of [await plan(root), await apply(root)]) {
      expect(refused.exitCode, name).toBe(3);
      expect(json(refused).next, name).toContain(`"ia recover installation --root ${quote(root)}"`);
      if (!journal)
        expect(json(refused), name).toMatchObject({
          code: 'IA-CLI-RECOVERY-REQUIRED',
          message: `An installer holds or left the install lock ${INSTALL_LOCK}`,
        });
    }
    expect(tree(root), name).toEqual(before);
    // `ia-distribution recover`'s own function clears the dead holder's lock, and rolls a journal back or forward.
    expect(recoverInstallation(root).status, name).toBe(journal ? 'recovered' : 'current');
    expect(existsSync(resolve(root, INSTALL_LOCK)), name).toBe(false);
    const resumed = await apply(root);
    expect(resumed.exitCode, `${name}: ${resumed.stdout}`).toBe(0);
    expect(tree(root), name).toEqual(await referenceTree());
  },
  120_000,
);

it('refuses while a live installer holds the lock, and recovery does not take it from that installer', async () => {
  const root = target();
  mkdirSync(resolve(root, '.ia/distributions'), { recursive: true });
  writeFileSync(resolve(root, INSTALL_LOCK), JSON.stringify({ pid: process.pid }));
  const before = tree(root),
    refused = await apply(root);
  expect(refused.exitCode).toBe(3);
  expect(json(refused).code).toBe('IA-CLI-RECOVERY-REQUIRED');
  expect(() => recoverInstallation(root)).toThrow('Native lock belongs to a running process');
  expect(tree(root)).toEqual(before);
});

it('ships a base pin that matches the native version policy and its one archive', () => {
  // The apply spec §2's apps/cli half; tools/native/language-base.test.ts shows each check failing on disagreement.
  const shipped = JSON.parse(readFileSync(resolve(cli, PIN_PATH), 'utf8'));
  expect(shipped.version).toBe(
    JSON.parse(readFileSync(resolve(repository, 'examples/public-language/versions.json'), 'utf8')).language,
  );
  const carried = JSON.parse(readFileSync(resolve(cli, 'assets/bases.json'), 'utf8')) as { archive: string }[];
  expect(carried.at(-1)).toEqual(shipped);
  expect(readdirSync(resolve(cli, 'assets/base')).sort()).toEqual(
    carried.map((entry) => `${entry.archive}.ia.tgz`).sort(),
  );
  const bytes = readFileSync(resolve(cli, `assets/base/${shipped.archive}.ia.tgz`));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(shipped.archive);
  expect(readBase(cli).pin).toEqual(shipped);
});

it('reads every carried base ascending, each verified, the newest being the pinned one', () => {
  const bases = readBases(cli);
  expect(bases.length).toBeGreaterThan(1);
  const versions = bases.map((entry) => entry.pin.version);
  expect(versions).toEqual([...versions].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
  expect(new Set(versions).size).toBe(versions.length);
  expect(bases.at(-1)?.pin).toEqual(readBase(cli).pin);
  for (const entry of bases) {
    expect(entry.manifest.id).toBe(entry.pin.id);
    expect(entry.manifest.version).toBe(entry.pin.version);
    expect(entry.systems).toEqual(entry.manifest.systems.map((system) => system.name));
  }
  const packageRoot = resolve(scratch('package'), 'cli');
  cpSync(resolve(cli, 'assets'), resolve(packageRoot, 'assets'), { recursive: true });
  const first = bases[0]!,
    archive = resolve(packageRoot, `assets/base/${first.pin.archive}.ia.tgz`),
    damaged = readFileSync(archive);
  damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 1, damaged.length - 1);
  writeFileSync(archive, damaged);
  expect(() => readBases(packageRoot)).toThrow();
  expect(readBase(packageRoot).pin).toEqual(bases.at(-1)?.pin);
  writeFileSync(resolve(packageRoot, 'assets/bases.json'), '[]');
  expect(() => readBases(packageRoot)).toThrow('base list cannot be read');
});

it('refuses before any write when the bundled bytes do not match the pin', async () => {
  const packageRoot = resolve(scratch('package'), 'cli');
  cpSync(resolve(cli, 'assets'), resolve(packageRoot, 'assets'), { recursive: true });
  const archive = resolve(packageRoot, `assets/base/${pin.archive}.ia.tgz`),
    bytes = readFileSync(archive);
  bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
  writeFileSync(archive, bytes);
  const root = target(),
    host = { ...makeHost(), packageRoot };
  const refused = await dispatch(
    ['init', root, '--apply', '--yes', '--json'],
    host,
    () => ({ exitCode: 2, stdout: '' }),
    [],
  );
  expect(refused.exitCode).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    code: 'IA-DIST-ARCHIVE-INVALID',
    next: 'The ia installation is damaged; run "ia doctor" for its install channel and reinstall @inventarch/cli through it.',
  });
  writeFileSync(resolve(packageRoot, PIN_PATH), '{}');
  expect(
    JSON.parse((await dispatch(['init', root, '--json'], host, () => ({ exitCode: 2, stdout: '' }), [])).stdout),
  ).toMatchObject({ code: 'IA-CLI-FAILED', exit: 3 });
  expect(readdirSync(root)).toEqual([]);
});
it('reads the macOS git stub that asks for the Command Line Tools as git being unavailable (crowncodes/ia#323)', () => {
  const stub = (stderr: string) => gitAnswer({ status: 1, stdout: '', stderr });
  expect(
    stub(
      'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun\n',
    ),
  ).toBeNull();
  expect(stub('xcode-select: note: No developer tools were found, requesting install.\n')).toBeNull();
  // Without a GUI session (SSH, CI, a launchd agent) libxcselect prints an error instead of the note.
  expect(
    stub(
      'xcode-select: error: No developer tools were found and no install could be requested (possibly because there is no active GUI session).\n',
    ),
  ).toBeNull();
  // Only a failing run whose stderr starts a line with the stub's words is the stub.
  expect(gitAnswer({ status: 0, stdout: 'true\n', stderr: 'xcrun: error: unrelated note\n' })).toEqual({
    status: 0,
    stdout: 'true\n',
  });
  expect(
    gitAnswer({ status: 128, stdout: '', stderr: 'fatal: unable to run hook: xcrun: error: unable to find utility\n' }),
  ).toEqual({ status: 128, stdout: '' });
  expect(
    gitAnswer({ status: 1, stdout: '', stderr: 'hook: xcode-select: note: No developer tools were found\n' }),
  ).toEqual({ status: 1, stdout: '' });
  // A real git that answers, even with a failure, is an answer; one that cannot start is not there.
  expect(
    gitAnswer({
      status: 128,
      stdout: '',
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    }),
  ).toEqual({ status: 128, stdout: '' });
  expect(gitAnswer({ status: 0, stdout: 'true\n', stderr: '' })).toEqual({ status: 0, stdout: 'true\n' });
  expect(gitAnswer({ error: new Error('spawn git ENOENT'), status: null, stdout: '', stderr: '' })).toBeNull();
  expect(readProvenance(() => stub('xcrun: error: invalid active developer path\n'))).toMatchObject({ missing: 'git' });
  if (process.platform === 'win32') return;
  // The same through a real process: a `git` on PATH that behaves like the stub.
  const bin = resolve(scratch('git-stub'), 'bin'),
    stubGit = resolve(bin, 'git');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    stubGit,
    '#!/bin/sh\necho "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun" >&2\nexit 1\n',
  );
  chmodSync(stubGit, 0o755);
  expect(readProvenance(gitIn(bin, { PATH: bin }))).toMatchObject({ missing: 'git' });
});

it('restores a clone with an empty installation cache from the exact bundled base online and offline', async () => {
  for (const host of ['none', 'claude', 'codex']) {
    const root = target();
    expect((await run(['init', root, '--apply', '--yes', '--host', host, '--json'])).exitCode).toBe(0);
    for (const offline of [false, true]) {
      rmSync(resolve(root, '.ia/distributions'), { recursive: true, force: true });
      const restored = await run([
        'restore',
        '--root',
        root,
        '--apply',
        '--yes',
        '--json',
        ...(offline ? ['--offline'] : []),
      ]);
      expect(restored.exitCode, restored.stdout).toBe(0);
      expect((await run(['position', '--root', root, '--json'])).exitCode).toBe(0);
    }
  }
}, 180_000);

it('gives initialized targets a position next action in plan and refusal', async () => {
  const root = target();
  expect((await apply(root)).exitCode).toBe(0);
  const planned = json(await plan(root));
  expect(planned.plan.next).toContain(`ia position --root ${quote(realpathSync(root))}`);
  expect(json(await apply(root)).next).toContain(`ia position --root ${quote(realpathSync(root))}`);
  rmSync(resolve(root, '.ia/src/workspace.ia'));
  expect(json(await apply(root)).next).toContain(
    'Restore the authored .ia/src/workspace.ia from source control first.',
  );
});

it('refuses corrupt bundled or cached bytes and locked manifest/version mismatch without restore writes', async () => {
  for (const kind of ['bundle', 'cache', 'manifest', 'version']) {
    const root = target();
    expect((await apply(root)).exitCode).toBe(0);
    rmSync(resolve(root, '.ia/distributions'), { recursive: true });
    let packageRoot = cli;
    if (kind === 'bundle') {
      packageRoot = scratch('damaged-bundle');
      cpSync(resolve(cli, 'assets'), resolve(packageRoot, 'assets'), { recursive: true });
      writeFileSync(resolve(packageRoot, `assets/base/${pin.archive}.ia.tgz`), 'corrupt');
    } else if (kind === 'cache') {
      mkdirSync(resolve(root, '.ia/distributions/cache'), { recursive: true });
      writeFileSync(resolve(root, `.ia/distributions/cache/${pin.archive}.ia.tgz`), 'corrupt');
    } else {
      const path = resolve(root, '.ia/distributions.lock.json');
      const lock = JSON.parse(readFileSync(path, 'utf8'));
      lock.packages[0][kind] = kind === 'manifest' ? 'f'.repeat(64) : '1.1.99';
      writeFileSync(path, JSON.stringify(lock));
    }
    const before = tree(root);
    const refused = await dispatch(
      ['restore', '--root', root, '--offline', '--apply', '--yes', '--json'],
      { ...makeHost(), packageRoot },
      () => {
        throw new Error('Unexpected machine route');
      },
      [],
    );
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(tree(root), kind).toEqual(before);
  }
}, 180_000);
