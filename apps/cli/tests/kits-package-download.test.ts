import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnOwned } from '@tools/testing/subprocess.js';
import { createScope } from '@tools/testing/resources.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { npmCache, npmRunner, packageTarball } from '../src/kits-package.js';
import type { HostOptions } from './workspace-fixture.js';
import {
  cachePathOf,
  closeHosts,
  FAKE_NPM,
  integrity,
  integrityOfBytes,
  kit,
  LIMIT,
  lockFile,
  manifest,
  ownTemp,
  padded,
  requests,
  run,
  serve,
  streamed,
  tarball,
  viewOf,
  whole,
  workspace,
  writeCertificate,
} from './kits-package-fixture.js';
import { cli } from './workspace-fixture.js';

/**
 * The download behind `ia install --package` and `ia restore` (contract C7b): IA reads the tarball itself from a
 * loopback HTTPS host, counting its bytes, and gives npm's cache only verified ones.
 */
afterAll(closeHosts);
afterEach(() => {
  vi.unstubAllEnvs();
});
const ROUTES = ['install preview', 'restore'] as const;
const METADATA = 4 * 1024 * 1024;
/** Well under the 30 s and two minutes after which a transfer and npm end without being cancelled. */
const PROMPT = 10_000;
const NEIGHBOUR = Buffer.from('another package in npm cache');

/**
 * A workspace ready for one route with nothing cached for its package, the system temp folder its own, and another
 * package in npm's cache. `attempt` runs the route for a package whose integrity is `wanted`.
 */
async function ready(route: (typeof ROUTES)[number]) {
  const made = await workspace(),
    { root, env, cache, dir } = made;
  if (route === 'restore') {
    const installed = await run(['install', '--package', manifest.name, '--apply', '--yes', '--root', root, '--json'], {
      env,
    });
    expect(installed.exitCode, installed.stdout).toBe(0);
    rmSync(resolve(root, '.ia/distributions'), { recursive: true });
    rmSync(cache, { recursive: true });
    rmSync(env['IA_NPM_LOG']!);
  }
  const neighbour = cachePathOf(cache, integrityOfBytes(NEIGHBOUR));
  mkdirSync(dirname(neighbour), { recursive: true });
  writeFileSync(neighbour, NEIGHBOUR);
  const lock = readFileSync(lockFile(root), 'utf8'),
    temp = ownTemp(dir);
  const attempt = async (
    wanted: string,
    view: string,
    more: Record<string, string> = {},
    options: HostOptions = {},
  ) => {
    if (route === 'restore') writeFileSync(lockFile(root), lock.replace(integrity, wanted));
    const argv =
      route === 'restore'
        ? ['restore', '--apply', '--yes', '--root', root, '--json']
        : ['install', '--package', manifest.name, '--root', root, '--json'];
    const result = await run(argv, { env: { ...env, FAKE_NPM_VIEW: view, ...more }, ...options });
    return { ...result, body: JSON.parse(result.stdout) as { code: string; message: string; next: string } };
  };
  /** Nothing of a refused or cancelled download is left anywhere, and what npm's cache held is as it was. */
  const untouched = (wanted: string): void => {
    expect(temp.entries()).toEqual([]);
    expect(existsSync(cachePathOf(cache, wanted))).toBe(false);
    expect(readFileSync(neighbour).equals(NEIGHBOUR)).toBe(true);
    expect(made.calls().filter((call) => call[0] === 'cache')).toEqual([]);
  };
  return { ...made, temp, attempt, untouched };
}
const exact = padded(LIMIT),
  over = padded(LIMIT + 1);

