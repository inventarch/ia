import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISTRIBUTION_LIMITS } from '@inventarch/db/distribution';
import {
  BRIEFING_LIMIT,
  MethodError,
  REGISTRY_FORMAT,
  briefing,
  canonical,
  displayName,
  expandReleases,
  findKit,
  folderKits,
  homeKits,
  kitCache,
  laneCatalogue,
  listKits,
  methodRefusal,
  packetDigest,
  readRegistry,
  projectOf,
  readBindings,
  readReleases,
  registerWorkspace,
  releaseRecords,
  resolveMethod,
  retainKit,
  retainedKit,
  samePath,
  scopeKey,
  selectBinding,
  userCache,
} from '../src/method/index.js';
import type { Bindings } from '../src/method/index.js';

// Simulate a file changing during a read and an inaccessible manifest without depending on host permissions.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readSync: vi.fn(actual.readSync), lstatSync: vi.fn(actual.lstatSync) };
});
afterEach(() => {
  vi.mocked(readSync).mockReset();
  vi.mocked(lstatSync).mockReset();
});

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ia-method-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const write = (path: string, value: unknown): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
};
const row = (version: string) => ({
  version,
  archive: version.replaceAll('.', '').padStart(64, 'a'),
  manifest: 'm'.repeat(64),
  sources: 's'.repeat(64),
  language: 'inventarch/language ^3.2.0',
  cli: '@inventarch/cli 3.4.1',
});
function kit(path: string, version: string, format: 1 | 2, folder: string = path): string {
  const at = join(dir, path);
  write(join(at, '.ia', 'release.json'), { id: `inventarch/${folder}-kit`, version });
  const records = [{ system: folder, word: 'capability', name: `${folder}-do` }];
  if (format === 1)
    write(join(at, 'releases.json'), { kit: `inventarch/${folder}-kit`, releases: [{ ...row(version), records }] });
  else {
    write(join(at, 'releases.json'), {
      format: 2,
      kit: `inventarch/${folder}-kit`,
      latest: version,
      releases: [{ ...row(version), file: `releases/${version}.json` }],
    });
    write(join(at, 'releases', `${version}.json`), {
      format: 2,
      kit: `inventarch/${folder}-kit`,
      version,
      archive: row(version).archive,
      records,
    });
  }
  return at;
}

it('matches the Marketplace packet digest vector and separates the contracts for identical resolved fields', () => {
  // Also pinned in marketplace's plugins/ia/tests/packet.test.mjs; no live carrier is implied.
  const reference = { identity: 'example-law', digest: 'b'.repeat(64), when: 'always' };
  const resolved = { closure: { kit: 'inventarch/synthetic-kit' }, references: [reference] };
  const pending = [{ ...reference, when: 'activation', activation: 'move is Observation' }];
  expect(packetDigest({ ...resolved, contract: 1 })).toBe(
    '4d05f14d938d2c38d570082cfb30afe69c79b29f3e72bd090ae90436375a5410',
  );
  expect(packetDigest({ ...resolved, contract: 3 })).toBe(
    '26379653f4a1c9cbcac1c67ddcee1ce0197430a43bf302165258e30ddff45cb7',
  );
  expect(packetDigest({ ...resolved, contract: 3, references: pending })).toBe(
    '43d91aebf79ca302ce1af4ccbfe2b508fd45f9a9ddb2241ad25d3c7c5a3353b3',
  );
});

