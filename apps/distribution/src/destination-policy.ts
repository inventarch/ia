import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { join } from 'node:path';
import { decodeDistributionJson } from '@inventarch/db/distribution';
import { DistributionError, fail, object, utf8 } from './files.js';
import { once, userBytes, userConfigDir, userRegistries } from './registry-config.js';
import { parseRegistryBase } from './registry-layout.js';

/** At most this many addresses in one answer; the first `PINNED` of an admitted one are connected to. */
const ANSWER_LIMIT = 64,
  PINNED = 16;

type Env = Readonly<Record<string, string | undefined>>;
export interface Address {
  readonly address: string;
  readonly family: 4 | 6;
}
export type Resolver = (host: string) => Promise<readonly Address[]>;
export interface Pinned {
  readonly host: string;
  readonly port: number;
  readonly addresses: readonly Address[];
}
/**
 * Where the installer may connect (registry spec §5.1). One policy serves one command. Only operator sources approve a
 * private destination; a workspace file, a lock and the built-in default never do.
 */
export interface DestinationPolicy {
  /**
   * Resolves, classifies and pins `url`'s host, refusing `IA-DIST-DESTINATION-REFUSED` before any request. `null` means
   * the operator approved the origin and the process runs behind an environment proxy, so Node routes the request. `what`
   * opens the refusal; a host with no usable address throws a plain error, which `fetchBounded` reports as unavailable.
   */
  admit(url: URL, signal: AbortSignal, what?: string): Promise<Pinned | null>;
  /** A fetch dispatcher that connects only to the admitted addresses, and its close. TLS still checks the host name. */
  connect(pinned: Pinned): Promise<{ readonly dispatcher: unknown; close(): Promise<void> }>;
  /** Whether the operator approved `url`'s origin, so `admit` never refuses it. */
  approves(url: URL): boolean;
  /** Why a request to `url` does not use the configured environment proxy, or null when it does or there is none. */
  unproxied(url: URL): string | null;
}
export interface DestinationOptions {
  readonly env: Env;
  /** `--registry`, when given. */
  readonly flag?: string | undefined;
  readonly platform?: string | undefined;
  readonly home?: string | undefined;
  readonly resolve?: Resolver | undefined;
}
/** `host` is the refused origin as `host:port`, so approving it admits no other port, or null when no approval can name it; `file` is the operator's destinations file. */
export class DestinationRefusedError extends DistributionError {
  constructor(
    message: string,
    readonly host: string | null,
    readonly file: string | null,
  ) {
    super('IA-DIST-DESTINATION-REFUSED', message);
    this.name = 'DestinationRefusedError';
  }
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.2', 32],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(network, prefix, 'ipv4');
// IPv6 is public only inside 2000::/3, less what the IANA special-purpose registry lists there as not globally reachable.
const global = new BlockList(),
  allocated = new BlockList();
global.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['3fff::', 20],
] as const)
  blocked.addSubnet(network, prefix, 'ipv6');
// The allocations inside 2001::/23 that the registry lists as globally reachable.
for (const [network, prefix] of [
  ['2001:1::1', 128],
  ['2001:1::2', 128],
  ['2001:1::3', 128],
  ['2001:3::', 32],
  ['2001:4:112::', 48],
  ['2001:20::', 28],
  ['2001:30::', 28],
] as const)
  allocated.addSubnet(network, prefix, 'ipv6');