describe.each(ROUTES)('a tarball downloaded by %s', (route) => {
  it('is acquired at exactly 64 MiB, fast with a declared length and slowly without one', async () => {
    const { root, attempt, temp, cache, calls } = await ready(route);
    const wanted = integrityOfBytes(exact);
    for (const answer of [streamed(exact, { declared: LIMIT }), streamed(exact, { pause: 20 })]) {
      rmSync(join(cache, '_cacache'), { recursive: true, force: true });
      rmSync(resolve(cache, '../calls.jsonl'), { force: true });
      const acquired = await attempt(wanted, viewOf(wanted, serve(answer)));
      expect(acquired.exitCode, acquired.stdout).toBe(0);
      expect(readFileSync(cachePathOf(cache, wanted)).equals(exact)).toBe(true);
      expect(temp.entries()).toEqual([]);
      expect(calls().filter((call) => call[0] === 'cache')).toHaveLength(1);
      if (route === 'restore') rmSync(resolve(root, '.ia/distributions'), { recursive: true });
    }
  }, 300_000);

  it.each([
    ['fast, with no declared length', { hold: true }],
    ['slowly, with no declared length', { hold: true, pause: 20 }],
    ['with its length declared', { hold: true, declared: LIMIT + 1 }],
  ])(
    'is stopped one byte over 64 MiB, sent %s, and a valid package is acquired afterwards',
    async (_how, options) => {
      const { attempt, untouched } = await ready(route);
      const wanted = integrityOfBytes(over);
      let finished = false;
      const url = serve(streamed(over, { ...options, finished: () => (finished = true) }));
      const refused = await attempt(wanted, viewOf(wanted, url));
      expect(refused.exitCode, refused.stdout).toBe(3);
      expect(refused.body).toMatchObject({
        code: 'IA-DIST-LIMIT-EXCEEDED',
        message: `The tarball of ${manifest.name}@${manifest.version} exceeds ${LIMIT} bytes`,
        next: expect.stringContaining('64 MiB'),
      });
      expect(finished).toBe(false);
      untouched(wanted);
      const valid = await attempt(integrity, viewOf(tarball, serve(whole(tarball))));
      expect(valid.exitCode, valid.stdout).toBe(0);
    },
    300_000,
  );

  it('never passes its declared length when that length is false and smaller', async () => {
    const { attempt, untouched } = await ready(route);
    const wanted = integrityOfBytes(over);
    const refused = await attempt(wanted, viewOf(wanted, serve(streamed(over, { hold: true, declared: 1000 }))));
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(refused.body.code).toBe('IA-DIST-INTEGRITY-MISMATCH');
    untouched(wanted);
  }, 300_000);

  it('that does not hash to its integrity is neither staged nor given to npm', async () => {
    const { attempt, untouched } = await ready(route);
    const other = Buffer.alloc(tarball.length, 7);
    const refused = await attempt(integrity, viewOf(integrity, serve(whole(other))));
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(refused.body).toMatchObject({
      code: 'IA-DIST-INTEGRITY-MISMATCH',
      message: expect.stringContaining(`does not hash to ${integrity}`),
    });
    untouched(integrity);
  }, 300_000);

  it('has a budget of its own beside what npm view prints', async () => {
    const { attempt, untouched } = await ready(route);
    const before = requests.length;
    const refused = await attempt(integrity, viewOf(tarball, serve(whole(tarball))), {
      FAKE_NPM_VIEW_BYTES: String(METADATA + 1),
    });
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(refused.body).toMatchObject({
      code: 'IA-DIST-LIMIT-EXCEEDED',
      message: expect.stringMatching(
        new RegExp(`^What npm view prints for ${manifest.name}@\\S+ exceeds ${METADATA} bytes$`),
      ),
    });
    expect(requests.length).toBe(before);
    untouched(integrity);
    const wanted = integrityOfBytes(exact);
    const acquired = await attempt(wanted, viewOf(wanted, serve(streamed(exact))), {
      FAKE_NPM_VIEW_BYTES: String(METADATA),
    });
    expect(acquired.exitCode, acquired.stdout).toBe(0);
  }, 300_000);

  it('is refused when its bytes cannot be counted exactly, and npm is never asked to download it', async () => {
    const { attempt, untouched } = await ready(route);
    const target = serve(whole(tarball));
    const cases: readonly (readonly [string, string | undefined])[] = [
      ['a redirect', serve((response) => response.writeHead(302, { location: target }).end())],
      ['a password', target.replace('https://', 'https://someone:hunter2@')],
      ['no HTTPS', target.replace('https://', 'http://')],
      ['no URL', 'not a url'],
      ['no dist.tarball', undefined],
      ['401', serve((response) => response.writeHead(401).end())],
      ['403', serve((response) => response.writeHead(403).end())],
      ['404', serve((response) => response.writeHead(404).end())],
      ['a certificate only npm could trust', serve(whole(tarball), undefined, 'untrusted')],
    ];
    const before = requests.length;
    for (const [name, url] of cases) {
      const refused = await attempt(integrity, viewOf(tarball, url));
      expect(refused.exitCode, name).toBe(3);
      expect(refused.body.code, name).toBe('IA-DIST-LIMIT-EXCEEDED');
      expect(refused.body.message, name).toContain(
        `The size of ${manifest.name}@${manifest.version} cannot be bounded while it downloads`,
      );
      expect(refused.stdout, name).not.toContain('hunter2');
      untouched(integrity);
    }
    // Only the redirect and the three statuses reached a host, and nothing followed the redirect.
    expect(requests.length - before).toBe(4);
  }, 300_000);

  it('connects to a private address only with the operator approval, like any archive', async () => {
    const { attempt, untouched } = await ready(route);
    const before = requests.length;
    const refused = await attempt(integrity, viewOf(tarball, serve(whole(tarball))), { IA_PRIVATE_REGISTRIES: '' });
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(refused.body).toMatchObject({
      code: 'IA-DIST-DESTINATION-REFUSED',
      next: expect.stringContaining('IA_PRIVATE_REGISTRIES=tarballs.test:'),
    });
    expect(requests.length).toBe(before);
    untouched(integrity);
  }, 300_000);

  it('whose host fails is unavailable, not unbounded', async () => {
    const { attempt, untouched } = await ready(route);
    const refused = await attempt(
      integrity,
      viewOf(
        tarball,
        serve((response) => response.writeHead(503).end()),
      ),
    );
    expect(refused.exitCode, refused.stdout).toBe(3);
    expect(refused.body).toMatchObject({
      code: 'IA-CLI-KITS-PACKAGE-UNAVAILABLE',
      message: expect.stringContaining('returned 503'),
    });
    untouched(integrity);
  }, 300_000);

  it('is cancelled mid-download: the transfer ends and nothing is left', async () => {
    const { attempt, untouched } = await ready(route);
    const stop = new AbortController();
    let closed: Promise<void> | undefined,
      stoppedAt = 0;
    const url = serve((response) => {
      closed = new Promise((done) => response.on('close', done));
      response.writeHead(200);
      response.write(tarball.subarray(0, 1000), () => {
        stoppedAt = performance.now();
        stop.abort(new Error('Interrupted.'));
      });
    });
    const interrupted = await attempt(integrity, viewOf(tarball, url), {}, { signal: stop.signal });
    expect(interrupted.exitCode, interrupted.stdout).toBe(130);
    expect(interrupted.body.code).toBe('IA-CLI-INTERRUPTED');
    expect(performance.now() - stoppedAt).toBeLessThan(PROMPT);
    await closed;
    untouched(integrity);
  }, 300_000);

  it.each(['view', 'cache'])(
    'is cancelled while npm %s runs: npm and its own child end and nothing is left',
    async (command) => {
      const { attempt, temp, cache, dir } = await ready(route);
      const stop = new AbortController(),
        pids = join(dir, 'pids.json');
      const running = attempt(
        integrity,
        viewOf(tarball, serve(whole(tarball))),
        { FAKE_NPM_HANG: command, FAKE_NPM_PIDS: pids },
        { signal: stop.signal },
      );
      await vi.waitFor(() => expect(existsSync(pids)).toBe(true), { timeout: 30_000 });
      expect(temp.entries()).toHaveLength(command === 'cache' ? 1 : 0);
      const stoppedAt = performance.now();
      stop.abort(new Error('Interrupted.'));
      const interrupted = await running;
      expect(interrupted.exitCode, interrupted.stdout).toBe(130);
      expect(performance.now() - stoppedAt).toBeLessThan(PROMPT);
      await gone(pids);
      expect(temp.entries()).toEqual([]);
      expect(existsSync(cachePathOf(cache, integrity))).toBe(false);
    },
    300_000,
  );
});

