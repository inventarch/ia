import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { fetchBounded } from '../src/bounded-fetch.js';
import { createDestinationPolicy, proxied, publicAddress } from '../src/destination-policy.js';
import type { Address, DestinationOptions, DestinationRefusedError } from '../src/destination-policy.js';
import { DEFAULT_REGISTRIES } from '../src/registry-config.js';
import { selfSigned } from '@tools/testing/self-signed.js';

const made: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ia-destination-'));
  made.push(dir);
  return dir;
};
const put = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const PUBLIC = '93.184.215.14',
  PRIVATE = '10.0.0.5';
const rows = (...addresses: readonly string[]): readonly Address[] =>
  addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
/** A policy with an empty configuration directory unless `options` says otherwise, and a resolver that answers `answer`. */
const policy = (answer: readonly string[], options: Partial<DestinationOptions> = {}) =>
  createDestinationPolicy({ env: { IA_CONFIG_HOME: temp() }, resolve: async () => rows(...answer), ...options });
const admit = (url: string, answer: readonly string[], options?: Partial<DestinationOptions>) =>
  policy(answer, options).admit(new URL(url), new AbortController().signal);
const REFUSED = { code: 'IA-DIST-DESTINATION-REFUSED' };
/** A transport that records every request and answers `ok`. */
function transport(): { readonly url: string; readonly dispatcher: unknown }[] {
  const requests: { url: string; dispatcher: unknown }[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    requests.push({ url: String(input), dispatcher: init?.dispatcher });
    return new Response('ok');
  });
  return requests;
}
const get = (destination: ReturnType<typeof policy>, signal?: AbortSignal, url = 'https://registry.test/x') =>
  fetchBounded({ url, limit: 16, label: 'Test request', oversize: () => 'too large', destination, signal });

it('classifies the first and last address of every non-public IPv4 range, and its public neighbours', () => {
  const ranges: readonly (readonly [string, string, readonly string[]])[] = [
    ['0.0.0.0', '0.255.255.255', ['1.0.0.0']],
    ['10.0.0.0', '10.255.255.255', ['9.255.255.255', '11.0.0.0']],
    ['100.64.0.0', '100.127.255.255', ['100.63.255.255', '100.128.0.0']],
    ['127.0.0.0', '127.255.255.255', ['126.255.255.255', '128.0.0.0']],
    ['169.254.0.0', '169.254.255.255', ['169.253.255.255', '169.255.0.0']],
    ['172.16.0.0', '172.31.255.255', ['172.15.255.255', '172.32.0.0']],
    ['192.0.0.0', '192.0.0.255', ['191.255.255.255', '192.0.1.0']],
    ['192.0.2.0', '192.0.2.255', ['192.0.1.255', '192.0.3.0']],
    ['192.88.99.2', '192.88.99.2', ['192.88.99.1', '192.88.99.3']],
    ['192.168.0.0', '192.168.255.255', ['192.167.255.255', '192.169.0.0']],
    ['198.18.0.0', '198.19.255.255', ['198.17.255.255', '198.20.0.0']],
    ['198.51.100.0', '198.51.100.255', ['198.51.99.255', '198.51.101.0']],
    ['203.0.113.0', '203.0.113.255', ['203.0.112.255', '203.0.114.0']],
    ['224.0.0.0', '239.255.255.255', ['223.255.255.255']],
    ['240.0.0.0', '255.255.255.255', []],
  ];
  for (const [first, last, neighbours] of ranges) {
    expect(publicAddress(first), first).toBe(false);
    expect(publicAddress(last), last).toBe(false);
    for (const near of neighbours) expect(publicAddress(near), near).toBe(true);
  }
});

