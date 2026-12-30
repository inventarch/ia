import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as subprocess from './subprocess.js';
import { CACHE_SERVER_VARIABLE, CACHE_TOKEN_VARIABLE, orchestrate } from './orchestrate.js';
import { exportBuildCache, mergeBuildCache } from './cache-handoff.js';
import { artifactDirectory } from './run.js';
import { readManifest } from './manifest.js';
import { looksLikeCacheTransportFailure } from './orchestrate.js';
import { runBounded } from './subprocess.js';

/**
 * Behavioural cache probes. These mutate real inputs and observe whether Nx executed or restored
 * the task; none of them compares generated configuration text, because matching configuration is
 * not evidence that a hash changed.
 */

const sourceRoot = resolve(import.meta.dirname, '../..');
let root: string;
const PROBE = 'language:build';
const MARKER = 'probe: a changed execution contract must invalidate its results';
const evidencePath = (): string =>
  resolve(root, artifactDirectory(readManifest(root).tasks.find((task) => task.id === PROBE)!), 'evidence.json');
let cacheDirectory: string, workspaceData: string;
let previous: {
  cache: string | undefined;
  data: string | undefined;
  daemon: string | undefined;
  epoch: string | undefined;
};
// NX_WORKSPACE_ROOT_PATH belongs to the caller's checkout, not to this probe's temp workspace, and an inherited
// one makes every nested run resolve there instead — a "cold" probe then restores from that tree's cache.
const OUTER_TASK_VARIABLES = [
  'NX_TASK_HASH',
  'NX_TASK_TARGET_PROJECT',
  'NX_TASK_TARGET_TARGET',
  'NX_TASK_TARGET_CONFIGURATION',
  'NX_SKIP_NX_CACHE',
  'NX_DISABLE_NX_CACHE',
  'NX_WORKSPACE_ROOT_PATH',
] as const;
const inherited: Record<string, string | undefined> = {};

// Nx 23.2.1's persisted file-hash archive uses whole-second mtimes on Linux/macOS.
// A rapid edit/restore can otherwise reuse the edited hash after the bytes were restored.
// Give every disposable input write a distinct whole-second stamp; never sleep or clear
// the task cache, whose real mutation/restoration behavior these cases must still prove.
let inputModifiedAt = 0;
const writeInput = (path: string, bytes: string | Uint8Array): void => {
  writeFileSync(path, bytes);
  inputModifiedAt = Math.max(inputModifiedAt, Math.floor(statSync(path).mtimeMs / 1000)) + 1;
  utimesSync(path, inputModifiedAt, inputModifiedAt);
};

const outcome = async (task: string): Promise<'executed' | 'restored'> => {
  const result = await orchestrate(root, { tasks: [task], timeoutMs: 10 * 60_000 });
  expect(result.status).toBe('passed');
  return result.executed.includes(task) ? 'executed' : 'restored';
};
const run = (): Promise<'executed' | 'restored'> => outcome(PROBE);

beforeAll(() => {
  root = mkdtempSync(resolve(tmpdir(), 'ia-cache-probe-workspace-'));
  // Use independent packed objects rather than copying every loose Git object on Windows.\n  // Copy working inputs, never mutate the checkout that another process may commit.
  execFileSync('git', ['clone', '--no-local', '--quiet', sourceRoot, root]);
  // Clone already materializes HEAD. Overlay only current working changes and untracked inputs,
  // preserving the source view without copying every committed file a second time.
  const files = [
    ...new Set(
      [
        ...execFileSync('git', ['diff', 'HEAD', '--no-renames', '--name-only', '-z'], {
          cwd: sourceRoot,
          encoding: 'utf8',
        }).split('\0'),
        ...execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
          cwd: sourceRoot,
          encoding: 'utf8',
        }).split('\0'),
      ].filter(Boolean),
    ),
  ];
  for (const file of files) {
    mkdirSync(dirname(resolve(root, file)), { recursive: true });
    if (existsSync(resolve(sourceRoot, file))) cpSync(resolve(sourceRoot, file), resolve(root, file));
    else rmSync(resolve(root, file), { force: true });
  }
  // The language build has no workspace dependencies; only installed tool binaries are shared.
  symlinkSync(resolve(sourceRoot, 'node_modules'), resolve(root, 'node_modules'), 'junction');
  cacheDirectory = mkdtempSync(resolve(tmpdir(), 'ia-cache-probe-'));
  workspaceData = mkdtempSync(resolve(tmpdir(), 'ia-cache-probe-data-'));
  previous = {
    cache: process.env['NX_CACHE_DIRECTORY'],
    data: process.env['NX_WORKSPACE_DATA_DIRECTORY'],
    daemon: process.env['NX_DAEMON'],
    epoch: process.env['NX_CACHE_EPOCH'],
  };
  // This probe drives Nx while Nx may already be driving it. An isolated task cache, an isolated
  // project-graph store and no daemon keep the nested run from contending with the outer one.
  process.env['NX_CACHE_DIRECTORY'] = cacheDirectory;
  process.env['NX_WORKSPACE_DATA_DIRECTORY'] = workspaceData;
  process.env['NX_DAEMON'] = 'false';
  // An outer Nx task stamps its own coordinates into the environment; a nested run must not inherit
  // them, or it reports on the task that invoked it instead of the one it started.
  for (const name of OUTER_TASK_VARIABLES) {
    inherited[name] = process.env[name];
    delete process.env[name];
  }
});

afterAll(() => {
  for (const [name, value] of [
    ['NX_CACHE_DIRECTORY', previous.cache],
    ['NX_WORKSPACE_DATA_DIRECTORY', previous.data],
    ['NX_DAEMON', previous.daemon],
    ['NX_CACHE_EPOCH', previous.epoch],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const path of [cacheDirectory, workspaceData, root]) {
    if (!path.startsWith(resolve(tmpdir(), 'ia-cache-probe-'))) throw new Error('Unexpected temporary cleanup path');
    rmSync(path, { recursive: true, force: true });
  }
}, 180_000);

it(
  'executes a cold task, then restores the identical one',
  async () => {
    // The parent and child wall clocks need not agree (for example, WSL clock correction).
    // A forward parent clock must not relabel executed work as restored, or vice versa.
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 86_400_000);
    try {
      expect(await run()).toBe('executed');
    } finally {
      clock.mockRestore();
    }
    const first = JSON.parse(readFileSync(evidencePath(), 'utf8')) as {
      hash: string;
      report: { execution: { startedAt: string } };
    };
    const backwards = vi.spyOn(Date, 'now').mockImplementation(() => now() - 86_400_000);
    try {
      expect(await run()).toBe('restored');
    } finally {
      backwards.mockRestore();
    }
    const second = JSON.parse(readFileSync(evidencePath(), 'utf8')) as {
      hash: string;
      outcome: string;
      report: { execution: { startedAt: string } };
    };
    expect(second.hash).toBe(first.hash);
    expect(second.outcome).toBe('restored');
    // A restored report keeps the writer's execution, not this run's.
    expect(second.report.execution.startedAt).toBe(first.report.execution.startedAt);
  },
  20 * 60_000,
);