describe('kit releases', () => {
  it('reads format 1 and format 2 to the same history, and checks a per-version file against its row', () => {
    const one = kit('one', '0.2.0', 1),
      two = kit('two', '0.2.0', 2);
    const expanded = expandReleases(two);
    expect(expanded.releases).toEqual([
      { ...row('0.2.0'), records: [{ system: 'two', word: 'capability', name: 'two-do' }] },
    ]);
    expect(expandReleases(one)).toEqual(readReleases(one));
    expect(releaseRecords(two, readReleases(two).releases[0]!)).toEqual(expanded.releases[0]!.records);
    write(join(two, 'releases', '0.2.0.json'), {
      format: 2,
      kit: 'inventarch/two-kit',
      version: '0.2.0',
      archive: 'x',
      records: [],
    });
    expect(() => releaseRecords(two, readReleases(two).releases[0]!)).toThrow(/does not belong/);
    write(join(two, 'releases.json'), { format: 3, kit: 'inventarch/two-kit', releases: [] });
    expect(() => readReleases(two)).toThrow(/formats 1 and 2/);
  });
  it('finds bundled kits first, then the newest home version of each other kit', () => {
    kit('one', '0.1.0', 1);
    const home = join(dir, 'home');
    mkdirSync(home);
    const older = kit(join('home', 'two', '0.1.0'), '0.1.0', 2, 'two'),
      newer = kit(join('home', 'two', '0.3.0'), '0.3.0', 2, 'two');
    expect(homeKits(home).map((k) => k.dir)).toEqual([newer, older]);
    const kits = listKits({ bundled: dir, home });
    expect(kits.map((k) => [k.folder, k.origin, k.version])).toEqual([
      ['one', 'bundled', '0.1.0'],
      ['two', 'home', '0.3.0'],
    ]);
    expect(findKit('two', kits).latest?.version).toBe('0.3.0');
    expect(() => findKit('three', folderKits(dir))).toThrow(MethodError);
  });
});

describe('binding selection', () => {
  const data = (bindings: Bindings['bindings'], extra: Partial<Bindings> = {}): Bindings => ({
    format: 1,
    path: '.ia/bindings.json',
    bindings,
    precedence: [],
    defaults: {},
    ...extra,
  });
  it('chooses exact, then wildcard, then default, then by precedence', () => {
    const a = { kit: 'a', capability: 'x' },
      b = { kit: 'b', capability: 'y' };
    expect(selectBinding(data({ 'work.task': [a], 'work.*': [b] }), 'work', 'task')).toEqual({
      ...a,
      key: 'work.task',
      via: 'exact',
    });
    expect(selectBinding(data({ 'work.*': [b] }), 'work', 'plan')).toEqual({ ...b, key: 'work.plan', via: 'wildcard' });
    expect(selectBinding(data({}, { defaults: { work: a } }), 'work', 'plan').via).toBe('default');
    expect(selectBinding(data({ 'work.*': [a, b] }, { precedence: ['b'] }), 'work', 'plan')).toMatchObject({
      kit: 'b',
      via: 'wildcard+precedence',
    });
    expect(() => selectBinding(data({ 'work.*': [a, b] }), 'work', 'plan')).toThrow(/precedence does not order/);
    expect(methodRefusal(catching(() => selectBinding(null, 'knowledge', 'find')))).toMatchObject({
      error: { code: 'IA-CORE-NO-METHOD', key: 'knowledge.find' },
    });
    expect(() => selectBinding(null, 'development', 'change')).toThrow(/now delivery/);
  });
  it('states the scope key an activity names, the entry default for others', () => {
    expect(scopeKey('knowledge', 'place')).toEqual({ shape: 'governance', phase: 'plan', mapped: true });
    expect(scopeKey('delivery', 'paint')).toEqual({ shape: 'execution', phase: 'act', mapped: false });
    expect(() => scopeKey('delivery', 'change', { phase: 'later' })).toThrow(MethodError);
  });
});
const catching = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('workspace registry', () => {
  const home = (): string => join(dir, '.ia');
  it('normalises both earlier formats and writes format 2', () => {
    const music = join(dir, 'Documents', 'ia', 'music');
    write(join(home(), 'workspace-locations.json'), {
      format: 'personal-workspace-locations-1',
      workspaces: { music: { root: music, entry: 'music.py' } },
    });
    expect(readRegistry(home()).workspaces).toEqual([expect.objectContaining({ id: 'music', root: music })]);
    write(join(home(), 'workspace-locations.json'), { format: 1, locations: { studio: { path: music } } });
    expect(readRegistry(home()).workspaces.map((w) => [w.id, w.root])).toEqual([['studio', music]]);
    registerWorkspace(home(), { id: 'people', root: join(dir, 'Documents', 'ia', 'people'), label: 'People' });
    const written = JSON.parse(readFileSync(join(home(), 'workspace-locations.json'), 'utf8'));
    expect(written.format).toBe(REGISTRY_FORMAT);
    expect(written.workspaces.map((w: { id: string }) => w.id)).toEqual(['studio', 'people']);
    expect(written.workspaces[1]).toMatchObject({ label: 'People', added: expect.any(String) });
  });
  it('refuses a workspace inside the IA home, an unknown format and a relative root', () => {
    expect(() => registerWorkspace(home(), { id: 'x', root: join(home(), 'x') })).toThrow(/inside the IA home/);
    expect(() => registerWorkspace(home(), { id: 'x', root: 'x' })).toThrow(/absolute/);
    write(join(home(), 'workspace-locations.json'), { format: 9 });
    expect(() => readRegistry(home())).toThrow(/unknown format/);
  });
  it('names one folder whatever its trailing or repeated slashes', () => {
    expect(samePath(join(dir, 'a'), join(dir, 'a') + '///')).toBe(true);
    expect(samePath(dir + '/'.repeat(10_000) + 'x', join(dir, 'x'))).toBe(true);
    expect(samePath(join(dir, 'a'), join(dir, 'b'))).toBe(false);
  });
});