it('takes an IPv6 address as public only inside 2000::/3, less what the IANA registry lists as not reachable', () => {
  const end = (head: string): string => [...head.split(':'), ...Array<string>(8).fill('ffff')].slice(0, 8).join(':');
  // First and last address of each range, then the addresses just outside it with their own verdict.
  const ranges: readonly (readonly [boolean, string, string, readonly (readonly [string, boolean])[]])[] = [
    [true, '2000::', end('2000'), [[end('1fff'), false]]],
    [true, '3fff:1000::', end('3fff'), [['4000::', false]]],
    [false, '2001::', end('2001:0'), [[end('2000'), true]]],
    [false, '2001:2::', end('2001:2:0'), []],
    [false, '2001:10::', end('2001:1f'), []],
    [false, '2001:40::', end('2001:1ff'), [['2001:200::', true]]],
    [
      false,
      '2001:db8::',
      end('2001:db8'),
      [
        [end('2001:db7'), true],
        ['2001:db9::', true],
      ],
    ],
    [
      false,
      '3fff::',
      end('3fff:fff'),
      [
        [end('3ffe'), true],
        ['3fff:1000::', true],
      ],
    ],
    // The more specific allocations inside 2001::/23 that the registry lists as globally reachable.
    [
      true,
      '2001:1::1',
      '2001:1::3',
      [
        ['2001:1::', false],
        ['2001:1::4', false],
      ],
    ],
    [
      true,
      '2001:3::',
      end('2001:3'),
      [
        [end('2001:2'), false],
        ['2001:4::', false],
      ],
    ],
    [
      true,
      '2001:4:112::',
      end('2001:4:112'),
      [
        [end('2001:4:111'), false],
        ['2001:4:113::', false],
      ],
    ],
    [
      true,
      '2001:20::',
      end('2001:3f'),
      [
        [end('2001:1f'), false],
        ['2001:40::', false],
      ],
    ],
    // Outside 2000::/3.
    [false, '64:ff9b:1::', end('64:ff9b:1'), []],
    [false, '100::', end('100:0:0:1'), []],
    [false, '200::', end('3ff'), []],
    [false, '5f00::', end('5f00'), []],
    [false, 'fc00::', end('fdff'), []],
    [false, 'fe80::', end('febf'), []],
    [false, 'fec0::', end('feff'), []],
    [false, 'ff00::', end('ffff'), []],
  ];
  for (const [verdict, first, last, outside] of ranges) {
    expect(publicAddress(first), first).toBe(verdict);
    expect(publicAddress(last), last).toBe(verdict);
    for (const [near, other] of outside) expect(publicAddress(near), near).toBe(other);
  }
  for (const address of ['::', '::1', 'fe80::1%en0', '::ffff:0:93.184.215.14'])
    expect(publicAddress(address), address).toBe(false);
  expect(publicAddress('2606:4700::1111')).toBe(true);
});

it('judges an address that carries an IPv4 address by the one it carries', () => {
  const embeddings: readonly (readonly [string, string, string])[] = [
    ['IPv4-mapped', '::ffff:10.0.0.5', '::ffff:93.184.215.14'],
    ['IPv4-mapped, in hex', '::ffff:a00:5', '::ffff:5db8:d70e'],
    ['IPv4-compatible', '::10.0.0.5', '::93.184.215.14'],
    ['NAT64', '64:ff9b::10.0.0.5', '64:ff9b::93.184.215.14'],
    ['6to4', '2002:a00:5::1', '2002:5db8:d70e::1'],
  ];
  for (const [name, inside, outside] of embeddings) {
    expect(publicAddress(inside), name).toBe(false);
    expect(publicAddress(outside), name).toBe(true);
  }
});

it('admits the NAT64 answer of an IPv6-only network by the IPv4 address it carries', async () => {
  const answer = '64:ff9b::5db8:d70e';
  expect((await admit('https://registry.test/', [answer]))?.addresses).toEqual(rows(answer));
  await expect(admit('https://registry.test/', ['64:ff9b::a00:5'])).rejects.toMatchObject(REFUSED);
});