it(
  'misses when a dynamically discovered input appears and hits again once it is gone',
  async () => {
    const added = resolve(root, 'packages/language/probe-input.txt');
    try {
      expect(await run()).toBe('restored');
      writeInput(added, 'an input this task discovers through the filesystem, not through an import\n');
      expect(await run()).toBe('executed');
    } finally {
      rmSync(added, { force: true });
    }
    expect(await run()).toBe('restored');
    expect(existsSync(added)).toBe(false);
  },
  20 * 60_000,
);

it(
  'misses when the declared test implementation changes',
  async () => {
    const path = resolve(root, 'packages/language/vitest.config.mts');
    const original = readFileSync(path, 'utf8');
    // This case edits a tracked file, so a previous interrupted run must never become the baseline:
    // restoring a leftover marker would commit it, and the probe would then assert against itself.
    expect(original).not.toContain(MARKER);
    try {
      writeInput(path, `${original}// ${MARKER}\n`);
      expect(await run()).toBe('executed');
    } finally {
      writeInput(path, original);
    }
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(await run()).toBe('restored');
  },
  20 * 60_000,
);
it(
  'misses when the temporary-directory selector every task imports changes',
  async () => {
    // Every task runs this module: tools/testing/run.ts and the Vitest configurations import it. Importers hash it
    // through the tools-temp project; nx.json keeps it in sharedGlobals for a task that reaches it only through the runner.
    const path = resolve(root, 'tools/temp/physical-temp.mjs');
    const original = readFileSync(path, 'utf8');
    expect(original).not.toContain(MARKER);
    expect(await run()).toBe('restored');
    try {
      writeInput(path, `${original}// ${MARKER}\n`);
      expect(await run()).toBe('executed');
    } finally {
      writeInput(path, original);
    }
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(await run()).toBe('restored');
  },
  20 * 60_000,
);
it.each(['examples/public-language/cache-probe.ia', 'apps/cli/assets/cache-probe.txt', 'NOTICE.cache-probe'])(
  'invalidates restored results after the public input %s changes',
  async (file) => {
    const path = resolve(root, file);
    expect(existsSync(path)).toBe(false);
    expect(await run()).toBe('restored');
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeInput(path, 'Public input mutation probe.\n');
      expect(await run()).toBe('executed');
    } finally {
      rmSync(path, { force: true });
    }
    expect(await run()).toBe('restored');
  },
  20 * 60_000,
);

it(
  'invalidates shared results when the active Biome configuration changes',
  async () => {
    const configurations = ['biome.json', 'biome.jsonc'].filter((file) => existsSync(resolve(root, file)));
    expect(configurations).toHaveLength(1);
    const path = resolve(root, configurations[0]!);
    const original = readFileSync(path, 'utf8');
    // Both accepted spellings use a real boolean setting. Keep the edited JSON/JSONC valid.
    const changed = original.replace(
      /("enabled"\s*:\s*)(true|false)/,
      (_match, key: string, value: string) => key + (value === 'true' ? 'false' : 'true'),
    );
    expect(changed).not.toBe(original);
    await run();
    expect(await run()).toBe('restored');
    try {
      writeInput(path, changed);
      expect(await run()).toBe('executed');
    } finally {
      writeInput(path, original);
    }
    expect(await run()).toBe('restored');
  },
  20 * 60_000,
);

it(
  'misses when the cache policy epoch is bumped',
  async () => {
    expect(await run()).toBe('restored');
    const epoch = process.env['NX_CACHE_EPOCH'];
    process.env['NX_CACHE_EPOCH'] = `probe-${Date.now()}`;
    try {
      expect(await run()).toBe('executed');
    } finally {
      if (epoch === undefined) delete process.env['NX_CACHE_EPOCH'];
      else process.env['NX_CACHE_EPOCH'] = epoch;
    }
    expect(await run()).toBe('restored');
  },
  20 * 60_000,
);

it('separates a cache transport failure from a failing test', () => {
  for (const output of [
    'Remote cache: connect ECONNREFUSED 10.0.0.1:443',
    'Failed to reach the remote cache server',
    'Remote cache: 401 Unauthorized',
    ' NX   Failed to unpack entry: failed to unpack `D:/a/ia/ia/.nx/cache/build/file.js.map`',
  ]) {
    expect(looksLikeCacheTransportFailure(output)).toBe(true);
  }
  for (const output of [
    'AssertionError: expected 1 to be 2',
    'Test Files  1 failed (1)',
    'spawnSync node.exe ETIMEDOUT',
    'connect ECONNREFUSED 127.0.0.1:3000',
    '401 Unauthorized',
    'Remote cache disabled: --remote was not requested',
    'NX_SELF_HOSTED_REMOTE_CACHE_SERVER is configured',
  ]) {
    expect(looksLikeCacheTransportFailure(output)).toBe(false);
  }
});

