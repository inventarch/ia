/**
 * `ia install`, `ia update` and `ia restore` from registries: docs/specs/registry/README.md §§4–6, and the
 * consumer contract's §§2.8–2.11. Also `ia doctor`'s registry routing rows (§4, "Doctor").
 *
 * Every registry here is a directory the distribution fixture builds from real packed archives, so each digest, lock
 * and installed generation is one the mechanisms produced. An HTTPS registry is the same directory served through a
 * stubbed global fetch; nothing here reaches a network, and a test that must not fetch at all traps fetch so that a
 * fetch would fail it. Every run reads its own empty user configuration (`makeHost` sets IA_CONFIG_HOME), so the
 * precedence ladder never reaches the real per-user file.
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_REGISTRIES, registryChooser } from '@inventarch/distribution/registry';
import { canonicalDistributionJson } from '@inventarch/db/distribution';
import {
  baseArchiveAt,
  baseCompanionArchive,
  publishedBase,
  buildFixtureRegistry,
  fixtureArchive,
  indexEntry,
  languageKit,
  registryOf,
  selectedRegistry,
  serveDirectory,
  sourcedClosure,
  sourcedRegistry,
} from './registry-fixture.js';
import type { FixtureReleaseSpec, SourcedRelease } from './registry-fixture.js';
import { readBases } from '../src/bundled-base.js';
import { baseSupportsWorkspacePurpose } from '../src/init.js';
import { collectPlan, UNMAPPED } from '../src/distribute.js';
import type { PlanRequest } from '../src/distribute.js';

import { quote as serviceQuote } from '../src/render.js';
import { quoteCommandRoot as quote, cleanup, cli, commandRoots, nextArgv, run, scratch } from './workspace-fixture.js';

const BASE = 'https://registry.test/base/';
/**
 * Registry spec §4 level 5: the one built-in mapping, read from the distribution package rather than spelled here, so
 * this public suite names neither the default provider nor its host.
 */
const [DEFAULT_PROVIDER, DEFAULT_BASE] = Object.entries(DEFAULT_REGISTRIES)[0]!;
const DEFAULT_INFO = `${DEFAULT_BASE}/ia-registry.json`;
const APP_ON_LIB: readonly FixtureReleaseSpec[] = [
  { id: 'acme/lib', version: '1.0.0' },
  { id: 'acme/app', version: '1.0.0', dependencies: [{ id: 'acme/lib', range: '^1.0.0' }] },
];

interface Locked {
  readonly id: string;
  readonly version: string;
  readonly archive: string;
  readonly location: string;
}
interface Envelope {
  readonly plan: {
    readonly lock: {
      readonly requests: readonly { id: string; range: string }[];
      readonly packages: readonly Locked[];
    };
    readonly changes: { readonly added: readonly string[]; readonly updated: readonly string[] };
  };
  readonly applied?: { readonly status: string };
  readonly registries?: readonly { readonly provider: string; readonly base: string; readonly level: string }[];
  readonly withdrawn?: readonly string[];
  readonly unchecked?: readonly string[];
}
interface Failure {
  readonly code: string;
  readonly exit: number;
  readonly message: string;
  readonly next: string | null;
  readonly where: { path: string | null } | null;
}