it('refuses a private answer before any request, wherever it stands in the answer', async () => {
  const requests = transport();
  const seventeen = [...Array.from({ length: 16 }, (_, n) => `93.184.215.${n + 1}`), PRIVATE];
  for (const answer of [[PRIVATE], [PUBLIC, PRIVATE], [PUBLIC, '::1'], seventeen]) {
    const config = temp();
    await expect(get(policy(answer, { env: { IA_CONFIG_HOME: config } })), String(answer)).rejects.toMatchObject({
      ...REFUSED,
      message: `Test request https://registry.test/x resolves to a private or local address (${answer.at(-1)}); approve registry.test:443 in ${join(config, 'destinations.json')} or IA_PRIVATE_REGISTRIES`,
      host: 'registry.test:443',
      file: join(config, 'destinations.json'),
    });
  }
  expect(requests).toEqual([]);
});

it('classifies a literal host itself, in every spelling, and never resolves it', async () => {
  const requests = transport(),
    lookup = vi.fn(async () => rows(PUBLIC));
  const destination = policy([], { resolve: lookup });
  for (const host of ['10.0.0.5', '167772165', '0x0a000005', '012.0.0.5', '10.5', '%31%30.0.0.5', '10.0.0.5.', '[::1]'])
    await expect(get(destination, undefined, `https://${host}/x`), host).rejects.toMatchObject(REFUSED);
  expect(requests).toEqual([]);
  await get(destination, undefined, `https://${PUBLIC}/x`);
  expect(requests).toHaveLength(1);
  expect(lookup).not.toHaveBeenCalled();
});

it('pins at most 16 addresses, resolved once, and the connection sees no other', async () => {
  const answers = [[PUBLIC, '2606:4700::1111'], [PRIVATE]],
    lookup = vi.fn(async () => rows(...answers.shift()!));
  const destination = policy([], { resolve: lookup }),
    signal = new AbortController().signal;
  const pinned = await destination.admit(new URL('https://registry.test:8443/x'), signal);
  expect(pinned).toEqual({ host: 'registry.test', port: 8443, addresses: rows(PUBLIC, '2606:4700::1111') });
  expect(lookup).toHaveBeenCalledOnce();
  await expect(destination.admit(new URL('https://registry.test:8443/x'), signal)).rejects.toMatchObject(REFUSED);
  const many = Array.from({ length: 64 }, (_, n) => `93.184.215.${n + 1}`);
  expect((await admit('https://registry.test/', many))?.addresses).toEqual(rows(...many.slice(0, 16)));
});

it('reports an unusable answer as unavailable, with no request', async () => {
  const requests = transport();
  const answers: readonly (readonly Address[])[] = [
    [],
    rows(...Array.from({ length: 65 }, (_, n) => `93.184.215.${n + 1}`)),
    [{ address: 'registry.test', family: 4 }],
    [{ address: PUBLIC, family: 6 }],
  ];
  for (const answer of answers)
    await expect(get(policy([], { resolve: async () => answer }))).rejects.toMatchObject({
      code: 'IA-DIST-ARTIFACT-UNAVAILABLE',
      message:
        'Test request https://registry.test/x failed: registry.test did not resolve to between 1 and 64 addresses',
    });
  expect(requests).toEqual([]);
});

it('bounds a resolver that never answers by the 30-second timeout and by the caller, with no request', async () => {
  const requests = transport(),
    timeout = new AbortController(),
    hanging = policy([], { resolve: () => new Promise(() => {}) });
  const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const late = get(hanging);
  timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  await expect(late).rejects.toMatchObject({
    code: 'IA-DIST-ARTIFACT-UNAVAILABLE',
    message: 'Test request https://registry.test/x failed: The operation was aborted due to timeout',
  });
  expect(spy).toHaveBeenCalledExactlyOnceWith(30_000);
  spy.mockRestore();
  const caller = new AbortController(),
    reason = new Error('interrupted'),
    stopped = get(hanging, caller.signal);
  caller.abort(reason);
  await expect(stopped).rejects.toBe(reason);
  expect(requests).toEqual([]);
});

it('requests a public registry once, with the pinned dispatcher, the built-in default included', async () => {
  const requests = transport();
  for (const base of ['https://registry.test', DEFAULT_REGISTRIES['inventarch']!]) {
    expect((await get(policy([PUBLIC]), undefined, `${base}/x`))?.toString()).toBe('ok');
    expect(requests.splice(0)).toEqual([{ url: `${base}/x`, dispatcher: expect.anything() }]);
  }
});