it('reexecutes after Nx reports unpack failure with success status and preserves a retry failure', async () => {
  const result = {
    command: 'npx',
    status: 0,
    signal: null,
    stdout: ' NX   Failed to unpack entry: failed to unpack `cache/file.js.map`',
    stderr: '',
    timedOut: false,
    truncated: false,
    durationMs: 1,
  };
  const invoke = vi
    .spyOn(subprocess, 'runBounded')
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, status: 1, stdout: 'Test Files 1 failed' });
  try {
    const outcome = await orchestrate(root, { tasks: [PROBE] });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0]![1]).not.toContain('--skip-nx-cache');
    expect(invoke.mock.calls[1]![1]).toContain('--skip-nx-cache');
    expect(invoke.mock.calls[1]![2].env).not.toHaveProperty('NX_SELF_HOSTED_REMOTE_CACHE_SERVER');
    expect(invoke.mock.calls[1]![2].env).not.toHaveProperty('NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN');
    const firstEnvironment = invoke.mock.calls[0]![2].env!;
    expect(firstEnvironment['IA_TEST_ORCHESTRATION']).toMatch(/^[a-f0-9-]{36}$/);
    expect(firstEnvironment['IA_QUALIFICATION_MANIFEST']).toBe(
      resolve(
        root,
        'artifacts/qualification/packed',
        process.platform,
        firstEnvironment['IA_TEST_ORCHESTRATION']!,
        'qualification.json',
      ),
    );
    expect(invoke.mock.calls[1]![2].env?.['IA_QUALIFICATION_MANIFEST']).toBe(
      firstEnvironment['IA_QUALIFICATION_MANIFEST'],
    );
    expect(outcome.status).toBe('failed');
  } finally {
    invoke.mockRestore();
  }
});

// What Nx 23.2.1 prints when its self-hosted remote cache client fails (nx/src/native/cache/errors.rs and
// http_remote_cache.rs): a restore whose request never completed, as in main 45ede1e1's macOS job (host replaced);
// a store whose connection was reset after the task passed; a 503; a refused token; a response body that broke; a
// download that is not a cache archive; and a store refused with a plain-text 401 after the task passed, which Nx
// prints as the failed task's output, without its banner. The 'reads' case below puts each under the header Nx
// prints above a failed task.
const NX_CACHE_ERRORS = [
  '\x1b[7m\x1b[1m\x1b[31m NX \x1b[39m\x1b[22m\x1b[27m  \x1b[31mFailed to send request: error sending request for url (https://cache.example.test/v1/cache/10489617692160495416)\x1b[39m',
  'Failed to send request: error sending request for url (http://127.0.0.1:51536/v1/cache/9425303953198554857)\n\nCaused by: client error (SendRequest)\n\nCaused by: connection error\n\nCaused by: Connection reset by peer (os error 54)',
  ' NX   Misconfigured remote cache endpoint: Unexpected response status: 503 Service Unavailable',
  ' NX   Unauthorized: invalid token',
  ' NX   Failed to read remote cache response body: error decoding response body',
  ' NX   Failed to read entries from tarball',
  'Unauthorized: invalid token',
  // Nx 24.1.1 reports a 503 from the store as a temporary refusal and goes on as a cache miss.
  'The remote cache server could not serve this request: Response status: 503 Service Unavailable',
  ' NX   Failed to read from the remote cache for @inventarch/language:language-build',
  ' NX   Failed to write to the remote cache for @inventarch/language:language-build',
];

const failedRun = (stderr: string) => ({
  command: 'npx',
  status: 1,
  signal: null,
  stdout: '',
  stderr,
  timedOut: false,
  truncated: false,
  durationMs: 1,
});

it('reads the cache errors Nx prints itself, and not the same words in a task output', () => {
  for (const error of NX_CACHE_ERRORS) {
    expect(looksLikeCacheTransportFailure(`> nx run @inventarch/language:language-build\n\n${error}\n`), error).toBe(
      true,
    );
  }
  // Every line a task prints as it runs carries its project prefix under --output-style stream, so a running test that
  // prints Nx's words (this file's nested runs among them) never sends a whole shard back without its cache.
  for (const error of NX_CACHE_ERRORS) {
    for (const prefix of ['@inventarch/ia: ', 'tools-testing: ']) {
      const streamed = error
        .split('\n')
        .map((line) => `${prefix}${line}`)
        .join('\n');
      expect(looksLikeCacheTransportFailure(streamed), streamed).toBe(false);
    }
  }
  const warningLine =
    '::warning title=Nx cache fallback::Nx reported "Failed to read from the remote cache for @inventarch/language:language-build"; running the requested tasks again with remote reuse disabled and the local cache kept.';
  expect(looksLikeCacheTransportFailure(warningLine), warningLine).toBe(false);
  expect(looksLikeCacheTransportFailure(`tools-testing: ${warningLine}`)).toBe(false);
  for (const streamedWording of [
    'tools-testing: Remote cache: connect ECONNREFUSED 10.0.0.1:443',
    'tools-testing: Failed to reach the remote cache server',
  ]) {
    expect(looksLikeCacheTransportFailure(streamedWording), streamedWording).toBe(false);
  }
  // A nested run's refused store as the outer run streams it: each line prefixed, the blank ones dropped.
  const nested =
    '@inventarch/ia: ::group::❌ > nx run @inventarch/language:language-build\n@inventarch/ia: Unauthorized: invalid token\n@inventarch/ia: ::endgroup::\n';
  expect(looksLikeCacheTransportFailure(nested), nested).toBe(false);
  // Under GitHub Actions the failed task's header opens a log group (Nx 23.2.1, observed in CI).
  expect(
    looksLikeCacheTransportFailure(
      '::group::❌ > nx run @inventarch/language:language-build\n\nUnauthorized: invalid token\n::endgroup::\n',
    ),
  ).toBe(true);
  // A task restored from the cache replays its output without that prefix, under a header that names the cache, so
  // the generic phrases need more than their words: the cache's URL path, Nx's banner, or a failed task's header.
  for (const replayed of [
    'Unauthorized: invalid token\n',
    'Failed to send request: timed out after 30s\n',
    '> nx run @inventarch/language:language-build  [local cache]\n\nUnauthorized: invalid token\n',
    '::group::🔁 > nx run @inventarch/language:language-build  [remote cache]\n\nUnauthorized: invalid token\n',
    '::group::✅ > nx run @inventarch/language:language-build\n\nUnauthorized: invalid token\n',
    '> nx run @inventarch/language:language-build\n\n> pnpm tests:run --task language:build\n\nUnauthorized: invalid token\n',
  ])
    expect(looksLikeCacheTransportFailure(replayed), replayed).toBe(false);
});

