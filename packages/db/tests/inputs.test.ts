import {
  chmodSync,
  cpSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KERNEL_SOURCES, buildRegistry, compile, parse } from '@inventarch/language';
import type { Location } from '@inventarch/language';
import {
  caseFold,
  linked,
  open,
  pathKey,
  readInputs,
  readOptionalWorkspaceBytes,
  readWorkspaceBytes,
  sameFile,
  systemMember,
  unaliased,
  within,
} from '../src/index.js';
import type { InputSnapshot } from '../src/index.js';
import {
  canonicalDistributionJson,
  decodeActivationPointer,
  decodeBundleManifest,
  decodeDistributionLock,
  deriveGenerationInputs,
  DISTRIBUTION_ENGINE_VERSION,
  generationDigest,
  installationWorkspace,
  PACKAGE_ENTRY_ENGINE_VERSION,
  readHostedPins,
  readInstalledGeneration,
  sha256,
} from '../src/distribution/index.js';
import type { InstalledGeneration } from '../src/distribution/index.js';
import { EditorDatabase } from '../src/editor/index.js';
import { inputOptions } from '../src/inputs.js';
import { OPENED_READ_FLAGS } from '../src/named.js';
import {
  blockingOpens,
  coarseTimes,
  descriptors,
  directoryBecomesFile,
  fifo,
  linkedWhileRead,
  otherDevice,
  outcome,
  replacedAtOpen,
  shrinkWhileRead,
  socket,
  vanishAtRecheck,
} from './file-races.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    lstatSync: vi.fn(actual.lstatSync),
    readSync: vi.fn(actual.readSync),
    readFileSync: vi.fn(actual.readFileSync),
    readlinkSync: vi.fn(actual.readlinkSync),
    closeSync: vi.fn(actual.closeSync),
  };
});