it('approves a private origin named by each operator source, and only that origin for a registry URL', async () => {
  const url = 'https://registry.corp:8443/base/';
  const file = (name: string, value: unknown): Partial<DestinationOptions> => {
    const config = temp();
    put(join(config, name), value);
    return { env: { IA_CONFIG_HOME: config } };
  };
  const user = { format: 'ia.registries.v1', registries: { acme: url, other: resolve('/registry') } };
  const one: readonly (readonly [string, Partial<DestinationOptions>])[] = [
    ['--registry', { flag: url }],
    ['IA_REGISTRY', { env: { IA_CONFIG_HOME: temp(), IA_REGISTRY: url } }],
    ['registries.json', file('registries.json', user)],
    [
      'IA_PRIVATE_REGISTRIES',
      { env: { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: ' a.test, registry.corp:8443 ' } },
    ],
    ['destinations.json', file('destinations.json', { format: 'ia.destinations.v1', private: ['registry.corp:8443'] })],
  ];
  for (const [source, options] of one) {
    expect(await admit(`${url}x`, [PRIVATE], options), source).toMatchObject({ addresses: rows(PRIVATE) });
    for (const other of ['https://registry.corp:9443/', 'https://registry.corp/', 'https://sub.registry.corp:8443/'])
      await expect(admit(other, [PRIVATE], options), `${source} ${other}`).rejects.toMatchObject(REFUSED);
  }
  for (const [source, options] of [
    ['IA_PRIVATE_REGISTRIES', { env: { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: 'registry.corp' } }],
    ['destinations.json', file('destinations.json', { format: 'ia.destinations.v1', private: ['Registry.Corp.'] })],
  ] as const)
    for (const port of ['', ':8443', ':9443'])
      expect(await admit(`https://registry.corp${port}/`, [PRIVATE], options), `${source}${port}`).not.toBeNull();
});

it('names an approval that admits exactly the refused origin, and no other port', async () => {
  for (const [url, other] of [
    ['https://registry.corp/', 'https://registry.corp:9443/'],
    ['https://registry.corp:8443/', 'https://registry.corp/'],
    ['https://[::1]/', 'https://[::1]:9443/'],
  ] as const) {
    const refused = await admit(url, [PRIVATE]).then(
      () => undefined,
      (error: unknown) => error as DestinationRefusedError,
    );
    const env = { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: refused!.host! };
    expect(await admit(url, [PRIVATE], { env }), url).not.toBeNull();
    await expect(admit(other, [PRIVATE], { env }), other).rejects.toMatchObject(REFUSED);
  }
});

it('compares an approval and a request in one spelling', async () => {
  for (const [approved, url] of [
    ['Registry.Corp.', 'https://registry.corp/'],
    ['registry.corp', 'https://REGISTRY.corp./'],
    ['registry.corp:443', 'https://registry.corp/'],
    ['bücher.corp', 'https://xn--bcher-kva.corp/'],
    ['::1', 'https://[0:0::1]:8443/'],
    ['[::1]:8443', 'https://[::1]:8443/'],
    ['10.0.0.5', 'https://0x0a000005/'],
  ] as const)
    expect(
      await admit(url, [PRIVATE], { env: { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: approved } }),
      approved,
    ).not.toBeNull();
  await expect(
    admit('https://registry.corp:8443/', [PRIVATE], {
      env: { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: 'registry.corp:443' },
    }),
  ).rejects.toMatchObject(REFUSED);
});

it('never offers a host with shell or list characters as an approval, nor admits one', async () => {
  for (const host of ['x$(id).corp', '10.0.0.5,x.corp', 'x`id`.corp', 'x;id.corp']) {
    await expect(admit(`https://${host}/`, [PRIVATE]), host).rejects.toMatchObject({
      ...REFUSED,
      host: null,
      message: expect.stringMatching(/; its host name cannot be approved$/),
    });
    const config = temp();
    put(join(config, 'destinations.json'), { format: 'ia.destinations.v1', private: [host] });
    await expect(admit(`https://${host}/`, [PRIVATE], { env: { IA_CONFIG_HOME: config } }), host).rejects.toMatchObject(
      REFUSED,
    );
  }
});

