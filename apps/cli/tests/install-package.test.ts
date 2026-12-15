import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { HOST_TREE_LIMITS, packTree } from '@inventarch/distribution/ustar';
import { boundedOperatorFile } from '../src/kits-package.js';
import { initialized } from './host-fixture.js';
import { run, scratch } from './workspace-fixture.js';

/**
 * `ia install --package` and `ia restore` of an npm package of kits (contract C7b, ia-kb `dec-133`). The package is the
 * local stand-in in `fixtures/kits-package` (provenance in its PROVENANCE.json): its package.json and the real IA archive
 * of the ia-kb kit 0.9.0, packed here into an npm-style tarball. `IA_NPM` runs tests/fake-npm.mjs instead of npm: it
 * answers `npm view` from `FAKE_NPM_VIEW` and `npm cache add` by copying the tarball into `FAKE_NPM_CACHE`'s
 * content-addressed store, where the CLI looks for it by the package's integrity.
 */
const FIXTURE = fileURLToPath(new URL('./fixtures/kits-package/', import.meta.url));
const FAKE_NPM = fileURLToPath(new URL('./fake-npm.mjs', import.meta.url));
const manifest = JSON.parse(readFileSync(join(FIXTURE, 'package.json.txt'), 'utf8')) as {
  name: string;
  version: string;
  ia: { kits: { id: string; version: string; archive: string; manifest: string }[] };
};
const [kit] = manifest.ia.kits;
const tarball = packTree(
  new Map([
    ['package/package.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
    [`package/archives/${kit!.archive}.ia.tgz`, readFileSync(join(FIXTURE, 'archives', `${kit!.archive}.ia.tgz`))],
    [
      `package/archives/${kit!.archive}.distribution.json`,
      readFileSync(join(FIXTURE, 'archives', `${kit!.archive}.distribution.json`)),
    ],
  ]),
  HOST_TREE_LIMITS,
);
const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
const cachedPath = (cache: string): string => {
  const hex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  return join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
};
async function workspace() {
  const { root, env: base } = await initialized();
  const dir = scratch('npm');
  writeFileSync(join(dir, 'package.tgz'), tarball);
  const cache = join(dir, 'cache');
  const log = join(dir, 'calls.jsonl');
  const env = {
    ...base,
    IA_NPM: FAKE_NPM,
    IA_NPM_LOG: log,
    FAKE_NPM_VIEW: JSON.stringify({ ...manifest, dist: { integrity } }),
    FAKE_NPM_TARBALL: join(dir, 'package.tgz'),
    FAKE_NPM_CACHE: cache,
    npm_config_cache: cache,
  };
  const calls = (): string[][] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[])
      : [];
  return { root, env, cache, calls };
}
const lockOf = (root: string) => JSON.parse(readFileSync(resolve(root, '.ia/distributions.lock.json'), 'utf8'));
const ENTRY = () => ({
  kind: 'package',
  name: manifest.name,
  version: manifest.version,
  integrity,
  kits: [
    {
      id: kit!.id,
      version: kit!.version,
      archive: kit!.archive,
      manifest: kit!.manifest,
      dependencies: ['inventarch/language'],
    },
  ],
});

it('installs an npm package of kits as one lock entry and its kits as ordinary releases in the store', async () => {
  const { root, env, cache, calls } = await workspace();
  const before = lockOf(root);
  const planned = await run(['install', '--package', `${manifest.name}@1.0.0`, '--root', root, '--json'], { env });
  expect(planned.exitCode, planned.stdout).toBe(0);
  const plan = JSON.parse(planned.stdout).plan;
  expect(plan.changes.added).toEqual([kit!.id]);
  // A plan writes no installation state; npm was asked for the version, then the tarball was fetched into its cache.
  expect(lockOf(root)).toEqual(before);
  expect(calls()).toEqual([
    ['view', `${manifest.name}@1.0.0`, '--json'],
    ['cache', 'add', `${manifest.name}@1.0.0`],
  ]);
  expect(existsSync(cachedPath(cache))).toBe(true);
  const applied = await run(
    ['install', '--package', `${manifest.name}@1.0.0`, '--apply', '--yes', '--root', root, '--json'],
    {
      env,
    },
  );
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(lockOf(root)).toEqual({ ...before, engine: '^0.1.2', entries: [ENTRY()] });
  expect(existsSync(resolve(root, `.ia/distributions/store/${kit!.archive}/distribution.json`))).toBe(true);
  // The tarball was in npm's cache, so the apply asked npm only for the version.
  expect(calls().slice(2)).toEqual([['view', `${manifest.name}@1.0.0`, '--json']]);
  const validated = await run(['validate', '--root', root, '--json'], { env });
  expect(validated.exitCode, validated.stdout).toBe(0);
  expect(JSON.parse(validated.stdout).status).toBe('admitted');
  expect(JSON.parse(validated.stdout)).not.toHaveProperty('kitsPackages');
}, 300_000);