/** Waits until neither process the hanging fake started is running; a test that fails here does not leave them behind. */
async function gone(pids: string): Promise<void> {
  const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
  const running = (pid: number): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  try {
    await vi.waitFor(() => expect(started.filter(running)).toEqual([]), { timeout: 10_000 });
  } finally {
    for (const pid of started.filter(running)) process.kill(pid, 'SIGKILL');
  }
}

it('leaves a blob another npm adds to the cache during a refused download', async () => {
  const { attempt, cache } = await ready('install preview');
  const added = Buffer.from('added while the download ran'),
    path = cachePathOf(cache, integrityOfBytes(added));
  const url = serve(async (response, request) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, added);
    await streamed(over, { hold: true })(response, request);
  });
  const refused = await attempt(integrityOfBytes(over), viewOf(over, url));
  expect(refused.body.code).toBe('IA-DIST-LIMIT-EXCEEDED');
  expect(readFileSync(path).equals(added)).toBe(true);
}, 300_000);

it('sweeps a staging folder an earlier crash left, and no other', async () => {
  const { attempt, temp } = await ready('install preview');
  const old = new Date(Date.now() - 5 * 60_000);
  const folder = (name: string, at?: Date): string => {
    const path = join(temp.path, name);
    mkdirSync(path);
    writeFileSync(join(path, 'package.tgz'), 'left');
    if (at !== undefined) utimesSync(path, at, at);
    return name;
  };
  folder('ia-kits-tarball-AbC123', old);
  const kept = [
    folder('ia-kits-tarball-XyZ789'),
    folder('ia-kits-tarball-other-tool', old),
    folder('ia-npm-cli-1', old),
  ];
  const acquired = await attempt(integrity, viewOf(tarball, serve(whole(tarball))));
  expect(acquired.exitCode, acquired.stdout).toBe(0);
  expect(temp.entries().sort()).toEqual(kept.sort());
}, 300_000);