it('takes nothing from a source it cannot read, says why, and still reads the others', async () => {
  const broken: readonly (readonly [string, unknown, RegExp])[] = [
    ['destinations.json', '{', /destinations\.json approves nothing: /],
    [
      'destinations.json',
      { format: 'ia.registries.v1', private: ['registry.corp'] },
      /format must be ia\.destinations/,
    ],
    ['destinations.json', { format: 'ia.destinations.v1', private: 'registry.corp' }, /private must be a list/],
    ['destinations.json', { format: 'ia.destinations.v1', private: ['registry.corp', '*.corp'] }, /entry \*\.corp/],
    ['destinations.json', { format: 'ia.destinations.v1', private: ['https://registry.corp/'] }, /expected host/],
    ['destinations.json', ' '.repeat(65_537), /exceeds 65536 bytes/],
    ['registries.json', { format: 'ia.registries.v1', registries: { acme: 'http://registry.corp/' } }, /HTTPS/],
  ];
  for (const [name, content, why] of broken) {
    const config = temp();
    put(join(config, name), content);
    await expect(
      admit('https://registry.corp/', [PRIVATE], { env: { IA_CONFIG_HOME: config } }),
      String(why),
    ).rejects.toMatchObject({ ...REFUSED, message: expect.stringMatching(why) });
    expect(
      await admit('https://registry.corp/', [PRIVATE], {
        env: { IA_CONFIG_HOME: config, IA_PRIVATE_REGISTRIES: 'registry.corp' },
      }),
    ).not.toBeNull();
  }
  for (const entry of ['user@registry.corp', 'registry.corp/x', 'registry.corp:99999', 'registry.corp:'])
    await expect(
      admit('https://registry.corp/', [PRIVATE], { env: { IA_CONFIG_HOME: temp(), IA_PRIVATE_REGISTRIES: entry } }),
      entry,
    ).rejects.toMatchObject({ ...REFUSED, message: expect.stringContaining('Invalid IA_PRIVATE_REGISTRIES entry') });
});

it('lets IA_PRIVATE_REGISTRIES alone approve when a caller names no policy', async () => {
  const requests = transport(),
    request = { url: 'https://10.0.0.5/x', limit: 16, label: 'Test request', oversize: () => 'too large' };
  try {
    vi.stubEnv('IA_REGISTRY', 'https://10.0.0.5/');
    vi.stubEnv('IA_PRIVATE_REGISTRIES', '');
    await expect(fetchBounded(request)).rejects.toMatchObject(REFUSED);
    expect(requests).toEqual([]);
    vi.stubEnv('IA_PRIVATE_REGISTRIES', '10.0.0.5');
    expect((await fetchBounded(request))?.toString()).toBe('ok');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('knows when Node routes through an environment proxy', () => {
  const proxy = { HTTPS_PROXY: 'http://proxy.test' };
  expect(proxied(proxy, [])).toBe(false);
  expect(proxied({ NODE_USE_ENV_PROXY: '1' }, [])).toBe(false);
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])
    expect(proxied({ NODE_USE_ENV_PROXY: '1', [name]: 'http://proxy.test' }, []), name).toBe(true);
  expect(proxied({ ...proxy, NODE_USE_ENV_PROXY: 'true' }, [])).toBe(false);
  expect(proxied(proxy, ['--use-env-proxy'])).toBe(true);
  expect(proxied({ ...proxy, NODE_OPTIONS: '--no-warnings --use-env-proxy' }, [])).toBe(true);
  expect(proxied({ ...proxy, NODE_OPTIONS: '--use_env_proxy' }, [])).toBe(true);
  expect(proxied({ ...proxy, NODE_OPTIONS: '"--use-env-proxy"' }, [])).toBe(true);
  expect(proxied({ ...proxy, NODE_USE_ENV_PROXY: '1' }, ['--no-use-env-proxy'])).toBe(false);
});

it('leaves one request line in the installer and the CLI', () => {
  const source = (dir: string): readonly string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => join(dir, name));
  const apps = resolve(import.meta.dirname, '../..');
  const files = [...source(join(apps, 'distribution/src')), ...source(join(apps, 'cli/src'))],
    calling = files.filter((file) => /(?:globalThis\.|(?<![\w.]))fetch\(/.test(readFileSync(file, 'utf8')));
  expect(calling.map((file) => relative(apps, file).replaceAll('\\', '/'))).toEqual([
    'distribution/src/bounded-fetch.ts',
  ]);
  // Nor does another file load a client or a socket that would go round that line.
  const loading = files.filter((file) =>
    /(?:from|import|import\(|require\()\s*['"](?:undici|(?:node:)?(?:https?|http2|tls|net|dgram))['"]/.test(
      readFileSync(file, 'utf8'),
    ),
  );
  expect(loading.map((file) => relative(apps, file).replaceAll('\\', '/'))).toEqual([
    'distribution/src/destination-policy.ts',
  ]);
});

/**
 * Real connections, on loopback only: a registry over TLS, the same registry under a certificate for another name, and
 * a CONNECT proxy whose own resolver answers the loopback address for every name. Each case runs in its own process.
 */
const DEFAULT = DEFAULT_REGISTRIES['inventarch']!;
let registry: Server, misnamed: Server, proxy: Server, certificates: string;
const connects: string[] = [],
  served: string[] = [];
const port = (server: Server): number => (server.address() as AddressInfo).port;
const listening = (server: Server): Promise<Server> =>
  new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)));
