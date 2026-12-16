import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { HOST_TREE_LIMITS, packTree } from '@inventarch/distribution/ustar';
import { selfSigned } from '@tools/testing/self-signed.js';
import { vi } from 'vitest';
import type { Result } from '../src/consumer.js';
import { initialized } from './host-fixture.js';
import { run as dispatched, scratch } from './workspace-fixture.js';
import type { HostOptions } from './workspace-fixture.js';

/**
 * An npm package of kits (contract C7b, ia-kb `dec-133`): the local stand-in in `fixtures/kits-package` (provenance in
 * its PROVENANCE.json), its package.json and the real IA archive of the ia-kb kit 0.9.0, packed here into an npm-style
 * tarball. `IA_NPM` runs tests/fake-npm.mjs instead of npm. The tarball comes from a loopback HTTPS host that the fake's
 * `npm view` names as `dist.tarball`, and the host's operator approves.
 */
const FIXTURE = fileURLToPath(new URL('./fixtures/kits-package/', import.meta.url));
export const FAKE_NPM = fileURLToPath(new URL('./fake-npm.mjs', import.meta.url));
export const manifest = JSON.parse(readFileSync(join(FIXTURE, 'package.json.txt'), 'utf8')) as {
  name: string;
  version: string;
  ia: { kits: { id: string; version: string; archive: string; manifest: string }[] };
};
export const kit = manifest.ia.kits[0]!;
export const tarball = packTree(
  new Map([
    ['package/package.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
    [`package/archives/${kit.archive}.ia.tgz`, readFileSync(join(FIXTURE, 'archives', `${kit.archive}.ia.tgz`))],
    [
      `package/archives/${kit.archive}.distribution.json`,
      readFileSync(join(FIXTURE, 'archives', `${kit.archive}.distribution.json`)),
    ],
  ]),
  HOST_TREE_LIMITS,
);
export const LIMIT = 64 * 1024 * 1024;
/** The same package as exactly `size` bytes: gzip's header takes a comment of any length, which no reader unpacks. */
export function padded(size: number): Buffer {
  if (tarball[3] !== 0) throw new Error('the packed tarball already has gzip header fields');
  const head = Buffer.from(tarball.subarray(0, 10));
  head[3] = 0x10;
  const comment = Buffer.alloc(size - tarball.length, 'a');
  comment[comment.length - 1] = 0;
  return Buffer.concat([head, comment, tarball.subarray(10)]);
}
export const integrityOfBytes = (bytes: Uint8Array): string =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
export const integrity = integrityOfBytes(tarball);
export const cachePathOf = (cache: string, value: string): string => {
  const hex = Buffer.from(value.slice('sha512-'.length), 'base64').toString('hex');
  return join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
};

type Answer = (response: ServerResponse, request: IncomingMessage) => unknown;
const HOST = 'tarballs.test',
  { key, cert } = selfSigned(HOST, 'localhost'),
  untrusted = selfSigned(HOST);
export const certificate = cert;
const answers = new Map<string, Answer>();
/** The path of every request either host received. */
export const requests: string[] = [];
const answer = (request: IncomingMessage, response: ServerResponse): void => {
  requests.push(request.url!);
  void answers.get(request.url!)!(response, request);
};
const listening = async (credentials: { key: string; cert: string }) => {
  const server = createServer(credentials, answer);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  return server;
};
const servers = { trusted: await listening({ key, cert }), untrusted: await listening(untrusted) };
// This worker trusts the first host's certificate only, as NODE_EXTRA_CA_CERTS would make a whole process do.
tls.setDefaultCACertificates([...tls.getCACertificates(), cert]);
export function closeHosts(): void {
  for (const server of Object.values(servers)) {
    server.closeAllConnections();
    server.close();
  }
}
let served = 0;
/** Answers a new path, and gives its URL. */
export function serve(reply: Answer, host: string = HOST, server: keyof typeof servers = 'trusted'): string {
  const path = `/${(served += 1)}/package.tgz`;
  answers.set(path, reply);
  return `https://${host}:${(servers[server].address() as AddressInfo).port}${path}`;
}
export const whole =
  (bytes: Uint8Array): Answer =>
  (response) =>
    response.end(bytes);
/**
 * Streams `bytes` as fast as the client reads them, or with a pause after each MiB. With `hold` the response stays open
 * after its last byte, so only a client that stops on its own count ever leaves. `finished` is called at a normal end.
 */
export const streamed =
  (
    bytes: Uint8Array,
    options: { pause?: number; declared?: number; hold?: boolean; finished?: () => void } = {},
  ): Answer =>
  async (response) => {
    const gone = new AbortController();
    response.on('close', () => gone.abort());
    response.writeHead(200, options.declared === undefined ? {} : { 'content-length': options.declared });
    try {
      for (let at = 0; at < bytes.length; at += 1024 * 1024) {
        if (!response.write(bytes.subarray(at, at + 1024 * 1024)))
          await new Promise<void>((done) => {
            response.once('drain', done);
            gone.signal.addEventListener('abort', () => done(), { once: true });
          });
        gone.signal.throwIfAborted();
        if (options.pause !== undefined) await sleep(options.pause, undefined, { signal: gone.signal });
      }
      if (options.hold === true) await sleep(20_000, undefined, { signal: gone.signal });
    } catch {
      return;
    }
    options.finished?.();
    response.end();
  };

/** One in-process `ia` whose tarball host resolves to the loopback address; only the operator's approval admits it. */
export const run = (argv: readonly string[], options: HostOptions = {}): Promise<Result> =>
  dispatched(argv, { resolve: async () => [{ address: '127.0.0.1', family: 4 }], ...options });
/** The fake `npm view` answer for `bytes` served at `url`. */
export const viewOf = (bytes: Uint8Array | string, url?: string): string =>
  JSON.stringify({
    ...manifest,
    dist: {
      integrity: typeof bytes === 'string' ? bytes : integrityOfBytes(bytes),
      ...(url === undefined ? {} : { tarball: url }),
    },
  });
const published = serve(whole(tarball));
export async function workspace() {
  const { root, env: base } = await initialized();
  const dir = scratch('npm');
  const cache = join(dir, 'cache');
  const log = join(dir, 'calls.jsonl');
  const env: Record<string, string> = {
    ...base,
    IA_CONFIG_HOME: join(dir, 'config'),
    IA_NPM: FAKE_NPM,
    IA_NPM_LOG: log,
    IA_PRIVATE_REGISTRIES: `${HOST},localhost`,
    FAKE_NPM_VIEW: viewOf(tarball, published),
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
  return { root, env, cache, calls, dir };
}
/** Points the system temp folder at a new one until `vi.unstubAllEnvs`, and lists what is in it. */
export function ownTemp(dir: string): { readonly path: string; readonly entries: () => string[] } {
  const path = join(dir, 'temp folder');
  mkdirSync(path);
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, path);
  return { path, entries: () => readdirSync(path) };
}
export const lockFile = (root: string): string => resolve(root, '.ia/distributions.lock.json');
export const lockOf = (root: string) => JSON.parse(readFileSync(lockFile(root), 'utf8'));
export function writeCertificate(dir: string): string {
  const path = join(dir, 'certificate.pem');
  writeFileSync(path, certificate);
  return path;
}