/** The eight 16-bit groups of an IPv6 address; `new URL` writes every spelling, a dotted tail included, as hex groups. */
function groups(address: string): readonly number[] {
  const [head = '', tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split('::');
  const read = (part: string): number[] => (part === '' ? [] : part.split(':').map((group) => parseInt(group, 16)));
  const left = read(head),
    right = read(tail ?? '');
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}
/** The IPv4 address an IPv4-mapped, IPv4-compatible, NAT64 or 6to4 address carries. */
function embedded(address: string): string | undefined {
  const g = groups(address),
    dotted = (high: number, low: number): string => [high >> 8, high & 255, low >> 8, low & 255].join('.');
  if (g[0] === 0x2002) return dotted(g[1]!, g[2]!);
  const prefix = g
    .slice(0, 6)
    .map((group) => group.toString(16))
    .join(':');
  return ['0:0:0:0:0:ffff', '0:0:0:0:0:0', '64:ff9b:0:0:0:0'].includes(prefix) ? dotted(g[6]!, g[7]!) : undefined;
}
/** Whether a literal address is publicly routable; one that carries an IPv4 address is judged by it. */
export function publicAddress(value: string): boolean {
  const address = value.replace(/%.*$/, '');
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  const inner = embedded(address);
  if (inner !== undefined) return !blocked.check(inner, 'ipv4');
  return global.check(address, 'ipv6') && (!blocked.check(address, 'ipv6') || allocated.check(address, 'ipv6'));
}

/** A request's or an approval's host as `new URL` writes it, without the one trailing dot that names the DNS root. */
const hostOf = (url: URL): string => url.hostname.replace(/\.$/, '');
const originOf = (url: URL): string => `${hostOf(url)}:${url.port || '443'}`;
/**
 * `new URL` keeps shell and list characters such as `$(` and `,` in a host. A repository picks that text, so no message
 * offers it as an approval to paste, and no approval list admits it.
 */
const approvable = (host: string): boolean => /^(?:[a-z0-9._-]+|\[[0-9a-f:]+\])$/.test(host);
interface Approvals {
  /** `host:port` for one origin, or a bare `host` for every port. */
  readonly granted: ReadonlySet<string>;
  /** Why a source approves nothing. */
  readonly problems: readonly string[];
}
/** One `host` or `host:port` entry of `IA_PRIVATE_REGISTRIES` or `destinations.json`. */
function entry(value: string, source: string): string {
  const [, host, port] =
    /^(\[[^\]]+\]|[^\s:[\]/\\?#@*]+)(?::(\d{1,5}))?$/.exec(isIP(value) === 6 ? `[${value}]` : value) ?? [];
  const text = `https://${host}${port === undefined ? '' : `:${port}`}/`;
  if (host === undefined || !URL.canParse(text))
    return fail('INPUT-INVALID', `Invalid ${source} entry ${value}: expected host or host:port`);
  const url = new URL(text);
  if (!approvable(hostOf(url)))
    return fail('INPUT-INVALID', `Invalid ${source} entry ${value}: expected host or host:port`);
  return port === undefined ? hostOf(url) : originOf(url);
}
const listed = (env: Env): readonly string[] =>
  (env['IA_PRIVATE_REGISTRIES'] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .map((value) => entry(value, 'IA_PRIVATE_REGISTRIES'));
function destinationsFile(file: string): readonly string[] {
  const content = userBytes(file);
  if (content === null) return [];
  const row = object(decodeDistributionJson(utf8(content)), ['format', 'private']),
    hosts = row['private'];
  if (row['format'] !== 'ia.destinations.v1') fail('INPUT-INVALID', 'format must be ia.destinations.v1');
  if (!Array.isArray(hosts) || !hosts.every((host) => typeof host === 'string'))
    return fail('INPUT-INVALID', 'private must be a list of hosts');
  return hosts.map((host: string) => entry(host, 'private'));
}
/** Reads each source on its own: one that cannot be read approves nothing and says why, and the others still count. */
function approvals(sources: readonly (readonly [string, () => readonly string[]])[]): Approvals {
  const granted = new Set<string>(),
    problems: string[] = [];
  for (const [name, read] of sources)
    try {
      for (const host of read()) granted.add(host);
    } catch (error) {
      problems.push(`${name} approves nothing: ${error instanceof Error ? error.message : String(error)}`);
    }
  return { granted, problems };
}
/** The origin an HTTPS registry base names; a directory names none. */
function registryOrigin(value: string | undefined): readonly string[] {
  const base = value ? parseRegistryBase(value, '/') : undefined;
  return base?.kind === 'https' ? [originOf(new URL(base.url))] : [];
}

/**
 * Whether Node routes a request without a dispatcher through an environment proxy: the feature is on, and one of the
 * variables it reads for an https URL is set. A wrong answer is safe: only an approved origin is ever sent unpinned.
 */
export function proxied(env: Env, execArgv: readonly string[]): boolean {
  // Node reads `_` as `-` in an option name, and NODE_OPTIONS may quote a word.
  const flag = [...(env['NODE_OPTIONS'] ?? '').replaceAll('"', '').split(/\s+/), ...execArgv]
    .map((word) => word.replaceAll('_', '-'))
    .filter((word) => /^--(?:no-)?use-env-proxy$/.test(word))
    .at(-1);
  const enabled = flag === undefined ? env['NODE_USE_ENV_PROXY'] === '1' : flag === '--use-env-proxy';
  return enabled && ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'].some((name) => Boolean(env[name]));
}

/** `pending`, or the signal's reason as soon as it aborts; a system lookup itself cannot be cancelled. */
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, refuse) => {
    const abort = (): void => refuse(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void pending.then(done, refuse).finally(() => signal.removeEventListener('abort', abort));
  });
}
export const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, order: 'verbatim' })) as readonly Address[];

