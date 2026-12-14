/**
 * Workspace identity: two paths name one workspace only when they are physically one directory. The probe stands in for
 * volumes this machine does not have, so each case runs on every platform; the real-volume cases say which they need.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realWorkspaceRoot, sameWorkspace, workspaceKey } from '../src/method/index.js';
import type { IdentityProbe } from '../src/method/index.js';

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
    expect(sameWorkspace(proj, join(dir, 'missing', '..', 'proj'))).toBe(true);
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