describe('kit read roots', () => {
  it('cache under the IA home, named through its links, and never in the system temporary folder', () => {
    const home = join(dir, 'home');
    expect(kitCache({ IA_HOME: home })).toBe(join(realpathSync(home), 'kit-roots-v1'));
    const cache = userCache(kitCache({ IA_HOME: home }));
    expect(cache.startsWith(join(realpathSync(home), 'kit-roots-v1', 'inventarch-core-'))).toBe(true);
  });
});

describe('pin folders', () => {
  it('names the project of a task pin from the workspace folder', () => {
    expect(projectOf(join(dir, 'consumer'))).toBe('consumer');
    expect(projectOf(join(dir, 'IA Music'))).toBe('IA-Music');
    expect(projectOf(join(dir, '.hidden'))).toBe('hidden');
    expect(projectOf(join(dir, '...'))).toBe('workspace');
    expect(projectOf(join(dir, 'x'.repeat(200)))).toHaveLength(128);
  });
});

describe('names and briefing', () => {
  it('displays a lane key as ia-<lane>:<activity>, and the lane wildcard as ia-<lane>', () => {
    expect(displayName('work.brainstorm')).toBe('ia-work:brainstorm');
    expect(displayName('knowledge.*')).toBe('ia-knowledge');
  });
  it('keeps the briefing within its limit', () => {
    const kits = Array.from({ length: 200 }, (_, i) => ({
      kit: `inventarch/k${i}-kit`,
      version: '1.0.0',
      source: 'home' as const,
    }));
    const text = briefing({ root: dir, workspace: null, kits, lanes: ['work', 'knowledge', 'delivery'] });
    expect(text.length).toBe(BRIEFING_LIMIT);
  });
  it('serializes canonically, keys sorted and undefined members dropped', () => {
    expect(canonical({ b: 1, a: [undefined, { d: undefined, c: 'x' }] })).toBe('{"a":[null,{"c":"x"}],"b":1}');
  });
});

/** Every entry under a folder with its content, so a rewritten file shows as well as a new or missing one. */
function snapshot(folder: string): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
    rows[join(entry.parentPath, entry.name).slice(folder.length)] = entry.isDirectory()
      ? '<directory>'
      : readFileSync(join(entry.parentPath, entry.name)).toString('hex');
  return rows;
}