function policy(
  read: () => Approvals,
  file: string | null,
  behindProxy: boolean,
  resolve: Resolver = systemResolver,
): DestinationPolicy {
  const approved = (url: URL): boolean => {
    const { granted } = read();
    return granted.has(hostOf(url)) || granted.has(originOf(url));
  };
  const where = file === null ? 'IA_PRIVATE_REGISTRIES' : `${file} or IA_PRIVATE_REGISTRIES`;
  const problems = (): string =>
    read()
      .problems.map((problem) => `. ${problem}`)
      .join('');
  return {
    async admit(url, signal, what = url.href) {
      signal.throwIfAborted();
      if (behindProxy && approved(url)) return null;
      const host = url.hostname,
        literal = host.replace(/^\[|\]$/g, ''),
        family = isIP(literal);
      const answer: readonly Address[] = family
        ? [{ address: literal, family: family as 4 | 6 }]
        : await abortable(resolve(host), signal);
      if (!answer.length || answer.length > ANSWER_LIMIT || !answer.every((row) => isIP(row.address) === row.family))
        throw new Error(`${host} did not resolve to between 1 and ${ANSWER_LIMIT} addresses`);
      const refused = answer.find((row) => !publicAddress(row.address));
      if (refused !== undefined && !approved(url))
        throw new DestinationRefusedError(
          `${what} resolves to a private or local address (${refused.address}); ${approvable(hostOf(url)) ? `approve ${originOf(url)} in ${where}` : 'its host name cannot be approved'}${problems()}`,
          approvable(hostOf(url)) ? originOf(url) : null,
          file,
        );
      return { host, port: Number(url.port || 443), addresses: answer.slice(0, PINNED) };
    },
    async connect({ addresses }) {
      // Loaded on the first request, so a command that makes none does not pay for it.
      const { Agent } = await import('undici');
      const only: LookupFunction = (_host, options, done) =>
        options.all ? done(null, [...addresses]) : done(null, addresses[0]!.address, addresses[0]!.family);
      const dispatcher = new Agent({ connect: { lookup: only } });
      return { dispatcher, close: () => dispatcher.destroy() };
    },
    approves: approved,
    unproxied: (url) =>
      behindProxy && approvable(hostOf(url)) && !approved(url)
        ? `IA does not send ${originOf(url)} through the configured proxy unless the operator approved it: add it to ${where}${problems()}`
        : null,
  };
}
/** The policy of one command, from what its operator controls: the arguments, the environment and the user's files. */
export function createDestinationPolicy(options: DestinationOptions): DestinationPolicy {
  const { env, flag, platform, home } = options;
  const file = (): string => join(userConfigDir(env, platform, home), 'destinations.json');
  let shown: string;
  try {
    shown = file();
  } catch {
    shown = 'destinations.json in the IA configuration folder';
  }
  const read = once(() =>
    approvals([
      ['--registry', () => registryOrigin(flag)],
      ['IA_REGISTRY', () => registryOrigin(env['IA_REGISTRY'])],
      [
        'The user registries.json',
        () =>
          [...(userRegistries(env, platform, home).map?.values() ?? [])].flatMap((base) =>
            base.kind === 'https' ? [originOf(new URL(base.url))] : [],
          ),
      ],
      ['IA_PRIVATE_REGISTRIES', () => listed(env)],
      [shown, () => destinationsFile(file())],
    ]),
  );
  return policy(read, shown, proxied(env, process.execArgv), options.resolve);
}
/** What a caller that names no policy gets: `IA_PRIVATE_REGISTRIES` alone approves, so a forgotten policy fails closed. */
export const environmentDestinations = (): DestinationPolicy =>
  policy(
    once(() => approvals([['IA_PRIVATE_REGISTRIES', () => listed(process.env)]])),
    null,
    proxied(process.env, process.execArgv),
  );