it('reads a long run of blank lines in linear time', () => {
  // A replayed body can hold any number of blank lines. Matched at every line start with the failed task's header
  // checked first, they cost time quadratic in their number: about a minute for these, against a millisecond.
  const started = performance.now();
  expect(looksLikeCacheTransportFailure(`${'\n'.repeat(100_000)}> nx run a:b\n\nUnauthorized: x\n`)).toBe(true);
  expect(performance.now() - started).toBeLessThan(5_000);
});

it('retries a failed cache request with the local cache kept, and says why in a GitHub warning', async () => {
  const invoke = vi
    .spyOn(subprocess, 'runBounded')
    .mockResolvedValueOnce(failedRun(`${NX_CACHE_ERRORS[0]}\n\nPass --verbose to see the stacktrace.\n`))
    .mockResolvedValueOnce({ ...failedRun(''), stdout: 'Test Files 1 failed' });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const saved = {
    actions: process.env['GITHUB_ACTIONS'],
    server: process.env[CACHE_SERVER_VARIABLE],
    token: process.env[CACHE_TOKEN_VARIABLE],
  };
  process.env['GITHUB_ACTIONS'] = 'true';
  process.env[CACHE_SERVER_VARIABLE] = 'https://cache.example.test';
  process.env[CACHE_TOKEN_VARIABLE] = 'probe-token';
  try {
    expect(await orchestrate(root, { tasks: [PROBE], remote: true })).toMatchObject({
      status: 'failed',
      remote: 'retired-after-transport-failure',
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0]![2].env).toHaveProperty(CACHE_SERVER_VARIABLE, 'https://cache.example.test');
    expect(invoke.mock.calls[1]![2].env).not.toHaveProperty(CACHE_SERVER_VARIABLE);
    expect(invoke.mock.calls[1]![2].env).not.toHaveProperty(CACHE_TOKEN_VARIABLE);
    // The request wrote nothing locally, and what the first attempt finished is in the local cache: keep it.
    expect(invoke.mock.calls[1]![1]).not.toContain('--skip-nx-cache');
    expect(log).toHaveBeenCalledWith(
      '::warning title=Nx cache fallback::Nx reported "Failed to send request: error sending request for url (https://cache.example.test/v1/cache/10489617692160495416)"; running the requested tasks again with remote reuse disabled and the local cache kept.',
    );
    // This file runs the orchestrator inside an outer run, which streams these lines as a task's output.
    const printed = [...log.mock.calls, ...error.mock.calls].map((call) => call.join(' '));
    expect(printed.length).toBeGreaterThan(1);
    for (const line of printed) expect(looksLikeCacheTransportFailure(`@inventarch/ia: ${line}`), line).toBe(false);
  } finally {
    for (const [name, value] of [
      ['GITHUB_ACTIONS', saved.actions],
      [CACHE_SERVER_VARIABLE, saved.server],
      [CACHE_TOKEN_VARIABLE, saved.token],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    error.mockRestore();
    log.mockRestore();
    invoke.mockRestore();
  }
});

it('retries without any cache when a download in the same run broke, whatever failed first', async () => {
  // A failed store, then a restore that unpacked part of an entry before it failed.
  const invoke = vi
    .spyOn(subprocess, 'runBounded')
    .mockResolvedValueOnce(failedRun(`${NX_CACHE_ERRORS[1]}\n\n${NX_CACHE_ERRORS[5]}\n`))
    .mockResolvedValueOnce({ ...failedRun(''), stdout: 'Test Files 1 failed' });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await orchestrate(root, { tasks: [PROBE] });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]![1]).toContain('--skip-nx-cache');
    expect(error).toHaveBeenCalledWith(
      'A cache transfer failed; retrying with all cache reuse disabled. The original diagnostics appear above.',
    );
  } finally {
    error.mockRestore();
    invoke.mockRestore();
  }
});

/**
 * A local cache endpoint that fails the ways the real one has: `drops` closes every connection, so the first restore
 * never completes; `refuses-store` answers each restore as a miss and closes each store, after the task has passed;
 * `unauthorized-store` answers each restore as a miss and each store with a plain-text 401, which Nx prints under the
 * failed task without its banner; `unavailable` answers 503.
 */
async function failingCache(failure: 'drops' | 'refuses-store' | 'unauthorized-store' | 'unavailable') {
  const requests: string[] = [];
  const server =
    failure === 'drops'
      ? createTcpServer((socket) => {
          requests.push('connection');
          socket.destroy();
        })
      : createHttpServer((request, response) => {
          requests.push(`${request.method} ${request.url}`);
          if (failure === 'unavailable') response.writeHead(503, { 'content-type': 'text/plain' }).end('unavailable');
          else if (request.method === 'GET') response.writeHead(404).end();
          else if (failure === 'unauthorized-store') {
            request.resume();
            response.writeHead(401, { 'content-type': 'text/plain' }).end('invalid token');
          } else request.socket.destroy();
        });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((closed) => {
        if ('closeAllConnections' in server) server.closeAllConnections();
        server.close(() => closed());
      }),
  };
}