describe('npmRunner', () => {
  it.each(['view', 'cache'])(
    'stops npm %s and its own child at the timeout',
    async (command) => {
      const pids = join(mkdtempSync(join(tmpdir(), 'ia-cli-runner-')), 'pids.json');
      const npm = npmRunner({ IA_NPM: FAKE_NPM, FAKE_NPM_HANG: command, FAKE_NPM_PIDS: pids }, 1500);
      expect(await npm([command, 'x'])).toMatchObject({ status: null, output: expect.stringContaining('timed out') });
      await gone(pids);
      rmSync(dirname(pids), { recursive: true });
    },
    60_000,
  );

  it('starts nothing once the caller has stopped', async () => {
    const npm = npmRunner({ IA_NPM: FAKE_NPM });
    await expect(npm(['view', 'x'], AbortSignal.abort(new Error('Interrupted.')))).rejects.toThrow('Interrupted.');
  });
});

/** A process that ends at once, as at a second interrupt, runs no `finally`. */
it('a forced exit ends npm and its own child and removes the staging folder', async () => {
  const { env, temp, dir } = await ready('install preview');
  const pids = join(dir, 'pids.json'),
    pkg = { name: manifest.name, version: manifest.version, integrity, tarball: serve(whole(tarball), 'localhost') };
  const script = `
    const { npmRunner, packageTarball } = await import(${JSON.stringify(pathToFileURL(resolve(cli, 'dist/kits-package.js')).href)});
    const { existsSync } = await import('node:fs');
    setInterval(() => { if (existsSync(process.env.FAKE_NPM_PIDS)) process.exit(130); }, 20);
    await packageTarball(npmRunner(process.env), process.env, ${JSON.stringify(pkg)}, { offline: false, again: 'ia restore' });`;
  await using scope = createScope();
  const child = spawnOwned(scope, 'forced exit', process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ...env,
      FAKE_NPM_HANG: 'cache',
      FAKE_NPM_PIDS: pids,
      NODE_EXTRA_CA_CERTS: writeCertificate(dir),
    },
    timeoutMs: 60_000,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise((done) => child.once('close', done));
  expect(code, stderr).toBe(130);
  await gone(pids);
  expect(temp.entries()).toEqual([]);
}, 120_000);