describe('a missing binding refuses only the method it names', () => {
  it('refuses IA-CORE-NO-METHOD for the activity, writes nothing, names only the missing binding, and reading goes on', () => {
    const repo = join(dir, 'repo');
    write(
      join(repo, '.ia', 'src', 'workspace.ia'),
      '#! ia 1.0\n\n@workspace repo\n  meaning\n    says "A repository."\n',
    );
    const bundled = join(dir, 'kits');
    kit(join('kits', 'one'), '0.1.0', 1, 'one');
    const home = join(dir, 'home');
    mkdirSync(home);
    const before = snapshot(dir);
    const store = join(dir, 'closures');
    const refusal = catching(() =>
      resolveMethod(
        { entry: 'work', activity: 'task', root: repo },
        {
          kits: { bundled, home: null },
          restore: {
            select: () => {
              throw new Error('a refused resolve restores nothing');
            },
            apply: () => {
              throw new Error('a refused resolve restores nothing');
            },
          },
          env: { IA_HOME: home },
          store,
        },
      ),
    );
    expect(refusal).toBeInstanceOf(MethodError);
    expect(methodRefusal(refusal)).toMatchObject({ error: { code: 'IA-CORE-NO-METHOD', key: 'work.task' } });
    expect((refusal as MethodError).message).toBe(
      'no method is bound for work.task in this repository: .ia/bindings.json names no work.task, no work.*, and no defaults.work. List the kits with kit.mjs list and bind one with bind.mjs set work.task <kit> <capability>',
    );
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(store)).toBe(false);
    // The public path is unaffected: the same kit folder reads and lists after the refusal.
    expect(listKits({ bundled, home: null }).map((k) => [k.folder, k.origin, k.version])).toEqual([
      ['one', 'bundled', '0.1.0'],
    ]);
    expect(readBindings(repo)).toBeNull();
  });
});