const temporary: string[] = [];
const workspace = () => {
  const path = mkdtempSync(resolve(tmpdir(), 'ia-db-inputs-'));
  temporary.push(path);
  return path;
};
const put = (root: string, path: string, text: string | Uint8Array) => {
  const file = resolve(root, path);
  mkdirSync(resolve(file, '..'), { recursive: true });
  writeFileSync(file, text);
};
it('captures only explicit package sources with their physical paths and immutable selection', () => {
  const root = workspace(),
    packageRoot = 'packages/example';
  put(root, '.ia/src/systems/demo/system.ia', '#! ia 1.0\n');
  const path = `${packageRoot}/.ia/src/systems/demo/records/example.ia`;
  put(root, path, '#! ia 1.0\r\n# exact physical bytes\r\n');
  expect(readInputs(root).sources.some((source) => source.path === path)).toBe(false);
  const roots = [packageRoot],
    captured = readInputs(root, { authoredRoots: roots });
  roots.push('packages/other');
  expect(captured.authoredRoots).toEqual([packageRoot]);
  expect(captured.sources.find((source) => source.path === path)?.text).toContain('\r\n');
  expect(systemMember(path)).toEqual({ name: 'demo', root: `${packageRoot}/.ia/src/systems/demo` });
  expect(readInputs(root, { authoredRoots: [packageRoot] }).fingerprint).toBe(captured.fingerprint);
  put(root, path, '#! ia 1.0\n# changed\n');
  expect(readInputs(root, { authoredRoots: [packageRoot] }).fingerprint).not.toBe(captured.fingerprint);
});
it('refuses package roots that overlap, escape, carry independent authority or omit root context', () => {
  const root = workspace(),
    packageRoot = 'packages/example';
  put(root, '.ia/src/systems/demo/system.ia', '#! ia 1.0\n');
  put(root, `${packageRoot}/.ia/src/systems/demo/records/a.ia`, '#! ia 1.0\n');
  for (const authoredRoots of [
    ['../escape'],
    ['.ia'],
    [packageRoot, packageRoot],
    [packageRoot, `${packageRoot}/child`],
    [packageRoot.toUpperCase()],
  ])
    expect(() => readInputs(root, { authoredRoots })).toThrow();
  put(root, `${packageRoot}/.ia/workspace.json`, '{"version":1,"adopted":[]}');
  expect(() => readInputs(root, { authoredRoots: [packageRoot] })).toThrow(/independent root/);
  rmSync(resolve(root, `${packageRoot}/.ia/workspace.json`));
  put(root, `${packageRoot}/.ia/src/floor/override.ia`, '#! ia 1.0\n');
  expect(() => readInputs(root, { authoredRoots: [packageRoot] })).toThrow(/root-owned/);
  rmSync(resolve(root, `${packageRoot}/.ia/src/floor`), { recursive: true });
  rmSync(resolve(root, '.ia/src/systems/demo/system.ia'));
  expect(() => readInputs(root, { authoredRoots: [packageRoot] })).toThrow(/root-owned/);
});
it('refuses package source aliases, invalid UTF-8 and bounded file overflow', () => {
  const root = workspace(),
    packageRoot = 'packages/example',
    path = `${packageRoot}/.ia/src/systems/demo/records/a.ia`;
  put(root, '.ia/src/systems/demo/system.ia', '#! ia 1.0\n');
  put(root, path, new Uint8Array([0xff]));
  expect(() => readInputs(root, { authoredRoots: [packageRoot] })).toThrow();
  put(root, path, new Uint8Array(1048577));
  expect(() => readInputs(root, { authoredRoots: [packageRoot] })).toThrow(/limit/);
  put(root, path, '#! ia 1.0\n');
  symlinkSync(resolve(root, packageRoot), resolve(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => readInputs(root, { authoredRoots: ['alias'] })).toThrow(/Symlink|alias/);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(openSync).mockReset();
  vi.mocked(fstatSync).mockReset();
  vi.mocked(lstatSync).mockReset();
  vi.mocked(readSync).mockReset();
  vi.mocked(readFileSync).mockReset();
  vi.mocked(readlinkSync).mockReset();
  vi.mocked(closeSync).mockClear();
  for (const path of temporary.splice(0)) {
    const subpath = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(subpath) || !subpath.startsWith('ia-db-inputs-') || subpath.includes('..'))
      throw new Error('Unexpected temporary cleanup path');
    rmSync(path, { recursive: true, force: true });
  }
});
it('loads a complete frozen floor in an empty workspace without inventing higher systems', () => {
  const snapshot = readInputs(workspace());
  expect(snapshot.floorOrigin).toBe('embedded');
  expect(snapshot.sources).toHaveLength(17);
  const sources = snapshot.sources.map((s) => ({ ...parse(s.text, s.path), location: s.location }));
  const built = buildRegistry(sources);
  expect(built.diagnostics).toEqual([]);
  expect([...built.registry.systems.keys()]).toEqual(['taxonomy']);
  expect(sources.flatMap((s) => compile(s.ast, built.registry, s.location, []).records)).toHaveLength(118);
  expect(() => (KERNEL_SOURCES as unknown[]).pop()).toThrow();
  expect(() => {
    (KERNEL_SOURCES[0] as { text: string }).text = 'changed';
  }).toThrow();
  expect(() => (snapshot.sources as unknown[]).pop()).toThrow();
});
it('uses the whole local floor without filling absent files from the embed', () => {
  const root = workspace();
  mkdirSync(resolve(root, '.ia/src/floor'), { recursive: true });
  expect(readInputs(root).sources).toEqual([]);
  expect(readInputs(root).floorOrigin).toBe('local');
  put(root, '.ia/src/floor/only.ia', '#! ia 1.0\n');
  expect(readInputs(root).sources.map((s) => s.path)).toEqual(['.ia/src/floor/only.ia']);
});
it('gives an explicit floor precedence and snapshots supplied locations/text', () => {
  const root = workspace();
  put(root, '.ia/src/floor/local.ia', '#! ia 1.0\n');
  put(root, '.ia/src/work.ia', '#! ia 1.0\n');
  const floor = [{ path: '.ia/src/floor/custom.ia', text: '#! ia 1.0\n# supplied\n' }];
  const placed: Location = {
    placement: { kind: 'adopted', band: 90, reach: 'team/./child' },
    provenance: 'methodology',
  };
  const snapshot = readInputs(root, { floor, locations: { '.ia/src/work.ia': placed } });
  expect(snapshot.floorOrigin).toBe('explicit');
  expect(snapshot.sources.some((s) => s.path.endsWith('local.ia'))).toBe(false);
  const authored = snapshot.sources.find((s) => s.path.endsWith('work.ia'))!;
  expect(authored.location.placement.reach).toBe('team/child');
  floor[0]!.text = 'changed';
  (placed.placement as { reach: string }).reach = 'changed';
  expect(snapshot.sources[0]!.text).toContain('supplied');
  expect(authored.location.placement.reach).toBe('team/child');
  expect(() => {
    (authored.location.placement as { reach: string }).reach = 'no';
  }).toThrow();
});
it('tracks exact bytes and empty folder inventory in a deterministic source fingerprint', () => {
  const root = workspace();
  put(root, '.ia/src/b.ia', '#! ia 1.0\r\n');
  put(root, '.ia/src/a.ia', '#! ia 1.0\n');
  const first = readInputs(root);
  expect(readInputs(root).fingerprint).toBe(first.fingerprint);
  expect(first.sources.find((s) => s.path.endsWith('b.ia'))!.text).toContain('\r\n');
  put(root, '.ia/src/b.ia', '\ufeff#! ia 1.0\n');
  const changed = readInputs(root);
  expect(changed.fingerprint).not.toBe(first.fingerprint);
  expect(changed.sources.find((s) => s.path.endsWith('b.ia'))!.text.charCodeAt(0)).toBe(0xfeff);
  mkdirSync(resolve(root, '.ia/src/systems/empty'), { recursive: true });
  expect(readInputs(root).folders).toEqual(['empty']);
  expect(readInputs(root).fingerprint).not.toBe(changed.fingerprint);
});
it('refuses invalid UTF-8 and non-directory source roots by name', () => {
  const root = workspace();
  put(root, '.ia/src/bad.ia', new Uint8Array([0xc3, 0x28]));
  expect(() => readInputs(root)).toThrow(expect.objectContaining({ code: 'IA-DB-SOURCE-UNAVAILABLE' }));
  const other = workspace();
  put(other, '.ia/src', 'not a directory');
  expect(() => readInputs(other)).toThrow(expect.objectContaining({ code: 'IA-DB-SOURCE-UNAVAILABLE' }));
  const malformed = workspace();
  put(malformed, '.ia/src/floor', 'not a directory');
  expect(() => readInputs(malformed)).toThrow(expect.objectContaining({ code: 'IA-DB-SOURCE-UNAVAILABLE' }));
});
it.each(['../outside.ia', '/outside.ia', 'C:/outside.ia', 'other.ia'])(
  'refuses escaping/non-source override %s',
  (path) => {
    expect(() =>
      readInputs(workspace(), {
        locations: { [path]: { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' } },
      }),
    ).toThrow(expect.objectContaining({ code: 'IA-DB-PATH-UNSAFE' }));
  },
);
it('refuses source aliases, mismatched bands and invalid floor roots', () => {
  const root = workspace(),
    placement: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
  expect(() => readInputs(root, { locations: { '.ia/src/x.ia': placement, '.ia/src/./x.ia': placement } })).toThrow(
    'Duplicate',
  );
  expect(() =>
    readInputs(root, {
      locations: { '.ia/src/x.ia': { ...placement, placement: { ...placement.placement, band: 10 } } },
    }),
  ).toThrow('placement/band');
  expect(() => readInputs(root, { floor: [{ path: '.ia/src/other.ia', text: '' }] })).toThrow('Floor source');
  expect(() =>
    readInputs(root, {
      floor: [
        { path: '.ia/src/floor/x.ia', text: '' },
        { path: '.ia/src/floor/./x.ia', text: '' },
      ],
    }),
  ).toThrow('Duplicate');
});
it('refuses source and root symlink traversal without reading the destination', () => {
  const root = workspace(),
    outside = workspace();
  mkdirSync(resolve(root, '.ia/src'), { recursive: true });
  put(outside, 'secret.ia', '#! ia 1.0\n');
  symlinkSync(outside, resolve(root, '.ia/src/alias'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => readInputs(root)).toThrow(expect.objectContaining({ code: 'IA-DB-PATH-UNSAFE' }));
  const second = workspace();
  symlinkSync(outside, resolve(second, '.ia'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => readInputs(second)).toThrow(expect.objectContaining({ code: 'IA-DB-PATH-UNSAFE' }));
  expect(readFileSync(resolve(outside, 'secret.ia'), 'utf8')).toBe('#! ia 1.0\n');
});
it('reads one workspace file exactly, refusing a link, a second name, a nonportable path, an escape and a file over its bound (D01a)', () => {
  const root = workspace(),
    outside = workspace();
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x0d, 0x0a, 0xff]);
  put(root, 'docs/a.md', bytes);
  put(outside, 'secret.md', '# Secret\n');
  symlinkSync(outside, resolve(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(resolve(root, 'docs/a.md'), resolve(root, 'docs/second.md'));
  put(root, 'docs/b.md', '# B\n');
  // Files a nonportable path names, which exist: a decomposed (NFD) name, and a colon, which on Windows names an
  // alternate data stream of docs/b.md and elsewhere a file of its own.
  put(root, 'docs/café.md', '# Decomposed\n');
  put(root, 'docs/b.md:hidden', '# Hidden\n');
  // The bytes as stored, the byte order mark and invalid UTF-8 included; a path is read as canonicalized.
  expect(Buffer.from(readWorkspaceBytes(root, 'docs/b.md', 4))).toEqual(Buffer.from('# B\n'));
  expect(Buffer.from(readWorkspaceBytes(root, './docs\\b.md', 4))).toEqual(Buffer.from('# B\n'));
  const thrown = (path: string): { readonly code?: string; readonly message?: string; readonly path?: string } => {
    try {
      readWorkspaceBytes(root, path, 1024);
    } catch (error) {
      return error as Error;
    }
    throw new Error(`${path} was read`);
  };
  // Every refusal's exact message, and its `path`: the canonical path, the only path the message names.
  const refused = (path: string, code: string, message: string, at: string): void => {
    const error = thrown(path);
    expect(error, path).toMatchObject({ code, message: `${code}: ${message}` });
    expect(error.path, path).toBe(at);
  };
  // A file a second name links to is aliased, as a hard-linked package source is (D01).
  refused('docs/a.md', 'IA-DB-PATH-UNSAFE', 'Expected an unaliased regular file: docs/a.md', 'docs/a.md');
  refused(
    'linked/secret.md',
    'IA-DB-PATH-UNSAFE',
    'Symlink/junction traversal is not admitted: linked/secret.md',
    'linked/secret.md',
  );
  refused('docs', 'IA-DB-PATH-UNSAFE', 'Expected an unaliased regular file: docs', 'docs');
  // An escape has no canonical path, so its refusal carries none and names the path only as given.
  expect(thrown('../escape.md')).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: expect.stringMatching(/^IA-DB-PATH-UNSAFE: Unsafe workspace path '\.\.\/escape\.md': /),
  });
  expect(thrown('../escape.md').path).toBeUndefined();
  refused('docs/absent.md', 'IA-DB-SOURCE-UNAVAILABLE', 'Missing file docs/absent.md', 'docs/absent.md');
  // A path through a file is missing on every platform, ENOTDIR on POSIX as ENOENT on Windows.
  refused('docs/b.md/x.md', 'IA-DB-SOURCE-UNAVAILABLE', 'Missing file docs/b.md/x.md', 'docs/b.md/x.md');
  // The distribution workspace file reader's portable path rule, which `ia read` reads through, refuses these too.
  for (const path of [
    'docs/café.md',
    'docs/b.md:hidden',
    'docs/a<b.md',
    'docs/a\u0000b.md',
    'docs/b.md.',
    'docs/b.md ',
    'docs/aux.md',
    'docs/COM1',
    `docs/${'a'.repeat(1021)}`,
  ])
    refused(path, 'IA-DB-PATH-UNSAFE', `Nonportable workspace path: ${path}`, path);
  expect(() => readWorkspaceBytes(root, 'docs/b.md', 3)).toThrow(
    expect.objectContaining({ code: 'IA-DB-SOURCE-UNAVAILABLE', path: 'docs/b.md' }),
  );
  expect(() => readWorkspaceBytes(root, 'docs/b.md', 3)).toThrow('File exceeds 3 bytes: docs/b.md');
  expect(() => readWorkspaceBytes(root, 'docs/b.md', -1)).toThrow(TypeError);
  expect(() => readWorkspaceBytes(resolve(root, 'absent'), 'docs/b.md', 4)).toThrow(
    expect.objectContaining({ code: 'IA-DB-ROOT-INVALID' }),
  );
  rmSync(resolve(root, 'docs/second.md'));
  expect(Buffer.from(readWorkspaceBytes(root, 'docs/a.md', bytes.length))).toEqual(bytes);
  expect(readFileSync(resolve(outside, 'secret.md'), 'utf8')).toBe('# Secret\n');
});
it('never reports a file over its bound as absent, even when the file is removed while it is refused (D01a)', async () => {
  const root = workspace();
  put(root, '.ia/release.json', 'x'.repeat(16));
  const file = resolve(root, '.ia/release.json'),
    actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  // The opened file is judged over its bound, and its name is gone by the time the refusal reaches the caller.
  vi.mocked(fstatSync).mockImplementationOnce(((...args: Parameters<typeof fstatSync>) => {
    const stat = actual.fstatSync(...args);
    actual.rmSync(file);
    return stat;
  }) as typeof fstatSync);
  expect(outcome(() => readOptionalWorkspaceBytes(root, '.ia/release.json', 8))).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    path: '.ia/release.json',
  });
  expect(existsSync(file)).toBe(false);
  expect(readOptionalWorkspaceBytes(root, '.ia/release.json', 8)).toBeUndefined();
});
it('never reports a file whose open failed as absent, even when its name is gone when it is judged (D01a)', async () => {
  const root = workspace();
  put(root, '.ia/release.json', '{}');
  const file = resolve(root, '.ia/release.json'),
    actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  // The open is refused for access, and the name is removed before the refusal judges it.
  vi.mocked(openSync).mockImplementationOnce(((path: Parameters<typeof openSync>[0]) => {
    actual.rmSync(file);
    throw Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: 'EACCES' });
  }) as typeof openSync);
  expect(outcome(() => readOptionalWorkspaceBytes(root, '.ia/release.json', 64))).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    path: '.ia/release.json',
  });
  expect(readOptionalWorkspaceBytes(root, '.ia/release.json', 64)).toBeUndefined();
});
it('never reports a file as absent when reading it fails after it opened, whatever the error says (D01a)', async () => {
  const root = workspace();
  put(root, '.ia/release.json', '{"format":1}');
  // The open succeeds, then the read fails with an error a missing name would give.
  vi.mocked(readSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOENT: no such file or directory, read'), { code: 'ENOENT' });
  });
  expect(outcome(() => readOptionalWorkspaceBytes(root, '.ia/release.json', 64))).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    path: '.ia/release.json',
  });
  expect(Buffer.from(readOptionalWorkspaceBytes(root, '.ia/release.json', 64)!).toString()).toBe('{"format":1}');
});
it('reads an optional workspace file as readWorkspaceBytes reads it, and only a name that reaches nothing as absent (D01a)', () => {
  const root = workspace(),
    outside = workspace();
  put(root, '.ia/bindings.json', '{"format":1}\n');
  put(root, 'docs/b.md', '# B\n');
  put(outside, 'bindings.json', '{"format":1,"outside":true}\n');
  // A folder reached through a junction, holding the file and lacking another; a second name for an outside file.
  symlinkSync(outside, resolve(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(resolve(outside, 'bindings.json'), resolve(root, 'docs/second.json'));
  const read = (path: string, limit = 1024) => readOptionalWorkspaceBytes(root, path, limit);
  expect(Buffer.from(read('.ia/bindings.json')!)).toEqual(Buffer.from('{"format":1}\n'));
  // Nothing at the name, under a missing folder, or past a file: absent, as a missing file always was.
  expect(read('.ia/release.json')).toBeUndefined();
  expect(read('absent/folder/bindings.json')).toBeUndefined();
  expect(read('docs/b.md/bindings.json')).toBeUndefined();
  // Every other refusal is readWorkspaceBytes's own: a link on the way refuses whether or not a file lies behind it.
  const refusal = (path: string, limit?: number) => {
    try {
      read(path, limit);
    } catch (error) {
      return error as { readonly code?: string; readonly path?: string };
    }
    throw new Error(`${path} was read`);
  };
  expect(refusal('linked/bindings.json')).toMatchObject({ code: 'IA-DB-PATH-UNSAFE', path: 'linked/bindings.json' });
  expect(refusal('linked/absent.json')).toMatchObject({ code: 'IA-DB-PATH-UNSAFE', path: 'linked/absent.json' });
  expect(refusal('docs/second.json')).toMatchObject({ code: 'IA-DB-PATH-UNSAFE', path: 'docs/second.json' });
  // A directory at the name.
  expect(refusal('docs')).toMatchObject({ code: 'IA-DB-PATH-UNSAFE', path: 'docs' });
  expect(refusal('docs/b.md', 3)).toMatchObject({ code: 'IA-DB-SOURCE-UNAVAILABLE', path: 'docs/b.md' });
  expect(refusal('../escape.json')).toMatchObject({ code: 'IA-DB-PATH-UNSAFE' });
  expect(() => readOptionalWorkspaceBytes(resolve(root, 'absent'), 'docs/b.md', 4)).toThrow(
    expect.objectContaining({ code: 'IA-DB-ROOT-INVALID' }),
  );
  // A `.ia` link whose target is gone reaches nothing, yet it is refused as a link, never read as absent: taking it for
  // absent is the one way this reader could fail open.
  const dangling = workspace(),
    gone = workspace();
  symlinkSync(gone, resolve(dangling, '.ia'), process.platform === 'win32' ? 'junction' : 'dir');
  rmSync(gone, { recursive: true });
  expect(outcome(() => readOptionalWorkspaceBytes(dangling, '.ia/bindings.json', 1024))).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: 'IA-DB-PATH-UNSAFE: Symlink/junction traversal is not admitted: .ia/bindings.json',
    path: '.ia/bindings.json',
  });
});
it.skipIf(process.platform === 'win32')(
  'refuses a FIFO at an optional workspace file without waiting for a writer, never as absent (D01a)',
  async () => {
    const root = workspace(),
      blocking = await blockingOpens();
    await fifo(resolve(root, '.ia/bindings.json'));
    expect(outcome(() => readOptionalWorkspaceBytes(root, '.ia/bindings.json', 1024))).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      message: 'IA-DB-PATH-UNSAFE: Expected an unaliased regular file: .ia/bindings.json',
      path: '.ia/bindings.json',
    });
    expect(blocking).toEqual([]);
  },
);
it('reads the actual native source tree with local floor and every system directory', () => {
  const root = workspace();
  cpSync(resolve(import.meta.dirname, '../../..', '.ia/src'), resolve(root, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  const snapshot = readInputs(root);
  expect(snapshot.floorOrigin).toBe('local');
  expect(snapshot.folders).toHaveLength(11);
  for (const folder of [
    'agent-composition-system',
    'workspace-system',
    'authoring-system',
    'hook-authoring-system',
    'learning-system',
    'work-system',
  ])
    expect(snapshot.folders).toContain(folder);
  expect(
    snapshot.sources.every((s) => s.location.placement.band === (s.path.startsWith('.ia/src/floor/') ? 10 : 100)),
  ).toBe(true);
});
it('refuses nonexistent workspaces and ordinary files', () => {
  const root = workspace();
  put(root, 'file', 'x');
  for (const path of ['absent', 'file'])
    expect(() => readInputs(resolve(root, path))).toThrow(expect.objectContaining({ code: 'IA-DB-ROOT-INVALID' }));
});
it('excludes package artifacts without weakening authored alias refusal', () => {
  const root = workspace(),
    outside = workspace();
  put(root, '.ia/src/work.ia', '#! ia 1.0\n');
  put(root, '.ia/src/systems/example/dist/generated.ia', 'not source');
  put(outside, 'dependency.ia', 'not source');
  symlinkSync(
    outside,
    resolve(root, '.ia/src/systems/example/node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const captured = readInputs(root);
  expect(captured.sources.filter((s) => s.path.includes('systems/example'))).toEqual([]);
  symlinkSync(
    outside,
    resolve(root, '.ia/src/systems/example/records'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  expect(() => readInputs(root)).toThrow(expect.objectContaining({ code: 'IA-DB-PATH-UNSAFE' }));
});
it('compares paths by what the volume opens, not by how they are spelled (crowncodes/ia#315)', () => {
  // APFS folds case and Unicode normalization, NTFS folds case: there the other spellings open the same directory.
  const root = workspace(),
    dir = resolve(root, 'Caf\u00e9 Dir'),
    file = resolve(dir, 'a.txt');
  put(root, 'Caf\u00e9 Dir/a.txt', 'x');
  const upper = resolve(root, 'CAF\u00c9 DIR'),
    decomposed = resolve(root, 'Cafe\u0301 Dir'),
    link = resolve(root, 'link');
  expect(sameFile(dir, dir)).toBe(true);
  expect(sameFile(resolve(root, 'missing'), dir)).toBe(false);
  for (const spelling of [upper, decomposed]) {
    expect(sameFile(spelling, dir)).toBe(existsSync(spelling));
    expect(within(dir, resolve(spelling, 'new', 'child.txt'))).toBe(existsSync(spelling));
    if (existsSync(spelling)) expect(unaliased(spelling, realpathSync.native(spelling))).toBe(true);
  }
  expect(within(root, resolve(upper, 'new'))).toBe(true);
  expect(within(dir, root)).toBe(false);
  // A parent that does not exist yet compares by the settled spellings, folded as the volume folds names.
  expect(within(resolve(root, 'missing'), resolve(root, 'missing', 'child'))).toBe(true);
  expect(within(resolve(root, 'missing'), resolve(root, 'other'))).toBe(false);
  // A link is still an alias, wherever it sits; a name that does not exist yet is not a link.
  symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  expect(linked(resolve(link, 'a.txt'))).toBe(true);
  expect(linked(file)).toBe(false);
  expect(linked(resolve(root, 'missing', 'x'))).toBe(false);
  expect(unaliased(link, realpathSync.native(link))).toBe(false);
  expect(sameFile(link, dir)).toBe(true);
  // Windows opens a path spelled with forward slashes as the same file.
  expect(unaliased(file.replaceAll('\\', '/'), realpathSync.native(file))).toBe(true);
  // A junction whose name folds onto its sibling's only by the string fold (Kelvin `K`, which NTFS keeps apart from `k`)
  // is still a link. APFS opens the two names as one, so there the link cannot be made beside `k`.
  const kelvin = resolve(root, 'K');
  mkdirSync(resolve(root, 'k'));
  let made = true;
  try {
    symlinkSync(resolve(root, 'k'), kelvin, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    made = false;
  }
  expect(made || process.platform === 'darwin').toBe(true);
  if (made) {
    expect(linked(kelvin)).toBe(true);
    expect(unaliased(kelvin, realpathSync.native(kelvin))).toBe(false);
  }
  // Keys of paths that may not exist fold where volumes fold by default.
  const folds = process.platform === 'win32' || process.platform === 'darwin';
  expect(pathKey('Docs/Caf\u00e9.md')).toBe(folds ? 'docs/caf\u00e9.md' : 'Docs/Caf\u00e9.md');
  expect(pathKey('cafe\u0301')).toBe(process.platform === 'darwin' ? 'caf\u00e9' : 'cafe\u0301');
});
it('folds names as APFS compares them, refuses a spelling the kernel walks through a link, and never throws for identity (crowncodes/ia#323)', () => {
  // APFS folds full Unicode case, so each pair is one name there; the darwin key agrees, and names it keeps apart stay apart.
  for (const [a, b] of [
    ['cla\u00df', 'CLASS'],
    ['\u017frc', 'src'],
    ['\ufb01le', 'FILE'],
    ['stra\u00dfe', 'STRASSE'],
    ['\u03c2', '\u03a3'],
    ['\u1e9e', 'ss'],
  ] as const) {
    expect(caseFold(a)).toBe(caseFold(b));
    expect(pathKey(a) === pathKey(b)).toBe(process.platform === 'darwin');
  }
  expect(caseFold('\u00b2')).not.toBe(caseFold('2'));
  expect(caseFold('\uff41')).not.toBe(caseFold('a'));
  // APFS keeps the dotless `\u0131` apart from `i` and `I`, so `kap\u0131.ia` and `kapi.ia` are two sources there.
  expect(caseFold('kap\u0131')).not.toBe(caseFold('kapi'));
  expect(caseFold('\u0131')).not.toBe(caseFold('I'));
  expect(caseFold('KAP\u0131')).toBe(caseFold('kap\u0131'));
  const root = workspace();
  put(root, 'class/inner/a.txt', 'x');
  if (existsSync(resolve(root, 'cla\u00df')))
    expect(sameFile(resolve(root, 'cla\u00df'), resolve(root, 'CLASS'))).toBe(true);
  // `hop/..` is collapsed by resolve() but walked through the link by a POSIX kernel, so it is not an unaliased spelling there;
  // win32 collapses it before the volume sees it, so there it names the directory it opens.
  symlinkSync(resolve(root, 'class/inner'), resolve(root, 'hop'), process.platform === 'win32' ? 'junction' : 'dir');
  const dotted = `${resolve(root, 'hop')}${sep}..`;
  if (process.platform !== 'win32')
    expect(realpathSync.native(dotted)).toBe(realpathSync.native(resolve(root, 'class')));
  expect(unaliased(dotted, realpathSync.native(dotted))).toBe(process.platform === 'win32');
  // A path that cannot be examined is the same only as another spelling of itself.
  if (process.platform !== 'win32') {
    const loop = resolve(root, 'loop');
    symlinkSync(loop, loop);
    expect(sameFile(loop, loop)).toBe(true);
    expect(sameFile(loop, resolve(root, 'class'))).toBe(false);
  }
});
it('reads a systems folder spelled in another case as the systems folder where the volume folds case (crowncodes/ia#315)', () => {
  const root = workspace();
  put(root, '.ia/src/Systems/demo-system/records/a.ia', '#! ia 1.0\n');
  const paths = readInputs(root)
    .sources.map((s) => s.path)
    .filter((path) => path.endsWith('/a.ia'));
  // Renamed only where the key folds and the volume opens `systems` as `Systems`: a case-sensitive APFS volume reads it as it is.
  const folds = pathKey('Systems') === 'systems' && existsSync(resolve(root, '.ia/src/systems'));
  expect(paths).toEqual([
    folds ? '.ia/src/systems/demo-system/records/a.ia' : '.ia/src/Systems/demo-system/records/a.ia',
  ]);
});

it.each(['replace', 'hardlink', 'parent'] as const)(
  'refuses a %s race after opening a workspace document before reading bytes',
  async (change) => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = workspace(),
      file = resolve(root, 'docs/body.md');
    put(root, 'docs/body.md', 'body');
    let opened: number | undefined;
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]) === file) {
        opened = fd;
        if (change === 'hardlink') linkSync(file, resolve(root, 'alias.md'));
        else if (change === 'replace') {
          renameSync(file, resolve(root, 'original.md'));
          put(root, 'docs/body.md', 'other');
        } else {
          // Windows permits renaming an open file but not its containing directory. Move the file aside first,
          // replace the now-empty parent, then restore the same inode: only the directory identity differs.
          renameSync(file, resolve(root, 'held.md'));
          renameSync(resolve(root, 'docs'), resolve(root, 'original-docs'));
          mkdirSync(resolve(root, 'docs'));
          renameSync(resolve(root, 'held.md'), file);
        }
      }
      return fd;
    });
    vi.mocked(readSync).mockClear();
    vi.mocked(closeSync).mockClear();
    expect(() => readWorkspaceBytes(root, 'docs/body.md', 16)).toThrow(
      expect.objectContaining({
        code: change === 'hardlink' ? 'IA-DB-PATH-UNSAFE' : 'IA-DB-SOURCE-CHANGED',
        path: 'docs/body.md',
      }),
    );
    expect(opened).toBeTypeOf('number');
    expect(readSync).not.toHaveBeenCalled();
    expect(closeSync).toHaveBeenCalledWith(opened);
  },
);
it('bounds a growing workspace document and refuses bytes modified during reading', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = workspace(),
    file = resolve(root, 'docs/body.md');
  put(root, 'docs/body.md', 'body');
  let read = 0,
    calls = 0;
  vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
    const count = actual.readSync(...args);
    read += count;
    if (++calls === 1) appendFileSync(file, 'x'.repeat(1_000_000));
    return count;
  });
  expect(() => readWorkspaceBytes(root, 'docs/body.md', 16)).toThrow(
    expect.objectContaining({ code: 'IA-DB-SOURCE-CHANGED', path: 'docs/body.md' }),
  );
  expect(read).toBeLessThanOrEqual(5);
});
/** readWorkspaceBytes' refusal of `docs/body.md` as changed while it was read. */
const changedDocument = {
  code: 'IA-DB-SOURCE-CHANGED',
  message: 'IA-DB-SOURCE-CHANGED: File changed during read: docs/body.md',
  path: 'docs/body.md',
};
it('refuses a workspace document that shrinks while it is read, before or after its bytes are read, though its times do not show it', async () => {
  await coarseTimes();
  const short = workspace();
  put(short, 'docs/body.md', 'body');
  await shrinkWhileRead(resolve(short, 'docs/body.md'), 'before');
  expect(outcome(() => readWorkspaceBytes(short, 'docs/body.md', 16))).toMatchObject(changedDocument);
  const cut = workspace();
  put(cut, 'docs/body.md', 'body');
  await shrinkWhileRead(resolve(cut, 'docs/body.md'), 'after');
  expect(outcome(() => readWorkspaceBytes(cut, 'docs/body.md', 16))).toMatchObject(changedDocument);
});
it('refuses a workspace document that gains a link while it is read, though the link is gone when its name is checked and its times do not show it', async () => {
  const root = workspace();
  put(root, 'docs/body.md', 'body');
  await coarseTimes();
  await linkedWhileRead(resolve(root, 'docs/body.md'), resolve(root, 'second.md'));
  expect(outcome(() => readWorkspaceBytes(root, 'docs/body.md', 16))).toMatchObject(changedDocument);
});
it('refuses a workspace document rewritten in place with as many bytes while it is read, as changed', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = workspace(),
    file = resolve(root, 'docs/body.md');
  put(root, 'docs/body.md', 'body');
  // An old modification time, so the rewrite stamps another one whatever the clock's resolution.
  utimesSync(file, new Date(2000, 0, 1), new Date(2000, 0, 1));
  let calls = 0;
  vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
    const count = actual.readSync(...args);
    if (++calls === 1) actual.writeFileSync(file, 'BODY');
    return count;
  });
  expect(outcome(() => readWorkspaceBytes(root, 'docs/body.md', 16))).toMatchObject(changedDocument);
});
it('refuses a byte limit that is not a safe integer', () => {
  const root = workspace();
  put(root, 'docs/body.md', 'body');
  for (const limit of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    const refused = outcome(() => readWorkspaceBytes(root, 'docs/body.md', limit));
    expect(refused, String(limit)).toBeInstanceOf(TypeError);
    expect(refused, String(limit)).toMatchObject({ message: 'A byte limit is a nonnegative safe integer' });
  }
});
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'refuses a workspace document it may not read by its path and error code alone, naming no absolute path',
  () => {
    const root = workspace();
    put(root, 'docs/body.md', 'body');
    chmodSync(resolve(root, 'docs/body.md'), 0o000);
    expect(outcome(() => readWorkspaceBytes(root, 'docs/body.md', 16))).toMatchObject({
      code: 'IA-DB-SOURCE-UNAVAILABLE',
      message: 'IA-DB-SOURCE-UNAVAILABLE: Cannot read docs/body.md (EACCES)',
      path: 'docs/body.md',
    });
  },
);

