/**
 * Workspace identity: two paths name one workspace only when they are physically one directory. The probe stands in for
 * volumes this machine does not have, so each case runs on every platform; the real-volume cases say which they need.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readRegistry,
  realWorkspaceRoot,
  registerWorkspace,
  resolveMethod,
  resolveRegistered,
  sameWorkspace,
  workspaceKey,
} from '../src/method/index.js';
import type { IdentityProbe, MethodRequest } from '../src/method/index.js';

let dir: string;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ia-identity-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Entry = { readonly ino: bigint; readonly real?: string; readonly file?: true };
/** A volume holding exactly `entries`; any other path does not exist. */
const volume = (entries: Readonly<Record<string, Entry>>): IdentityProbe => ({
  real(path) {
    const entry = entries[path];
    if (entry === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return entry.real ?? path;
  },
  stat(path) {
    const entry = entries[path];
    return entry && { dev: 1n, ino: entry.ino, isDirectory: () => entry.file !== true };
  },
});
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('sameWorkspace', () => {
  it('accepts two spellings of one directory and a link to it', () => {
    const probe = volume({ '/v/proj': { ino: 7n }, '/v/PROJ': { ino: 7n, real: '/v/proj' } });
    expect(sameWorkspace('/v/proj', '/v/PROJ', probe)).toBe(true);
    const proj = join(dir, 'proj');
    mkdirSync(proj);
    symlinkSync(proj, join(dir, 'link'), 'junction');
    expect(sameWorkspace(proj, join(dir, 'link'))).toBe(true);
  });
  it('keeps two directories apart, also when their names differ only by case', () => {
    const probe = volume({ '/v/proj': { ino: 7n }, '/v/Proj': { ino: 8n } });
    expect(sameWorkspace('/v/proj', '/v/Proj', probe)).toBe(false);
    for (const name of ['a', 'b']) mkdirSync(join(dir, name));
    expect(sameWorkspace(join(dir, 'a'), join(dir, 'b'))).toBe(false);
  });
  it('is false for a missing path, even compared with itself, and for a file', () => {
    const missing = join(dir, 'missing'),
      file = join(dir, 'file');
    writeFileSync(file, '');
    expect(sameWorkspace(missing, missing)).toBe(false);
    expect(sameWorkspace(dir, missing)).toBe(false);
    expect(sameWorkspace(file, file)).toBe(false);
  });
  it.each([0n, 2n ** 64n - 1n])('compares exact real paths where the volume reports inode %s', (ino) => {
    const probe = volume({
      '/v/proj': { ino },
      '/v/Proj': { ino },
      '/v/link': { ino, real: '/v/proj' },
    });
    expect(sameWorkspace('/v/proj', '/v/link', probe)).toBe(true);
    expect(sameWorkspace('/v/proj', '/v/Proj', probe)).toBe(false);
  });
  it('is false when the real path or the stat cannot be read', () => {
    const fail = (): never => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    const probe = volume({ '/v/proj': { ino: 7n } });
    expect(sameWorkspace('/v/proj', '/v/proj', { ...probe, real: fail })).toBe(false);
    expect(sameWorkspace('/v/proj', '/v/proj', { ...probe, stat: fail })).toBe(false);
    expect(sameWorkspace('/v/proj', '/v/proj', { ...probe, stat: () => undefined })).toBe(false);
  });
});

describe('realWorkspaceRoot', () => {
  it('returns the real path of a directory reached through a link', () => {
    mkdirSync(join(dir, 'proj'));
    symlinkSync(join(dir, 'proj'), join(dir, 'link'), 'junction');
    expect(realWorkspaceRoot(join(dir, 'link'))).toBe(join(dir, 'proj'));
  });
  it('refuses a missing path and a file', () => {
    writeFileSync(join(dir, 'file'), '');
    for (const name of ['missing', 'file'])
      expect(thrown(() => realWorkspaceRoot(join(dir, name)))).toMatchObject({ code: 'IA-CORE-ROOT-UNAVAILABLE' });
  });
});

it('keys a workspace by the first 16 hex of the SHA-256 of its canonical root', () => {
  expect(workspaceKey('/v/proj')).toBe(createHash('sha256').update('/v/proj', 'utf8').digest('hex').slice(0, 16));
  expect(workspaceKey('/v/proj')).toMatch(/^[0-9a-f]{16}$/);
  expect(workspaceKey('/v/Proj')).not.toBe(workspaceKey('/v/proj'));
});

describe('resolveRegistered', () => {
  const home = (): string => join(dir, 'home');
  /** The registry file as an earlier release or another tool may have written it. */
  const rows = (...roots: string[]): void => {
    mkdirSync(home(), { recursive: true });
    writeFileSync(
      join(home(), 'workspace-locations.json'),
      JSON.stringify({
        format: 'ia-workspace-locations-2',
        workspaces: roots.map((root, i) => ({ id: `w${i}`, root, added: '2026-01-01T00:00:00.000Z' })),
      }),
    );
  };
  const at = (name: string): string => join(dir, name);
  const unregistered = { code: 'IA-CORE-ROOT-UNREGISTERED' };

  it('refuses an unregistered directory whose spelling differs from a row or the launch root only by case', () => {
    const probe = volume({
      [at('launch')]: { ino: 1n },
      [at('Launch')]: { ino: 2n },
      [at('proj')]: { ino: 3n },
      [at('Proj')]: { ino: 4n },
    });
    rows(at('proj'));
    expect(resolveRegistered(home(), at('launch'), at('proj'), probe)).toBe(at('proj'));
    expect(resolveRegistered(home(), at('launch'), at('launch'), probe)).toBe(at('launch'));
    for (const name of ['Proj', 'Launch'])
      expect(thrown(() => resolveRegistered(home(), at('launch'), at(name), probe))).toMatchObject(unregistered);
  });
  it('returns the registered path that was compared, though its link is retargeted afterwards', () => {
    rows(at('link'));
    const targets = [at('one'), at('two')];
    const base = volume({ [at('one')]: { ino: 1n }, [at('two')]: { ino: 2n } });
    let reads = 0;
    const probe: IdentityProbe = {
      ...base,
      real: (path) => (path === at('link') ? targets[Math.min(reads++, 1)]! : base.real(path)),
    };
    expect(resolveRegistered(home(), at('launch'), at('one'), probe)).toBe(at('one'));
    expect(reads).toBe(1);
  });
  it('does not match a directory replaced after the requested path was resolved', () => {
    rows(at('proj'));
    let ino = 1n;
    const base = volume({ [at('proj')]: { ino: 1n } });
    const probe: IdentityProbe = {
      ...base,
      stat: () => ({ dev: 1n, ino: ino++, isDirectory: () => true }),
    };
    expect(thrown(() => resolveRegistered(home(), at('launch'), at('proj'), probe))).toMatchObject(unregistered);
  });
  it('skips a row whose folder is gone, and refuses that folder though its spelling is listed', () => {
    mkdirSync(at('kept'));
    rows(at('gone'), at('kept'));
    expect(resolveRegistered(home(), at('launch'), at('kept'))).toBe(at('kept'));
    expect(thrown(() => resolveRegistered(home(), at('launch'), at('gone')))).toMatchObject(unregistered);
  });
  describe('on Windows, at a share or device no candidate is on', () => {
    /** A volume that answers any path, and records whether it was asked. */
    const asked: string[] = [];
    const probe: IdentityProbe = {
      real: (path) => (asked.push(path), path.toLowerCase()),
      stat: (path) => (asked.push(path), { dev: 1n, ino: 7n, isDirectory: () => true }),
    };
    beforeEach(() => void asked.splice(0));

    it.each([
      '\\\\evil\\share',
      '\\\\evil\\share\\ws',
      '//evil/share/ws',
      '\\/evil\\share',
      '\\\\evil',
      '\\\\good\\other\\ws',
      '\\\\?\\UNC\\evil\\share\\ws',
      '//?/unc/evil/share',
      '\\\\.\\UNC\\evil\\share',
      '\\??\\UNC\\evil\\share',
      '\\\\?\\C:\\ws',
      '\\\\.\\C:\\ws',
      '\\\\.\\pipe\\name',
      '\\\\good\\share\\..\\..\\evil\\share',
      '\\\\?\\UNC\\good\\share\\..\\..\\evil\\share',
    ])('refuses %s without looking up any path', (requested) => {
      rows('//good/share/ws');
      expect(thrown(() => resolveRegistered(home(), 'C:\\ws', requested, probe, 'win32'))).toMatchObject(unregistered);
      expect(asked).toEqual([]);
    });
    it.each([
      ['//kgood/share/ws', '\\\\\u212Agood\\share\\ws'],
      ['//caf\u00e9/share/ws', '\\\\CAF\u00c9\\share\\ws'],
    ])('folds only ASCII letters: a row on %s does not admit %s, and nothing is looked up', (row, requested) => {
      rows(row);
      expect(thrown(() => resolveRegistered(home(), 'C:\\ws', requested, probe, 'win32'))).toMatchObject(unregistered);
      expect(asked).toEqual([]);
    });
    it('looks up a share the launch root or a row is on, in any case or prefix, and a drive path', () => {
      rows('//good/share/ws');
      for (const [launch, requested] of [
        ['C:\\ws', '\\\\GOOD\\Share\\ws'],
        ['C:\\ws', '\\\\?\\UNC\\good\\share\\ws'],
        ['\\\\other\\share\\ws', '\\\\Other\\share\\ws'],
        ['\\\\?\\C:\\ws', '\\\\?\\c:\\ws'],
        ['C:\\ws', 'D:\\ws'],
      ] as const) {
        asked.splice(0);
        expect(resolveRegistered(home(), launch, requested, probe, 'win32')).toBe(launch.toLowerCase());
        expect(asked[0]).toBe(requested);
      }
    });
    it('is a local path elsewhere, where two leading slashes name no share', () => {
      rows();
      expect(resolveRegistered(home(), '/ws', '//ws', probe, 'linux')).toBe('/ws');
    });
  });
});

describe('registerWorkspace', () => {
  it('stores the real path of an existing folder and the resolved path of an absent one', () => {
    const home = join(dir, 'home');
    mkdirSync(join(dir, 'proj'));
    symlinkSync(join(dir, 'proj'), join(dir, 'link'), 'junction');
    registerWorkspace(home, { id: 'proj', root: join(dir, 'link') });
    registerWorkspace(home, { id: 'later', root: join(dir, 'later') });
    expect(readRegistry(home).workspaces.map((row) => row.root)).toEqual([join(dir, 'proj'), join(dir, 'later')]);
  });
  it('refuses a root inside the IA home reached through a link, and writes nothing', () => {
    const home = join(dir, 'home');
    mkdirSync(join(home, 'inner'), { recursive: true });
    symlinkSync(home, join(dir, 'link'), 'junction');
    for (const root of [join(dir, 'link'), join(dir, 'link', 'inner'), join(dir, 'link', 'absent')])
      expect(() => registerWorkspace(home, { id: 'x', root })).toThrow(/inside the IA home/);
    expect(existsSync(join(home, 'workspace-locations.json'))).toBe(false);
  });
  it('refuses an absent root behind a link that leads nowhere, which could later lead into the IA home', () => {
    const home = join(dir, 'home');
    mkdirSync(home);
    symlinkSync(join(home, 'ws'), join(dir, 'dangling'), 'junction');
    for (const root of [join(dir, 'dangling'), join(dir, 'dangling', 'below')])
      expect(thrown(() => registerWorkspace(home, { id: 'x', root }))).toMatchObject({ code: 'IA-CORE-USAGE' });
    expect(existsSync(join(home, 'workspace-locations.json'))).toBe(false);
  });
  it('refuses a link loop, and a path through one, with a method refusal', () => {
    const home = join(dir, 'home');
    symlinkSync(join(dir, 'loop'), join(dir, 'loop'), 'junction');
    for (const root of [join(dir, 'loop'), join(dir, 'loop', 'below')])
      expect(thrown(() => registerWorkspace(home, { id: 'x', root }))).toMatchObject({ code: 'IA-CORE-USAGE' });
    expect(existsSync(home)).toBe(false);
  });
});

describe('resolveMethod at a folder below a workspace', () => {
  const resolveAt = (root: string, extra: Partial<MethodRequest>): unknown =>
    thrown(() =>
      resolveMethod(
        { entry: 'work', activity: 'task', root, ...extra },
        {
          kits: { home: null },
          restore: {
            select: () => {
              throw new Error('a refused resolve restores nothing');
            },
            apply: () => {
              throw new Error('a refused resolve restores nothing');
            },
          },
          env: { IA_HOME: join(dir, 'home') },
        },
      ),
    );
  it('uses the workspace above by default, and only the root itself when asked for exactly that root', () => {
    const below = join(dir, 'ws', 'sub');
    mkdirSync(join(dir, 'ws', '.ia', 'src'), { recursive: true });
    mkdirSync(below);
    expect(resolveAt(below, {})).toMatchObject({ code: 'IA-CORE-NO-METHOD' });
    expect(resolveAt(below, { workspace: 'nearest' })).toMatchObject({ code: 'IA-CORE-NO-METHOD' });
    expect(resolveAt(below, { workspace: 'exact' })).toMatchObject({ code: 'IA-CORE-NO-WORKSPACE' });
    expect(resolveAt(join(dir, 'ws'), { workspace: 'exact' })).toMatchObject({ code: 'IA-CORE-NO-METHOD' });
  });
});