/** Whether this machine grants file links: Windows does only with a privilege (Developer Mode or elevation). */
const fileLinks = (() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ia-method-probe-')));
  try {
    writeFileSync(join(base, 'target'), '');
    symlinkSync(join(base, 'target'), join(base, 'link'), 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
})();

describe('the repository bindings file is read only as a file of the workspace', () => {
  const declared = { format: 1, bindings: { 'work.task': { kit: 'inventarch/one-kit', capability: 'one-do' } } };
  const workspaceRecord = '#! ia 1.0\n\n@workspace repo\n  meaning\n    says "A repository."\n';
  const repository = (): string => {
    const repo = join(dir, 'repo');
    write(join(repo, '.ia', 'src', 'workspace.ia'), workspaceRecord);
    return repo;
  };
  /** The catalogue and the method resolver, the two readers of the file, with the bundled kit `one`. */
  const readers = (repo: string) => {
    const bundled = join(dir, 'kits');
    if (!existsSync(join(bundled, 'one'))) kit(join('kits', 'one'), '0.1.0', 1, 'one');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    return {
      catalogue: () => laneCatalogue({ lane: 'work' }, { root: repo, kits: listKits({ bundled, home: null }) }),
      resolve: () =>
        resolveMethod(
          { entry: 'work', activity: 'task', root: repo },
          {
            kits: { bundled, home: null },
            restore: {
              select: () => {
                throw new Error('a refused resolve restores nothing');
              },
              apply: () => {
                throw new Error('a refused resolve restores nothing');
              },
            },
            env: { IA_HOME: home },
            store: join(dir, 'closures'),
          },
        ),
    };
  };
  /** Each reader refuses with `code`, and with `message` when it is given, and nothing is resolved. */
  const refusedEverywhere = (repo: string, code: string, message?: string): void => {
    const { catalogue, resolve } = readers(repo);
    for (const read of [() => readBindings(repo), catalogue, resolve])
      expect(methodRefusal(catching(read))).toMatchObject({
        error: { code, ...(message === undefined ? {} : { message }) },
      });
    expect(existsSync(join(dir, 'closures'))).toBe(false);
  };
  /** The remedy of a file db could not read whole: it names that cause, never a link that is not there. */
  const unreadable = (repo: string, reason: string): string =>
    `${join(repo, '.ia', 'bindings.json')} cannot be read (${reason}): make it a file you can read, of at most ${DISTRIBUTION_LIMITS.metadata} bytes`;

  it('reads a regular file inside the workspace as before, and a missing one as no bindings', () => {
    const repo = repository();
    expect(readBindings(repo)).toBeNull();
    write(join(repo, '.ia', 'bindings.json'), declared);
    expect(readBindings(repo)).toEqual({
      format: 1,
      path: join(repo, '.ia', 'bindings.json'),
      bindings: { 'work.task': [{ kit: 'inventarch/one-kit', capability: 'one-do' }] },
      precedence: [],
      defaults: {},
    });
    expect(readers(repo).catalogue().items).toContainEqual(
      expect.objectContaining({ key: 'work.task', kit: 'inventarch/one-kit', state: 'bound' }),
    );
  });

  it.skipIf(!fileLinks)('refuses a link at the name, and it binds nothing', () => {
    const outside = join(dir, 'outside');
    write(join(outside, 'bindings.json'), declared);
    const repo = repository();
    symlinkSync(join(outside, 'bindings.json'), join(repo, '.ia', 'bindings.json'), 'file');
    refusedEverywhere(repo, 'IA-CORE-BINDINGS-UNSAFE');
  });

  it('refuses a second name and a linked .ia folder, and neither binds anything', () => {
    const outside = join(dir, 'outside');
    write(join(outside, 'bindings.json'), declared);
    const repo = repository();
    // A second name for a file outside the workspace.
    linkSync(join(outside, 'bindings.json'), join(repo, '.ia', 'bindings.json'));
    refusedEverywhere(repo, 'IA-CORE-BINDINGS-UNSAFE');
    rmSync(join(repo, '.ia', 'bindings.json'));
    // A .ia folder reached through a junction, which holds the workspace's sources and the file.
    const linkedRepo = join(dir, 'linked-repo'),
      folder = join(dir, 'linked-ia');
    write(join(folder, 'src', 'workspace.ia'), workspaceRecord);
    write(join(folder, 'bindings.json'), declared);
    mkdirSync(linkedRepo);
    symlinkSync(folder, join(linkedRepo, '.ia'), process.platform === 'win32' ? 'junction' : 'dir');
    refusedEverywhere(linkedRepo, 'IA-CORE-BINDINGS-UNSAFE');
    expect(methodRefusal(catching(() => readBindings(linkedRepo))).error.message).toMatch(
      /replace it, or the link or junction on its way, with a regular file or folder inside the workspace/,
    );
    // The same file, now a regular file of the workspace, binds again.
    write(join(repo, '.ia', 'bindings.json'), declared);
    expect(readBindings(repo)?.bindings['work.task']).toEqual([{ kit: 'inventarch/one-kit', capability: 'one-do' }]);
  });

  it('refuses a file over the metadata bound before parsing it, and bytes that are not exact UTF-8', () => {
    const repo = repository(),
      file = join(repo, '.ia', 'bindings.json'),
      text = JSON.stringify(declared);
    writeFileSync(file, text + ' '.repeat(DISTRIBUTION_LIMITS.metadata + 1 - text.length));
    refusedEverywhere(
      repo,
      'IA-CORE-BINDINGS-UNSAFE',
      unreadable(
        repo,
        `IA-DB-SOURCE-UNAVAILABLE: File exceeds ${DISTRIBUTION_LIMITS.metadata} bytes: .ia/bindings.json`,
      ),
    );
    writeFileSync(file, text + ' '.repeat(DISTRIBUTION_LIMITS.metadata - text.length));
    expect(readBindings(repo)?.bindings['work.task']).toHaveLength(1);
    writeFileSync(
      file,
      Buffer.concat([
        Buffer.from('{"format":1,"bindings":{"work.task":{"kit":"inventarch/one-kit'),
        Buffer.from([0xff]),
        Buffer.from('","capability":"one-do"}}}'),
      ]),
    );
    refusedEverywhere(repo, 'IA-CORE-BINDINGS-MALFORMED');
  });

  it('refuses a file that changes while it is read, saying to try again once nothing is writing it', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const repo = repository(),
      file = join(repo, '.ia', 'bindings.json');
    write(file, declared);
    const inode = statSync(file, { bigint: true }).ino;
    // Each read of the file is followed by a write that grows it, so the read never ends at the size it opened at.
    vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
      const count = actual.readSync(...args);
      if (actual.fstatSync(args[0], { bigint: true }).ino === inode) actual.appendFileSync(file, ' ');
      return count;
    });
    refusedEverywhere(
      repo,
      'IA-CORE-BINDINGS-UNSAFE',
      `${file} changed while it was read (IA-DB-SOURCE-CHANGED: File changed during read: .ia/bindings.json): try again once nothing is writing the file`,
    );
    // Once nothing writes it, the same file binds.
    vi.mocked(readSync).mockReset();
    expect(readBindings(repo)?.bindings['work.task']).toEqual([{ kit: 'inventarch/one-kit', capability: 'one-do' }]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a file it may not read, saying to make it readable',
    () => {
      const repo = repository(),
        file = join(repo, '.ia', 'bindings.json');
      write(file, declared);
      chmodSync(file, 0o000);
      refusedEverywhere(
        repo,
        'IA-CORE-BINDINGS-UNSAFE',
        unreadable(repo, 'IA-DB-SOURCE-UNAVAILABLE: Cannot read .ia/bindings.json (EACCES)'),
      );
      chmodSync(file, 0o600);
      expect(readBindings(repo)?.bindings['work.task']).toHaveLength(1);
    },
  );

  it('refuses JSON that is not an object of bindings as malformed, never as an internal error or an empty binding', () => {
    const repo = repository(),
      file = join(repo, '.ia', 'bindings.json');
    for (const text of [
      'null',
      '[]',
      '{"format":1,"bindings":[]}',
      '{"format":1,"bindings":null}',
      '{"format":1,"bindings":{},"defaults":null}',
      '{"format":1,"bindings":{},"defaults":[]}',
    ]) {
      writeFileSync(file, text);
      expect(methodRefusal(catching(() => readBindings(repo))), text).toMatchObject({
        error: { code: 'IA-CORE-BINDINGS-MALFORMED' },
      });
    }
  });
});