it('keeps full-width file identities when two inode numbers round to the same JavaScript number', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = workspace(),
    file = resolve(root, 'docs/body.md');
  put(root, 'docs/body.md', 'body');
  const openedId = 2n ** 54n,
    replacementId = openedId + 1n;
  expect(Number(openedId)).toBe(Number(replacementId));
  vi.mocked(fstatSync).mockImplementation((...args: Parameters<typeof fstatSync>) => {
    const stat = actual.fstatSync(...args);
    return Object.assign(stat, { ino: typeof stat.ino === 'bigint' ? openedId : Number(openedId) });
  });
  vi.mocked(lstatSync).mockImplementation((...args: Parameters<typeof lstatSync>) => {
    const stat = actual.lstatSync(...args);
    if (stat === undefined) return undefined;
    return String(args[0]) === file
      ? Object.assign(stat, { ino: typeof stat.ino === 'bigint' ? replacementId : Number(replacementId) })
      : stat;
  });
  vi.mocked(readSync).mockClear();
  expect(() => readWorkspaceBytes(root, 'docs/body.md', 16)).toThrow(
    expect.objectContaining({ code: 'IA-DB-SOURCE-CHANGED', path: 'docs/body.md' }),
  );
  expect(readSync).not.toHaveBeenCalled();
});