it.each(['drops', 'refuses-store', 'unauthorized-store', 'unavailable'] as const)(
  'runs the task again without the remote cache when the cache endpoint %s',
  async (failure) => {
    const cache = await failingCache(failure);
    const saved = {
      actions: process.env['GITHUB_ACTIONS'],
      server: process.env[CACHE_SERVER_VARIABLE],
      token: process.env[CACHE_TOKEN_VARIABLE],
      epoch: process.env['NX_CACHE_EPOCH'],
    };
    // A fresh epoch is a local miss, so Nx asks the endpoint before it runs anything.
    process.env['GITHUB_ACTIONS'] = 'true';
    process.env['NX_CACHE_EPOCH'] = `probe-${failure}-${Date.now()}`;
    process.env[CACHE_SERVER_VARIABLE] = cache.url;
    process.env[CACHE_TOKEN_VARIABLE] = 'probe-token';
    const invoke = vi.spyOn(subprocess, 'runBounded');
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    try {
      const result = await orchestrate(root, { tasks: [PROBE], remote: true, timeoutMs: 10 * 60_000 });
      expect(cache.requests.length).toBeGreaterThan(0);
      expect(result).toMatchObject({
        status: 'passed',
        executed: [PROBE],
        missing: [],
        remote: 'retired-after-transport-failure',
      });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke.mock.calls[1]![2].env).not.toHaveProperty(CACHE_SERVER_VARIABLE);
      expect(invoke.mock.calls[1]![1]).not.toContain('--skip-nx-cache');
      expect(log.mock.calls.some((call) => String(call[0]).startsWith('::warning title=Nx cache fallback::'))).toBe(
        true,
      );
      // Nx kept the passed task locally before its upload failed, so the retry restores it instead of running it again.
      if (failure.endsWith('-store')) expect((await invoke.mock.results[1]!.value).stdout).toContain('[local cache]');
      // Simulate an outer Nx `--output-style stream` run capturing this task's output: none of its prefixed lines
      // may trigger a false cache-transport fallback in the outer orchestrator.
      const attemptOutputs = await Promise.all(
        invoke.mock.results.map(async (entry) => {
          const settled = (await entry.value) as { stdout: string; stderr: string };
          return `${settled.stdout}\n${settled.stderr}`;
        }),
      );
      const consoleLines = [...log.mock.calls, ...error.mock.calls].map((call) => call.join(' '));
      const streamedToOuter = [...attemptOutputs, ...consoleLines]
        .join('\n')
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => `tools-testing: ${line}`)
        .join('\n');
      expect(looksLikeCacheTransportFailure(streamedToOuter)).toBe(false);
    } finally {
      error.mockRestore();
      log.mockRestore();
      invoke.mockRestore();
      for (const [name, value] of [
        ['GITHUB_ACTIONS', saved.actions],
        [CACHE_SERVER_VARIABLE, saved.server],
        [CACHE_TOKEN_VARIABLE, saved.token],
        ['NX_CACHE_EPOCH', saved.epoch],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await cache.close();
    }
  },
  20 * 60_000,
);

it('hashes source fixtures only for their reader tasks', async () => {
  const ids = ['language:build', 'graph:build', 'tools:test-testing', 'tools:test-distribution'];
  const baseline = await taskHashes(ids);
  const path = resolve(root, 'tools/testing/fixtures/source.ts'),
    original = readFileSync(path);
  try {
    writeInput(path, Buffer.concat([original, Buffer.from('\n// fixture-only mutation\n')]));
    const changed = await taskHashes(ids);
    for (const id of ['language:build', 'graph:build']) expect(changed[id], id).toBe(baseline[id]);
    for (const id of ['tools:test-testing', 'tools:test-distribution']) expect(changed[id], id).not.toBe(baseline[id]);
  } finally {
    writeInput(path, original);
    expect(await taskHashes(ids)).toEqual(baseline);
  }
}, 120000);