beforeAll(async () => {
  const answer = (name: string) => (_request: unknown, response: { end: (body: string) => void }) => {
    served.push(name);
    response.end(JSON.stringify({ format: 'ia.registry.v1', name }));
  };
  const good = selfSigned('registry.test', 'api.inventarch.dev'),
    wrong = selfSigned('other.test');
  certificates = join(temp(), 'certificates.pem');
  put(certificates, good.cert + wrong.cert);
  registry = await listening(createServer(good, answer('Registry')));
  misnamed = await listening(createServer(wrong, answer('Misnamed')));
  const relay = createHttpServer((_request, response) => response.writeHead(502).end());
  relay.on('connect', (request, client, head) => {
    connects.push(request.url!);
    const upstream = connect(port(registry), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  proxy = await listening(relay);
});
afterAll(() => {
  for (const server of [registry, misnamed, proxy]) server.close();
});
interface Probe {
  readonly url?: string;
  readonly root?: string;
  readonly flag?: string;
  /** Successive answers by host; a host with none does not resolve. */
  readonly answers?: Readonly<Record<string, readonly (readonly string[])[]>>;
  /** Answer a pinned request without connecting, for a public address. */
  readonly offline?: boolean;
}
async function probe(scenario: Probe, env: Readonly<Record<string, string>> = {}) {
  connects.length = 0;
  served.length = 0;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/proxy|^NODE_|^IA_/i.test(name)),
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, 'destination-probe.mjs'), JSON.stringify({ home: temp(), ...scenario })],
    { env: { ...inherited, IA_CONFIG_HOME: temp(), NODE_EXTRA_CA_CERTS: certificates, ...env } },
  );
  return JSON.parse(stdout) as {
    readonly name?: string;
    readonly code?: string;
    readonly message?: string;
    readonly asked: readonly string[];
    readonly pinned: readonly boolean[];
  };
}
const behindProxy = (): Record<string, string> => ({
  NODE_USE_ENV_PROXY: '1',
  HTTPS_PROXY: `http://127.0.0.1:${port(proxy)}`,
});