// The installed distribution reader, through the first file an installation read opens: `.ia/distributions/pending.json`.
const PENDING = '.ia/distributions/pending.json',
  LINK = process.platform === 'win32' ? 'junction' : 'dir';
const installation = (root: string): unknown => outcome(() => readInstalledGeneration(root));
/** An installation read that reads no byte: a refusal judged on the opened file, before its read. */
const unread = (root: string): unknown => {
  vi.mocked(readSync).mockClear();
  const result = installation(root);
  expect(readSync).not.toHaveBeenCalled();
  return result;
};
/** A distribution refusal with its exact message. */
const distribution = (reason: string, message: string) => ({
  code: 'IA-DB-SOURCE-UNAVAILABLE',
  reason,
  message: `IA-DB-SOURCE-UNAVAILABLE: Distribution ${reason}: ${message}`,
});
const unaliasedState = distribution('corrupt-state', `Expected bounded unaliased regular file: ${PENDING}`);
it('reads installation state from a single-link regular file within 4 MiB, a missing one as absent, and refuses links', () => {
  const root = workspace(),
    state = resolve(root, PENDING),
    bound = 4 * 1024 * 1024;
  // No pending, active or portable lock file: nothing is installed.
  expect(installation(root)).toBeUndefined();
  // A portable lock alone: the missing pending and active files read as absent, and the lock is read.
  put(root, '.ia/distributions.lock.json', '{}');
  expect(installation(root)).toMatchObject(
    distribution('restore-required', 'Portable lock has no active installation'),
  );
  // A pending file at the bound is read, and asks for recovery; one byte past it, a second name or a directory is refused.
  put(root, PENDING, Buffer.alloc(bound, 0x20));
  expect(installation(root)).toMatchObject(
    distribution('recovery-required', 'Run explicit distribution recovery before reading'),
  );
  put(root, PENDING, Buffer.alloc(bound + 1, 0x20));
  expect(unread(root)).toMatchObject(unaliasedState);
  put(root, PENDING, '{}');
  linkSync(state, resolve(root, 'second.json'));
  expect(unread(root)).toMatchObject(unaliasedState);
  const directory = workspace();
  mkdirSync(resolve(directory, PENDING), { recursive: true });
  expect(unread(directory)).toMatchObject(unaliasedState);
  // A link at the name, or on the way to it, is refused without being followed.
  const leaf = workspace();
  put(leaf, 'elsewhere/pending.json', '{}');
  mkdirSync(resolve(leaf, '.ia/distributions'), { recursive: true });
  symlinkSync(resolve(leaf, 'elsewhere'), resolve(leaf, PENDING), LINK);
  expect(installation(leaf)).toMatchObject(distribution('corrupt-state', 'Installed path traverses a link/junction'));
  const way = workspace();
  put(way, 'elsewhere/pending.json', '{}');
  mkdirSync(resolve(way, '.ia'));
  symlinkSync(resolve(way, 'elsewhere'), resolve(way, '.ia/distributions'), LINK);
  expect(installation(way)).toMatchObject(distribution('corrupt-state', 'Installed path traverses a link/junction'));
});
it('reads installation state through a root reached by a link and still refuses a link inside it', () => {
  const root = workspace(),
    link = resolve(workspace(), 'linked-root');
  symlinkSync(root, link, LINK);
  expect(installation(link)).toBeUndefined();
  put(root, 'elsewhere/pending.json', '{}');
  mkdirSync(resolve(root, '.ia/distributions'), { recursive: true });
  symlinkSync(resolve(root, 'elsewhere'), resolve(root, PENDING), LINK);
  expect(installation(link)).toMatchObject(distribution('corrupt-state', 'Installed path traverses a link/junction'));
});
it('reads a root that does not exist as no installation', () => {
  expect(installation(resolve(workspace(), 'absent'))).toBeUndefined();
});
it('resolves hosted-only lock pins without an installed generation or false restore-required error, while keeping release and digest refusals intact', () => {
  const root = workspace();
  const hosted = {
    kind: 'hosted' as const,
    id: 'inventarch/ia-studio-kit',
    version: '0.5.1',
    hosted: true as const,
    archive: 'c'.repeat(64),
    manifest: 'd'.repeat(64),
  };
  const lock = {
    formatVersion: 1 as const,
    engine: '^0.1.3',
    requests: [],
    packages: [],
    entries: [hosted],
  };
  put(root, '.ia/distributions.lock.json', canonicalDistributionJson(lock));
  expect(readInstalledGeneration(root)).toBeUndefined();
  expect(readHostedPins(root)).toEqual([hosted]);
  const handle = open(root, { cache: false });
  expect(handle.records().length).toBeGreaterThan(0);
  handle.close();

  // Incompatible 0.1.2 reader refuses hosted-only lock with engine-incompatible.
  expect(() => readHostedPins(root, PACKAGE_ENTRY_ENGINE_VERSION)).toThrow(/engine-incompatible.*ia >= 3\.9\.0/);

  // Corrupt or missing digest on hosted-only lock refuses with contract-invalid even without active.json.
  const corruptDigest = { ...lock, entries: [{ ...hosted, manifest: 'x' }] };
  put(root, '.ia/distributions.lock.json', JSON.stringify(corruptDigest));
  expect(() => readInstalledGeneration(root)).toThrow(/contract-invalid: Expected SHA-256/);
  expect(() => readHostedPins(root)).toThrow(/contract-invalid: Expected SHA-256/);

  // Package/release lock without active.json still requires restore.
  const withRelease = {
    formatVersion: 1 as const,
    engine: '^0.1.3',
    requests: [{ id: 'test/foundation', range: '^0.1.0' }],
    packages: [
      {
        id: 'test/foundation',
        version: '0.1.0',
        archive: 'a'.repeat(64),
        manifest: 'b'.repeat(64),
        location: `sha256:${'a'.repeat(64)}`,
        dependencies: [],
      },
    ],
    entries: [hosted],
  };
  put(root, '.ia/distributions.lock.json', canonicalDistributionJson(withRelease));
  expect(installation(root)).toMatchObject(
    distribution('restore-required', 'Portable lock has no active installation'),
  );
  expect(() => readHostedPins(root)).toThrow(/restore-required: Portable lock has no active installation/);
});
it.skipIf(process.platform === 'win32')(
  'refuses a FIFO or a socket as installation state without waiting for a writer, and throws a path through a file',
  async () => {
    const root = workspace(),
      state = resolve(root, PENDING),
      blocking = await blockingOpens();
    await fifo(state);
    expect(unread(root)).toMatchObject(unaliasedState);
    rmSync(state);
    await socket(root, state);
    expect(unread(root)).toMatchObject(unaliasedState);
    expect(blocking).toEqual([]);
    // ENOTDIR is thrown as the filesystem reports it.
    const through = workspace();
    put(through, '.ia/distributions', 'not a directory');
    expect(installation(through)).toMatchObject({
      code: 'ENOTDIR',
      message: `ENOTDIR: not a directory, lstat '${resolve(through, PENDING)}'`,
    });
  },
);
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'throws an unreadable installation file as its read fails, once its bound and link count admit it',
  () => {
    const root = workspace(),
      state = resolve(root, PENDING);
    put(root, PENDING, '{}');
    chmodSync(state, 0o000);
    expect(installation(root)).toMatchObject({
      code: 'EACCES',
      message: `EACCES: permission denied, open '${state}'`,
    });
    linkSync(state, resolve(root, 'second.json'));
    expect(installation(root)).toMatchObject(unaliasedState);
    const large = workspace(),
      oversized = resolve(large, PENDING);
    put(large, PENDING, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    chmodSync(oversized, 0o000);
    expect(installation(large)).toMatchObject(unaliasedState);
  },
);