it('restores the kits of a committed lock entry by digest from npm cache, and refuses offline without it', async () => {
  const { root, env, cache, calls } = await workspace();
  const installed = await run(['install', '--package', manifest.name, '--apply', '--yes', '--root', root, '--json'], {
    env,
  });
  expect(installed.exitCode, installed.stdout).toBe(0);
  expect(calls()[0]).toEqual(['view', `${manifest.name}@latest`, '--json']);
  // A fresh clone: the committed lock and sources, no installation state.
  const clone = () => rmSync(resolve(root, '.ia/distributions'), { recursive: true, force: true });
  clone();
  const offline = await run(['restore', '--offline', '--apply', '--yes', '--root', root, '--json'], { env });
  expect(offline.exitCode, offline.stdout).toBe(0);
  expect(existsSync(resolve(root, `.ia/distributions/store/${kit!.archive}/distribution.json`))).toBe(true);
  // Without the tarball in npm's cache an offline restore refuses (online, npm cache add fetches it, as install does).
  clone();
  rmSync(cache, { recursive: true, force: true });
  const refused = await run(['restore', '--offline', '--apply', '--yes', '--root', root, '--json'], { env });
  expect(refused.exitCode).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    code: 'IA-DIST-RESTORE-REQUIRED',
    message: expect.stringContaining("is not in npm's cache"),
  });
}, 300_000);

it('refuses a package npm cannot describe, and one whose tarball lacks an archive it lists', async () => {
  const { root, env } = await workspace();
  const missing = await run(['install', '--package', `${manifest.name}@2.0.0`, '--root', root, '--json'], {
    env: { ...env, FAKE_NPM_VIEW: '' },
  });
  expect(missing.exitCode).toBe(3);
  expect(JSON.parse(missing.stdout)).toMatchObject({ code: 'IA-CLI-KITS-PACKAGE-UNAVAILABLE' });
  const wrong = { ...manifest, ia: { format: 1, kits: [{ ...kit, archive: 'e'.repeat(64) }] }, dist: { integrity } };
  const lacking = await run(['install', '--package', manifest.name, '--root', root, '--json'], {
    env: { ...env, FAKE_NPM_VIEW: JSON.stringify(wrong) },
  });
  expect(lacking.exitCode).toBe(3);
  expect(JSON.parse(lacking.stdout)).toMatchObject({
    code: 'IA-CLI-KITS-PACKAGE-UNAVAILABLE',
    message: expect.stringContaining(`carries no archives/${'e'.repeat(64)}.ia.tgz`),
  });
  expect((await run(['install', 'inventarch/x', '--package', manifest.name, '--root', root], { env })).exitCode).toBe(
    2,
  );
}, 300_000);