const fixtures: string[] = [];
// No test reaches a network: fetch throws unless a test installs its own stub, and every stub is removed after it.
beforeEach(() => {
  trapFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(() => {
  cleanup();
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function registry(specs: readonly FixtureReleaseSpec[]): string {
  const dir = buildFixtureRegistry(specs);
  fixtures.push(dir);
  return dir;
}
/** An empty directory to install into, as `ia install --root` accepts one; the fixture archives admit on their own. */
function target(): string {
  const root = resolve(scratch('registry'), 'target');
  mkdirSync(root, { recursive: true });
  return root;
}
let template: string | undefined, companion: string | undefined;
/**
 * A workspace `ia init --apply` created, copied from one template initialized once per file. Its lock pins the bundled
 * base at a `sha256:` location, and that archive is unpublished, so no registry can list it (registry spec §5.1).
 */
async function initialized(): Promise<{ readonly root: string; readonly base: Locked }> {
  if (template === undefined) {
    const created = resolve(scratch('registry-init'), 'template');
    const result = await run(['init', created, '--apply', '--yes', '--json']);
    expect(result.exitCode, result.stdout).toBe(0);
    template = created;
  }
  const root = resolve(scratch('registry-init'), 'demo');
  cpSync(template, root, { recursive: true });
  const lock = JSON.parse(readFileSync(join(root, '.ia/distributions.lock.json'), 'utf8')) as { packages: Locked[] };
  expect(lock.packages).toHaveLength(1);
  const base = lock.packages[0]!;
  return { root, base };
}
/** A directory registry serving `acme/app@1.0.0`, a published companion of the bundled base (see `baseCompanionArchive`). */
function companionRegistry(root: string, base: Locked): string {
  if (companion === undefined) {
    const spec = { id: 'acme/app', version: '1.0.0' };
    companion = registryOf([
      [spec, baseCompanionArchive(spec, readFileSync(join(root, '.ia/distributions/cache', `${base.archive}.ia.tgz`)))],
    ]);
    fixtures.push(companion);
  }
  return companion;
}
/** Registry spec §3: releases are appended to an index, never rewritten, except for the withdrawal flag. */
function editIndex(
  dir: string,
  id: string,
  edit: (releases: Record<string, unknown>[]) => Record<string, unknown>[],
): void {
  const file = join(dir, 'packages', `${id}.json`);
  const index = JSON.parse(readFileSync(file, 'utf8')) as { releases: Record<string, unknown>[] };
  writeFileSync(file, JSON.stringify({ ...index, releases: edit(index.releases) }));
}
/** Publishes one more real release into a fixture registry, in the layout `buildFixtureRegistry` writes. */
function addRelease(dir: string, spec: FixtureReleaseSpec): void {
  const release = fixtureArchive(spec);
  writeFileSync(join(dir, `artifacts/${release.archive}.ia.tgz`), release.bytes);
  editIndex(dir, spec.id, (releases) => [...releases, indexEntry(release, spec)]);
}
/** A fetch that fails the test if it is ever called; `calls` shows whether it was. */
function trapFetch(): ReturnType<typeof vi.fn> {
  const trapped = vi.fn(async () => {
    throw new TypeError('network trapped');
  });
  vi.stubGlobal('fetch', trapped);
  return trapped;
}
/** Every file under `.ia/`, by workspace-relative path, with its bytes: the installed state two workspaces must share. */
function installedState(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(root, path).replaceAll('\\', '/')] = readFileSync(path).toString('base64');
    }
  };
  walk(join(root, '.ia'));
  return files;
}
const json = <T>(stdout: string): T => JSON.parse(stdout) as T;
const flat = (text: string): string => text.replace(/\s+/g, ' ');

it('installs from a directory registry named by --registry, pins sha256 locations and names the registry', async () => {
  const dir = registry(APP_ON_LIB),
    root = target(),
    trapped = trapFetch();
  const preview = await run(['install', 'acme/app', '--root', root, '--registry', dir]);
  expect(preview.exitCode, preview.stderr).toBe(0);
  expect(preview.stdout).toContain('Registry');
  expect(preview.stdout).toContain(resolve(dir));
  expect(preview.stdout).toContain('flag');
  expect(preview.stdout).toContain(`Apply with "ia install acme/app --registry`);
  expect(existsSync(join(root, '.ia/distributions.lock.json'))).toBe(false);

  const applied = await run(['install', 'acme/app', '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  expect(result.applied?.status).toBe('installed');
  expect(result.plan.lock.packages.map((pkg) => pkg.id)).toEqual(['acme/app', 'acme/lib']);
  for (const pkg of result.plan.lock.packages) {
    expect(pkg.location).toBe(`sha256:${pkg.archive}`);
    // §6.1: the plan names, for each package, the registry base it came from.
    expect(result.registries?.find((source) => source.provider === pkg.id.split('/')[0])?.base).toBe(resolve(dir));
  }
  expect(result.registries).toEqual([{ provider: 'acme', base: resolve(dir), level: 'flag' }]);
  expect(existsSync(join(root, '.ia/distributions.lock.json'))).toBe(true);
  expect(trapped).not.toHaveBeenCalled();

  // A repeat install is unchanged.
  const again = json<Envelope>(
    (await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json'])).stdout,
  );
  expect(again.plan.changes.added).toEqual([]);
  expect(again.plan.changes.updated).toEqual([]);
});

it('replays preview and declined apply advice against the original relative registry', async () => {
  const cwd = scratch('registry-advice'),
    directory = join(cwd, 'registry'),
    trapped = trapFetch();
  cpSync(registry(APP_ON_LIB), directory, { recursive: true });
  for (const flag of [true, false])
    for (const declined of [true, false]) {
      const root = `workspace(${flag}-${declined})`;
      mkdirSync(join(cwd, root));
      const env = { IA_REGISTRY: flag ? './ignored' : './registry' },
        args = ['install', 'acme/app', '--root', root, ...(flag ? ['--registry', './registry'] : [])],
        result = await run([...args, ...(declined ? ['--apply'] : [])], {
          cwd,
          env,
          interactive: declined,
          answers: ['no'],
        });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(existsSync(join(cwd, root, '.ia/distributions.lock.json'))).toBe(false);
      const printed = nextArgv(result.stdout.replace(/[ \t]*\\\r?\n[ \t]*/g, ' ')),
        rerun = printed.filter((arg) => !['--apply', '--yes'].includes(arg));
      expect(printed, result.stdout).toContain('--registry');
      expect(printed[printed.indexOf('--root') + 1]).toBe('.');
      const replay = await run([...rerun, '--json'], { cwd: join(cwd, root), env });
      expect(replay.exitCode, replay.stdout + replay.stderr).toBe(0);
      expect(json<Envelope>(replay.stdout).registries).toEqual([{ provider: 'acme', base: directory, level: 'flag' }]);
      expect(json<Envelope>(replay.stdout).plan.lock.packages.map((pkg) => pkg.version)).toEqual(['1.0.0', '1.0.0']);
    }
  expect(trapped).not.toHaveBeenCalled();
});

it('installs with no flag when .ia/registries.json maps the provider to a directory inside the workspace', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  cpSync(dir, join(root, 'vendor/registry'), { recursive: true });
  mkdirSync(join(root, '.ia'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: 'vendor/registry' } }),
  );
  trapFetch();
  const applied = await run(['install', 'acme/app', '--root', root, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  expect(result.plan.lock.packages.map((pkg) => pkg.id)).toEqual(['acme/app', 'acme/lib']);
  expect(result.registries).toEqual([{ provider: 'acme', base: resolve(root, 'vendor/registry'), level: 'workspace' }]);
});

it('pins HTTPS artifact URLs from IA_REGISTRY and restores a fresh clone to byte-identical installed state', async () => {
  const dir = registry(APP_ON_LIB),
    root = target(),
    env = { IA_REGISTRY: 'https://registry.test/base' };
  const requested = serveDirectory(dir, BASE);
  const applied = await run(['install', 'acme/app', '--root', root, '--apply', '--yes', '--json'], { env });
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  for (const pkg of result.plan.lock.packages) expect(pkg.location).toBe(`${BASE}artifacts/${pkg.archive}.ia.tgz`);
  expect(result.registries).toEqual([{ provider: 'acme', base: BASE, level: 'env' }]);

  // A fresh clone carries only what is committed: the lock (and authored sources, of which this workspace has none).
  const clone = target();
  mkdirSync(join(clone, '.ia'), { recursive: true });
  copyFileSync(join(root, '.ia/distributions.lock.json'), join(clone, '.ia/distributions.lock.json'));
  if (existsSync(join(root, '.ia/src'))) cpSync(join(root, '.ia/src'), join(clone, '.ia/src'), { recursive: true });
  requested.length = 0;
  const restored = await run(['restore', '--root', clone, '--apply', '--yes', '--json'], { env });
  expect(restored.exitCode, restored.stdout).toBe(0);
  expect(json<Envelope>(restored.stdout).registries).toEqual([{ provider: 'acme', base: BASE, level: 'env' }]);
  // §6.3: restore reads each locked package's index, and the bytes come from the locked locations.
  expect(requested).toContain(`${BASE}packages/acme/lib.json`);
  for (const pkg of result.plan.lock.packages) expect(requested).toContain(pkg.location);
  expect(installedState(clone)).toEqual(installedState(root));
});

/** A registry host whose resolver answers a private address; the fixture registry is served behind it. */
const INTERNAL = 'https://internal.test/',
  internal = async () => [{ address: '10.0.0.5', family: 4 as const }];
const mapped = (root: string, base: string): void => {
  mkdirSync(join(root, '.ia'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: base } }),
  );
};
/** A clone that carries what is committed: the lock, pinned to artifact URLs at `INTERNAL`, and a workspace file. */
async function internalClone(dir: string, base: string): Promise<string> {
  const origin = target();
  serveDirectory(dir, INTERNAL);
  const installed = await run(['install', 'acme/app', '--root', origin, '--apply', '--yes', '--json'], {
    env: { IA_REGISTRY: INTERNAL },
    resolve: internal,
  });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const clone = target();
  mapped(clone, base);
  copyFileSync(join(origin, '.ia/distributions.lock.json'), join(clone, '.ia/distributions.lock.json'));
  return clone;
}

it('refuses a private host only the repository names, for preview, install, restore, a catalog and adoption, before any request', async () => {
  const dir = registry(APP_ON_LIB),
    fresh = target(),
    config = scratch('approvals'),
    digest = 'a'.repeat(64);
  mapped(fresh, INTERNAL);
  mkdirSync(join(fresh, '.ia/work'));
  writeFileSync(
    join(fresh, '.ia/work/catalog.json'),
    JSON.stringify([{ url: `${INTERNAL}${digest}.ia.tgz`, digest, withdrawn: false }]),
  );
  // The lock alone names the private host here: the workspace file maps the provider to a directory in the workspace.
  const located = await internalClone(dir, 'vendor/registry'),
    clone = await internalClone(dir, INTERNAL);
  cpSync(dir, join(located, 'vendor/registry'), { recursive: true });
  const trapped = trapFetch();
  for (const [root, argv] of [
    [fresh, ['install', 'acme/app']],
    [fresh, ['install', 'acme/app', '--apply', '--yes']],
    [fresh, ['install', 'acme/app', '--catalog', '.ia/work/catalog.json']],
    [fresh, ['adopt', 'acme/space']],
    [clone, ['restore', '--apply', '--yes']],
    [located, ['restore', '--apply', '--yes']],
  ] as const) {
    const before = installedState(root);
    const result = await run([...argv, '--root', root, '--json'], {
      env: { IA_CONFIG_HOME: config },
      resolve: internal,
    });
    expect(result.exitCode, result.stdout).toBe(3);
    const failure = json<Failure>(result.stdout),
      file = join(config, 'destinations.json');
    expect(failure.code, argv.join(' ')).toBe('IA-DIST-DESTINATION-REFUSED');
    expect(failure.message).toContain('resolves to a private or local address (10.0.0.5)');
    expect(failure.next).toMatch(/ if you trust this registry, then run "ia (?:install|restore|adopt) /);
    expect(failure.next).toContain(`Add internal.test:443 to ${file} (or set IA_PRIVATE_REGISTRIES=internal.test:443)`);
    expect(installedState(root), argv.join(' ')).toEqual(before);
  }
  expect(trapped).not.toHaveBeenCalled();
});

it('never prints a repository-chosen host with shell characters as an approval to set', async () => {
  const root = target();
  mapped(root, 'https://x$(id).internal.test/');
  trapFetch();
  const result = await run(['install', 'acme/app', '--root', root, '--json'], { resolve: internal }),
    failure = json<Failure>(result.stdout);
  expect(failure.code).toBe('IA-DIST-DESTINATION-REFUSED');
  expect(failure.next).not.toContain('$(');
  expect(failure.next).not.toContain('IA_PRIVATE_REGISTRIES=');
});

it('installs and restores from a private host that each operator source approves, whichever level chose it', async () => {
  const dir = registry(APP_ON_LIB),
    committed = await internalClone(dir, INTERNAL);
  const config = (name: string, value: unknown): Record<string, string> => {
    const home = scratch('approvals');
    writeFileSync(join(home, name), JSON.stringify(value));
    return { IA_CONFIG_HOME: home };
  };
  // The workspace file maps the provider as well, and outranks the user file: the approval does not depend on the choice.
  for (const [level, flag, env] of [
    ['flag', ['--registry', INTERNAL], {}],
    ['env', [], { IA_REGISTRY: INTERNAL }],
    ['workspace', [], config('registries.json', { format: 'ia.registries.v1', registries: { acme: INTERNAL } })],
    ['workspace', [], config('destinations.json', { format: 'ia.destinations.v1', private: ['internal.test'] })],
    ['workspace', [], { IA_PRIVATE_REGISTRIES: 'internal.test' }],
  ] as const) {
    const root = target(),
      clone = target(),
      name = `${level} ${JSON.stringify(env)}`;
    mapped(root, INTERNAL);
    cpSync(committed, clone, { recursive: true });
    const requested = serveDirectory(dir, INTERNAL);
    for (const argv of [
      ['install', 'acme/app', '--root', root],
      ['restore', '--root', clone],
    ]) {
      const result = await run([...argv, ...flag, '--apply', '--yes', '--json'], { env, resolve: internal });
      expect(result.exitCode, `${name}: ${result.stdout}`).toBe(0);
      expect(json<Envelope>(result.stdout).registries, name).toEqual([{ provider: 'acme', base: INTERNAL, level }]);
      expect(
        requested.splice(0).filter((url) => url.includes('/artifacts/')),
        name,
      ).toHaveLength(2);
    }
  }
});

it('refuses an unmapped provider at class 3, naming the workspace file to map it in and the flag in its message', async () => {
  const root = target();
  trapFetch();
  const machine = await run(['install', 'acme/app', '--root', root, '--json']);
  expect(machine.exitCode).toBe(3);
  const failure = json<Failure>(machine.stdout);
  expect(failure).toMatchObject({ code: 'IA-DIST-REGISTRY-UNMAPPED', exit: 3 });
  // One next command, the rerun after the map is written; the service's message names the flag.
  expect(failure.next).toBe(
    `Every requested and locked package's provider needs a registry: map the provider to an HTTPS URL or a workspace directory in .ia/registries.json. Then run "ia install acme/app --root ${quote(root)}".`,
  );
  expect(failure.message).toContain('--registry');
  const human = await run(['install', 'acme/app', '--root', root]);
  expect(human.exitCode).toBe(3);
  expect(human.stderr).toContain('IA-DIST-REGISTRY-UNMAPPED');
  expect(flat(human.stderr)).toContain('.ia/registries.json');
  expect(existsSync(join(root, '.ia'))).toBe(false);
  expect(failure.message).toContain('provider acme (needed for acme/app)');

  // A locked package needs its provider mapped too, and the refusal names the id that needed it, not only the provider.
  const dir = registry([...APP_ON_LIB, { id: 'beta/tool', version: '1.0.0' }]),
    installed = target();
  expect(
    (await run(['install', 'acme/app', '--root', installed, '--registry', dir, '--apply', '--yes'])).exitCode,
  ).toBe(0);
  cpSync(dir, join(installed, 'vendor/registry'), { recursive: true });
  // A cached pin answers for itself (§5.1), so the locked acme packages are looked up only once their cache is gone.
  rmSync(join(installed, '.ia/distributions/cache'), { recursive: true, force: true });
  writeFileSync(
    join(installed, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { beta: 'vendor/registry' } }),
  );
  const locked = json<Failure>((await run(['install', 'beta/tool', '--root', installed, '--json'])).stdout);
  expect(locked).toMatchObject({ code: 'IA-DIST-REGISTRY-UNMAPPED', exit: 3 });
  expect(locked.message).toMatch(/provider acme \(needed for acme\/(?:app|lib)\)/);
});

it('locates a refusal from .ia/registries.json at that file', async () => {
  const root = target();
  mkdirSync(join(root, '.ia'), { recursive: true });
  writeFileSync(join(root, '.ia/registries.json'), JSON.stringify({ format: 'ia.registries.v0', registries: {} }));
  const failure = json<Failure>((await run(['install', 'acme/app', '--root', root, '--json'])).stdout);
  expect(failure).toMatchObject({ code: 'IA-DIST-INPUT-INVALID', exit: 3 });
  expect(failure.where?.path).toBe('.ia/registries.json');
  const human = await run(['install', 'acme/app', '--root', root]);
  expect(human.stderr).toContain('.ia/registries.json');
});

it('refuses --registry beside --catalog or --offline at parse time', async () => {
  const root = target();
  for (const argv of [
    ['install', 'acme/app', '--registry', 'x', '--catalog', 'c.json'],
    ['install', 'acme/app', '--registry', 'x', '--offline'],
    ['update', 'acme/app', '--registry', 'x', '--catalog', 'c.json'],
    ['update', 'acme/app', '--offline', '--registry', 'x'],
    ['restore', '--registry', 'x', '--catalog', 'c.json', '--apply', '--yes'],
    ['restore', '--registry', 'x', '--offline', '--apply', '--yes'],
  ]) {
    const got = await run([...argv, '--root', root]);
    expect(got.exitCode, argv.join(' ')).toBe(2);
    expect(got.stderr, argv.join(' ')).toContain('mutually exclusive');
  }
  expect(readdirSync(root)).toEqual([]);
});

it('installs offline from the workspace cache with the network trapped, ignoring unrelated cached duplicates', async () => {
  const dir = registry(APP_ON_LIB),
    first = target();
  expect((await run(['install', 'acme/app', '--root', first, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  // A second workspace holding only that cache, plus an unrelated id cached twice at one version with different bytes.
  const root = target(),
    cache = join(root, '.ia/distributions/cache');
  mkdirSync(cache, { recursive: true });
  cpSync(join(first, '.ia/distributions/cache'), cache, { recursive: true });
  for (const repository of ['https://fixture.example/one', 'https://fixture.example/two']) {
    const stale = fixtureArchive({ id: 'other/thing', version: '1.0.0', repository });
    writeFileSync(join(cache, `${stale.archive}.ia.tgz`), stale.bytes);
  }
  const trapped = trapFetch();
  const offline = await run(['install', 'acme/app', '--root', root, '--offline', '--apply', '--yes', '--json']);
  expect(offline.exitCode, offline.stdout).toBe(0);
  const result = json<Envelope>(offline.stdout);
  expect(result.plan.lock.packages.map((pkg) => [pkg.id, pkg.location])).toEqual(
    result.plan.lock.packages.map((pkg) => [pkg.id, `sha256:${pkg.archive}`]),
  );
  expect(result.plan.lock.packages.map((pkg) => pkg.id)).toEqual(['acme/app', 'acme/lib']);
  expect(result.registries).toBeUndefined();
  expect(trapped).not.toHaveBeenCalled();
  // The duplicate is real: asking for that id reaches it and refuses.
  const duplicate = await run(['install', 'other/thing', '--root', root, '--offline', '--json']);
  expect(duplicate.exitCode).toBe(3);
  expect(json<Failure>(duplicate.stdout).code).toBe('IA-DIST-CONFLICT');
});

it('updates a direct request without --to to the newest release in its existing range', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  expect(
    (await run(['install', 'acme/app', 'acme/lib', '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode,
  ).toBe(0);
  addRelease(dir, { id: 'acme/lib', version: '1.1.0' });
  const version = (envelope: Envelope, id: string): string | undefined =>
    envelope.plan.lock.packages.find((pkg) => pkg.id === id)?.version;
  // An install keeps the lock's pin (§5.2's preference); only update drops it.
  const kept = json<Envelope>((await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json'])).stdout);
  expect(version(kept, 'acme/lib')).toBe('1.0.0');
  const updated = await run(['update', 'acme/lib', '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(updated.exitCode, updated.stdout).toBe(0);
  const result = json<Envelope>(updated.stdout);
  expect(version(result, 'acme/lib')).toBe('1.1.0');
  expect(result.plan.changes.updated).toEqual(['acme/lib']);
  // §6.2: the direct request keeps its range.
  expect(result.plan.lock.requests).toEqual([
    { id: 'acme/app', range: '*' },
    { id: 'acme/lib', range: '*' },
  ]);
  // A package that is not a direct request is refused, as update --to refuses it.
  const other = target();
  expect((await run(['install', 'acme/app', '--root', other, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  const indirect = await run(['update', 'acme/lib', '--root', other, '--registry', dir, '--json']);
  expect(indirect.exitCode).toBe(3);
  expect(json<Failure>(indirect.stdout).message).toContain('acme/lib is not a direct request');
});

it('refuses a restore whose locked release the registry withdrew, unless --allow-withdrawn', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  expect((await run(['install', 'acme/app', '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  editIndex(dir, 'acme/lib', (releases) => releases.map((release) => ({ ...release, withdrawn: true })));
  const refused = await run(['restore', '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(refused.exitCode).toBe(3);
  const failure = json<Failure>(refused.stdout);
  expect(failure.code).toBe('IA-DIST-RELEASE-WITHDRAWN');
  expect(failure.message).toContain('--allow-withdrawn');
  expect(failure.message).toContain('acme/lib@1.0.0');

  const human = await run(['restore', '--root', root, '--registry', dir, '--allow-withdrawn', '--apply', '--yes']);
  expect(human.exitCode, human.stderr).toBe(0);
  expect(flat(human.stdout)).toContain('Withdrawn releases accepted with --allow-withdrawn: acme/lib@1.0.0.');
  const machine = json<Envelope>(
    (await run(['restore', '--root', root, '--registry', dir, '--allow-withdrawn', '--apply', '--yes', '--json']))
      .stdout,
  );
  expect(machine.withdrawn).toEqual(['acme/lib@1.0.0']);
  expect(machine.registries).toEqual([{ provider: 'acme', base: resolve(dir), level: 'flag' }]);
});

it('reports an unavailable default registry at class 4, naming every other source in its message and one next command', async () => {
  for (const status of [503, 404]) {
    const root = target(),
      requested: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      requested.push(String(input));
      return new Response('unavailable', { status });
    });
    const machine = await run(['install', `${DEFAULT_PROVIDER}/x`, '--root', root, '--json']);
    expect(machine.exitCode, `${status}: ${machine.stdout}`).toBe(4);
    const failure = json<Failure>(machine.stdout);
    expect(failure).toMatchObject({ code: 'IA-DIST-ARTIFACT-UNAVAILABLE', exit: 4 });
    const again = `ia install ${DEFAULT_PROVIDER}/x --root ${quote(root)}`;
    if (status === 503)
      expect(failure.next).toBe(`Check network access to the registry named above, then retry "${again}".`);
    else {
      // An unprovisioned default: the service's message names every other source, the next action the map.
      for (const named of ['--registry', '.ia/registries.json', '--catalog'])
        expect(failure.message, named).toContain(named);
      expect(failure.next).toBe(`Map the provider to a registry in .ia/registries.json, then run "${again}".`);
    }
    expect(requested).toEqual([DEFAULT_INFO]);
    const human = await run(['install', `${DEFAULT_PROVIDER}/x`, '--root', root]);
    expect(human.exitCode).toBe(4);
    expect(human.stderr).toContain('IA-DIST-ARTIFACT-UNAVAILABLE');
    expect(existsSync(join(root, '.ia'))).toBe(false);
  }
});

it('restores cached releases while the default registry is not provisioned, naming the ones no registry was asked about', async () => {
  // The kit was installed from a directory, as a catalog or a mirror supplies it, so its registry is the built-in
  // default only because nothing maps the provider (registry spec §4 level 5, §6.3).
  const id = `${DEFAULT_PROVIDER}/kit`,
    dir = registry([{ id, version: '1.0.0' }]),
    root = target();
  expect((await run(['install', id, '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  const before = installedState(root);
  const requested: string[] = [];
  const answer = (status: number): void => {
    requested.length = 0;
    vi.stubGlobal('fetch', async (input: string | URL) => {
      requested.push(String(input));
      return new Response('unavailable', { status });
    });
  };
  answer(404);
  const restored = await run(['restore', '--root', root, '--apply', '--yes', '--json']);
  expect(restored.exitCode, restored.stdout).toBe(0);
  const machine = json<Envelope>(restored.stdout);
  expect(machine.applied?.status).toBe('installed');
  expect(machine.unchecked).toEqual([`${id}@1.0.0`]);
  expect(machine.registries).toBeUndefined();
  expect(machine.plan.lock.packages.map((pkg) => [pkg.id, pkg.location])).toEqual(
    (
      JSON.parse(readFileSync(join(root, '.ia/distributions.lock.json'), 'utf8')) as { packages: Locked[] }
    ).packages.map((pkg) => [pkg.id, pkg.location]),
  );
  // The info file is read once, and nothing else is asked of a registry that serves none.
  expect(requested).toEqual([DEFAULT_INFO]);
  expect(installedState(root)['.ia/distributions.lock.json']).toBe(before['.ia/distributions.lock.json']);
  const human = await run(['restore', '--root', root, '--apply', '--yes']);
  expect(human.exitCode, human.stderr).toBe(0);
  expect(flat(human.stdout)).toContain(
    `The default registry is not available, so no registry was asked whether these cached releases were withdrawn: ${id}@1.0.0.`,
  );

  // An outage is not an absent registry: the default is there and could not answer, so restore still refuses.
  answer(503);
  const down = await run(['restore', '--root', root, '--apply', '--yes', '--json']);
  expect(down.exitCode, down.stdout).toBe(4);
  expect(json<Failure>(down.stdout).code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');

  // A clone without the archive has nothing to restore from, so the absent default is still the refusal.
  answer(404);
  rmSync(join(root, '.ia/distributions/cache'), { recursive: true, force: true });
  const cold = await run(['restore', '--root', root, '--apply', '--yes', '--json']);
  expect(cold.exitCode, cold.stdout).toBe(4);
  const failure = json<Failure>(cold.stdout);
  expect(failure.code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');
  expect(failure.message).toContain('--catalog');
});

it('gives an unreachable registry index a registry remedy, not a catalog one', async () => {
  const root = target();
  vi.stubGlobal('fetch', async (input: string | URL) =>
    String(input).endsWith('/ia-registry.json')
      ? new Response(JSON.stringify({ format: 'ia.registry.v1', name: 'Down' }))
      : new Response('unavailable', { status: 503 }),
  );
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', BASE, '--json']);
  expect(machine.exitCode).toBe(4);
  const failure = json<Failure>(machine.stdout);
  expect(failure.code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');
  expect(failure.message).toContain(`${BASE}packages/acme/app.json`);
  expect(failure.next).toBe(
    `Check network access to the registry named above, then retry "ia install acme/app --registry ${BASE} --root ${quote(root)}".`,
  );
  expect(failure.next).not.toContain('catalog');
});

it('gives an artifact an HTTPS registry cannot serve a registry remedy, not a catalog one', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  serveDirectory(dir, BASE);
  const served = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) =>
    String(input).includes('/artifacts/') ? new Response('unavailable', { status: 503 }) : served(input, init),
  );
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', BASE, '--json']);
  expect(machine.exitCode).toBe(4);
  const failure = json<Failure>(machine.stdout);
  expect(failure.code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');
  expect(failure.message).toMatch(
    /^Artifact request https:\/\/registry\.test\/base\/artifacts\/[0-9a-f]{64}\.ia\.tgz returned 503$/,
  );
  expect(failure.next).toBe(
    `Check network access to the registry named above, then retry "ia install acme/app --registry ${BASE} --root ${quote(root)}".`,
  );
  expect(failure.next).not.toContain('catalog');
});

it('names an incomplete directory registry when it lacks an artifact it lists', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  for (const name of readdirSync(join(dir, 'artifacts'))) rmSync(join(dir, 'artifacts', name));
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json']);
  expect(machine.exitCode).toBe(4);
  const failure = json<Failure>(machine.stdout);
  expect(failure.code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');
  expect(failure.message).toMatch(/has no artifacts\/[0-9a-f]{64}\.ia\.tgz$/);
  expect(failure.next).toContain('incomplete');
  // The release is re-added to the directory the message names; only the archive is the user's to supply.
  const named = /^Registry (.+) has no artifacts\//.exec(failure.message)![1]!;
  expect(realpathSync(named)).toBe(realpathSync(dir));
  expect(failure.next).toContain(`"ia-distribution registry add --registry ${serviceQuote(named)} --archive <file>"`);
  expect(failure.next).not.toContain('Retry');
});

it('restores the committed lock over an active generation it drifted from', async () => {
  const dir = registry(APP_ON_LIB),
    root = target(),
    lockPath = join(root, '.ia/distributions.lock.json');
  expect(
    (await run(['install', 'acme/app', 'acme/lib', '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode,
  ).toBe(0);
  const committed = readFileSync(lockPath);
  addRelease(dir, { id: 'acme/lib', version: '1.1.0' });
  expect((await run(['update', 'acme/lib', '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  // The portable lock goes back to the committed one (a checkout of an older commit); the active generation does not.
  writeFileSync(lockPath, committed);
  // Every other operation still refuses the drift; restore is what repairs it.
  const install = json<Failure>(
    (await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json'])).stdout,
  );
  expect(install).toMatchObject({ code: 'IA-DB-SOURCE-UNAVAILABLE', exit: 3 });
  expect(install.message).toContain('lock-drift');
  const restored = await run(['restore', '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(restored.exitCode, restored.stdout).toBe(0);
  const result = json<Envelope>(restored.stdout);
  expect(result.plan.lock.packages.find((pkg) => pkg.id === 'acme/lib')?.version).toBe('1.0.0');
  expect(readFileSync(lockPath)).toEqual(committed);
  // The workspace is consistent again, so an ordinary install plans against it.
  expect((await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json'])).exitCode).toBe(0);
});

it('reports an oversized registry document at class 4', async () => {
  const root = target();
  vi.stubGlobal(
    'fetch',
    async () => new Response('{}', { headers: { 'content-length': String(4 * 1024 * 1024 + 1) } }),
  );
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', BASE, '--json']);
  expect(machine.exitCode).toBe(4);
  const failure = json<Failure>(machine.stdout);
  expect(failure.code).toBe('IA-DIST-LIMIT-EXCEEDED');
  expect(failure.message).toBe(`Registry document exceeds 4 MiB: ${BASE}ia-registry.json`);
  // A size limit is not a network fault, so the remedy is another source rather than a retry. `--registry` chose this
  // registry and outranks .ia/registries.json, so the one command names another registry in its place.
  const why = 'The registry named above serves a document over the 4 MiB limit, and retrying will not change that.';
  expect(failure.next).toBe(
    `${why} Run "ia install acme/app --registry <url|dir> --root ${quote(root)}" naming another registry.`,
  );
  const another = registry(APP_ON_LIB);
  const elsewhere = [...nextArgv(failure.next!), '--json'].map((token) => (token === '<url|dir>' ? another : token));
  expect((await run(elsewhere)).exitCode).toBe(0);
  // IA_REGISTRY chose it: the variable is what changes. The workspace map chose it: the map is.
  const variable = json<Failure>(
    (await run(['install', 'acme/app', '--root', root, '--json'], { env: { IA_REGISTRY: BASE } })).stdout,
  );
  expect(variable.next).toBe(
    `${why} Set IA_REGISTRY to another registry, then run "ia install acme/app --root ${quote(root)}".`,
  );
  mkdirSync(join(root, '.ia'), { recursive: true });
  const map = (registries: Record<string, string>): void =>
    writeFileSync(join(root, '.ia/registries.json'), JSON.stringify({ format: 'ia.registries.v1', registries }));
  map({ acme: BASE });
  const mapped = json<Failure>((await run(['install', 'acme/app', '--root', root, '--json'])).stdout);
  const again = `ia install acme/app --root ${quote(root)}`;
  expect(mapped.next).toBe(`${why} Map the provider to another registry in .ia/registries.json, then run "${again}".`);
  cpSync(another, join(root, 'vendor/registry'), { recursive: true });
  map({ acme: 'vendor/registry' });
  expect((await run([...nextArgv(mapped.next!), '--json'])).exitCode).toBe(0);
});

it('refuses a licensed-only release at class 3 and names the catalog route as a command that runs', async () => {
  const dir = registry([{ id: 'acme/app', version: '1.0.0', licensed: true }]),
    root = target();
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json']);
  expect(machine.exitCode).toBe(3);
  const failure = json<Failure>(machine.stdout);
  expect(failure.code).toBe('IA-DIST-LICENSE-REQUIRED');
  expect(failure.message).toContain('acme/app@1.0.0');
  // `--catalog` replaces `--registry`, which it may not stand beside.
  expect(failure.next).toBe(
    `This CLI has no licensed acquisition path. Obtain the archive through its licensed channel, then install it from a local catalog with "ia install acme/app --catalog <file> --root ${quote(root)}".`,
  );
  writeFileSync(join(root, 'catalog.json'), '[]\n');
  const local = [...nextArgv(failure.next!), '--json'].map((token) => (token === '<file>' ? 'catalog.json' : token));
  const parsed = json<Failure>((await run(local)).stdout);
  expect(parsed.code).not.toBe('IA-CLI-USAGE');
});

it('keeps the exported 1.1 UNMAPPED text, which ia doctor prints as its remedy', () => {
  // @inventarch/cli/internal/distribute keeps its 1.x exports; this is v1.1.0's text exactly.
  expect(UNMAPPED).toBe(
    "Every requested and locked package's provider needs a registry. Map the provider to an HTTPS URL or a workspace directory in .ia/registries.json, or pass --registry <url|dir>.",
  );
});

it('spells each remedy family a 1.x collectPlan request can reach, though it carries no reruns, from the request', async () => {
  // A PlanRequest without `reruns` keeps the service's code, and each next action names one
  // command spelled from the request's own fields: the local catalog route, the same rerun with --offline kept, the
  // rerun without --offline that fetches a deleted cache file again, restore's --apply --yes and the overview of an
  // installation. The install update needs is pinned in distribution-verbs.test.ts; a 1.x request chooses no
  // registry, so the route through another registry is never its remedy.
  const env = { IA_CONFIG_HOME: scratch('registry-1x-config') };
  const request = (root: string, overrides: Partial<PlanRequest> = {}): PlanRequest => ({
    root,
    operation: 'install',
    ids: ['acme/app'],
    requestsFile: undefined,
    catalog: undefined,
    offline: false,
    to: undefined,
    allowWithdrawn: false,
    planOut: undefined,
    invocation: 'ia install acme/app',
    ...overrides,
  });
  const chooser = (root: string, flag?: string) =>
    registryChooser({ root, env, cwd: root, ...(flag === undefined ? {} : { flag }) });
  const licensed = registry([{ id: 'acme/app', version: '1.0.0', licensed: true }]),
    root = target();
  await expect(collectPlan(request(root, { choose: chooser(root, licensed) }))).rejects.toMatchObject({
    code: 'IA-DIST-LICENSE-REQUIRED',
    exit: 3,
    next: 'This CLI has no licensed acquisition path. Obtain the archive through its licensed channel, then install it from a local catalog with "ia install acme/app --catalog <file>".',
  });
  await expect(collectPlan(request(root, { choose: chooser(root) }))).rejects.toMatchObject({
    code: 'IA-DIST-REGISTRY-UNMAPPED',
    exit: 3,
    next: `Every requested and locked package's provider needs a registry: map the provider to an HTTPS URL or a workspace directory in .ia/registries.json. Then run "ia install acme/app".`,
  });
  // The same rerun under --offline keeps --offline: a missing --requests file names it with that one value to correct.
  await expect(
    collectPlan(request(root, { ids: [], requestsFile: 'missing.json', offline: true, rooted: true })),
  ).rejects.toMatchObject({
    code: 'IA-DIST-INPUT-INVALID',
    exit: 3,
    next: `Run "ia install --requests <file> --offline --root ${serviceQuote(root)}" naming an existing requests file.`,
  });
  const cached = `.ia/distributions/cache/${'c'.repeat(64)}.ia.tgz`;
  mkdirSync(join(root, '.ia/distributions/cache'), { recursive: true });
  writeFileSync(join(root, cached), 'not an archive');
  await expect(collectPlan(request(root, { offline: true, rooted: true }))).rejects.toMatchObject({
    code: 'IA-DIST-ARCHIVE-INVALID',
    where: { path: cached },
    next: `Delete ${cached}, then rerun "ia install acme/app --root ${serviceQuote(root)}"; a published archive is fetched again from its registry or catalog.`,
  });
  const { root: installed, base } = await initialized();
  await expect(
    collectPlan(request(installed, { operation: 'restore', ids: [], catalog: 'missing.json' })),
  ).rejects.toMatchObject({
    code: 'IA-DIST-INPUT-INVALID',
    next: 'Run "ia restore --catalog <file> --apply --yes" naming an existing catalog file.',
  });
  await expect(
    collectPlan(request(installed, { operation: 'update', ids: [base.id], catalog: 'missing.json' })),
  ).rejects.toMatchObject({
    code: 'IA-DIST-INPUT-INVALID',
    next: `Run "ia update ${base.id} --catalog <file>" naming an existing catalog file.`,
  });
  await expect(
    collectPlan(request(installed, { operation: 'update', ids: ['acme/other'], offline: true, rooted: true })),
  ).rejects.toMatchObject({
    code: 'IA-DIST-INPUT-INVALID',
    next: `Run "ia inspect --root ${serviceQuote(installed)}" for the installed generation and name one of its direct requests.`,
  });
});

it('names the restore that applies when a restore cannot reach its registry, since restore has no preview', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  serveDirectory(dir, BASE);
  expect(
    (await run(['install', 'acme/app', '--root', root, '--registry', BASE, '--apply', '--yes', '--json'])).exitCode,
  ).toBe(0);
  const clone = target();
  mkdirSync(join(clone, '.ia'), { recursive: true });
  copyFileSync(join(root, '.ia/distributions.lock.json'), join(clone, '.ia/distributions.lock.json'));
  vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 503 }));
  const failure = json<Failure>(
    (await run(['restore', '--root', clone, '--registry', BASE, '--apply', '--yes', '--json'])).stdout,
  );
  expect(failure).toMatchObject({ code: 'IA-DIST-ARTIFACT-UNAVAILABLE', exit: 4 });
  const again = `ia restore --registry ${BASE} --root ${quote(clone)} --apply --yes`;
  expect(failure.next).toBe(`Check network access to the registry named above, then retry "${again}".`);
  // Run as printed it parses — `--apply` is required — and fails only for the same unreachable registry.
  expect(json<Failure>((await run([...nextArgv(failure.next!), '--json'])).stdout).code).toBe(failure.code);
});

it('names the cache file to delete when a cached archive is unreadable, and the cache when it is over its bound', async () => {
  const root = target(),
    cache = join(root, '.ia/distributions/cache'),
    digest = 'c'.repeat(64);
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, `${digest}.ia.tgz`), 'not an archive');
  trapFetch();
  const invalid = json<Failure>((await run(['install', 'acme/app', '--root', root, '--offline', '--json'])).stdout);
  expect(invalid).toMatchObject({ code: 'IA-DIST-ARCHIVE-INVALID', exit: 3 });
  expect(invalid.where?.path).toBe(`.ia/distributions/cache/${digest}.ia.tgz`);
  // An --offline rerun reads only the cache, so the rerun after the deletion is the online one, which fetches it again.
  const again = `ia install acme/app --offline --root ${quote(root)}`;
  expect(invalid.next).toBe(
    `Delete .ia/distributions/cache/${digest}.ia.tgz, then rerun "ia install acme/app --root ${quote(root)}"; a published archive is fetched again from its registry or catalog.`,
  );
  expect(nextArgv(invalid.next!)).not.toContain('--offline');

  for (let n = 0; n <= 1000; n += 1) writeFileSync(join(cache, `${n.toString(16).padStart(64, '0')}.ia.tgz`), '');
  const full = json<Failure>((await run(['install', 'acme/app', '--root', root, '--offline', '--json'])).stdout);
  expect(full).toMatchObject({ code: 'IA-DIST-LIMIT-EXCEEDED', exit: 3 });
  expect(full.next).toBe(
    `Remove archives this workspace no longer needs from .ia/distributions/cache/, then rerun "${again}".`,
  );
});

it('names an online rerun after deleting a corrupt cached archive, and that rerun fetches it again', async () => {
  const root = target(),
    cache = join(root, '.ia/distributions/cache');
  cpSync(registry([{ id: 'acme/app', version: '1.0.0' }]), join(root, 'vendor/registry'), { recursive: true });
  mkdirSync(join(root, '.ia'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: 'vendor/registry' } }),
  );
  expect((await run(['install', 'acme/app', '--root', root, '--json'])).exitCode).toBe(0);
  const [archive] = readdirSync(cache);
  writeFileSync(join(cache, archive!), 'not an archive');
  const invalid = json<Failure>((await run(['install', 'acme/app', '--root', root, '--offline', '--json'])).stdout);
  expect(invalid).toMatchObject({
    code: 'IA-DIST-ARCHIVE-INVALID',
    where: { path: `.ia/distributions/cache/${archive}` },
  });
  rmSync(join(cache, archive!));
  // Run as printed, the rerun resolves the package again from its registry and refills the cache.
  expect((await run([...nextArgv(invalid.next!), '--json'])).exitCode).toBe(0);
  expect(readdirSync(cache)).toEqual([archive]);
});

// Registry spec §5.1 and §6.3: since 2026-09-23, an `ia init` workspace keeps its unpublished base pin.
it('installs from a registry into an initialized workspace without consulting any registry about the bundled base', async () => {
  const { root, base } = await initialized(),
    dir = companionRegistry(root, base),
    trapped = trapFetch();
  const applied = await run(['install', 'acme/app', '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  expect(result.plan.lock.packages.map((pkg) => pkg.id)).toEqual(['acme/app', base.id].sort());
  expect(result.plan.lock.packages.find((pkg) => pkg.id === base.id)).toEqual(base);
  expect(result.registries).toEqual([{ provider: 'acme', base: resolve(dir), level: 'flag' }]);
  expect(trapped).not.toHaveBeenCalled();
});

it('installs and restores in an initialized workspace whose .ia/registries.json maps only the new provider', async () => {
  const { root, base } = await initialized(),
    dir = companionRegistry(root, base),
    trapped = trapFetch();
  cpSync(dir, join(root, 'vendor/registry'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: 'vendor/registry' } }),
  );
  const applied = await run(['install', 'acme/app', '--root', root, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(json<Envelope>(applied.stdout).plan.lock.packages.find((pkg) => pkg.id === base.id)).toEqual(base);
  // §6.3: restore asks the registries of the published pins whether they were withdrawn, and skips the unpublished base.
  const restored = await run(['restore', '--root', root, '--apply', '--yes', '--json']);
  expect(restored.exitCode, restored.stdout).toBe(0);
  expect(json<Envelope>(restored.stdout).registries).toEqual([
    { provider: 'acme', base: resolve(root, 'vendor/registry'), level: 'workspace' },
  ]);
  expect(trapped).not.toHaveBeenCalled();
});

it('consults the base registry when update names the bundled base, and reports it unavailable at class 4', async () => {
  const { root, base } = await initialized(),
    requested: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    requested.push(String(input));
    return new Response('unavailable', { status: 503 });
  });
  const machine = await run(['update', base.id, '--root', root, '--json']);
  expect(machine.exitCode, machine.stdout).toBe(4);
  expect(json<Failure>(machine.stdout).code).toBe('IA-DIST-ARTIFACT-UNAVAILABLE');
  expect(requested).toEqual([DEFAULT_INFO]);
});

it('names only new or changed requests from a --requests file, so an unchanged base request consults no registry', async () => {
  const { root, base } = await initialized(),
    dir = companionRegistry(root, base),
    trapped = trapFetch();
  const lock = JSON.parse(readFileSync(join(root, '.ia/distributions.lock.json'), 'utf8')) as {
    requests: { id: string; range: string }[];
  };
  mkdirSync(join(root, '.ia/work'), { recursive: true });
  const requests = [...lock.requests, { id: 'acme/app', range: '*' }].sort((a, b) => (a.id < b.id ? -1 : 1));
  writeFileSync(join(root, '.ia/work/requests.json'), JSON.stringify(requests));
  // Only acme is mapped, so reading the base's index would reach the (trapped) default registry.
  cpSync(dir, join(root, 'vendor/registry'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: 'vendor/registry' } }),
  );
  const applied = await run([
    'install',
    '--requests',
    '.ia/work/requests.json',
    '--root',
    root,
    '--apply',
    '--yes',
    '--json',
  ]);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(json<Envelope>(applied.stdout).plan.lock.packages.find((pkg) => pkg.id === base.id)).toEqual(base);
  expect(trapped).not.toHaveBeenCalled();
});

it('reports a filesystem failure with a CLI code, never a raw Node code', async () => {
  const dir = registry(APP_ON_LIB),
    root = target();
  // The workspace cache is a file, so caching a fetched archive fails in the filesystem, not in a service check.
  mkdirSync(join(root, '.ia/distributions'), { recursive: true });
  writeFileSync(join(root, '.ia/distributions/cache'), 'not a directory');
  const machine = await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json']);
  expect(machine.exitCode).toBe(3);
  expect(json<Failure>(machine.stdout).code).toMatch(/^IA-[A-Z]+-[A-Z-]+$/);
});

it('locates a failure at a corrupt cached base and names deleting it', async () => {
  const { root, base } = await initialized(),
    dir = companionRegistry(root, base),
    path = `.ia/distributions/cache/${base.archive}.ia.tgz`;
  writeFileSync(join(root, path), 'corrupt');
  // The corrupt pin is not usable, so the base is looked up; no registry lists an unpublished archive, so that fails.
  const failure = json<Failure>(
    (await run(['install', 'acme/app', '--root', root, '--registry', dir, '--json'])).stdout,
  );
  expect(failure.where?.path).toBe(path);
  expect(failure.next).toContain(`Delete ${path}`);
});

// The language-base floor (IA 3.7.1): the CLI carries every published base of its major, so a workspace locked on any
// of them restores exactly, `update` of the base offers them cold or warm, and an install whose kit needs a newer base
// moves the workspace to a carried one, never below the lock or below what the workspace's records need.
const LANGUAGE = 'inventarch/language';
const NEWEST = readBases(cli).at(-1)!.pin.version;
const lockOf = (root: string): Envelope['plan']['lock'] =>
  JSON.parse(readFileSync(join(root, '.ia/distributions.lock.json'), 'utf8')) as Envelope['plan']['lock'];
/**
 * Rewrites the workspace lock's language row and request, as a CLI that bundled that base would have written them; a
 * `range` is the request an earlier move from a lower base left behind.
 */
function relock(
  root: string,
  { version, archive, manifest }: { version: string; archive: string; manifest: string },
  range = `^${version}`,
): void {
  const path = join(root, '.ia/distributions.lock.json'),
    lock = JSON.parse(readFileSync(path, 'utf8')) as { packages: Locked[]; requests: { id: string; range: string }[] };
  lock.packages = lock.packages.map((pkg) =>
    pkg.id === LANGUAGE ? { ...pkg, version, archive, manifest, location: `sha256:${archive}` } : pkg,
  );
  lock.requests = lock.requests.map((request) => (request.id === LANGUAGE ? { ...request, range } : request));
  writeFileSync(path, canonicalDistributionJson(lock));
}
/**
 * A fresh clone of a workspace an earlier CLI initialized on the carried base `version`: the committed lock and
 * authored sources, with no installation and no archive cache.
 */
async function cloneOn(version: string, range?: string): Promise<string> {
  const { root } = await initialized();
  const targetBase = readBases(cli).find((entry) => entry.pin.version === version);
  if (targetBase !== undefined && !baseSupportsWorkspacePurpose(cli, targetBase)) {
    const wsPath = join(root, '.ia/src/workspace.ia');
    writeFileSync(wsPath, readFileSync(wsPath, 'utf8').replace(/\n  purpose\n    says "[^"]*"\n/, '\n'));
  }
  relock(root, baseArchiveAt(version), range);
  rmSync(join(root, '.ia/distributions'), { recursive: true, force: true });
  return root;
}
const languageRow = (lock: Envelope['plan']['lock']): Locked | undefined =>
  lock.packages.find((pkg) => pkg.id === LANGUAGE);

it('restores a cold clone locked on any carried base exactly', async () => {
  const trapped = trapFetch();
  for (const { pin } of readBases(cli)) {
    const root = await cloneOn(pin.version),
      lockPath = join(root, '.ia/distributions.lock.json'),
      committed = readFileSync(lockPath);
    const restored = await run(['restore', '--root', root, '--apply', '--yes', '--json']);
    expect(restored.exitCode, `${pin.version}: ${restored.stdout}`).toBe(0);
    expect(languageRow(json<Envelope>(restored.stdout).plan.lock)).toMatchObject({
      version: pin.version,
      archive: pin.archive,
    });
    // Restore stays exact: the committed lock is never rewritten.
    expect(readFileSync(lockPath)).toEqual(committed);
    expect(existsSync(join(root, `.ia/distributions/cache/${pin.archive}.ia.tgz`))).toBe(true);
  }
  // Every base is unpublished, so once its carried bytes are cached no registry is asked about it (§6.3).
  expect(trapped).not.toHaveBeenCalled();
}, 180_000);

it('restore of an uncarried, unlisted base names the update command', async () => {
  const dir = registry([]),
    root = await cloneOn('3.1.0'),
    lockPath = join(root, '.ia/distributions.lock.json');
  // A base this CLI does not carry (a later patch of 3.1 it never bundled), which no registry lists either.
  relock(root, { version: '3.1.5', archive: 'c'.repeat(64), manifest: 'd'.repeat(64) });
  const committed = readFileSync(lockPath);
  for (const source of [['--registry', dir], ['--offline']]) {
    const refused = await run(['restore', ...source, '--root', root, '--apply', '--yes', '--json']);
    expect(refused.exitCode, refused.stdout).toBe(3);
    const failure = json<Failure>(refused.stdout);
    const argv = nextArgv(failure.next!);
    expect(argv.slice(0, 2), failure.next!).toEqual(['update', LANGUAGE]);
    expect(argv).toContain(source[0]);
    expect(argv).not.toContain('--apply');
    // Run as printed, the update previews the move to the newest carried base and writes nothing.
    const preview = await run([...argv, '--json']);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(languageRow(json<Envelope>(preview.stdout).plan.lock)?.version).toBe(NEWEST);
    expect(readFileSync(lockPath)).toEqual(committed);
  }
}, 120_000);

it('update inventarch/language on a cold clone previews the move to the carried newest and writes it only with --apply', async () => {
  const dir = registry([]),
    trapped = trapFetch(),
    newest = baseArchiveAt(NEWEST);
  // Online: the registry is asked (it lists no language release) and the carried bases answer.
  const root = await cloneOn('3.0.0'),
    lockPath = join(root, '.ia/distributions.lock.json'),
    committed = readFileSync(lockPath);
  const preview = await run(['update', LANGUAGE, '--registry', dir, '--root', root, '--json']);
  expect(preview.exitCode, preview.stdout).toBe(0);
  const planned = json<Envelope>(preview.stdout);
  expect(languageRow(planned.plan.lock)).toMatchObject({ version: NEWEST, archive: newest.archive });
  expect(planned.plan.changes.updated).toEqual([LANGUAGE]);
  // §6.2: without --to the request keeps its range.
  expect(planned.plan.lock.requests).toEqual([{ id: LANGUAGE, range: '^3.0.0' }]);
  expect(readFileSync(lockPath)).toEqual(committed);
  expect(existsSync(join(root, '.ia/distributions/active.json'))).toBe(false);
  const human = await run(['update', LANGUAGE, '--registry', dir, '--root', root]);
  expect(human.exitCode, human.stderr).toBe(0);
  expect(flat(human.stdout)).toContain('This is a preview. Nothing has been written.');
  expect(flat(human.stdout)).toContain(`${LANGUAGE} ${NEWEST}`);

  // Offline, from a clone with no cache at all: the carried bytes are the candidates.
  const cold = await cloneOn('3.0.0');
  const applied = await run(['update', LANGUAGE, '--offline', '--root', cold, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(json<Envelope>(applied.stdout).applied?.status).toBe('installed');
  expect(languageRow(lockOf(cold))).toMatchObject({ version: NEWEST, archive: newest.archive });
  expect(lockOf(cold).requests).toEqual([{ id: LANGUAGE, range: '^3.0.0' }]);
  // The workspace is installed on the new base, so an ordinary restore and install plan against it.
  expect((await run(['restore', '--offline', '--root', cold, '--apply', '--yes', '--json'])).exitCode).toBe(0);
  expect(trapped).not.toHaveBeenCalled();
}, 120_000);

it("update refuses when the workspace's records need a base above every candidate", async () => {
  const root = await cloneOn('3.0.0'),
    lockPath = join(root, '.ia/distributions.lock.json'),
    committed = readFileSync(lockPath);
  // `invocation` on a capability arrived in 3.1.0, so the records need 3.1.0 or later.
  writeFileSync(
    join(root, '.ia/src/probe.ia'),
    [
      '#! ia 1.0',
      '',
      '@capability floor-probe',
      '  meaning',
      '    says "A capability that says when it is invoked."',
      '    answers "When is the floor probe invoked?"',
      '  execution',
      '    effects [read]',
      '  invocation',
      '    mode model',
      '',
    ].join('\n'),
  );
  const refused = await run(['update', LANGUAGE, '--to', '~3.0.0', '--offline', '--root', root, '--json']);
  expect(refused.exitCode, refused.stdout).toBe(3);
  const failure = json<Failure>(refused.stdout);
  expect(failure.message).toContain('3.1.0');
  expect(failure.message).toContain('floor-probe');
  expect(failure.message).toContain('~3.0.0');
  // The one command is the update whose range admits the minimum.
  expect(nextArgv(failure.next!)).toEqual(
    commandRoots(['update', LANGUAGE, '--to', '^3.1.0', '--offline', '--root', root]),
  );
  expect(readFileSync(lockPath)).toEqual(committed);
  // Without --to the existing range admits the newest carried base, which reads the records.
  const moved = await run(['update', LANGUAGE, '--offline', '--root', root, '--json']);
  expect(moved.exitCode, moved.stdout).toBe(0);
  expect(languageRow(json<Envelope>(moved.stdout).plan.lock)?.version).toBe(NEWEST);
}, 120_000);

/** A warm workspace installed on the carried base `version`, whose cache holds only that base's archive. */
async function installedOn(version: string, range?: string): Promise<string> {
  const root = await cloneOn(version, range);
  const restored = await run(['restore', '--offline', '--root', root, '--apply', '--yes', '--json']);
  expect(restored.exitCode, restored.stdout).toBe(0);
  expect(readdirSync(join(root, '.ia/distributions/cache'))).toEqual([`${baseArchiveAt(version).archive}.ia.tgz`]);
  return root;
}
/** The kit's archive in the workspace cache, so an --offline install reaches it. */
function cacheKit(root: string, kit: SourcedRelease): void {
  writeFileSync(join(root, `.ia/distributions/cache/${kit.archiveDigest}.ia.tgz`), kit.bytes);
}

it('installing a kit whose range needs 3.2.0 into a 3.0.0 workspace moves the base offline and shows it as updated', async () => {
  const kit = await languageKit('^3.2.0'),
    id = kit.manifest.id,
    newest = baseArchiveAt(NEWEST),
    trapped = trapFetch();
  const root = await installedOn('3.0.0');
  cacheKit(root, kit);
  const preview = await run(['install', id, '--offline', '--root', root, '--json']);
  expect(preview.exitCode, preview.stdout).toBe(0);
  const planned = json<Envelope>(preview.stdout);
  expect(languageRow(planned.plan.lock)).toMatchObject({ version: NEWEST, archive: newest.archive });
  expect(planned.plan.changes).toMatchObject({ added: [id], updated: [LANGUAGE] });
  const human = await run(['install', id, '--offline', '--root', root]);
  expect(flat(human.stdout)).toContain(`${LANGUAGE} ${NEWEST}`);
  const applied = await run(['install', id, '--offline', '--root', root, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(languageRow(lockOf(root))?.version).toBe(NEWEST);
  // The workspace's own request keeps its range; the kit's range is what moved the base.
  expect(lockOf(root).requests.find((request) => request.id === LANGUAGE)?.range).toBe('^3.0.0');

  // From a registry that lists the kit and no language release, the carried base is selected and cached the same way.
  const dir = sourcedRegistry([kit]);
  fixtures.push(dir);
  const online = await installedOn('3.0.0');
  const fetched = await run(['install', id, '--registry', dir, '--root', online, '--apply', '--yes', '--json']);
  expect(fetched.exitCode, fetched.stdout).toBe(0);
  const result = json<Envelope>(fetched.stdout);
  expect(result.plan.changes).toMatchObject({ added: [id], updated: [LANGUAGE] });
  expect(languageRow(result.plan.lock)).toMatchObject({ version: NEWEST, location: `sha256:${newest.archive}` });
  // Only the kit came from the registry; the base came from the CLI.
  expect(result.registries).toEqual([{ provider: 'inventarch', base: resolve(dir), level: 'flag' }]);
  expect(trapped).not.toHaveBeenCalled();
}, 180_000);

it('installing a kit with range ^3.0.0 into a 3.0.0 workspace keeps the base', async () => {
  const kit = await languageKit('^3.0.0'),
    id = kit.manifest.id,
    base = baseArchiveAt('3.0.0');
  const root = await installedOn('3.0.0');
  cacheKit(root, kit);
  const applied = await run(['install', id, '--offline', '--root', root, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  expect(result.plan.changes).toMatchObject({ added: [id], updated: [] });
  expect(languageRow(lockOf(root))).toMatchObject({ version: '3.0.0', archive: base.archive });
}, 120_000);

// No downgrade and no base below the minimum, from any origin: a registry, a catalog or the workspace cache may list a
// language base below the lock, and no plan selects it.
it('install refuses to move the base below the lock, whether a registry, a catalog or the cache lists the lower base', async () => {
  const kit = await languageKit('~3.0.0'),
    id = kit.manifest.id,
    lower = publishedBase('3.0.0'),
    published = publishedBase('3.2.0');
  const dir = sourcedRegistry([kit, lower, published]);
  fixtures.push(dir);
  const refusedBy = async (root: string, argv: readonly string[]): Promise<void> => {
    const lockPath = join(root, '.ia/distributions.lock.json'),
      committed = readFileSync(lockPath);
    for (const apply of [[], ['--apply', '--yes']]) {
      const refused = await run([...argv, '--root', root, ...apply, '--json']);
      expect(refused.exitCode, `${argv.join(' ')}: ${refused.stdout}`).toBe(3);
      const failure = json<Failure>(refused.stdout);
      expect(failure.code, refused.stdout).toBe('IA-DIST-CONFLICT');
      expect(failure.message).toContain(`${LANGUAGE} 3.0.0 is below the locked 3.2.0`);
      expect(failure.where).toMatchObject({ path: '.ia/distributions.lock.json' });
      expect(readFileSync(lockPath)).toEqual(committed);
    }
  };
  // The workspace moved from 3.0.0 to 3.2.0, so its own request still admits 3.0.0; only the lock holds it up. A kit
  // whose range admits only 3.0.x is refused rather than installed on a lower base.
  await refusedBy(await installedOn('3.2.0', '^3.0.0'), ['install', id, '--registry', dir]);
  // A catalog caches each archive on its own, which a kit's authoring closure refuses, so the catalog case names the
  // lower range directly.
  const catalogued = await installedOn('3.2.0', '^3.0.0');
  mkdirSync(join(catalogued, '.ia/work'), { recursive: true });
  for (const release of [lower, published])
    writeFileSync(join(catalogued, `.ia/work/${release.archiveDigest}.ia.tgz`), release.bytes);
  writeFileSync(
    join(catalogued, '.ia/work/catalog.json'),
    JSON.stringify(
      [lower, published].map((release) => ({ path: `.ia/work/${release.archiveDigest}.ia.tgz`, withdrawn: false })),
    ),
  );
  await refusedBy(catalogued, ['install', `${LANGUAGE}@~3.0.0`, '--catalog', '.ia/work/catalog.json']);
  // A workspace that was installed on 3.0.0 before it moved still caches that base's archive.
  const offline = await installedOn('3.2.0', '^3.0.0'),
    earlier = baseArchiveAt('3.0.0');
  cacheKit(offline, kit);
  writeFileSync(join(offline, `.ia/distributions/cache/${earlier.archive}.ia.tgz`), earlier.bytes);
  await refusedBy(offline, ['install', id, '--offline']);
  // A conflict over another id is not the bound's doing, and keeps its own message.
  const other = await run(['install', 'acme/absent', '--offline', '--root', offline, '--json']);
  expect(other.exitCode, other.stdout).toBe(3);
  expect(json<Failure>(other.stdout).message).toContain('acme/absent');
  expect(json<Failure>(other.stdout).message).not.toContain('below the locked');
}, 240_000);

it("install refuses a base the lock admits but the workspace's records cannot use", async () => {
  // A 3.0.5 this CLI does not carry, which a registry lists: at or above the locked 3.0.0, but `invocation` on a
  // capability arrived in 3.1.0, so the workspace's records need 3.1.0 or later.
  const kit = await languageKit('~3.0.5'),
    id = kit.manifest.id,
    dir = sourcedRegistry([kit, publishedBase('3.0.0', '3.0.5')]);
  fixtures.push(dir);
  const root = await installedOn('3.0.0'),
    lockPath = join(root, '.ia/distributions.lock.json');
  writeFileSync(
    join(root, '.ia/src/probe.ia'),
    [
      '#! ia 1.0',
      '',
      '@capability floor-probe',
      '  meaning',
      '    says "A capability that says when it is invoked."',
      '    answers "When is the floor probe invoked?"',
      '  execution',
      '    effects [read]',
      '  invocation',
      '    mode model',
      '',
    ].join('\n'),
  );
  const committed = readFileSync(lockPath);
  const refused = await run(['install', id, '--registry', dir, '--root', root, '--json']);
  expect(refused.exitCode, refused.stdout).toBe(3);
  const failure = json<Failure>(refused.stdout);
  expect(failure.code, refused.stdout).toBe('IA-DIST-CONFLICT');
  expect(failure.message).toContain(`${LANGUAGE} 3.0.5 is below the minimum 3.1.0`);
  expect(readFileSync(lockPath)).toEqual(committed);
}, 120_000);

it('install of a kit the lock satisfies keeps the base when a registry also lists a lower one', async () => {
  const kit = await languageKit('^3.0.0'),
    id = kit.manifest.id;
  const dir = sourcedRegistry([kit, publishedBase('3.0.0'), publishedBase('3.2.0')]);
  fixtures.push(dir);
  const root = await installedOn('3.2.0', '^3.0.0');
  const applied = await run(['install', id, '--registry', dir, '--root', root, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(languageRow(lockOf(root))).toMatchObject({ version: '3.2.0', archive: baseArchiveAt('3.2.0').archive });
}, 120_000);

it('update --to a range that admits only versions below the lock refuses, naming the lock', async () => {
  const dir = sourcedRegistry([publishedBase('3.0.0'), publishedBase('3.2.0')]);
  fixtures.push(dir);
  const root = await installedOn('3.2.0', '^3.0.0'),
    lockPath = join(root, '.ia/distributions.lock.json'),
    committed = readFileSync(lockPath);
  for (const source of [['--registry', dir], ['--offline']]) {
    const refused = await run(['update', LANGUAGE, '--to', '~3.0.0', ...source, '--root', root, '--json']);
    expect(refused.exitCode, refused.stdout).toBe(3);
    const failure = json<Failure>(refused.stdout);
    expect(failure.code).toBe('IA-DIST-CONFLICT');
    expect(failure.message).toContain('~3.0.0');
    expect(failure.message).toContain(`the locked ${LANGUAGE} 3.2.0`);
    expect(failure.where).toMatchObject({ path: '.ia/distributions.lock.json' });
    // The one command keeps the base at or above the lock.
    expect(nextArgv(failure.next!)).toEqual(
      commandRoots(['update', LANGUAGE, '--to', '^3.2.0', ...source, '--root', root]),
    );
    expect(readFileSync(lockPath)).toEqual(committed);
  }
}, 120_000);

// Registry spec §4 "Doctor": for each provider in the lock's requests and packages, the base it
// resolves to and the level that chose it. Doctor never contacts a registry, so every test here traps fetch.
interface DoctorCheck {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly detail: string;
  readonly remedy: string | null;
  readonly fix: unknown;
}
const registryRows = (stdout: string): DoctorCheck[] =>
  json<{ checks: DoctorCheck[] }>(stdout).checks.filter((check) => check.id.startsWith('registry-'));

it('doctor reports the registry each provider routes to and the level that chose it', async () => {
  const { root, base } = await initialized(),
    dir = companionRegistry(root, base),
    trapped = trapFetch();
  cpSync(dir, join(root, 'vendor/registry'), { recursive: true });
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { acme: 'vendor/registry' } }),
  );
  expect((await run(['install', 'acme/app', '--root', root, '--apply', '--yes'])).exitCode).toBe(0);
  const doctor = await run(['doctor', '--root', root, '--json']);
  // One row per provider, in provider order: acme from the workspace file, the bundled base's provider from the default.
  const expected: DoctorCheck[] = [
    {
      id: 'registry-acme',
      title: 'Registry acme',
      status: 'info',
      detail: `${resolve(realpathSync(root), 'vendor/registry')} (from workspace: .ia/registries.json)`,
      remedy: null,
      fix: null,
    },
    {
      id: `registry-${DEFAULT_PROVIDER}`,
      title: `Registry ${DEFAULT_PROVIDER}`,
      status: 'info',
      detail: `${DEFAULT_BASE}/ (from default: built-in default)`,
      remedy: null,
      fix: null,
    },
  ];
  expect(registryRows(doctor.stdout)).toEqual(expected.sort((a, b) => (a.id < b.id ? -1 : 1)));
  expect((await run(['doctor', '--root', root])).stdout).toContain('Registry acme');
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor warns about a locked provider that no level maps, and names .ia/registries.json', async () => {
  const dir = registry(APP_ON_LIB),
    root = target(),
    trapped = trapFetch();
  // --registry answers for its own command only (§4 level 1), so afterwards no level maps acme.
  expect((await run(['install', 'acme/app', '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  const rows = registryRows((await run(['doctor', '--root', root, '--json'])).stdout);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: 'registry-acme', title: 'Registry acme', status: 'warn' });
  expect(rows[0]!.detail).toContain('IA-DIST-REGISTRY-UNMAPPED');
  expect(rows[0]!.detail).toContain('provider acme');
  expect(rows[0]!.remedy).toBe(UNMAPPED);
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor reports an HTTPS registry chosen by IA_REGISTRY without fetching from it', async () => {
  const dir = registry(APP_ON_LIB),
    root = target(),
    env = { IA_REGISTRY: 'https://registry.test/base' };
  serveDirectory(dir, BASE);
  expect((await run(['install', 'acme/app', '--root', root, '--apply', '--yes'], { env })).exitCode).toBe(0);
  const trapped = trapFetch();
  const rows = registryRows((await run(['doctor', '--root', root, '--json'], { env })).stdout);
  expect(rows).toEqual([
    {
      id: 'registry-acme',
      title: 'Registry acme',
      status: 'info',
      detail: `${BASE} (from env: IA_REGISTRY)`,
      remedy: null,
      fix: null,
    },
  ]);
  expect(trapped).not.toHaveBeenCalled();
});

it('a typed doctor resolves and warns about a registry the policy would refuse, and contacts none', async () => {
  const clone = await internalClone(registry(APP_ON_LIB), INTERNAL),
    config = scratch('approvals'),
    trapped = trapFetch(),
    resolve = vi.fn(internal),
    doctor = async (env: Record<string, string>) =>
      (await run(['doctor', '--root', clone], { env, resolve })).stdout.replace(/\s+/g, '');
  const file = join(config, 'destinations.json').replace(/\s+/g, ''),
    refused = await doctor({ IA_CONFIG_HOME: config });
  expect(refused).toContain(
    `IA-DIST-DESTINATION-REFUSED:${INTERNAL}resolvestoaprivateorlocaladdress(10.0.0.5);approveinternal.test:443in${file}orIA_PRIVATE_REGISTRIES`,
  );
  expect(refused).toContain(`Addinternal.test:443to${file}(orsetIA_PRIVATE_REGISTRIES=internal.test:443)`);
  expect(resolve).toHaveBeenCalledExactlyOnceWith('internal.test');
  // An approved origin cannot be refused, so it is not looked up; nor is any when the user turned lookups off.
  for (const env of [{ IA_PRIVATE_REGISTRIES: 'internal.test' }, { IA_NO_UPDATE_CHECK: '1' }])
    expect(await doctor(env)).not.toContain('IA-DIST-DESTINATION-REFUSED');
  expect(resolve).toHaveBeenCalledOnce();
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor resolves nothing for --json or --host: it judges literal hosts and names an unapproved one', async () => {
  const clone = await internalClone(registry(APP_ON_LIB), INTERNAL),
    resolve = vi.fn(() => new Promise<never>(() => {}));
  for (const argv of [['--json'], ['--json', '--host', 'claude']]) {
    const result = await run(['doctor', '--root', clone, ...argv], { resolve });
    expect(registryRows(result.stdout), String(argv)).toMatchObject([
      {
        status: 'info',
        detail: `${INTERNAL} (from workspace: .ia/registries.json); internal.test:443 is not approved as a private registry, and its address was not checked`,
        remedy: null,
      },
    ]);
  }
  const approved = { resolve, env: { IA_PRIVATE_REGISTRIES: 'internal.test:443' } };
  expect(registryRows((await run(['doctor', '--root', clone, '--json'], approved)).stdout)).toMatchObject([
    { status: 'info', detail: `${INTERNAL} (from workspace: .ia/registries.json)` },
  ]);
  mapped(clone, 'https://10.0.0.5/');
  expect(registryRows((await run(['doctor', '--root', clone, '--json'], { resolve })).stdout)).toMatchObject([
    { status: 'warn', detail: expect.stringMatching(/^IA-DIST-DESTINATION-REFUSED: https:\/\/10\.0\.0\.5\/ /) },
  ]);
  expect(resolve).not.toHaveBeenCalled();
});

it('a typed doctor looks each host up once, at most 16 of them one at a time, and stops after two seconds', async () => {
  const root = target(),
    ids = Array.from({ length: 40 }, (_, n) => `p${String(n).padStart(2, '0')}/app`);
  const lockOf = (names: readonly string[]): string =>
    canonicalDistributionJson({
      formatVersion: 1,
      engine: '^0.1.0',
      requests: names.map((id) => ({ id, range: '1.0.0' })),
      packages: names.map((id, n) => {
        const archive = n.toString(16).padStart(64, '0');
        return { id, version: '1.0.0', archive, manifest: archive, location: `sha256:${archive}`, dependencies: [] };
      }),
    });
  const registries = (entries: Record<string, string>): void =>
    writeFileSync(
      join(root, '.ia/registries.json'),
      JSON.stringify({ format: 'ia.registries.v1', registries: entries }),
    );
  mkdirSync(join(root, '.ia'), { recursive: true });
  writeFileSync(join(root, '.ia/distributions.lock.json'), lockOf(ids));
  registries({ '*': INTERNAL });
  const resolve = vi.fn(internal);
  await run(['doctor', '--root', root], { resolve });
  expect(resolve).toHaveBeenCalledOnce();
  registries(Object.fromEntries(ids.map((id, n) => [id.split('/')[0]!, `https://r${n}.internal.test/`])));
  resolve.mockClear();
  await run(['doctor', '--root', root], { resolve });
  expect(resolve).toHaveBeenCalledTimes(16);
  const hung = vi.fn(() => new Promise<never>(() => {})),
    started = Date.now(),
    result = await run(['doctor', '--root', root], { resolve: hung });
  expect(Date.now() - started).toBeLessThan(4_000);
  expect(flat(result.stdout)).toContain('its address was not checked');
  expect(hung).toHaveBeenCalledOnce();
});

it('doctor says when the default registry would not be sent through the configured proxy', async () => {
  const id = `${DEFAULT_PROVIDER}/kit`,
    root = target(),
    proxy = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.test:3128' };
  const dir = registry([{ id, version: '1.0.0' }]);
  expect((await run(['install', id, '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  const detail = async (env: Record<string, string>) =>
    registryRows((await run(['doctor', '--root', root, '--json'], { env })).stdout)[0];
  expect(await detail(proxy)).toMatchObject({
    status: 'info',
    detail: expect.stringMatching(
      /\(from default: built-in default\); IA does not send api\.inventarch\.dev:443 through the configured proxy unless the operator approved it: add it to .*destinations\.json or IA_PRIVATE_REGISTRIES$/,
    ),
  });
  for (const env of [{}, { ...proxy, IA_PRIVATE_REGISTRIES: 'api.inventarch.dev' }])
    expect((await detail(env))?.detail).toMatch(/\(from default: built-in default\)$/);
});

// §4 names the providers of the workspace's requests and lock, so the rows follow the portable lock, not an installed
// generation: a fresh clone has only the lock, and an installation whose activation pointer is missing, unusable or
// drifted from still has one.
const TWO_PROVIDERS: readonly FixtureReleaseSpec[] = [...APP_ON_LIB, { id: 'beta/tool', version: '1.0.0' }];
/**
 * An installation through --registry, which answers for its own command only (§4 level 1), so afterwards
 * `.ia/registries.json` maps beta and no level maps acme.
 */
async function mappedAndUnmapped(dir: string, ids: readonly string[] = ['acme/app', 'beta/tool']): Promise<string> {
  const root = target();
  expect((await run(['install', ...ids, '--root', root, '--registry', dir, '--apply', '--yes'])).exitCode).toBe(0);
  writeFileSync(
    join(root, '.ia/registries.json'),
    JSON.stringify({ format: 'ia.registries.v1', registries: { beta: 'vendor/registry' } }),
  );
  return root;
}
/** The rows for a lock naming acme and beta at `root`: acme unmapped, beta from the workspace file. */
function expectMappedAndUnmapped(stdout: string, root: string): void {
  const rows = registryRows(stdout);
  expect(rows.map((row) => row.id)).toEqual(['registry-acme', 'registry-beta']);
  // The rows sit right after the generation row, before the pending-state row.
  const ids = json<{ checks: DoctorCheck[] }>(stdout).checks.map((check) => check.id);
  expect(ids.slice(ids.indexOf('generation'), ids.indexOf('pending') + 1)).toEqual([
    'generation',
    'registry-acme',
    'registry-beta',
    'pending',
  ]);
  expect(rows[0]).toMatchObject({ title: 'Registry acme', status: 'warn' });
  expect(rows[0]!.detail).toContain('IA-DIST-REGISTRY-UNMAPPED');
  expect(rows[0]!.remedy).toBe(UNMAPPED);
  expect(rows[1]).toEqual({
    id: 'registry-beta',
    title: 'Registry beta',
    status: 'info',
    detail: `${resolve(realpathSync(root), 'vendor/registry')} (from workspace: .ia/registries.json)`,
    remedy: null,
    fix: null,
  });
}
/** The generation row when the installed state cannot be read: its own finding, which the routing rows never replace. */
const expectUnreadGeneration = (stdout: string, root: string): void =>
  expect(json<{ checks: DoctorCheck[] }>(stdout).checks.find((check) => check.id === 'generation')).toEqual({
    id: 'generation',
    title: 'Generation',
    status: 'unknown',
    detail: 'Not checked; IA-DB-SOURCE-UNAVAILABLE',
    remedy: `ia recover installation --root ${quote(realpathSync(root))}`,
    fix: {
      program: 'ia',
      argv: commandRoots(['recover', 'installation', '--root', realpathSync(root)]),
      flow: 'confirm',
      writesTo: 'repo',
    },
  });

it('doctor reports each provider of a fresh clone that carries only the portable lock', async () => {
  const root = await mappedAndUnmapped(registry(TWO_PROVIDERS)),
    fresh = clone(root);
  copyFileSync(join(root, '.ia/registries.json'), join(fresh, '.ia/registries.json'));
  const trapped = trapFetch();
  const doctor = await run(['doctor', '--root', fresh, '--json']);
  expect(doctor.exitCode, doctor.stdout).toBe(0);
  expectMappedAndUnmapped(doctor.stdout, fresh);
  expectUnreadGeneration(doctor.stdout, fresh);
  expect((await run(['doctor', '--root', fresh])).stdout).toContain('Registry acme');
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor reports the portable lock of an installation whose activation pointer is missing, unusable or drifted from', async () => {
  const dir = registry(TWO_PROVIDERS),
    trapped = trapFetch();
  const missing = await mappedAndUnmapped(dir),
    unusable = await mappedAndUnmapped(dir),
    drifted = await mappedAndUnmapped(dir, ['acme/app']);
  rmSync(join(missing, '.ia/distributions/active.json'));
  writeFileSync(join(unusable, '.ia/distributions/active.json'), '{}');
  // The active generation locks acme alone; the portable lock, as a checkout of another commit leaves it, names beta too.
  copyFileSync(join(missing, '.ia/distributions.lock.json'), join(drifted, '.ia/distributions.lock.json'));
  for (const root of [missing, unusable, drifted]) {
    const doctor = await run(['doctor', '--root', root, '--json']);
    expect(doctor.exitCode, doctor.stdout).toBe(0);
    expectMappedAndUnmapped(doctor.stdout, root);
    expectUnreadGeneration(doctor.stdout, root);
  }
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor warns for every provider of a fresh clone whose .ia/registries.json refuses', async () => {
  const fresh = clone(await mappedAndUnmapped(registry(TWO_PROVIDERS)));
  writeFileSync(join(fresh, '.ia/registries.json'), JSON.stringify({ format: 'ia.registries.v0', registries: {} }));
  const trapped = trapFetch();
  const rows = registryRows((await run(['doctor', '--root', fresh, '--json'])).stdout);
  expect(rows.map((row) => [row.id, row.status, row.remedy])).toEqual([
    ['registry-acme', 'warn', null],
    ['registry-beta', 'warn', null],
  ]);
  for (const row of rows)
    expect(row.detail).toBe('IA-DIST-INPUT-INVALID: Invalid .ia/registries.json: format must be ia.registries.v1');
  expect(trapped).not.toHaveBeenCalled();
});

it('doctor names no provider from a lock it cannot read or while an apply is interrupted, and keeps those findings', async () => {
  const dir = registry(TWO_PROVIDERS),
    trapped = trapFetch();
  // As on main, a lock that cannot be read names no provider; the generation row stays `unknown`, installed or not.
  const installed = await mappedAndUnmapped(dir),
    fresh = clone(installed);
  for (const root of [installed, fresh]) {
    writeFileSync(join(root, '.ia/distributions.lock.json'), '{');
    const doctor = await run(['doctor', '--root', root, '--json']);
    expect(doctor.exitCode, doctor.stdout).toBe(0);
    expect(registryRows(doctor.stdout)).toEqual([]);
    expectUnreadGeneration(doctor.stdout, root);
  }
  // Recovery may put the previous lock back, so an interrupted apply's providers wait for it, like its generation row.
  const interrupted = await mappedAndUnmapped(dir);
  writeFileSync(join(interrupted, '.ia/distributions/pending.json'), '{}');
  const doctor = await run(['doctor', '--root', interrupted, '--json']);
  expect(doctor.exitCode, doctor.stdout).toBe(1);
  expect(registryRows(doctor.stdout)).toEqual([]);
  expect(trapped).not.toHaveBeenCalled();
});

// The consumer over a selected closure published through `registry add` dependency-first. The product's guides
// resolve only through its declared language dependency, so it refuses standalone verification. Registry selection
// (apps/distribution/SPEC.md, "Public registry selected admission") and a catalog, whose bytes are held until the
// selected closure passes ("Catalog admission"), install it; the licensed route keeps refusing it.
const PRODUCT = 'inventarch/product-structure@0.1.0';
async function published(): Promise<{
  readonly dir: string;
  readonly closure: readonly [SourcedRelease, SourcedRelease];
}> {
  const closure = await sourcedClosure(),
    dir = selectedRegistry(closure);
  fixtures.push(dir);
  return { dir, closure };
}
/** The lock rows the consumer must pin for the closure, in the lock's id order, at `sha256:` or artifact-URL locations. */
const pinned = (closure: readonly SourcedRelease[], location: (archive: string) => string) =>
  [...closure]
    .sort((a, b) => (a.manifest.id < b.manifest.id ? -1 : 1))
    .map((release) => ({
      id: release.manifest.id,
      version: release.manifest.version,
      archive: release.archiveDigest,
      location: location(release.archiveDigest),
    }));
const lockRows = (envelope: Envelope) =>
  envelope.plan.lock.packages.map(({ id, version, archive, location }) => ({ id, version, archive, location }));
/** A fresh clone: the committed lock alone, plus the cache when `cache` says the clone kept it. */
function clone(root: string, cache = false): string {
  const copy = target();
  mkdirSync(join(copy, '.ia'), { recursive: true });
  copyFileSync(join(root, '.ia/distributions.lock.json'), join(copy, '.ia/distributions.lock.json'));
  if (cache) cpSync(join(root, '.ia/distributions/cache'), join(copy, '.ia/distributions/cache'), { recursive: true });
  return copy;
}

it('installs a selected closure published dependency-first from a directory registry, and replays it unchanged and offline', async () => {
  const { dir, closure } = await published(),
    root = target(),
    trapped = trapFetch();
  const applied = await run(['install', PRODUCT, '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(applied.exitCode, applied.stdout).toBe(0);
  const result = json<Envelope>(applied.stdout);
  expect(result.applied?.status).toBe('installed');
  expect(lockRows(result)).toEqual(pinned(closure, (archive) => `sha256:${archive}`));
  expect(result.registries).toEqual([{ provider: 'inventarch', base: resolve(dir), level: 'flag' }]);
  for (const release of closure)
    expect(readFileSync(join(root, `.ia/distributions/cache/${release.archiveDigest}.ia.tgz`))).toEqual(release.bytes);

  // Replay: a repeat install plans no change and moves neither the lock nor any installed byte.
  const before = installedState(root);
  const again = await run(['install', PRODUCT, '--root', root, '--registry', dir, '--json']);
  expect(again.exitCode, again.stdout).toBe(0);
  expect(json<Envelope>(again.stdout).plan.changes).toMatchObject({ added: [], updated: [] });
  expect(installedState(root)).toEqual(before);

  // Offline replay: a clone that kept the cache restores and installs the same closure with no registry at all.
  const restored = clone(root, true);
  const offline = await run(['restore', '--root', restored, '--offline', '--apply', '--yes', '--json']);
  expect(offline.exitCode, offline.stdout).toBe(0);
  expect(installedState(restored)).toEqual(installedState(root));
  const cached = clone(root, true);
  rmSync(join(cached, '.ia/distributions.lock.json'));
  const fromCache = await run(['install', PRODUCT, '--root', cached, '--offline', '--apply', '--yes', '--json']);
  expect(fromCache.exitCode, fromCache.stdout).toBe(0);
  expect(lockRows(json<Envelope>(fromCache.stdout))).toEqual(lockRows(result));
  expect(trapped).not.toHaveBeenCalled();
});

it('installs the selected closure from an HTTPS registry and restores a fresh clone byte-identically; a corrupt dependent refuses with no cache effects', async () => {
  const { dir, closure } = await published(),
    root = target(),
    env = { IA_REGISTRY: 'https://registry.test/base' };
  serveDirectory(dir, BASE);
  const applied = await run(['install', PRODUCT, '--root', root, '--apply', '--yes', '--json'], { env });
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(lockRows(json<Envelope>(applied.stdout))).toEqual(
    pinned(closure, (archive) => `${BASE}artifacts/${archive}.ia.tgz`),
  );

  const fresh = clone(root);
  const restored = await run(['restore', '--root', fresh, '--apply', '--yes', '--json'], { env });
  expect(restored.exitCode, restored.stdout).toBe(0);
  expect(installedState(fresh)).toEqual(installedState(root));

  // The dependent's bytes change after the lock pinned them: neither a new install nor a restore caches the language first.
  writeFileSync(join(dir, `artifacts/${closure[1].archiveDigest}.ia.tgz`), 'corrupt');
  for (const argv of [
    ['install', PRODUCT, '--root', target()],
    ['restore', '--root', clone(root)],
  ]) {
    const refused = await run([...argv, '--apply', '--yes', '--json'], { env });
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(json<Failure>(refused.stdout), argv[0]).toMatchObject({
      code: 'IA-DIST-ARCHIVE-INVALID',
      exit: 3,
      message: 'Archive digest mismatch',
    });
    const at = argv[argv.length - 1]!;
    expect(existsSync(join(at, '.ia/distributions/cache')), argv[0]).toBe(false);
    expect(existsSync(join(at, '.ia/distributions/active.json')), argv[0]).toBe(false);
  }
});

it('refuses index metadata that skews from the published dependent archive before caching any member', async () => {
  const { dir, closure } = await published(),
    root = target();
  editIndex(dir, closure[1].manifest.id, (releases) =>
    releases.map((release) => ({ ...release, manifest: 'f'.repeat(64) })),
  );
  const refused = await run(['install', PRODUCT, '--root', root, '--registry', dir, '--apply', '--yes', '--json']);
  expect(refused.exitCode, refused.stdout).toBe(3);
  expect(json<Failure>(refused.stdout).code).toBe('IA-DIST-INTEGRITY-MISMATCH');
  expect(existsSync(join(root, '.ia/distributions/cache'))).toBe(false);
});

it('installs and restores from a catalog the dependent closure the registry route installs, caching nothing a refused selection read', async () => {
  const { dir, closure } = await published(),
    [language, product] = closure;
  // Each workspace vendors the archives its catalog lists, as a KB does under vendor/ia/.
  const vendored = (root: string, releases: readonly SourcedRelease[]): string => {
    mkdirSync(join(root, '.ia/work'), { recursive: true });
    for (const release of releases)
      writeFileSync(join(root, `.ia/work/${release.archiveDigest}.ia.tgz`), release.bytes);
    const catalog = releases.map((release) => ({
      path: `.ia/work/${release.archiveDigest}.ia.tgz`,
      withdrawn: false,
    }));
    writeFileSync(join(root, '.ia/work/catalog.json'), JSON.stringify(catalog));
    return '.ia/work/catalog.json';
  };
  const install = (root: string, catalog: string) =>
    run(['install', PRODUCT, '--root', root, '--catalog', catalog, '--apply', '--yes', '--json']);

  // A catalog naming the product and its language installs the closure the registry route pins.
  const root = target();
  const applied = await install(root, vendored(root, [product, language]));
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(lockRows(json<Envelope>(applied.stdout))).toEqual(pinned(closure, (archive) => `sha256:${archive}`));
  for (const release of closure)
    expect(readFileSync(join(root, `.ia/distributions/cache/${release.archiveDigest}.ia.tgz`))).toEqual(release.bytes);
  rmSync(join(root, '.ia/work'), { recursive: true });
  const viaRegistry = target();
  const registered = await run(['install', PRODUCT, '--root', viaRegistry, '--registry', dir, '--apply', '--yes']);
  expect(registered.exitCode, registered.stdout).toBe(0);
  expect(installedState(root)).toEqual(installedState(viaRegistry));

  // A fresh clone holding only the lock restores byte-identically from the same catalog.
  const fresh = clone(root);
  const restored = await run([
    'restore',
    '--root',
    fresh,
    '--catalog',
    vendored(fresh, [product, language]),
    '--apply',
    '--yes',
    '--json',
  ]);
  expect(restored.exitCode, restored.stdout).toBe(0);
  rmSync(join(fresh, '.ia/work'), { recursive: true });
  expect(installedState(fresh)).toEqual(installedState(root));

  // A selection that cannot pass leaves the catalog's bytes uncached, the dependent product's above all.
  const lone = target();
  const uninstalled = await install(lone, vendored(lone, [product]));
  expect(uninstalled.exitCode, uninstalled.stdout).toBe(3);
  expect(existsSync(join(lone, '.ia/distributions.lock.json'))).toBe(false);
  expect(existsSync(join(lone, '.ia/distributions/cache'))).toBe(false);
  const short = clone(root);
  const unrestored = await run([
    'restore',
    '--root',
    short,
    '--catalog',
    vendored(short, [product]),
    '--apply',
    '--yes',
    '--json',
  ]);
  expect(unrestored.exitCode, unrestored.stdout).toBe(3);
  expect(json<Failure>(unrestored.stdout).code).toBe('IA-DIST-RESTORE-REQUIRED');
  expect(existsSync(join(short, '.ia/distributions/cache'))).toBe(false);

  // Licensed acquisition has no public caller: a dependent listed only as licensed refuses by name, and nothing is cached.
  editIndex(dir, product.manifest.id, (releases) =>
    releases.map((release) => {
      const row: Record<string, unknown> = { ...release, access: 'licensed' };
      delete row['artifact'];
      return row;
    }),
  );
  const licensed = target();
  const refused = await run(['install', PRODUCT, '--root', licensed, '--registry', dir, '--apply', '--yes', '--json']);
  expect(refused.exitCode, refused.stdout).toBe(3);
  const failure = json<Failure>(refused.stdout);
  expect(failure.code).toBe('IA-DIST-LICENSE-REQUIRED');
  expect(failure.message).toContain(`${product.manifest.id}@${product.manifest.version}`);
  expect(existsSync(join(licensed, '.ia/distributions/cache'))).toBe(false);
});

it('allows update and install below 3.5.0 when a local registration conflicts only with 3.5.0 (work-kind -> local-x and job-kind -> work-kind)', async () => {
  const writeLocalReg = (root: string, word: string, schema: string): void => {
    mkdirSync(join(root, '.ia/src/systems/shop/schemas'), { recursive: true });
    writeFileSync(
      join(root, '.ia/src/systems/shop/system.ia'),
      [
        '#! ia 1.0',
        '',
        '@system shop',
        '  provider "example.local"',
        '  version "1.0.0"',
        '  describes "Local system with pre-3.5.0 registration."',
        '  steward @agent shop-steward',
        '  requires',
        '    - agent-system',
        '    - workspace-system',
        '  discriminators',
        `    ${word} lowers to definition`,
        '      category representation',
        `      facets [${word}]`,
        `      schema @schema ${schema}`,
        '      artifact-set product-definition',
        '      primitive Attention',
        '      move Observation',
        '',
        '@agent shop-steward',
        '  meaning',
        '    says "Steward of shop."',
        '    answers "Who owns shop?"',
        '  governance',
        `    applies [${word}]`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, `.ia/src/systems/shop/schemas/${schema}.schema.ia`),
      [
        '#! ia 1.0',
        '',
        `@schema ${schema}`,
        '  lowers to definition',
        '  sections',
        '    must have meaning',
        '    closed',
        '  fields',
        '    must have meaning.says as text',
        '    must have meaning.answers as text',
        '',
      ].join('\n'),
    );
  };

  for (const [word, schema] of [
    ['work-kind', 'local-x'],
    ['job-kind', 'work-kind'],
  ] as const) {
    // Case 1: App on 3.0.0 with local registration (no record yet) updates cleanly with --to '>=3.0.0 <3.5.0' to 3.4.0.
    const root = await installedOn('3.0.0');
    writeLocalReg(root, word, schema);
    const moved = await run([
      'update',
      LANGUAGE,
      '--to',
      '>=3.0.0 <3.5.0',
      '--offline',
      '--root',
      root,
      '--apply',
      '--yes',
      '--json',
    ]);
    expect(moved.exitCode, `${word}->${schema}: ${moved.stdout}${moved.stderr}`).toBe(0);
    expect(languageRow(lockOf(root))?.version).toBe('3.4.0');
    expect((await run(['validate', '--root', root, '--json'])).exitCode).toBe(0);

    // Case 2: Already on 3.4.0 with request '>=3.0.0 <3.5.0' -> plain `ia update inventarch/language` exits 0.
    const noop = await run(['update', LANGUAGE, '--offline', '--root', root, '--json']);
    expect(noop.exitCode, `${word}->${schema} noop: ${noop.stdout}${noop.stderr}`).toBe(0);

    // Updating into 3.5.0 (where the base enrolls work-kind/@schema work-kind) is still refused.
    const toNewest = await run(['update', LANGUAGE, '--to', '^3.5.0', '--offline', '--root', root, '--json']);
    expect(toNewest.exitCode, `${word}->${schema} -> 3.5.0: ${toNewest.stdout}`).toBe(3);
    expect(json<Failure>(toNewest.stdout).code).toBe('IA-DIST-CONFLICT');
  }

  // Case 3: App on 3.0.0 with `work-kind -> local-x` installs an ordinary kit needing '>=3.4.0 <3.5.0' -> exits 0
  // (moves language base cleanly to 3.4.0 instead of failing with "No compatible complete release set: ").
  const kit = await languageKit('>=3.4.0 <3.5.0');
  const app = await installedOn('3.0.0');
  writeLocalReg(app, 'work-kind', 'local-x');
  cacheKit(app, kit);
  const installed = await run(['install', kit.manifest.id, '--offline', '--root', app, '--apply', '--yes', '--json']);
  expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
  expect(languageRow(lockOf(app))?.version).toBe('3.4.0');
  expect(json<Envelope>(installed.stdout).plan.changes).toMatchObject({
    added: [kit.manifest.id],
    updated: [LANGUAGE],
  });
}, 180_000);

it('install refusing a 3.5.0 kit names the conflicting registration instead of saying 3.5.0 is below the lock', async () => {
  const writeLocalReg = (root: string, word: string, schema: string): void => {
    mkdirSync(join(root, '.ia/src/systems/shop/schemas'), { recursive: true });
    writeFileSync(
      join(root, '.ia/src/systems/shop/system.ia'),
      [
        '#! ia 1.0',
        '',
        '@system shop',
        '  provider "example.local"',
        '  version "1.0.0"',
        '  describes "Local system with pre-3.5.0 registration."',
        '  steward @agent shop-steward',
        '  requires',
        '    - agent-system',
        '    - workspace-system',
        '  discriminators',
        `    ${word} lowers to definition`,
        '      category representation',
        `      facets [${word}]`,
        `      schema @schema ${schema}`,
        '      artifact-set product-definition',
        '      primitive Attention',
        '      move Observation',
        '',
        '@agent shop-steward',
        '  meaning',
        '    says "Steward of shop."',
        '    answers "Who owns shop?"',
        '  governance',
        `    applies [${word}]`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, `.ia/src/systems/shop/schemas/${schema}.schema.ia`),
      [
        '#! ia 1.0',
        '',
        `@schema ${schema}`,
        '  lowers to definition',
        '  sections',
        '    must have meaning',
        '    closed',
        '  fields',
        '    must have meaning.says as text',
        '    must have meaning.answers as text',
        '',
      ].join('\n'),
    );
  };

  const kitCaret35 = await languageKit('^3.5.0'),
    kitExact35 = await languageKit('3.5.0'),
    kitLower30 = await languageKit('~3.0.0'),
    kitFuture36 = await languageKit('^3.6.0');
  const bases = [publishedBase('3.0.0'), publishedBase('3.4.0'), publishedBase('3.5.0')];
  const regWithBases = (kit: SourcedRelease): string => {
    const dir = sourcedRegistry([kit, ...bases]);
    fixtures.push(dir);
    return dir;
  };
  const regWithoutBases = (kit: SourcedRelease): string => {
    const dir = sourcedRegistry([kit]);
    fixtures.push(dir);
    return dir;
  };
  const caretWithBases = regWithBases(kitCaret35),
    caretWithoutBases = regWithoutBases(kitCaret35),
    exactWithBases = regWithBases(kitExact35),
    exactWithoutBases = regWithoutBases(kitExact35),
    lowerWithBases = regWithBases(kitLower30),
    futureWithoutBases = regWithoutBases(kitFuture36);

  const expectUnreadable = (result: Awaited<ReturnType<typeof run>>, label: string, expectedDetail: string): void => {
    expect(result.exitCode, `${label}: ${result.stdout}${result.stderr}`).toBe(3);
    const failure = json<Failure>(result.stdout);
    expect(failure.code, label).toBe('IA-DIST-CONFLICT');
    expect(failure.message, label).toContain(`${LANGUAGE} 3.5.0 cannot read the workspace's records`);
    expect(failure.message, label).toContain(expectedDetail);
    expect(failure.message, label).not.toContain('below the locked');
    expect(failure.message, label).not.toContain('below the minimum');
    expect(failure.where, label).toMatchObject({ path: '.ia/src/systems/shop/system.ia' });
    expect(failure.next, label).toContain('Fix the record the message names');
  };

  for (const [word, schema, expectedDetail] of [
    [
      'work-kind',
      'local-x',
      "registers work-kind with another schema, leaving 3.5.0's @schema work-kind without a word",
    ],
    ['job-kind', 'work-kind', 'registers job-kind with @schema work-kind, which 3.5.0 already enrolls'],
  ] as const) {
    for (const start of ['3.4.0', '3.0.0'] as const) {
      const root = await installedOn(start, '^3.0.0');
      writeLocalReg(root, word, schema);
      for (const [tag, kit, withBases, withoutBases] of [
        ['^3.5.0', kitCaret35, caretWithBases, caretWithoutBases],
        ['3.5.0', kitExact35, exactWithBases, exactWithoutBases],
      ] as const) {
        // Case 1: Registry lists inventarch/language 3.5.0 (alongside older bases 3.0.0 & 3.4.0).
        expectUnreadable(
          await run(['install', kit.manifest.id, '--registry', withBases, '--root', root, '--json']),
          `${word}->${schema} ${start} reg-with-bases ${tag}`,
          expectedDetail,
        );
        // Case 2: Registry does NOT list 3.5.0 (only the carried base could match).
        expectUnreadable(
          await run(['install', kit.manifest.id, '--registry', withoutBases, '--root', root, '--json']),
          `${word}->${schema} ${start} reg-without-bases ${tag}`,
          expectedDetail,
        );
      }
      // Case 2b: Offline install with cached kit (only the carried base could match).
      cacheKit(root, kitCaret35);
      expectUnreadable(
        await run(['install', kitCaret35.manifest.id, '--offline', '--root', root, '--json']),
        `${word}->${schema} ${start} offline`,
        expectedDetail,
      );
    }
  }

  // Case 3: Actual lower-version refusal still says "below the locked" even when 3.5.0 is also unreadable in the same registry.
  const locked34 = await installedOn('3.4.0', '^3.0.0');
  writeLocalReg(locked34, 'work-kind', 'local-x');
  const lowerRefused = await run([
    'install',
    kitLower30.manifest.id,
    '--registry',
    lowerWithBases,
    '--root',
    locked34,
    '--json',
  ]);
  expect(lowerRefused.exitCode, lowerRefused.stdout).toBe(3);
  const lowerFailure = json<Failure>(lowerRefused.stdout);
  expect(lowerFailure.code).toBe('IA-DIST-CONFLICT');
  expect(lowerFailure.message).toContain(`${LANGUAGE} 3.0.0 is below the locked 3.4.0`);
  expect(lowerFailure.message).not.toContain('3.5.0');
  expect(lowerFailure.where).toMatchObject({ path: '.ia/distributions.lock.json' });

  // Case 4: A kit needing ^3.6.0 (which 3.5.0 would not satisfy anyway) does not falsely blame 3.5.0 or the lock.
  const futureRefused = await run([
    'install',
    kitFuture36.manifest.id,
    '--registry',
    futureWithoutBases,
    '--root',
    locked34,
    '--json',
  ]);
  expect(futureRefused.exitCode, futureRefused.stdout).toBe(3);
  const futureFailure = json<Failure>(futureRefused.stdout);
  expect(futureFailure.code).toBe('IA-DIST-CONFLICT');
  expect(futureFailure.message).toContain('^3.6.0');
  expect(futureFailure.message).not.toContain('cannot read');
  expect(futureFailure.message).not.toContain('below the locked');
}, 240_000);