it('reads at most one byte past installation state that grows while it is read, and refuses it', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = workspace(),
    state = resolve(root, PENDING);
  put(root, PENDING, '{}');
  let read = 0,
    calls = 0;
  vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
    const count = actual.readSync(...args);
    read += count;
    if (++calls === 1) appendFileSync(state, 'x'.repeat(1_000));
    return count;
  });
  expect(installation(root)).toMatchObject(distribution('corrupt-state', 'Installed file grew beyond limit'));
  expect(read).toBe(3);
});
it('refuses installation state that shrinks while it is read, before or after its bytes are read', async () => {
  const short = workspace();
  put(short, PENDING, '{}');
  await shrinkWhileRead(resolve(short, PENDING), 'before');
  expect(installation(short)).toMatchObject(unaliasedState);
  const cut = workspace();
  put(cut, PENDING, '{}');
  await shrinkWhileRead(resolve(cut, PENDING), 'after');
  expect(installation(cut)).toMatchObject(unaliasedState);
});
it('refuses installation state that gains a link while it is read, though the link is gone when its name is checked', async () => {
  const root = workspace();
  put(root, PENDING, '{}');
  await linkedWhileRead(resolve(root, PENDING), resolve(root, 'second.json'));
  expect(installation(root)).toMatchObject(unaliasedState);
});
it.skipIf(!constants.O_NOCTTY)(
  'opens installation state with the no-controlling-terminal flag where the platform has it',
  () => {
    const root = workspace(),
      state = resolve(root, PENDING);
    put(root, PENDING, '{}');
    vi.mocked(openSync).mockClear();
    expect(installation(root)).toMatchObject(
      distribution('recovery-required', 'Run explicit distribution recovery before reading'),
    );
    const flags = vi
      .mocked(openSync)
      .mock.calls.filter(([path]) => String(path) === state)
      .map(([, flags]) => Number(flags));
    // The flags every reader that opens a name before it judges it shares, so no open can drift from the others.
    expect(flags).toEqual([OPENED_READ_FLAGS]);
    expect(flags[0]! & constants.O_NOCTTY).toBe(constants.O_NOCTTY);
  },
);
it.skipIf(process.platform === 'win32')(
  'refuses installation state a link replaces after its path is checked, reading nothing through the link',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = workspace(),
      state = resolve(root, PENDING);
    put(root, PENDING, '{}');
    put(root, 'outside.json', '{}');
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === state) {
        actual.rmSync(state);
        actual.symlinkSync(resolve(root, 'outside.json'), state);
      }
      return actual.openSync(...args);
    });
    expect(unread(root)).toMatchObject(unaliasedState);
  },
);
it('throws a read error of opened installation state as it is', () => {
  const root = workspace();
  put(root, PENDING, '{}');
  vi.mocked(readSync).mockImplementation(() => {
    throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
  });
  expect(installation(root)).toMatchObject({ code: 'EIO', message: 'EIO: i/o error, read' });
});
it('refuses installation state whose name moves to another file while it is read', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = workspace(),
    state = resolve(root, PENDING);
  put(root, PENDING, '{}');
  vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
    const fd = actual.openSync(...args);
    if (String(args[0]) === state) {
      actual.renameSync(state, resolve(root, 'original.json'));
      actual.writeFileSync(state, '{}');
    }
    return fd;
  });
  expect(installation(root)).toMatchObject(unaliasedState);
});
it.skipIf(process.platform === 'win32')(
  'refuses installation state whose directory becomes a file while it is read, as a name that no longer names it',
  async () => {
    const root = workspace();
    put(root, PENDING, '{}');
    await directoryBecomesFile(resolve(root, '.ia/distributions'));
    expect(installation(root)).toMatchObject(unaliasedState);
  },
);
it('refuses installation state whose name names nothing, or another device, after the read', async () => {
  const gone = workspace();
  put(gone, PENDING, '{}');
  await vanishAtRecheck(resolve(gone, PENDING));
  expect(installation(gone)).toMatchObject(unaliasedState);
  const elsewhere = workspace();
  put(elsewhere, PENDING, '{}');
  await otherDevice(resolve(elsewhere, PENDING));
  expect(installation(elsewhere)).toMatchObject(unaliasedState);
});
it('closes the installation file it opens, when it reads it and when it refuses it', async () => {
  const root = workspace(),
    state = resolve(root, PENDING);
  put(root, PENDING, '{}');
  const opened = await descriptors(state);
  vi.mocked(closeSync).mockClear();
  expect(installation(root)).toMatchObject(
    distribution('recovery-required', 'Run explicit distribution recovery before reading'),
  );
  expect(closeSync).toHaveBeenCalledWith(opened.at(-1));
  linkSync(state, resolve(root, 'second.json'));
  vi.mocked(closeSync).mockClear();
  expect(installation(root)).toMatchObject(unaliasedState);
  expect(closeSync).toHaveBeenCalledWith(opened.at(-1));
  expect(opened).toHaveLength(2);
});