describe('retainKit carrier manifests', () => {
  const claude = '.claude-plugin/plugin.json';
  const root = 'plugin.json';
  const codex = '.codex-plugin/plugin.json';
  const gemini = 'gemini-extension.json';
  const hosts = [claude, root, codex, gemini];

  function makeCarrier(manifestRelPath: string | null) {
    const carrier = join(dir, 'plugin');
    const kitsDir = join(carrier, 'config', 'kits');
    kit(join('plugin', 'config', 'kits', 'ia-sample'), '0.1.0', 1, 'ia-sample');
    if (manifestRelPath !== null) write(join(carrier, manifestRelPath), '{ "name": "ia", "version": "1.10.2" }\r\n');
    write(join(carrier, 'config', 'qualified-process-tools.json'), { format: 1, tools: [] });
    write(join(carrier, 'config', 'trusted-publishers.json'), { format: 1, publishers: [] });
    write(join(carrier, 'scripts', 'noop.mjs'), 'export {};\n');
    const bundled = listKits({ bundled: kitsDir, home: null })[0]!;
    return { carrier, bundled, store: join(dir, 'closures') };
  }

  it.each(hosts)('retains %s byte for byte, with an unchanged digest when a later manifest is added', (path) => {
    const { carrier, bundled, store } = makeCarrier(path);
    const digest = retainKit(bundled, store).retained!;
    const copy = retainedKit(digest, store);
    expect(copy.id).toBe('inventarch/ia-sample-kit');
    expect(readFileSync(join(copy.carrier!, path))).toEqual(readFileSync(join(carrier, path)));
    const later = hosts[hosts.indexOf(path) + 1];
    if (later) {
      write(join(carrier, later), { name: 'other' });
      expect(retainKit(bundled, store).retained).toBe(digest);
    }
  });

  it.each([claude, root])('preserves the UTF-8 BOM in %s and matches the reference closure digest', (selected) => {
    const { carrier, bundled, store } = makeCarrier(codex);
    const text = '\ufeff{ "name": "ia", "version": "1.10.2" }\r\n';
    write(join(carrier, selected), text);

    // Assemble the reference retained.mjs inventory from the original files, with paths and object keys sorted.
    const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
    const files = [
      'config/kits/ia-sample/.ia/release.json',
      'config/kits/ia-sample/releases.json',
      'config/qualified-process-tools.json',
      'config/trusted-publishers.json',
      selected,
      'scripts/noop.mjs',
    ]
      .sort()
      .map((path) => {
        const data = readFileSync(join(carrier, path));
        return { bytes: data.length, path, sha256: sha(data) };
      });
    const digest = sha(JSON.stringify({ files, format: 'inventarch.method-bytes/1', kit: bundled.id }));
    const kept = retainKit(bundled, store);
    expect(kept.retained).toBe(digest);
    expect(readFileSync(join(kept.carrier!, selected))).toEqual(Buffer.from(text));
  });

  function refuses({ bundled, store }: ReturnType<typeof makeCarrier>, code = 'IA-CORE-CLOSURE-INTEGRITY') {
    expect(methodRefusal(catching(() => retainKit(bundled, store))).error.code).toBe(code);
    expect(existsSync(store)).toBe(false);
  }

  it('refuses a carrier missing all supported host plugin manifests', () => {
    refuses(makeCarrier(null));
  });

  it('continues when a real parent directory has no manifest', () => {
    const { carrier, bundled, store } = makeCarrier(root);
    mkdirSync(join(carrier, '.claude-plugin'));
    expect(existsSync(join(retainKit(bundled, store).carrier!, root))).toBe(true);
  });

  it('refuses a non-directory parent and a non-file manifest before a valid fallback', () => {
    const fixture = makeCarrier(root);
    const parent = join(fixture.carrier, '.claude-plugin');
    write(parent, 'file');
    refuses(fixture);
    rmSync(parent);
    mkdirSync(join(fixture.carrier, claude), { recursive: true });
    refuses(fixture);
  });

  it.each(['.claude-plugin', claude])(
    'refuses a dangling or linked directory at %s before a valid fallback',
    (path) => {
      const fixture = makeCarrier(root);
      const target = join(dir, 'target');
      const link = join(fixture.carrier, path);
      mkdirSync(join(link, '..'), { recursive: true });
      symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      refuses(fixture);
      mkdirSync(target);
      refuses(fixture);
    },
  );

  it.skipIf(!fileLinks)('refuses a dangling or linked manifest before a valid fallback', () => {
    const fixture = makeCarrier(codex);
    const target = join(dir, 'target');
    symlinkSync(target, join(fixture.carrier, root), 'file');
    refuses(fixture);
    write(target, { name: 'linked' });
    refuses(fixture);
  });

  it.each(['.claude-plugin', claude])('propagates a denied probe of %s before a valid fallback', async (path) => {
    const fixture = makeCarrier(root);
    mkdirSync(join(fixture.carrier, '.claude-plugin'));
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(lstatSync).mockImplementation((...args: Parameters<typeof lstatSync>) => {
      if (args[0] === join(fixture.carrier, path)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return actual.lstatSync(...args);
    });
    refuses(fixture, 'EACCES');
  });

  it('refuses malformed or oversized manifest bytes before a valid fallback', () => {
    const fixture = makeCarrier(root);
    mkdirSync(join(fixture.carrier, '.claude-plugin'));
    for (const bytes of ['{', 'null', '[]', Buffer.from('{"x":"\xff"}', 'latin1'), '{}'.padEnd(256 * 1024 + 1)]) {
      writeFileSync(join(fixture.carrier, claude), bytes);
      refuses(fixture);
    }
  });
});