it('connects to the admitted address only, and checks the certificate against the host name', async () => {
  const approved = { IA_PRIVATE_REGISTRIES: 'registry.test' };
  // Only the pinned answer knows registry.test: a second resolution, by IA or by the system, would fail or differ.
  expect(
    await probe(
      { url: `https://registry.test:${port(registry)}/`, answers: { 'registry.test': [['127.0.0.1'], [PRIVATE]] } },
      approved,
    ),
  ).toEqual({ name: 'Registry', asked: ['registry.test'], pinned: [true] });
  expect(
    await probe(
      { url: `https://registry.test:${port(misnamed)}/`, answers: { 'registry.test': [['127.0.0.1']] } },
      approved,
    ),
  ).toMatchObject({ code: 'IA-DIST-ARTIFACT-UNAVAILABLE', message: expect.stringMatching(/altnames/), pinned: [true] });
  expect(served).toEqual([]);
});

it('never hands an unapproved origin to the environment proxy, the built-in default included', async () => {
  const root = temp();
  put(join(root, '.ia/registries.json'), {
    format: 'ia.registries.v1',
    registries: { acme: 'https://registry.test/' },
  });
  const cases: readonly (readonly [string, string, Probe])[] = [
    ['an unapproved name', 'registry.test', { url: 'https://registry.test/' }],
    ['the built-in default', 'api.inventarch.dev', { url: `${DEFAULT}/` }],
    ['a name from the workspace file', 'registry.test', { root }],
  ];
  for (const [name, host, scenario] of cases) {
    // A public local answer: sent, but pinned to that answer.
    expect(await probe({ ...scenario, answers: { [host]: [[PUBLIC]] }, offline: true }, behindProxy()), name).toEqual({
      name: 'Offline',
      asked: [host],
      pinned: [true],
    });
    expect(connects, name).toEqual([]);
    // No local answer: only the proxy could resolve it, so it is refused and the message names the approval.
    const unknown = await probe(scenario, behindProxy());
    expect(unknown, name).toMatchObject({ code: 'IA-DIST-ARTIFACT-UNAVAILABLE', pinned: [] });
    expect(unknown.message, name).toMatch(
      new RegExp(
        `getaddrinfo ENOTFOUND ${host}\\. IA does not send ${host}:443 through the configured proxy unless the operator approved it: add it to .*destinations\\.json or IA_PRIVATE_REGISTRIES$`,
      ),
    );
    expect(connects, name).toEqual([]);
  }
  // NO_PROXY is no way round it either: the direct request is admitted like any other.
  expect(
    await probe(
      { url: `${DEFAULT}/`, answers: { 'api.inventarch.dev': [[PRIVATE]] } },
      { ...behindProxy(), NO_PROXY: 'api.inventarch.dev' },
    ),
  ).toMatchObject({ ...REFUSED, pinned: [] });
  expect(connects).toEqual([]);
});

it('sends an origin approved by each operator source through the environment proxy, unresolved', async () => {
  const config = (name: string, value: unknown): Record<string, string> => {
    const dir = temp();
    put(join(dir, name), value);
    return { IA_CONFIG_HOME: dir };
  };
  const base = `${DEFAULT}/`;
  const sources: readonly (readonly [string, Record<string, string>, Probe?])[] = [
    ['--registry', {}, { flag: base }],
    ['IA_REGISTRY', { IA_REGISTRY: base }],
    ['registries.json', config('registries.json', { format: 'ia.registries.v1', registries: { inventarch: base } })],
    ['IA_PRIVATE_REGISTRIES', { IA_PRIVATE_REGISTRIES: 'api.inventarch.dev' }],
    [
      'destinations.json',
      config('destinations.json', { format: 'ia.destinations.v1', private: ['api.inventarch.dev'] }),
    ],
  ];
  for (const [name, env, scenario] of sources) {
    expect(await probe({ url: base, ...scenario }, { ...behindProxy(), ...env }), name).toEqual({
      name: 'Registry',
      asked: [],
      pinned: [false],
    });
    expect(connects, name).toEqual(['api.inventarch.dev:443']);
  }
  // The name the proxy never saw while it was unapproved.
  expect(
    await probe(
      { url: 'https://registry.test/' },
      {
        ...behindProxy(),
        ...config('destinations.json', { format: 'ia.destinations.v1', private: ['registry.test'] }),
      },
    ),
  ).toMatchObject({ name: 'Registry', asked: [], pinned: [false] });
  expect(connects).toEqual(['registry.test:443']);
});