// A complete installed generation of one bundle holding one system, as an installation leaves it on disk.
const ACTIVE = '.ia/distributions/active.json',
  ARCHIVE = 'c'.repeat(64),
  STORE = `.ia/distributions/store/${ARCHIVE}`,
  SYSTEM_SOURCE = '.ia/src/systems/fixture-system/system.ia',
  SYSTEM_TEXT = '#! ia 1.0\n',
  ENGINE = `^${DISTRIBUTION_ENGINE_VERSION}`,
  /** A range this reader does not satisfy. */
  FUTURE_ENGINE = '^99.0.0';
const install = (
  root: string,
  change: { readonly manifest?: Record<string, unknown>; readonly lock?: Record<string, unknown> } = {},
) => {
  const manifest = decodeBundleManifest({
    formatVersion: 1,
    id: 'test/foundation',
    version: '0.1.0',
    distribution: 'workspace-system/binding/distribution/foundation-distribution',
    engine: ENGINE,
    language: ['1.0'],
    source: { repository: 'https://example.com/foundation', commit: 'a'.repeat(40), recipe: 'ustar-v1', epoch: 0 },
    license: 'UNLICENSED',
    description: 'Original test fixture',
    roots: ['workspace-system/binding/workspace/foundation-workspace'],
    systems: [
      { name: 'fixture-system', provider: 'example.test', version: '0.1.0', path: '.ia/src/systems/fixture-system' },
    ],
    dependencies: [],
    files: [
      { path: SYSTEM_SOURCE, bytes: Buffer.byteLength(SYSTEM_TEXT), sha256: sha256(SYSTEM_TEXT), role: 'source' },
    ],
    ...change.manifest,
  });
  const manifestText = canonicalDistributionJson(manifest),
    manifestDigest = sha256(manifestText);
  const lock = decodeDistributionLock({
    formatVersion: 1,
    engine: ENGINE,
    requests: [{ id: manifest.id, range: '^0.1.0' }],
    packages: [
      {
        id: manifest.id,
        version: manifest.version,
        archive: ARCHIVE,
        manifest: manifestDigest,
        location: `sha256:${ARCHIVE}`,
        dependencies: [],
      },
    ],
    ...change.lock,
  });
  const bundles = new Map([[manifest.id, { manifest, archiveDigest: ARCHIVE, manifestDigest }]]),
    inputs = deriveGenerationInputs(lock, bundles),
    workspaceText = installationWorkspace(lock, inputs, bundles)!,
    generation = generationDigest(lock, inputs, workspaceText),
    directory = `.ia/distributions/generations/${generation}`,
    lockText = canonicalDistributionJson(lock),
    pointerText = (counter: number): string =>
      canonicalDistributionJson(decodeActivationPointer({ formatVersion: 1, generation, previous: null, counter }));
  put(root, '.ia/distributions.lock.json', lockText);
  put(root, ACTIVE, pointerText(1));
  put(root, `${directory}/lock.json`, lockText);
  put(root, `${directory}/inputs.json`, canonicalDistributionJson(inputs));
  put(root, `${directory}/workspace.ia`, workspaceText);
  put(root, `${STORE}/distribution.json`, manifestText);
  put(root, `${STORE}/${SYSTEM_SOURCE}`, SYSTEM_TEXT);
  return { directory, generation, lockText, pointerText };
};
const extraGenerationFiles = distribution('corrupt-state', 'Extra generation files');
it('reads a complete installed generation with the exact text and placement of its sources', () => {
  const root = workspace(),
    { directory, generation } = install(root),
    read = installation(root) as InstalledGeneration;
  expect(read.pointer.generation).toBe(generation);
  expect(read.sources).toEqual([
    {
      path: `${STORE}/${SYSTEM_SOURCE}`,
      text: SYSTEM_TEXT,
      location: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
    },
    {
      path: `${directory}/workspace.ia`,
      text: '#! ia 1.0\n\n@workspace installed-distributions\n  meaning\n    says "The exact installed native distribution closure."\n    answers "Which distributions and systems are active?"\n  composition\n    systems [@system fixture-system]\n  relationships\n    uses @distribution foundation-distribution\n',
      location: { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' },
    },
  ]);
});
it('refuses a portable lock that differs from the lock of the active generation', () => {
  const root = workspace(),
    { lockText } = install(root);
  put(root, '.ia/distributions.lock.json', `${lockText}\n`);
  expect(installation(root)).toMatchObject(
    distribution('lock-drift', 'Portable lock differs from the active generation; restore explicitly'),
  );
});
it('refuses an extra file in the generation directory', () => {
  const root = workspace(),
    { directory } = install(root);
  put(root, `${directory}/extra.json`, '{}');
  expect(installation(root)).toMatchObject(extraGenerationFiles);
});
it('refuses a directory in the generation directory, though its name is one a platform writes as a file', () => {
  const root = workspace(),
    { directory } = install(root);
  mkdirSync(resolve(root, `${directory}/.DS_Store`));
  expect(installation(root)).toMatchObject(extraGenerationFiles);
});
it('refuses an unpinned dot file in a bundle that is not one a platform writes', () => {
  const root = workspace();
  install(root);
  put(root, `${STORE}/.hidden`, 'x');
  expect(installation(root)).toMatchObject(distribution('corrupt-state', 'Extra installed file: .hidden'));
});
it('refuses an installed path reached through another case of a directory name, on any volume', () => {
  const root = workspace();
  install(root);
  renameSync(resolve(root, '.ia/distributions/generations'), resolve(root, '.ia/distributions/Generations'));
  expect(installation(root)).toMatchObject(distribution('corrupt-state', 'Installed path has a case alias'));
});
it('refuses a lock whose engine range this reader does not satisfy', () => {
  const root = workspace();
  install(root, { lock: { engine: FUTURE_ENGINE } });
  expect(installation(root)).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    reason: 'engine-incompatible',
    message: expect.stringContaining(`Installation lock requires distribution engine ${FUTURE_ENGINE}`),
  });
});
it('refuses a bundle whose engine range this reader does not satisfy', () => {
  const root = workspace();
  install(root, { manifest: { engine: FUTURE_ENGINE } });
  expect(installation(root)).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    reason: 'engine-incompatible',
    message: expect.stringContaining(`Bundle test/foundation@0.1.0 requires distribution engine ${FUTURE_ENGINE}`),
  });
});
it('refuses a read during which the activation pointer is replaced', async () => {
  const root = workspace(),
    { directory, pointerText } = install(root);
  await replacedAtOpen(new Map([[resolve(root, `${directory}/inputs.json`), () => put(root, ACTIVE, pointerText(2))]]));
  expect(installation(root)).toMatchObject(
    distribution('recovery-required', 'Activation changed during read; reopen after transaction completion'),
  );
});
it('moves the revision with an activation that differs only in its counter', () => {
  const root = workspace(),
    { pointerText } = install(root),
    revision = (): string => {
      const db = open(root, { cache: false });
      try {
        return db.revision;
      } finally {
        db.close();
      }
    };
  const first = revision();
  put(root, ACTIVE, pointerText(2));
  expect(revision()).not.toBe(first);
});
it('gives an editor the generated installation workspace as read-only', () => {
  const root = workspace(),
    { directory } = install(root),
    editor = new EditorDatabase(root);
  try {
    expect(editor.current.sources.find((source) => source.path === `${directory}/workspace.ia`)).toMatchObject({
      origin: 'installed',
      location: { provenance: 'workspace' },
      writable: false,
    });
  } finally {
    editor.close();
  }
});

// Authored package source capture (`readInputs` with `authoredRoots`).
const CORPUS = '.ia/src/a.ia';
const corpusWorkspace = (): string => {
  const root = workspace();
  put(root, CORPUS, '#! ia 1.0\n# a\n');
  return root;
};
const corpus = (root: string): unknown => outcome(() => readInputs(root));
const corpusText = (root: string): string | undefined =>
  (corpus(root) as InputSnapshot).sources.find((source) => source.path === CORPUS)?.text;