it('records hosted kit pins with archive and manifest digests via install --hosted, restores and validates offline, routes update refusals, and validates SemVer/digests at exit 2', async () => {
  const { root, env, calls } = await workspace();
  const before = lockOf(root);
  const studioArchive = '1'.repeat(64),
    studioManifest = '2'.repeat(64),
    updatedArchive = '3'.repeat(64),
    updatedManifest = '4'.repeat(64);

  // Usage errors (exit 2, IA-CLI-USAGE): non-canonical SemVer, missing digests, mismatched counts, bad digests.
  for (const badArgv of [
    ['install', '--hosted', 'inventarch/x-kit@1.0.0-01', '--archive', studioArchive, '--manifest', studioManifest],
    ['install', '--hosted', 'inventarch/x-kit@1.0.0'],
    ['install', '--hosted', 'inventarch/x-kit@1.0.0', '--archive', studioArchive],
    ['install', '--archive', studioArchive, '--manifest', studioManifest],
    ['install', '--hosted', 'inventarch/x-kit@1.0.0', '--archive', 'not-hex', '--manifest', studioManifest],
    ['install', '--hosted', 'inventarch/x-kit@1.0.0', '--archive', studioArchive, '--manifest', 'A'.repeat(64)],
  ]) {
    const res = await run([...badArgv, '--root', root, '--json'], { env });
    expect(res.exitCode, `${badArgv.join(' ')}: ${res.stdout}`).toBe(2);
    expect(JSON.parse(res.stdout).code).toBe('IA-CLI-USAGE');
  }

  const planned = await run(
    [
      'install',
      '--hosted',
      'inventarch/ia-studio-kit@0.5.1',
      '--archive',
      studioArchive,
      '--manifest',
      studioManifest,
      '--root',
      root,
      '--json',
    ],
    { env },
  );
  expect(planned.exitCode, planned.stdout).toBe(0);
  expect(JSON.parse(planned.stdout).plan.changes.added).toEqual(['inventarch/ia-studio-kit']);
  expect(lockOf(root)).toEqual(before);
  // Recording a hosted pin makes zero npm or registry calls.
  expect(calls()).toEqual([]);

  const applied = await run(
    [
      'install',
      '--hosted',
      'inventarch/ia-studio-kit@0.5.1',
      '--archive',
      studioArchive,
      '--manifest',
      studioManifest,
      '--apply',
      '--yes',
      '--root',
      root,
      '--json',
    ],
    { env },
  );
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(lockOf(root)).toEqual({
    ...before,
    engine: '^0.1.3',
    entries: [
      {
        kind: 'hosted',
        id: 'inventarch/ia-studio-kit',
        version: '0.5.1',
        hosted: true,
        archive: studioArchive,
        manifest: studioManifest,
      },
    ],
  });

  // Canonical SemVer with build metadata is accepted by --hosted.
  const buildMeta = await run(
    [
      'install',
      '--hosted',
      'acme/design@1.2.3+build.1',
      '--archive',
      updatedArchive,
      '--manifest',
      updatedManifest,
      '--apply',
      '--yes',
      '--root',
      root,
      '--json',
    ],
    { env },
  );
  expect(buildMeta.exitCode, buildMeta.stdout).toBe(0);
  expect(lockOf(root).entries).toContainEqual({
    kind: 'hosted',
    id: 'acme/design',
    version: '1.2.3+build.1',
    hosted: true,
    archive: updatedArchive,
    manifest: updatedManifest,
  });
  expect((await run(['remove', 'acme/design', '--apply', '--yes', '--root', root, '--json'], { env })).exitCode).toBe(
    0,
  );

  // `ia update <hosted-id>` refuses with IA-DIST-INPUT-INVALID naming `ia install --hosted ...` in `next`.
  const updateHosted = await run(['update', 'inventarch/ia-studio-kit', '--root', root, '--json'], { env });
  expect(updateHosted.exitCode).toBe(3);
  const updateBody = JSON.parse(updateHosted.stdout) as { code: string; next: string };
  expect(updateBody.code).toBe('IA-DIST-INPUT-INVALID');
  expect(updateBody.next).toContain(
    'ia install --hosted inventarch/ia-studio-kit@<version> --archive <sha256> --manifest <sha256>',
  );
  const updateHostedTo = await run(['update', 'inventarch/ia-studio-kit', '--to', '0.6.0', '--root', root, '--json'], {
    env,
  });
  expect(updateHostedTo.exitCode).toBe(3);
  expect(JSON.parse(updateHostedTo.stdout).next).toContain(
    'ia install --hosted inventarch/ia-studio-kit@0.6.0 --archive <sha256> --manifest <sha256>',
  );

  // Fresh clone offline restore & validate succeed with zero npm cache and zero store archive for the hosted kit.
  rmSync(resolve(root, '.ia/distributions'), { recursive: true, force: true });
  const restored = await run(['restore', '--offline', '--apply', '--yes', '--root', root, '--json'], { env });
  expect(restored.exitCode, restored.stdout).toBe(0);
  const validated = await run(['validate', '--root', root, '--json'], { env });
  expect(validated.exitCode, validated.stdout).toBe(0);
  expect(JSON.parse(validated.stdout).status).toBe('admitted');

  // Updating the hosted pin version/digests reports it under changes.updated, and removing it restores engine 0.1.1.
  const updated = await run(
    [
      'install',
      '--hosted',
      'inventarch/ia-studio-kit@0.6.0',
      '--archive',
      updatedArchive,
      '--manifest',
      updatedManifest,
      '--apply',
      '--yes',
      '--root',
      root,
      '--json',
    ],
    { env },
  );
  expect(updated.exitCode, updated.stdout).toBe(0);
  expect(JSON.parse(updated.stdout).plan.changes.updated).toEqual(['inventarch/ia-studio-kit']);
  expect(lockOf(root).entries).toEqual([
    {
      kind: 'hosted',
      id: 'inventarch/ia-studio-kit',
      version: '0.6.0',
      hosted: true,
      archive: updatedArchive,
      manifest: updatedManifest,
    },
  ]);

  const dup = await run(
    [
      'install',
      '--hosted',
      'inventarch/ia-studio-kit@0.5.0',
      '--archive',
      studioArchive,
      '--manifest',
      studioManifest,
      '--hosted',
      'inventarch/ia-studio-kit@0.6.0',
      '--archive',
      updatedArchive,
      '--manifest',
      updatedManifest,
      '--root',
      root,
      '--json',
    ],
    { env },
  );
  expect(dup.exitCode).toBe(2);
  expect(JSON.parse(dup.stdout).code).toBe('IA-CLI-USAGE');

  const removed = await run(['remove', 'inventarch/ia-studio-kit', '--apply', '--yes', '--root', root, '--json'], {
    env,
  });
  expect(removed.exitCode, removed.stdout).toBe(0);
  expect(JSON.parse(removed.stdout).plan.changes.removed).toEqual(['inventarch/ia-studio-kit']);
  expect(lockOf(root)).toEqual(before);
}, 300_000);