let installation: Promise<void> | undefined;
/** Query the installed hasher, including project expansion and discovered inputs. */
async function taskHashes(ids: readonly string[]): Promise<Record<string, string>> {
  const source = `
    const { createProjectGraphAsync } = require('nx/src/project-graph/project-graph');
    const { createTaskGraph } = require('nx/src/tasks-runner/create-task-graph');
    const { createTaskHasher } = require('nx/src/hasher/create-task-hasher');
    const { readNxJson } = require('nx/src/config/nx-json');
    (async () => {
      const { nxTaskFor } = await import('./tools/testing/nx-plugin.mjs');
      const manifest = require(process.cwd() + '/tools/testing/tasks.json');
      const ids = ${JSON.stringify(ids)};
      const refs = ids.map(id => nxTaskFor(process.cwd(), manifest.tasks, id));
      const coordinates = refs.map(ref => ref.split(':'));
      const graph = await createProjectGraphAsync();
      const taskGraph = createTaskGraph(graph, {}, [...new Set(coordinates.map(row => row[0]))], coordinates.map(row => row[1]), undefined, {}, true);
      const tasks = refs.map(ref => taskGraph.tasks[ref]);
      const hashes = await createTaskHasher(graph, readNxJson(), {}).hashTasks(tasks, taskGraph, process.env);
      console.log(JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, hashes[i].value]))));
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  const result = await runBounded(process.execPath, ['-e', source], {
    cwd: root,
    timeoutMs: 120_000,
    env: { ...process.env, NX_DAEMON: 'false' },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as Record<string, string>;
}

it(
  'invalidates dependency scanners when filesystem-discovered imports or manifests change',
  async () => {
    await installWorkspace();
    const ids = ['dependencies:check', 'tools:test-dependencies'];
    const baseline = await taskHashes(ids);
    for (const file of [
      'packages/graph/src/index.ts',
      'packages/graph/src/cache-added.ts',
      'packages/graph/package.json',
      'apps/runner/src/context.ts',
      'apps/runner/package.json',
      '.ia/src/systems/session-system/package.json',
      '.ia/src/systems/session-system/src/index.ts',
    ]) {
      const path = resolve(root, file),
        original = existsSync(path) ? readFileSync(path) : null;
      try {
        writeInput(
          path,
          Buffer.concat([
            original ?? Buffer.from(''),
            Buffer.from(file.endsWith('.json') ? '\n ' : '\nimport "@inventarch/runtime";\n'),
          ]),
        );
        const changed = await taskHashes(ids);
        for (const id of ids) expect(changed[id], `${id}: ${file}`).not.toBe(baseline[id]);
        if (file === 'packages/graph/src/index.ts') {
          const checked = await runBounded(process.execPath, ['--import', 'tsx', 'tools/dependencies/check.ts'], {
            cwd: root,
            timeoutMs: 30_000,
          });
          expect(checked.status).toBe(1);
          expect(checked.stdout + checked.stderr).toContain('@inventarch/graph may not depend on @inventarch/runtime');
        }
      } finally {
        if (original === null) rmSync(path);
        else writeInput(path, original);
        expect(await taskHashes(ids), `Restored ${file}`).toEqual(baseline);
      }
    }
  },
  20 * 60_000,
);

it(
  'invalidates configuration readers and distribution fixtures without invalidating unrelated builds',
  async () => {
    await installWorkspace();
    const ids = ['tools:test-testing', 'tools:test-temp', 'distribution:test', 'language:build'];
    const baseline = await taskHashes(ids);
    for (const [file, affected] of [
      ['apps/vscode/vitest.config.mts', ['tools:test-testing', 'tools:test-temp']],
      ['apps/runner/vitest.config.mts', ['tools:test-testing', 'tools:test-temp']],
      ['packages/graph/vitest.config.mts', ['tools:test-testing', 'tools:test-temp']],
      ['.ia/src/systems/session-system/vitest.config.mts', ['tools:test-testing', 'tools:test-temp']],
      // tools:test-temp reads the plain-JavaScript scripts beside app and package tests.
      ['apps/cli/tests/fake-doctor.mjs', ['tools:test-temp']],
      ['packages/runtime/tests/golden/write.mjs', ['tools:test-temp']],
      ['distributions/product-structure/README.md', ['distribution:test']],
    ] as const) {
      const path = resolve(root, file),
        original = readFileSync(path);
      try {
        writeInput(path, Buffer.concat([original, Buffer.from('\n ')]));
        const changed = await taskHashes(ids);
        for (const id of affected) expect(changed[id], `${id}: ${file}`).not.toBe(baseline[id]);
        expect(changed['language:build'], file).toBe(baseline['language:build']);
      } finally {
        writeInput(path, original);
        expect(await taskHashes(ids), `Restored ${file}`).toEqual(baseline);
      }
    }
    const schedule = resolve(root, 'tools/testing/schedule.json'),
      original = readFileSync(schedule);
    try {
      writeInput(schedule, Buffer.concat([original, Buffer.from('\n ')]));
      expect((await taskHashes(ids))['language:build']).toBe(baseline['language:build']);
    } finally {
      writeInput(schedule, original);
    }
  },
  20 * 60_000,
);

/**
 * Replaces the shared root junction with a real install of the clone. Workspace packages resolve one
 * another by name through links a junction does not carry, and a real install is also necessary for
 * portable declaration generation: sharing package junctions resolves inferred types back into the
 * original checkout (TS2742). The populated store is resolved in the source checkout, because a Windows
 * temp clone can be on a different drive, where pnpm otherwise selects a different, empty store.
 */
const installWorkspace = (): Promise<void> =>
  (installation ??= (async () => {
    const storeDirectory = execFileSync('pnpm', ['store', 'path'], {
      cwd: sourceRoot,
      shell: true,
      encoding: 'utf8',
      timeout: 30_000,
    }).trim();
    if (!existsSync(storeDirectory)) throw new Error(`Source pnpm store does not exist: ${storeDirectory}`);
    rmSync(resolve(root, 'node_modules'), { recursive: true, force: true });
    const installed = await runBounded(
      'pnpm',
      ['install', '--prefer-offline', '--frozen-lockfile', '--ignore-scripts'],
      {
        cwd: root,
        shell: true,
        timeoutMs: 120_000,
        env: { ...process.env, npm_config_store_dir: storeDirectory },
      },
    );
    if (installed.status !== 0 || installed.timedOut)
      throw new Error(
        `Probe install failed (status ${installed.status}, timed out: ${installed.timedOut}, store: ${storeDirectory})\n${installed.stdout}\n${installed.stderr}`,
      );
  })());

// A tools task imports package sources by relative path, reads root documents through the filesystem, and
// shares a directory tree with unrelated tools. Its result must follow the first two and ignore the third.
const TOOL = 'kernel:check';
const probeFile = async (
  file: string,
): Promise<{ changed: 'executed' | 'restored'; after: 'executed' | 'restored' }> => {
  const path = resolve(root, file);
  expect(existsSync(path)).toBe(false);
  await installWorkspace();
  await outcome(TOOL);
  let changed: 'executed' | 'restored';
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeInput(path, 'export const cacheProbe = true;\n');
    changed = await outcome(TOOL);
  } finally {
    rmSync(path, { force: true });
  }
  return { changed, after: await outcome(TOOL) };
};

it.each([
  // The kernel generator imports packages/language/src; the import graph, not a declared list, makes it an input.
  'packages/language/src/cache-probe.ts',
  // A fixture beside a dependency's tests can be imported by a consumer's test, so it stays an input.
  'packages/language/tests/cache-probe-fixture.ts',
  // Root documents are read through the filesystem, which no import graph sees.
  'docs/cache-probe.md',
])(
  'misses a tools task when %s changes',
  async (file) => {
    expect(await probeFile(file)).toEqual({ changed: 'executed', after: 'restored' });
  },
  20 * 60_000,
);

it.each([
  // An unrelated tool's test is neither imported nor read by the kernel generator.
  'tools/docs/cache-probe.test.ts',
  // The task runner is every task's input, but its tests are not.
  'tools/testing/cache-probe.test.ts',
  // A dependency's test file is never imported by its consumers.
  'packages/language/tests/cache-probe.test.ts',
])(
  'restores a tools task when only %s changes',
  async (file) => {
    expect(await probeFile(file)).toEqual({ changed: 'restored', after: 'restored' });
  },
  20 * 60_000,
);

it(
  "invalidates a task when its own manifest entry changes, not when another project's does",
  async () => {
    await installWorkspace();
    const path = resolve(root, 'tools/testing/tasks.json');
    const original = readFileSync(path, 'utf8');
    expect(original).not.toContain('"taskTimeoutMs": 599999');
    const withTimeout = (id: string): string => {
      const manifest = JSON.parse(original) as { tasks: { id: string; taskTimeoutMs?: number }[] };
      const entry = manifest.tasks.find((task) => task.id === id);
      if (!entry) throw new Error(`Unknown task ${id}`);
      entry.taskTimeoutMs = 599_999;
      return `${JSON.stringify(manifest, null, 2)}\n`;
    };
    // Warm the baseline here rather than relying on an earlier case having run.
    await outcome(TOOL);
    expect(await outcome(TOOL)).toBe('restored');
    try {
      writeInput(path, withTimeout('tools:test-docs'));
      expect(await outcome(TOOL)).toBe('restored');
      writeInput(path, withTimeout(TOOL));
      expect(await outcome(TOOL)).toBe('executed');
    } finally {
      writeInput(path, original);
    }
    expect(await outcome(TOOL)).toBe('restored');
  },
  20 * 60_000,
);

it(
  'hashes selected CLI tests independently while retaining helpers, production and read trees',
  async () => {
    await installWorkspace();
    // Ask the installed Nx hasher in a fresh process after each mutation. This exercises real
    // project/dependency expansion and exclusion precedence without rerunning long host journeys.
    const source = `
    const { createProjectGraphAsync } = require('nx/src/project-graph/project-graph');
    const { createTaskGraph } = require('nx/src/tasks-runner/create-task-graph');
    const { createTaskHasher } = require('nx/src/hasher/create-task-hasher');
    const { readNxJson } = require('nx/src/config/nx-json');
    (async () => {
      const graph = await createProjectGraphAsync();
      const targets = ['cli-test-unit', 'cli-test-host-registration', 'cli-test-host-doctor'];
      const taskGraph = createTaskGraph(graph, {}, ['@inventarch/cli'], targets, undefined, {}, true);
      const tasks = Object.values(taskGraph.tasks);
      const hashes = await createTaskHasher(graph, readNxJson(), {}).hashTasks(tasks, taskGraph, process.env);
      console.log(JSON.stringify(Object.fromEntries(tasks.map((task, index) => [task.target.target, hashes[index].value]))));
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(1); });
  `;
    const hashes = async (): Promise<Record<string, string>> => {
      const result = await runBounded(process.execPath, ['-e', source], {
        cwd: root,
        timeoutMs: 120_000,
        env: { ...process.env, NX_DAEMON: 'false' },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim()) as Record<string, string>;
    };
    const baseline = await hashes();
    const probe = async (file: string): Promise<Record<string, boolean>> => {
      const path = resolve(root, file),
        original = existsSync(path) ? readFileSync(path) : null;
      try {
        mkdirSync(dirname(path), { recursive: true });
        // Whitespace is sufficient to change the input and preserves JSON, TS and IA syntax.
        writeInput(path, Buffer.concat([original ?? Buffer.from(''), Buffer.from('\n ')]));
        const changed = await hashes();
        return Object.fromEntries(Object.keys(baseline).map((task) => [task, changed[task] !== baseline[task]]));
      } finally {
        if (original === null) rmSync(path);
        else writeInput(path, original);
        expect(await hashes(), `Restored ${file}`).toEqual(baseline);
      }
    };
    expect(await probe('apps/cli/tests/args.test.ts')).toEqual({
      'cli-test-unit': true,
      'cli-test-host-registration': false,
      'cli-test-host-doctor': false,
    });
    expect(await probe('apps/cli/tests/host-registration.test.ts')).toEqual({
      'cli-test-unit': false,
      'cli-test-host-registration': true,
      'cli-test-host-doctor': false,
    });
    for (const file of [
      'apps/cli/tests/host-fixture.ts',
      'apps/cli/tests/cache-probe-helper.ts',
      'apps/cli/src/args.ts',
      'apps/cli/assets/cache-probe.txt',
    ]) {
      expect(await probe(file), file).toEqual({
        'cli-test-unit': true,
        'cli-test-host-registration': true,
        'cli-test-host-doctor': true,
      });
    }
    const records = await probe('.ia/authoring.resources.json');
    expect(records['cli-test-host-registration']).toBe(true);
    expect(records['cli-test-host-doctor']).toBe(true);
    expect(await hashes()).toEqual(baseline);
  },
  20 * 60_000,
);

it(
  'invalidates native corpus readers for edits and new records while preserving unrelated builds',
  async () => {
    await installWorkspace();
    const readers = [
      'graph:test',
      'compliance:test',
      'vscode:test',
      'db:test',
      'runtime:test',
      'authoring-system:test',
      'language:test',
      'workspace-runtime:test',
    ];
    const source = `
    const { readFileSync } = require('node:fs');
    const { createProjectGraphAsync } = require('nx/src/project-graph/project-graph');
    const { createTaskGraph } = require('nx/src/tasks-runner/create-task-graph');
    const { createTaskHasher } = require('nx/src/hasher/create-task-hasher');
    const { readNxJson } = require('nx/src/config/nx-json');
    (async () => {
      const { nxTaskFor } = await import('./tools/testing/nx-plugin.mjs');
      const manifest = JSON.parse(readFileSync('tools/testing/tasks.json', 'utf8'));
      const ids = ${JSON.stringify([...readers, 'language:build'])};
      const references = ids.map(id => nxTaskFor(process.cwd(), manifest.tasks, id));
      const coordinates = references.map(ref => ref.split(':'));
      const graph = await createProjectGraphAsync();
      const taskGraph = createTaskGraph(graph, {}, [...new Set(coordinates.map(row => row[0]))], coordinates.map(row => row[1]), undefined, {}, true);
      const tasks = references.map(ref => taskGraph.tasks[ref]);
      if (tasks.some(task => !task)) throw new Error('Missing native-reader task');
      const hashes = await createTaskHasher(graph, readNxJson(), {}).hashTasks(tasks, taskGraph, process.env);
      console.log(JSON.stringify(Object.fromEntries(ids.map((id, index) => [id, hashes[index].value]))));
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(1); });
  `;
    const hashes = async (): Promise<Record<string, string>> => {
      const result = await runBounded(process.execPath, ['-e', source], {
        cwd: root,
        timeoutMs: 120_000,
        env: { ...process.env, NX_DAEMON: 'false' },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim()) as Record<string, string>;
    };
    const baseline = await hashes();
    const probe = async (file: string, affected: readonly string[]): Promise<void> => {
      const path = resolve(root, file),
        original = existsSync(path) ? readFileSync(path) : null;
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeInput(
          path,
          Buffer.concat([original ?? Buffer.from('#! ia 1.0\n'), Buffer.from('\n# cache input mutation\n')]),
        );
        const changed = await hashes();
        for (const id of affected) expect(changed[id], `${id} after ${file}`).not.toBe(baseline[id]);
        // Production language builds consume the generated embed, not these authored test inputs.
        expect(changed['language:build'], file).toBe(baseline['language:build']);
      } finally {
        if (original === null) rmSync(path);
        else writeInput(path, original);
        expect(await hashes(), `Restored ${file}`).toEqual(baseline);
      }
    };
    await probe('.ia/src/floor/kind.ia', readers);
    await probe('.ia/src/floor/cache-probe.ia', readers);
    await probe('packages/compliance/fixtures/language/format/pass/token-spacing.ia', ['language:test']);
    // The runtime's host adapter tests compare the repository target's skills with these committed files.
    await probe('.claude/skills/ia-authoring/SKILL.md', ['runtime:test']);
    await probe('.agents/skills/ia-authoring/SKILL.md', ['runtime:test']);
    // R21 reads pending notes and discovers consumed history without import edges. Exercise
    // existing content, new membership, deletion and exact restoration without version bumps.
    const historical = readdirSync(resolve(root, 'releases/changesets'))
      .filter((name) => name.endsWith('.json'))
      .sort()[0]!;
    for (const file of [
      'releases/pending/mandate-resolution.json',
      `releases/changesets/${historical}`,
      'releases/changesets/cache-probe.json',
    ]) {
      const path = resolve(root, file),
        original = existsSync(path) ? readFileSync(path) : null,
        document =
          original === null
            ? file.startsWith('releases/pending/')
              ? {
                  format: 'ia.npm-change-note.v1',
                  bump: 'none',
                  title: 'Cache probe',
                  packages: ['@inventarch/runtime'],
                  paths: ['packages/runtime/'],
                }
              : { format: 'ia.npm-changeset.v1', state: 'consumed', changes: [] }
            : JSON.parse(original.toString());
      const changedRuntime = async (previousHash: string): Promise<string> => {
        const changed = await hashes();
        expect(changed['runtime:test'], file).not.toBe(previousHash);
        expect(changed['language:build'], file).toBe(baseline['language:build']);
        return changed['runtime:test']!;
      };
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeInput(
          path,
          JSON.stringify({ ...document, summary: 'the edit guard evaluateMandateGuard; no Door operation does' }),
        );
        const first = await changedRuntime(baseline['runtime:test']!);
        writeInput(
          path,
          JSON.stringify({ ...document, summary: 'the edit guard evaluateMandateGuard; every Door operation does' }),
        );
        await changedRuntime(first);
        rmSync(path);
        if (original === null) expect(await hashes(), `Removed new ${file}`).toEqual(baseline);
        else await changedRuntime(baseline['runtime:test']!);
      } finally {
        if (original === null) rmSync(path, { force: true });
        else writeInput(path, original);
        expect(await hashes(), `Restored ${file}`).toEqual(baseline);
      }
    }
    // The workspace-runtime generator tests render the authored records of apps/cli's composition fixture.
    await probe('apps/cli/tests/fixtures/composition-workspace/.ia/src/composition.ia', ['workspace-runtime:test']);
  },
  20 * 60_000,
);

it(
  'merges an exported build cache (including hidden .ia outputs) and skips damaged indexes cleanly',
  async () => {
    const scratch = mkdtempSync(resolve(tmpdir(), 'ia-cache-probe-handoff-'));
    const laneCache = resolve(scratch, 'lane-cache');
    const laneData = resolve(scratch, 'lane-data');
    const buildCache = resolve(scratch, 'build-cache');
    const buildData = resolve(scratch, 'build-data');
    const damagedCache = resolve(scratch, 'damaged-cache');
    const damagedData = resolve(scratch, 'damaged-data');
    const exported = resolve(scratch, 'exported');
    const damagedExport = resolve(scratch, 'damaged-export');
    const savedCache = process.env['NX_CACHE_DIRECTORY'];
    const savedData = process.env['NX_WORKSPACE_DATA_DIRECTORY'];
    const hiddenDist = resolve(root, '.ia/src/systems/session-system/dist');
    try {
      await installWorkspace();
      process.env['NX_CACHE_DIRECTORY'] = laneCache;
      process.env['NX_WORKSPACE_DATA_DIRECTORY'] = laneData;
      const laneRun = await orchestrate(root, { tasks: ['service-contracts:build'] });
      expect(laneRun.status).toBe('passed');
      expect(laneRun.executed).toEqual(['service-contracts:build']);

      process.env['NX_CACHE_DIRECTORY'] = buildCache;
      process.env['NX_WORKSPACE_DATA_DIRECTORY'] = buildData;
      const buildRun = await orchestrate(root, { tasks: ['session-system:build'] });
      expect(buildRun.status).toBe('passed');
      expect(buildRun.executed).toEqual(['session-system:build']);
      expect(existsSync(resolve(hiddenDist, 'index.js'))).toBe(true);
      expect(exportBuildCache(root, exported).entries).toBeGreaterThanOrEqual(1);

      // Delete the hidden .ia dist output on disk before merging so restoration must unpack it from cache.
      rmSync(hiddenDist, { recursive: true, force: true });
      expect(existsSync(resolve(hiddenDist, 'index.js'))).toBe(false);

      process.env['NX_CACHE_DIRECTORY'] = laneCache;
      process.env['NX_WORKSPACE_DATA_DIRECTORY'] = laneData;
      expect(mergeBuildCache(root, exported).copiedEntries).toBeGreaterThanOrEqual(1);

      const combined = await orchestrate(root, { tasks: ['service-contracts:build', 'session-system:build'] });
      expect(combined.status).toBe('passed');
      expect(combined.executed).toEqual([]);
      expect([...combined.restored].sort()).toEqual(['service-contracts:build', 'session-system:build']);
      expect(existsSync(resolve(hiddenDist, 'index.js'))).toBe(true);

      // A damaged empty SQLite index in a handoff artifact must be skipped so a cold lane rebuilds cleanly.
      cpSync(exported, damagedExport, { recursive: true });
      const exportedDb = readdirSync(resolve(damagedExport, 'workspace-data')).find((name) => name.endsWith('.db'))!;
      writeFileSync(resolve(damagedExport, 'workspace-data', exportedDb), '');
      process.env['NX_CACHE_DIRECTORY'] = damagedCache;
      process.env['NX_WORKSPACE_DATA_DIRECTORY'] = damagedData;
      const damagedMerge = mergeBuildCache(root, damagedExport);
      expect(damagedMerge.copiedDatabases).toBe(0);
      expect(damagedMerge.skippedInvalidDatabases).toBe(1);
      const rebuilt = await orchestrate(root, { tasks: ['service-contracts:build'] });
      expect(rebuilt.status).toBe('passed');
      expect(rebuilt.executed).toEqual(['service-contracts:build']);
    } finally {
      if (savedCache === undefined) delete process.env['NX_CACHE_DIRECTORY'];
      else process.env['NX_CACHE_DIRECTORY'] = savedCache;
      if (savedData === undefined) delete process.env['NX_WORKSPACE_DATA_DIRECTORY'];
      else process.env['NX_WORKSPACE_DATA_DIRECTORY'] = savedData;
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  20 * 60_000,
);