const irregularSource = {
  code: 'IA-DB-SOURCE-UNAVAILABLE',
  message: `IA-DB-SOURCE-UNAVAILABLE: Cannot read exact UTF-8 source ${CORPUS}: not a regular file`,
};
it('reads a corpus source through the descriptor it opens, and closes it when it reads it and when its read fails', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = corpusWorkspace(),
    file = resolve(root, CORPUS),
    opened = await descriptors(file);
  expect(corpusText(root)).toBe('#! ia 1.0\n# a\n');
  expect(opened).toHaveLength(1);
  expect(readFileSync).toHaveBeenCalledWith(opened[0]);
  expect(vi.mocked(readFileSync).mock.calls.filter(([path]) => String(path) === file)).toEqual([]);
  expect(closeSync).toHaveBeenCalledWith(opened[0]);
  // A read of that descriptor fails; the walk refuses it as it refuses any failed read.
  vi.mocked(readFileSync).mockImplementation((...args: Parameters<typeof readFileSync>) => {
    if (args[0] === opened.at(-1)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    return actual.readFileSync(...args);
  });
  vi.mocked(closeSync).mockClear();
  expect(corpus(root)).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    message: `IA-DB-SOURCE-UNAVAILABLE: Cannot read exact UTF-8 source ${CORPUS}: Error: EIO: i/o error, read`,
  });
  expect(opened).toHaveLength(2);
  expect(closeSync).toHaveBeenCalledWith(opened[1]);
});
it('refuses a corpus source a directory replaces after it is listed, and closes what it opened', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = corpusWorkspace(),
    file = resolve(root, CORPUS);
  // The name is replaced as the walk opens it, after the listing and safePath judged it a regular file.
  const { opened } = await replacedAtOpen(
    new Map([
      [
        file,
        () => {
          actual.rmSync(file);
          actual.mkdirSync(file);
        },
      ],
    ]),
  );
  vi.mocked(closeSync).mockClear();
  expect(corpus(root)).toMatchObject(irregularSource);
  expect(opened.get(file)).toEqual(expect.any(Number));
  expect(closeSync).toHaveBeenCalledWith(opened.get(file));
});
it.skipIf(process.platform === 'win32')(
  'refuses a corpus source a FIFO or a socket replaces after it is listed, without waiting for a writer',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const pipe = corpusWorkspace(),
      socketed = corpusWorkspace(),
      piped = resolve(pipe, CORPUS),
      socketName = resolve(socketed, CORPUS);
    await fifo(resolve(pipe, 'pipe'));
    await socket(socketed, resolve(socketed, 'socket'));
    // Each name is replaced as the walk opens it, after the listing and safePath judged it a regular file.
    const replacements = new Map([
        [piped, () => actual.renameSync(resolve(pipe, 'pipe'), piped)],
        [socketName, () => actual.renameSync(resolve(socketed, 'socket'), socketName)],
      ]),
      { blocking, opened } = await replacedAtOpen(replacements);
    vi.mocked(closeSync).mockClear();
    expect(corpus(pipe)).toMatchObject(irregularSource);
    expect(opened.get(piped)).toEqual(expect.any(Number));
    expect(closeSync).toHaveBeenCalledWith(opened.get(piped));
    // A socket does not open, so it leaves no descriptor to close.
    expect(corpus(socketed)).toMatchObject(irregularSource);
    expect(opened.has(socketName)).toBe(false);
    expect(replacements.size).toBe(0);
    expect(blocking).toEqual([]);
  },
);
it.skipIf(process.platform === 'win32')(
  'refuses a corpus source a link replaces after it is listed, without following it',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = corpusWorkspace(),
      file = resolve(root, CORPUS);
    put(root, 'outside.ia', '#! ia 1.0\n# outside\n');
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === file && !actual.lstatSync(file).isSymbolicLink()) {
        actual.rmSync(file);
        actual.symlinkSync(resolve(root, 'outside.ia'), file);
      }
      return actual.openSync(...args);
    });
    expect(corpus(root)).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      message: `IA-DB-PATH-UNSAFE: Source alias is not admitted: ${CORPUS}`,
    });
    expect(actual.lstatSync(file).isSymbolicLink()).toBe(true);
  },
);
/** On Linux the walk asks the descriptor which file it holds (`/proc/self/fd`). */
const SAYS_WHAT_IT_HOLDS = Boolean(constants.O_NOFOLLOW) && process.platform === 'linux';
it.runIf(SAYS_WHAT_IT_HOLDS)(
  'keeps the bytes of a corpus source whose name passes to another file once it is opened, where the open refuses links',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = corpusWorkspace(),
      file = resolve(root, CORPUS),
      other = resolve(root, 'other.ia');
    put(root, 'other.ia', '#! ia 1.0\n# other\n');
    // The descriptor still holds the file opened inside the workspace, so the walk keeps what it read, as before.
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]) === file && actual.existsSync(other)) actual.renameSync(other, file);
      return fd;
    });
    expect(corpus(root)).toMatchObject({
      sources: expect.arrayContaining([expect.objectContaining({ path: CORPUS, text: '#! ia 1.0\n# a\n' })]),
    });
    expect(actual.readFileSync(file, 'utf8')).toBe('#! ia 1.0\n# other\n');
  },
);
it.runIf(SAYS_WHAT_IT_HOLDS)('keeps the bytes of a corpus source removed once it is opened', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = corpusWorkspace(),
    file = resolve(root, CORPUS);
  vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
    const fd = actual.openSync(...args);
    if (String(args[0]) === file && actual.existsSync(file)) actual.rmSync(file);
    return fd;
  });
  expect(corpus(root)).toMatchObject({
    sources: expect.arrayContaining([expect.objectContaining({ path: CORPUS, text: '#! ia 1.0\n# a\n' })]),
  });
  expect(actual.existsSync(file)).toBe(false);
});
it.runIf(SAYS_WHAT_IT_HOLDS)(
  'refuses as changed a corpus source whose name passes to another file once it is opened, when the descriptor cannot say what it holds',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = corpusWorkspace(),
      file = resolve(root, CORPUS),
      other = resolve(root, 'other.ia');
    put(root, 'other.ia', '#! ia 1.0\n# other\n');
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]) === file && actual.existsSync(other)) actual.renameSync(other, file);
      return fd;
    });
    // A Linux without /proc answers as a platform that cannot say which file a descriptor holds.
    vi.mocked(readlinkSync).mockImplementation((...args: Parameters<typeof readlinkSync>) => {
      if (String(args[0]).startsWith('/proc/self/fd/')) throw new Error('ENOENT: no /proc');
      return actual.readlinkSync(...args);
    });
    expect(corpus(root)).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      message: `IA-DB-SOURCE-CHANGED: Source replaced during read: ${CORPUS}`,
    });
  },
);
it.runIf(Boolean(constants.O_NOFOLLOW) && process.platform !== 'linux')(
  'refuses as changed a corpus source whose name passes to another file once it is opened, where the platform cannot say which file a descriptor holds',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = corpusWorkspace(),
      file = resolve(root, CORPUS),
      other = resolve(root, 'other.ia');
    put(root, 'other.ia', '#! ia 1.0\n# other\n');
    // Without a descriptor's path the walk cannot tell this from a folder swapped away and back, so it refuses, as Windows does.
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]) === file && actual.existsSync(other)) actual.renameSync(other, file);
      return fd;
    });
    expect(corpus(root)).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      message: `IA-DB-SOURCE-CHANGED: Source replaced during read: ${CORPUS}`,
    });
    expect(actual.readFileSync(file, 'utf8')).toBe('#! ia 1.0\n# other\n');
  },
);
it.skipIf(!constants.O_NOCTTY)(
  'opens a corpus source with the no-controlling-terminal flag where the platform has it',
  () => {
    const root = corpusWorkspace(),
      file = resolve(root, CORPUS);
    vi.mocked(openSync).mockClear();
    expect(corpusText(root)).toBe('#! ia 1.0\n# a\n');
    const flags = vi
      .mocked(openSync)
      .mock.calls.filter(([path]) => String(path) === file)
      .map(([, flags]) => Number(flags));
    expect(flags).toEqual([OPENED_READ_FLAGS]);
    expect(flags[0]! & constants.O_NOCTTY).toBe(constants.O_NOCTTY);
  },
);
const PACKAGE = 'packages/example',
  RECORDS = `${PACKAGE}/.ia/src/systems/demo/records`,
  SOURCE = `${RECORDS}/a.ia`;
const packageWorkspace = (): string => {
  const root = workspace();
  put(root, '.ia/src/systems/demo/system.ia', '#! ia 1.0\n');
  put(root, SOURCE, '#! ia 1.0\n');
  return root;
};
const captured = (root: string): unknown => outcome(() => readInputs(root, { authoredRoots: [PACKAGE] }));
const packaged = (root: string): readonly string[] =>
  (captured(root) as InputSnapshot).sources.map((s) => s.path).filter((path) => path.startsWith(`${PACKAGE}/`));