/**
 * The size of npm's cached tarball is checked before any byte of it is read (clauses: size before loading, integrity
 * kept, preview and restore). The oversized files are sparse, so they cost no disk and a read of one is what the spy sees.
 */
const LIMIT = 64 * 1024 * 1024;
const integrityOfBytes = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const cachePathOf = (cache: string, value: string): string => {
  const hex = Buffer.from(value.slice('sha512-'.length), 'base64').toString('hex');
  return join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
};
/** A file of `size` bytes at the cache path of an integrity no such file can match. */
function plant(cache: string, size: number): string {
  const wanted = integrityOfBytes(Buffer.from(`not the bytes of a ${size} byte file`));
  const path = cachePathOf(cache, wanted);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  truncateSync(path, size);
  return wanted;
}
const viewOf = (wanted: string) => JSON.stringify({ ...manifest, dist: { integrity: wanted } });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

it('refuses an oversized cached tarball before reading it, in preview, and leaves npm cache untouched', async () => {
  const { root, env, cache, calls } = await workspace();
  const wanted = plant(cache, LIMIT + 1);
  const other = cachedPath(cache);
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, tarball);
  // Every readSync records the size of the file it reads, whatever its buffer, so a chunked read of the blob shows up.
  const readSizes: number[] = [];
  const realRead = fs.readSync;
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, ...rest: unknown[]) => {
    readSizes.push(fs.fstatSync(fd).size);
    return (realRead as (...args: unknown[]) => number)(fd, ...rest);
  }) as typeof fs.readSync);
  const realReadFile = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (typeof file === 'string' && file.includes('content-v2')) readSizes.push(fs.statSync(file).size);
    return (realReadFile as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  const refused = await run(['install', '--package', manifest.name, '--root', root, '--json'], {
    env: { ...env, FAKE_NPM_VIEW: viewOf(wanted) },
  });
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  expect(refused.exitCode, refused.stdout).toBe(3);
  const body = JSON.parse(refused.stdout) as { code: string; message: string; next: string };
  expect(body.code).toBe('IA-DIST-LIMIT-EXCEEDED');
  expect(body.message).toContain(`npm's cached tarball of ${manifest.name}@`);
  expect(body.message).toContain(`exceeds ${LIMIT} bytes`);
  expect(body.next).toContain('64 MiB');
  expect(body.next).toContain('ia install --package');
  expect(readSizes).not.toContain(LIMIT + 1);
  // Nothing in npm's cache was removed or rewritten, and npm was never asked to fetch.
  expect(readFileSync(other).equals(tarball)).toBe(true);
  expect(existsSync(cachePathOf(cache, wanted))).toBe(true);
  expect(calls().some((call) => call[0] === 'cache')).toBe(false);
}, 300_000);

it('passes the size check at exactly 64 MiB and then fails integrity as before', async () => {
  const { root, env, cache } = await workspace();
  const wanted = plant(cache, LIMIT);
  const refused = await run(['install', '--package', manifest.name, '--root', root, '--json'], {
    env: { ...env, FAKE_NPM_VIEW: viewOf(wanted) },
  });
  expect(refused.exitCode, refused.stdout).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    code: 'IA-DIST-INTEGRITY-MISMATCH',
    message: expect.stringContaining(`does not hash to ${wanted}`),
  });
}, 300_000);