it.skipIf(process.platform === 'win32')(
  'two interrupts end the installed command, npm and the staging folder',
  async () => {
    const { root, env, temp, dir } = await ready('restore');
    const pids = join(dir, 'pids.json');
    await using scope = createScope();
    const child = spawnOwned(
      scope,
      'interrupted restore',
      process.execPath,
      [resolve(cli, 'dist/bin.js'), 'restore', '--apply', '--yes', '--root', root, '--json'],
      {
        env: {
          ...process.env,
          ...env,
          FAKE_NPM_VIEW: viewOf(tarball, serve(whole(tarball), 'localhost')),
          FAKE_NPM_HANG: 'cache',
          FAKE_NPM_PIDS: pids,
          NODE_EXTRA_CA_CERTS: writeCertificate(dir),
        },
        timeoutMs: 60_000,
      },
    );
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    const closed = new Promise((done) => child.once('close', done));
    await vi.waitFor(() => expect(existsSync(pids), stdout).toBe(true), { timeout: 30_000 });
    child.kill('SIGINT');
    child.kill('SIGINT');
    expect(await closed, stdout).toBe(130);
    await gone(pids);
    expect(temp.entries()).toEqual([]);
  },
  120_000,
);

it('gives real npm the tarball where an offline read of it looks, from a folder whose name has a space', async () => {
  const { env: fake, temp, dir } = await ready('install preview');
  const { IA_NPM: _fake, ...rest } = fake;
  const cache = join(dir, 'real cache'),
    env = { ...process.env, ...rest, npm_config_cache: cache },
    npm = npmRunner(env);
  const pkg = { name: manifest.name, version: manifest.version, integrity, tarball: serve(whole(tarball)) };
  const { createDestinationPolicy } = await import('@inventarch/distribution/registry');
  const destination = createDestinationPolicy({ env, resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  const again = 'ia restore';
  expect((await packageTarball(npm, env, pkg, { offline: false, again, destination })).equals(tarball)).toBe(true);
  // Node keeps npm's compile cache in the same temp folder.
  expect(temp.entries().filter((name) => name.startsWith('ia-'))).toEqual([]);
  expect(await npmCache(npm, env)).toBe(cache);
  expect(readFileSync(cachePathOf(cache, integrity)).equals(tarball)).toBe(true);
  // npm's own collection keeps it, so a later offline restore still finds it.
  const verified = await npm(['cache', 'verify', '--cache', cache]);
  expect(verified.status, verified.output).toBe(0);
  const before = requests.length;
  expect((await packageTarball(npm, env, pkg, { offline: true, again })).equals(tarball)).toBe(true);
  expect(requests.length).toBe(before);
}, 120_000);

it('restores offline from what an online install gave npm cache', async () => {
  const { root, env } = await ready('restore');
  const restore = ['restore', '--apply', '--yes', '--root', root, '--json'];
  const online = await run(restore, { env });
  expect(online.exitCode, online.stdout).toBe(0);
  rmSync(resolve(root, '.ia/distributions'), { recursive: true });
  const before = requests.length;
  const offline = await run([...restore, '--offline'], { env });
  expect(offline.exitCode, offline.stdout).toBe(0);
  expect(existsSync(resolve(root, `.ia/distributions/store/${kit.archive}/distribution.json`))).toBe(true);
  expect(requests.length).toBe(before);
}, 300_000);

it('lets no npm command of a restore check for npm updates, and asks for the cache offline on an offline run', async () => {
  const { root, env, calls } = await ready('restore');
  const { npm_config_cache: _set, ...asking } = env;
  const restore = ['restore', '--apply', '--yes', '--root', root, '--json'];
  const online = await run(restore, { env: asking });
  expect(online.exitCode, online.stdout).toBe(0);
  expect(calls().map((call) => call.slice(0, 2))).toEqual([
    ['config', 'get'],
    ['view', `${manifest.name}@${manifest.version}`],
    ['cache', 'add'],
  ]);
  expect(calls().every((call) => call.at(-1) === '--no-update-notifier')).toBe(true);
  rmSync(resolve(root, '.ia/distributions'), { recursive: true });
  rmSync(env['IA_NPM_LOG']!);
  const offline = await run([...restore, '--offline'], { env: asking });
  expect(offline.exitCode, offline.stdout).toBe(0);
  expect(calls()).toEqual([['config', 'get', 'cache', '--offline', '--no-update-notifier']]);
}, 300_000);