it('captures a package source of at most 1 MiB with one name, walks a directory, and refuses a link, a second name or more bytes', () => {
  const bounded = packageWorkspace();
  put(bounded, SOURCE, '#'.repeat(1048576));
  expect((captured(bounded) as InputSnapshot).sources.find((s) => s.path === SOURCE)?.text).toHaveLength(1048576);
  put(bounded, SOURCE, '#'.repeat(1048577));
  vi.mocked(readSync).mockClear();
  expect(captured(bounded)).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    message: 'IA-DB-SOURCE-UNAVAILABLE: Authored package source capture limit exceeded',
  });
  // The bound is met before any byte is read.
  expect(readSync).not.toHaveBeenCalled();
  const named = packageWorkspace();
  linkSync(resolve(named, SOURCE), resolve(named, 'second.ia'));
  vi.mocked(readSync).mockClear();
  expect(captured(named)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Hard-linked package source: ${SOURCE}`,
  });
  expect(readSync).not.toHaveBeenCalled();
  const folder = packageWorkspace();
  put(folder, `${RECORDS}/folder.ia/b.ia`, '#! ia 1.0\n');
  expect(packaged(folder)).toEqual([SOURCE, `${RECORDS}/folder.ia/b.ia`]);
  // A link is refused by its listed type, at the leaf or on the way, and never followed.
  const leaf = packageWorkspace();
  mkdirSync(resolve(leaf, 'elsewhere'));
  symlinkSync(resolve(leaf, 'elsewhere'), resolve(leaf, `${RECORDS}/b.ia`), LINK);
  expect(captured(leaf)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Nested root or alias: ${RECORDS}/b.ia`,
  });
  const way = packageWorkspace();
  renameSync(resolve(way, RECORDS), resolve(way, 'elsewhere'));
  symlinkSync(resolve(way, 'elsewhere'), resolve(way, RECORDS), LINK);
  expect(captured(way)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Nested root or alias: ${RECORDS}`,
  });
});
it.skipIf(process.platform === 'win32')(
  'refuses a FIFO or a socket among package sources by its listed type, opening neither',
  async () => {
    const root = packageWorkspace(),
      blocking = await blockingOpens();
    await fifo(resolve(root, `${RECORDS}/f.ia`));
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      message: `IA-DB-PATH-UNSAFE: Nonregular package source: ${RECORDS}/f.ia`,
    });
    rmSync(resolve(root, `${RECORDS}/f.ia`));
    await socket(root, resolve(root, `${RECORDS}/s.ia`));
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      message: `IA-DB-PATH-UNSAFE: Nonregular package source: ${RECORDS}/s.ia`,
    });
    expect(blocking).toEqual([]);
  },
);
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'refuses an unreadable package source as its open fails, once its link count and bound admit it',
  () => {
    const root = packageWorkspace(),
      file = resolve(root, SOURCE);
    chmodSync(file, 0o000);
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-SOURCE-UNAVAILABLE',
      message: `IA-DB-SOURCE-UNAVAILABLE: Source discovery failed in ${root}: Error: EACCES: permission denied, open '${file}'`,
    });
    linkSync(file, resolve(root, 'second.ia'));
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-PATH-UNSAFE',
      message: `IA-DB-PATH-UNSAFE: Hard-linked package source: ${SOURCE}`,
    });
    const large = packageWorkspace(),
      oversized = resolve(large, SOURCE);
    put(large, SOURCE, '#'.repeat(1048577));
    chmodSync(oversized, 0o000);
    expect(captured(large)).toMatchObject({
      code: 'IA-DB-SOURCE-UNAVAILABLE',
      message: 'IA-DB-SOURCE-UNAVAILABLE: Authored package source capture limit exceeded',
    });
  },
);
it('refuses a package source removed after it is listed, as the lstat of its name finds it missing', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = packageWorkspace(),
    file = resolve(root, SOURCE);
  let removed = false;
  vi.mocked(lstatSync).mockImplementation((...args: Parameters<typeof lstatSync>) => {
    const stat = actual.lstatSync(...args);
    // The walk's own lstat of the listed name (safePath) still finds the file; after it, the file is gone.
    if (!removed && String(args[0]) === file) {
      removed = true;
      actual.rmSync(file);
    }
    return stat;
  });
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Source discovery failed in ${root}: Error: ENOENT: no such file or directory, lstat '${file}'`,
  });
});
it('reads at most one byte past a package source that grows while it is read, and refuses it as changed', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = packageWorkspace(),
    file = resolve(root, SOURCE);
  let read = 0,
    calls = 0;
  vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
    const count = actual.readSync(...args);
    read += count;
    if (++calls === 1) appendFileSync(file, 'x'.repeat(1_000));
    return count;
  });
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Package source changed during read: ${SOURCE}`,
  });
  expect(read).toBe('#! ia 1.0\n'.length + 1);
});
it('refuses a package source that shrinks while it is read, before or after its bytes are read, though its times do not show it', async () => {
  const changed = {
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Package source changed during read: ${SOURCE}`,
  };
  await coarseTimes();
  const short = packageWorkspace();
  await shrinkWhileRead(resolve(short, SOURCE), 'before');
  expect(captured(short)).toMatchObject(changed);
  const cut = packageWorkspace();
  await shrinkWhileRead(resolve(cut, SOURCE), 'after');
  expect(captured(cut)).toMatchObject(changed);
});
it('refuses a package source whose name stops naming the file that is read', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = packageWorkspace(),
    file = resolve(root, SOURCE);
  // Every lstat of the name reports another file than the one an open of it reads.
  vi.mocked(lstatSync).mockImplementation((...args: Parameters<typeof lstatSync>) => {
    const stat = actual.lstatSync(...args);
    if (stat === undefined || String(args[0]) !== file) return stat;
    return Object.assign(stat, { ino: typeof stat.ino === 'bigint' ? stat.ino + 1n : stat.ino + 1 });
  });
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Package source replaced during read: ${SOURCE}`,
  });
});
it.skipIf(process.platform === 'win32')(
  'refuses a package source a FIFO replaces after it is listed, without waiting for a writer',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = packageWorkspace(),
      file = resolve(root, SOURCE),
      pipe = resolve(root, 'pipe');
    await fifo(pipe);
    const blocking = await blockingOpens((path) => {
      if (path === file && actual.existsSync(pipe)) actual.renameSync(pipe, file);
    });
    vi.mocked(readSync).mockClear();
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      message: `IA-DB-SOURCE-CHANGED: Package source replaced during read: ${SOURCE}`,
    });
    expect(blocking).toEqual([]);
    expect(readSync).not.toHaveBeenCalled();
  },
);
it.skipIf(process.platform === 'win32')(
  'refuses a package source a link replaces after it is listed, reading nothing through the link',
  async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const root = packageWorkspace(),
      file = resolve(root, SOURCE);
    put(root, 'outside.ia', '#! ia 1.0\n# outside\n');
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof openSync>) => {
      if (String(args[0]) === file) {
        actual.rmSync(file);
        actual.symlinkSync(resolve(root, 'outside.ia'), file);
      }
      return actual.openSync(...args);
    });
    vi.mocked(readSync).mockClear();
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      message: `IA-DB-SOURCE-CHANGED: Package source replaced during read: ${SOURCE}`,
    });
    expect(readSync).not.toHaveBeenCalled();
  },
);
it.skipIf(process.platform === 'win32')(
  'refuses a package source whose directory becomes a file while it is read, as replaced',
  async () => {
    const root = packageWorkspace();
    await directoryBecomesFile(resolve(root, RECORDS));
    expect(captured(root)).toMatchObject({
      code: 'IA-DB-SOURCE-CHANGED',
      message: `IA-DB-SOURCE-CHANGED: Package source replaced during read: ${SOURCE}`,
    });
  },
);
it('refuses a package source whose name names nothing, or another device, after the read', async () => {
  const replaced = {
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Package source replaced during read: ${SOURCE}`,
  };
  const gone = packageWorkspace();
  await vanishAtRecheck(resolve(gone, SOURCE));
  expect(captured(gone)).toMatchObject(replaced);
  const elsewhere = packageWorkspace();
  await otherDevice(resolve(elsewhere, SOURCE));
  expect(captured(elsewhere)).toMatchObject(replaced);
});
it('closes each package source it opens, when it captures it and when it refuses it', async () => {
  const root = packageWorkspace(),
    file = resolve(root, SOURCE);
  const opened = await descriptors(file);
  vi.mocked(closeSync).mockClear();
  expect(packaged(root)).toEqual([SOURCE]);
  expect(closeSync).toHaveBeenCalledWith(opened.at(-1));
  linkSync(file, resolve(root, 'second.ia'));
  vi.mocked(closeSync).mockClear();
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Hard-linked package source: ${SOURCE}`,
  });
  expect(closeSync).toHaveBeenCalledWith(opened.at(-1));
  expect(opened).toHaveLength(2);
});
it('refuses a package source rewritten in place with as many bytes while it is read, as changed', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = packageWorkspace(),
    file = resolve(root, SOURCE);
  // An old modification time, so the rewrite stamps another one whatever the clock's resolution.
  utimesSync(file, new Date(2000, 0, 1), new Date(2000, 0, 1));
  let calls = 0;
  vi.mocked(readSync).mockImplementation((...args: Parameters<typeof readSync>) => {
    const count = actual.readSync(...args);
    if (++calls === 1) actual.writeFileSync(file, '#! ia 2.0\n');
    return count;
  });
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-SOURCE-CHANGED',
    message: `IA-DB-SOURCE-CHANGED: Package source changed during read: ${SOURCE}`,
  });
});
const selecting = (root: string, ...authoredRoots: string[]): unknown =>
  outcome(() => readInputs(root, { authoredRoots }));
const unsafeRoots = {
  code: 'IA-DB-PATH-UNSAFE',
  message: 'IA-DB-PATH-UNSAFE: Authored package roots must be distinct nonoverlapping portable directories outside .ia',
};
it('refuses a package root under a dot directory, though the same package is admitted elsewhere', () => {
  const root = packageWorkspace();
  put(root, `vendor/${SOURCE}`, '#! ia 1.0\n');
  put(root, `.vendor/${SOURCE}`, '#! ia 1.0\n');
  expect((selecting(root, `vendor/${PACKAGE}`) as InputSnapshot).sources.map((s) => s.path)).toContain(
    `vendor/${SOURCE}`,
  );
  expect(selecting(root, `.vendor/${PACKAGE}`)).toMatchObject(unsafeRoots);
});
it('refuses nested package roots, each of which is admitted alone', () => {
  const root = packageWorkspace(),
    child = `${PACKAGE}/child`;
  put(root, `${child}/.ia/src/systems/demo/records/b.ia`, '#! ia 1.0\n');
  expect(selecting(root, PACKAGE)).toMatchObject({ authoredRoots: [PACKAGE] });
  expect(selecting(root, child)).toMatchObject({ authoredRoots: [child] });
  expect(selecting(root, PACKAGE, child)).toMatchObject(unsafeRoots);
});
it('takes 1000 package roots and refuses one more', () => {
  const roots = (count: number): readonly string[] =>
    Array.from({ length: count }, (_, index) => `packages/p${String(index).padStart(4, '0')}`);
  expect(inputOptions({ authoredRoots: roots(1000) }).authoredRoots).toHaveLength(1000);
  expect(outcome(() => inputOptions({ authoredRoots: roots(1001) }))).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: 'IA-DB-PATH-UNSAFE: At most 1000 authored package roots are supported',
  });
});
it('refuses a package source tree entry other than systems, even one that holds no source', () => {
  const root = packageWorkspace();
  put(root, `${PACKAGE}/.ia/src/notes/readme.md`, 'notes\n');
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Package sources must be instances under root-owned systems: ${PACKAGE}/.ia/src`,
  });
});
it('refuses a package that carries its own system declaration, though the root declares that system', () => {
  const root = packageWorkspace(),
    declaration = `${PACKAGE}/.ia/src/systems/demo/system.ia`;
  put(root, declaration, '#! ia 1.0\n');
  expect(captured(root)).toMatchObject({
    code: 'IA-DB-PATH-UNSAFE',
    message: `IA-DB-PATH-UNSAFE: Package instance lacks a root-owned system declaration: ${declaration}`,
  });
});