it('keeps the integrity refusal for a same-size file with other bytes', async () => {
  const { root, env, cache } = await workspace();
  const path = cachedPath(cache);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(tarball.length, 7));
  const refused = await run(['install', '--package', manifest.name, '--root', root, '--json'], { env });
  expect(refused.exitCode, refused.stdout).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    code: 'IA-DIST-INTEGRITY-MISMATCH',
    message: `npm's cached tarball of ${manifest.name}@${manifest.version} at ${path} does not hash to ${integrity}`,
  });
}, 300_000);

it.skipIf(process.platform === 'win32')(
  'refuses a FIFO at the cache path without hanging',
  async () => {
    const { root, env, cache } = await workspace();
    const path = cachedPath(cache);
    mkdirSync(dirname(path), { recursive: true });
    execFileSync('mkfifo', [path]);
    const refused = await run(['install', '--package', manifest.name, '--root', root, '--json'], { env });
    expect(refused.exitCode, refused.stdout).toBe(3);
    const body = JSON.parse(refused.stdout) as { code: string; message: string; next: string };
    expect(body.code).toBe('IA-DIST-INTEGRITY-MISMATCH');
    expect(body.message).toContain('is not a regular file');
    expect(body.message).not.toContain('does not hash');
    expect(body.next).toContain("Remove or repair that path in npm's cache");
  },
  60_000,
);

it('refuses an oversized cached tarball on restore, then restores once the lock names the valid one', async () => {
  const { root, env, cache } = await workspace();
  const installed = await run(['install', '--package', manifest.name, '--apply', '--yes', '--root', root, '--json'], {
    env,
  });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const lockPath = resolve(root, '.ia/distributions.lock.json');
  const good = readFileSync(lockPath, 'utf8');
  const wanted = plant(cache, LIMIT + 1);
  writeFileSync(lockPath, good.replace(integrity, wanted));
  rmSync(resolve(root, '.ia/distributions'), { recursive: true, force: true });
  const refused = await run(['restore', '--offline', '--apply', '--yes', '--root', root, '--json'], { env });
  expect(refused.exitCode, refused.stdout).toBe(3);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    code: 'IA-DIST-LIMIT-EXCEEDED',
    message: expect.stringContaining("npm's cached tarball of"),
    next: expect.stringContaining(`ia install --package ${manifest.name}@<version>`),
  });
  expect(existsSync(cachePathOf(cache, wanted))).toBe(true);
  writeFileSync(lockPath, good);
  const restored = await run(['restore', '--offline', '--apply', '--yes', '--root', root, '--json'], { env });
  expect(restored.exitCode, restored.stdout).toBe(0);
  expect(existsSync(resolve(root, `.ia/distributions/store/${kit!.archive}/distribution.json`))).toBe(true);
}, 300_000);

/** `boundedOperatorFile` itself: each refusal closes its descriptor, and the guards each have a test that fails without them. */
function spyClose(): { opened: () => number; closed: () => number } {
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  let opened = 0,
    closed = 0;
  vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    opened += 1;
    return realOpen(...args);
  }) as typeof fs.openSync);
  vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
    closed += 1;
    return realClose(fd);
  }) as typeof fs.closeSync);
  syncBuiltinESMExports();
  return { opened: () => opened, closed: () => closed };
}

it('boundedOperatorFile refuses a directory, closing what it opened', () => {
  const dir = scratch('bounded');
  const counts = spyClose();
  expect(() => boundedOperatorFile(dir, 10)).toThrow('is not a regular file');
  expect([counts.opened(), counts.closed()]).toEqual([1, 1]);
});

it('boundedOperatorFile refuses a file that grows during its read, closing what it opened', () => {
  const file = join(scratch('bounded'), 'grows');
  writeFileSync(file, '0123456789');
  const counts = spyClose();
  const realRead = fs.readSync;
  vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    appendFileSync(file, 'x');
    return realRead(...args);
  }) as typeof fs.readSync);
  syncBuiltinESMExports();
  expect(() => boundedOperatorFile(file, 100)).toThrow('changed while it was read');
  expect([counts.opened(), counts.closed()]).toEqual([1, 1]);
});

it('boundedOperatorFile refuses a file over the limit and returns one at it, closing what it opened', () => {
  const file = join(scratch('bounded'), 'sized');
  writeFileSync(file, '0123456789');
  const counts = spyClose();
  expect(() => boundedOperatorFile(file, 9)).toThrow('is larger than 9 bytes');
  expect(boundedOperatorFile(file, 10).toString()).toBe('0123456789');
  expect([counts.opened(), counts.closed()]).toEqual([2, 2]);
});
