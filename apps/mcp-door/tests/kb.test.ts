import { afterEach, expect, it, vi } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, openSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Door } from '@inventarch/runtime';
import { captureKnowledge, LIMITS, selectableKnowledgeRecord } from '@inventarch/kb';
import { ANALYSIS_LIMITS, readInputs, readWorkspaceBytes } from '@inventarch/db';
import {
  canonicalDistributionJson,
  decodeActivationPointer,
  decodeBundleManifest,
  decodeDistributionLock,
  deriveGenerationInputs,
  DISTRIBUTION_ENGINE_VERSION,
  generationDigest,
  installationWorkspace,
  sha256,
} from '@inventarch/db/distribution';
import { knowledgeTool, MEMBERSHIP } from '../src/kb.js';
import { Protocol, PROTOCOL_VERSION } from '../src/protocol.js';
vi.mock('../src/kb.js', { spy: true });
vi.mock('@inventarch/db', { spy: true });
// Spied, unchanged, so a test can count the opens of a file.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});
const roots: string[] = [],
  servers: Protocol[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const s of servers.splice(0)) s.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const ID = 'work-system/contract/spec/alpha',
  HIDDEN = 'work-system/contract/spec/hidden';
it('bounds the complete JSON-RPC knowledge response including escaped text and request id', () => {
  const { root, server } = fixture();
  writeFileSync(join(root, 'alpha.md'), 'x'.repeat(25 * 1024));
  const result = server.request({
    jsonrpc: '2.0',
    id: 'bounded',
    method: 'tools/call',
    params: { name: 'ia_kb_read', arguments: { locator: ID } },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(48 * 1024);
});
it('truncates search against the complete duplicated MCP envelope', () => {
  const { server } = fixture(45);
  const response = server.request({
    jsonrpc: '2.0',
    id: 'search',
    method: 'tools/call',
    params: { name: 'ia_kb_search', arguments: { query: 'search-bound' } },
  });
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(48 * 1024);
  expect(response?.result).toMatchObject({
    isError: false,
    structuredContent: { ok: true, value: { truncated: true } },
  });
  const content = response?.result as { structuredContent: { value: { results: unknown[] } } };
  expect(content.structuredContent.value.results.length).toBeGreaterThan(0);
});
/**
 * An installed generation of one bundle holding one system and its steward, as an installation leaves it on disk: the
 * final path of the system's source.
 */
function install(root: string): string {
  const archive = 'c'.repeat(64),
    store = `.ia/distributions/store/${archive}`,
    source = '.ia/src/systems/fixture-system/system.ia',
    text =
      '#! ia 1.0\n@system fixture-system\n  provider "example.test"\n  version "0.1.0"\n  describes "An installed fixture system"\n  steward @agent fixture-steward\n  requires\n    - agent-system\n',
    agentPath = '.ia/src/systems/fixture-system/agents/fixture-steward.ia',
    agentText =
      '#! ia 1.0\n@agent fixture-steward\n  meaning\n    says "x"\n    answers "y"\n  governance\n    applies []\n',
    engine = `^${DISTRIBUTION_ENGINE_VERSION}`;
  const manifest = decodeBundleManifest({
    formatVersion: 1,
    id: 'test/foundation',
    version: '0.1.0',
    distribution: 'workspace-system/binding/distribution/foundation-distribution',
    engine,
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
      { path: agentPath, bytes: Buffer.byteLength(agentText), sha256: sha256(agentText), role: 'source' },
      { path: source, bytes: Buffer.byteLength(text), sha256: sha256(text), role: 'source' },
    ],
  });
  const manifestText = canonicalDistributionJson(manifest),
    lock = decodeDistributionLock({
      formatVersion: 1,
      engine,
      requests: [{ id: manifest.id, range: '^0.1.0' }],
      packages: [
        {
          id: manifest.id,
          version: manifest.version,
          archive,
          manifest: sha256(manifestText),
          location: `sha256:${archive}`,
          dependencies: [],
        },
      ],
    });
  const bundles = new Map([[manifest.id, { manifest, archiveDigest: archive, manifestDigest: sha256(manifestText) }]]),
    inputs = deriveGenerationInputs(lock, bundles),
    workspaceText = installationWorkspace(lock, inputs, bundles)!,
    generation = generationDigest(lock, inputs, workspaceText),
    directory = `.ia/distributions/generations/${generation}`,
    put = (path: string, value: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), value);
    };
  put('.ia/distributions.lock.json', canonicalDistributionJson(lock));
  put(
    '.ia/distributions/active.json',
    canonicalDistributionJson(decodeActivationPointer({ formatVersion: 1, generation, previous: null, counter: 1 })),
  );
  put(`${directory}/lock.json`, canonicalDistributionJson(lock));
  put(`${directory}/inputs.json`, canonicalDistributionJson(inputs));
  put(`${directory}/workspace.ia`, workspaceText);
  put(`${store}/distribution.json`, manifestText);
  put(`${store}/${source}`, text);
  put(`${store}/${agentPath}`, agentText);
  return join(realpathSync(root), store, source);
}
function fixture(extra = 0, installed = false, records: Readonly<Record<string, string>> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ia-kb-mcp-'));
  roots.push(root);
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), join(root, '.ia/src'), {
    recursive: true,
  });
  const payload = installed ? install(root) : undefined;
  for (const [name, text] of Object.entries(records)) {
    mkdirSync(join(root, '.ia/src/knowledge'), { recursive: true });
    writeFileSync(join(root, '.ia/src/knowledge', `${name}.ia`), text);
  }
  mkdirSync(join(root, '.ia/src/knowledge'), { recursive: true });
  for (const name of ['alpha', 'hidden']) {
    writeFileSync(
      join(root, '.ia/src/knowledge', name + '.ia'),
      '#! ia 1.0\n@spec ' +
        name +
        '\n  meaning\n    says "' +
        name +
        '."\n  work\n    title "' +
        name +
        '"\n    status draft\n    source "' +
        name +
        '.md"\n',
    );
    writeFileSync(join(root, name + '.md'), name + ' document-only term');
  }
  if (extra)
    writeFileSync(
      join(root, '.ia/src/knowledge/many.ia'),
      '#! ia 1.0\n' +
        Array.from(
          { length: extra },
          (_, i) =>
            '@spec match-' +
            i +
            '\n  meaning\n    says "search-bound ' +
            'x'.repeat(220) +
            '"\n  work\n    title "Match"\n    status draft\n',
        ).join('\n'),
    );
  const server = new Protocol(root);
  servers.push(server);
  server.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  server.request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  let id = 2;
  const call = (name: string, args: unknown = {}) =>
    (
      server.request({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })?.result as {
        structuredContent: Record<string, any>;
      }
    )?.structuredContent;
  return { root, server, call, payload };
}
it('captures knowledge with the analysis budget the door reads the workspace with, and reads it no other way', () => {
  const { root, call, payload } = fixture(0, true);
  vi.mocked(readInputs).mockClear();
  vi.mocked(openSync).mockClear();
  expect(call('ia_kb_search', { query: 'alpha' })).toMatchObject({
    ok: true,
    value: { results: [{ identity: ID }] },
  });
  // The capture and its recheck read the workspace, each with the door's budget; roots compare by final path.
  const reads = vi.mocked(readInputs).mock.calls.map(([path, options]) => [realpathSync.native(path), options]);
  expect(reads).toEqual([
    [realpathSync.native(root), { limits: ANALYSIS_LIMITS }],
    [realpathSync.native(root), { limits: ANALYSIS_LIMITS }],
  ]);
  // Its installation's source is opened by those two reads alone: no reader outside the budget reopens it.
  expect(vi.mocked(openSync).mock.calls.filter(([path]) => String(path) === payload)).toHaveLength(2);
});
it('lets a selected record cite the records its installation adds, known from the capture itself', () => {
  const cites = (name: string, target: string) =>
    `#! ia 1.0\n@spec ${name}\n  meaning\n    says "${name}."\n  work\n    title "${name}"\n    status draft\n  relationships\n    cites ${target}\n`;
  // A bundle's system record and the generation's workspace record are installed: references to them stay inside the
  // knowledge closure.
  const { call } = fixture(0, true, {
    gamma: cites('gamma', '@system fixture-system'),
    delta: cites('delta', '@workspace installed-distributions'),
  });
  expect(call('ia_kb_check')).toMatchObject({ ok: true, value: { unavailable: [] } });
});
it('adds five read tools and restricts body reads to original Door membership', () => {
  const { root, server, call } = fixture();
  const tools = server.request({ jsonrpc: '2.0', id: 90, method: 'tools/list' })?.result as {
    tools: { name: string }[];
  };
  expect(tools.tools.filter((t) => t.name.startsWith('ia_kb_')).map((t) => t.name)).toEqual([
    'ia_kb_check',
    'ia_kb_search',
    'ia_kb_read',
    'ia_kb_resolve',
    'ia_kb_traverse',
  ]);
  const within = call('ia_scope', { identities: [ID] })['result'].token;
  expect(call('ia_kb_search', { within, query: 'alpha document-only' })).toMatchObject({
    ok: true,
    value: { results: [{ identity: ID }] },
  });
  expect(call('ia_kb_search', { within, query: 'hidden document-only' })).toMatchObject({
    ok: true,
    value: { results: [] },
  });
  const denied = call('ia_kb_read', { within, locator: HIDDEN });
  expect(denied).toMatchObject({ ok: false, error: { code: 'IA-KB-UNAVAILABLE' } });
  expect(JSON.stringify(denied)).not.toContain(HIDDEN);
  expect(call('ia_kb_read', { within: 'forged', locator: ID })).toMatchObject({ ok: false });
  expect(call('ia_kb_search', { query: 'x', root: 'elsewhere' })).toMatchObject({ ok: false });
  expect(existsSync(join(root, '.kb'))).toBe(false);
});
it('refuses a body excluded by the persisted resource selection without reading it', () => {
  const { root, call } = fixture();
  const select = (resources: string[]) =>
    writeFileSync(
      join(root, '.ia/knowledge.json'),
      JSON.stringify({
        format: 'ia.kb.selection.v1',
        sourceId: 'workspace',
        records: [ID],
        resources,
      }),
    );
  select(['alpha.md']);
  vi.mocked(readWorkspaceBytes).mockClear();
  expect(call('ia_kb_read', { locator: ID })).toMatchObject({ ok: true });
  expect(readWorkspaceBytes).toHaveBeenCalledWith(root, 'alpha.md', LIMITS.fileBytes);
  select([]);
  vi.mocked(readWorkspaceBytes).mockClear();
  expect(call('ia_kb_read', { locator: ID })).toMatchObject({ ok: false, error: { code: 'IA-KB-UNAVAILABLE' } });
  expect(vi.mocked(readWorkspaceBytes).mock.calls.some(([, path]) => path === 'alpha.md')).toBe(false);
});
it.each(['{}', '{'])('rejects invalid persisted selection %s before reading body resources', (selection) => {
  const { root, call } = fixture();
  writeFileSync(join(root, '.ia/knowledge.json'), selection);
  vi.mocked(readWorkspaceBytes).mockClear();
  expect(call('ia_kb_read', { locator: ID })).toMatchObject({ ok: false, error: { code: 'IA-KB-INVALID' } });
  expect(vi.mocked(readWorkspaceBytes).mock.calls.some(([, path]) => path === 'alpha.md' || path === 'hidden.md')).toBe(
    false,
  );
});
it('budgets the persisted selection inside Door membership, not every authored record', () => {
  const { root, call } = fixture(1001);
  writeFileSync(
    join(root, '.ia/knowledge.json'),
    JSON.stringify({
      format: 'ia.kb.selection.v1',
      sourceId: 'workspace',
      records: [ID],
      resources: ['alpha.md'],
    }),
  );
  expect(captureKnowledge(root).records.map((record) => record.identity)).toEqual([ID]);
  expect(call('ia_kb_read', { locator: ID })).toMatchObject({ ok: true, value: { identity: ID } });
  const within = call('ia_scope', { identities: [HIDDEN] })['result'].token;
  expect(call('ia_kb_read', { within, locator: ID })).toMatchObject({
    ok: false,
    error: { code: 'IA-KB-UNAVAILABLE' },
  });
});
it('refuses a stale citation and a native scope whose graph changed', () => {
  const { root, call } = fixture(),
    within = call('ia_scope', { identities: [ID] })['result'].token;
  const citation = call('ia_kb_read', { within, locator: ID })['value'].citation;
  writeFileSync(join(root, 'alpha.md'), 'Changed body');
  expect(call('ia_kb_resolve', { within, citation })).toMatchObject({
    ok: false,
    error: { code: 'IA-KB-SNAPSHOT-UNAVAILABLE' },
  });
  writeFileSync(
    join(root, '.ia/src/knowledge/alpha.ia'),
    '#! ia 1.0\n@spec alpha\n  meaning\n    says "Changed graph."\n  work\n    title "Alpha"\n    status draft\n',
  );
  expect(call('ia_kb_read', { within, locator: ID })).toMatchObject({ ok: false });
});
it('answers an id too long for any bounded knowledge response with that id, before reading', () => {
  const { server, call } = fixture(),
    id = 'i'.repeat(60000);
  vi.mocked(knowledgeTool).mockClear();
  expect(call('ia_kb_check')).toMatchObject({ ok: true });
  expect(knowledgeTool).toHaveBeenCalledTimes(1);
  vi.mocked(knowledgeTool).mockClear();
  const response = server.request({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'ia_kb_check', arguments: {} },
  });
  expect(response).toMatchObject({ id, error: { code: -32600 } });
  expect(knowledgeTool).not.toHaveBeenCalled();
  expect(Buffer.byteLength(JSON.stringify(response))).toBeGreaterThan(LIMITS.responseBytes);
});
it('refuses an oversized knowledge response with the bounded refusal and the original id', () => {
  const { root, server } = fixture();
  writeFileSync(join(root, 'alpha.md'), 'x'.repeat(30 * 1024));
  const response = server.request({
    jsonrpc: '2.0',
    id: 'over',
    method: 'tools/call',
    params: { name: 'ia_kb_read', arguments: { locator: ID } },
  });
  expect(response).toMatchObject({
    id: 'over',
    result: { isError: true, structuredContent: { error: { code: 'IA-KB-RESPONSE-LIMIT' } } },
  });
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(LIMITS.responseBytes);
});
/** Membership as the tool sees it: every record in scope, and the authored records capture can select. */
function membership(root: string) {
  const door = new Door(root, { cache: false });
  try {
    const records = (door.request({ operation: 'records', params: {} }) as { result: { records: any[] } }).result
      .records;
    const authored = records.filter((record) => selectableKnowledgeRecord(record));
    return { total: records.length, authored };
  } finally {
    door.close();
  }
}
it('pins the membership budget', () => {
  expect(MEMBERSHIP).toEqual({ records: 5000, bytes: 20 * 1024 * 1024 });
});
it('counts only selectable authored records against the membership record budget', () => {
  const { root } = fixture(),
    { total, authored } = membership(root);
  // Floor records are in the Door's membership but never selectable, so they spend no budget.
  expect(total).toBeGreaterThan(authored.length);
  const write = (count: number) =>
    writeFileSync(
      join(root, '.ia/src/knowledge/many.ia'),
      '#! ia 1.0\n' +
        Array.from(
          { length: count },
          (_, i) => '@spec budget-' + i + '\n  meaning\n    says "Budget."\n  work\n    title "B"\n    status draft\n',
        ).join('\n'),
    );
  const check = () => {
    const door = new Door(root, { cache: false });
    try {
      return knowledgeTool(root, door, 'check', {});
    } finally {
      door.close();
    }
  };
  write(MEMBERSHIP.records - authored.length);
  expect(membership(root).authored).toHaveLength(MEMBERSHIP.records);
  expect(check()).toMatchObject({ ok: true });
  write(MEMBERSHIP.records - authored.length + 1);
  expect(check()).toMatchObject({ ok: false, error: { code: 'IA-KB-SCOPE-LIMIT' } });
}, 120000);
it('admits authored membership of exactly the byte budget and refuses one byte less of budget', () => {
  const { root } = fixture(),
    bytes = Buffer.byteLength(JSON.stringify(membership(root).authored)),
    door = new Door(root, { cache: false });
  try {
    expect(knowledgeTool(root, door, 'check', {}, { records: MEMBERSHIP.records, bytes })).toMatchObject({ ok: true });
    expect(knowledgeTool(root, door, 'check', {}, { records: MEMBERSHIP.records, bytes: bytes - 1 })).toMatchObject({
      ok: false,
      error: { code: 'IA-KB-SCOPE-LIMIT' },
    });
  } finally {
    door.close();
  }
});
it('surfaces the budget refusal message and remedy when a knowledge capture exceeds the analysis budget', () => {
  const { root, call } = fixture();
  const large = '#! ia 1.0\n' + '#'.repeat(1048576 - 11);
  for (let i = 0; i < 16; i++) writeFileSync(join(root, `.ia/src/pad-${String(i).padStart(2, '0')}.ia`), large);
  const searched = call('ia_kb_search', { query: 'alpha' });
  expect(searched).toMatchObject({
    ok: false,
    error: {
      code: 'IA-KB-UNAVAILABLE',
      message: expect.stringMatching(
        /^IA-DB-SOURCE-UNAVAILABLE: Sources exceed 16777216 bytes in all at \.ia\/src\/.*; reduce the sources, or run ia validate, which reads up to 67108864 bytes$/,
      ),
    },
  });
  const checked = call('ia_kb_check', {});
  expect(checked).toMatchObject({
    ok: false,
    error: {
      code: 'IA-KB-UNAVAILABLE',
      message: expect.stringContaining('ia validate'),
    },
  });
}, 60_000);

it('exposes consistent work-word maturity across ia_read, ia_position, ia_next, ia_context and ia_kb tools (#156)', () => {
  const { call } = fixture(0, false, {
    'standing.ia': [
      '#! ia 1.0',
      '',
      '@spec ratified-spec',
      '  meaning',
      '    says "Door parity ratified standing marker."',
      '  work',
      '    title "Ratified spec"',
      '    status accepted',
      '',
      '@decision open-dec',
      '  meaning',
      '    says "Door parity provisional standing marker."',
      '  work',
      '    title "Open decision"',
      '    status open',
      '  decision',
      '    question "Choose?"',
      '',
      '@decision self-made-dec',
      '  meaning',
      '    says "Door parity self-ratified standing marker."',
      '  work',
      '    title "Self made"',
      '    status made',
      '    owner "Alice"',
      '  decision',
      '    question "Ship?"',
      '    decider "alice"',
      '    choice "yes"',
      '',
      '@plan door-plan',
      '  meaning',
      '    says "Door parity plan."',
      '  work',
      '    title "Door plan"',
      '    status open',
      '',
      '@milestone door-m1',
      '  meaning',
      '    says "Door parity milestone."',
      '  work',
      '    title "Door M1"',
      '    status open',
      '    plan @plan door-plan',
      '    exit "Done."',
      '',
      '@task door-t1',
      '  meaning',
      '    says "Door parity task."',
      '  work',
      '    title "Door T1"',
      '    status open',
      '    milestone @milestone door-m1',
      '  relationships',
      '    requires @decision open-dec',
      '',
    ].join('\n'),
  });
  // ia_read
  expect(call('ia_read', { locator: ID })).toMatchObject({ ok: true, result: { maturity: 'provisional' } });
  expect(call('ia_read', { locator: 'work-system/contract/spec/ratified-spec' })).toMatchObject({
    ok: true,
    result: { maturity: 'ratified' },
  });
  expect(call('ia_read', { locator: 'work-system/definition/decision/self-made-dec' })).toMatchObject({
    ok: true,
    result: { maturity: 'ratified', selfRatified: true },
  });
  // ia_position (seat directly at each work record and verify PositionOutput.maturity beside PositionBody)
  for (const [seat, expected] of [
    ['work-system/contract/spec/ratified-spec', { maturity: 'ratified' }],
    ['work-system/definition/decision/open-dec', { maturity: 'provisional' }],
    ['work-system/definition/decision/self-made-dec', { maturity: 'ratified', selfRatified: true }],
  ] as const) {
    const pos = call('ia_position', { seat, shape: 'context', phase: 'orient', depth: 1, budget: 16 }) as {
      ok: boolean;
      result: {
        body: { loaded: readonly Record<string, unknown>[] };
        maturity?: Record<string, { maturity: string; selfRatified?: true }>;
      };
    };
    expect(pos.ok, seat).toBe(true);
    const loadedSeat = pos.result.body.loaded.find((r) => r['identity'] === seat);
    expect(loadedSeat, seat).toBeDefined();
    expect('maturity' in loadedSeat!, seat).toBe(false);
    expect(pos.result.maturity?.[seat], seat).toEqual(expected);
  }
  // ia_context (full and compact)
  for (const format of ['full', 'compact'] as const) {
    const ctx = call('ia_context', {
      text: 'Door parity standing marker',
      coordinate: { phase: 'orient', primitive: 'Memory' },
      format,
    }) as { ok: boolean; result: { included: readonly Record<string, unknown>[] } };
    expect(ctx.ok, format).toBe(true);
    expect(
      ctx.result.included.find((e) => e['identity'] === 'work-system/contract/spec/ratified-spec')?.['maturity'],
      format,
    ).toBe('ratified');
    expect(
      ctx.result.included.find((e) => e['identity'] === 'work-system/definition/decision/open-dec')?.['maturity'],
      format,
    ).toBe('provisional');
    expect(
      ctx.result.included.find((e) => e['identity'] === 'work-system/definition/decision/self-made-dec'),
      format,
    ).toMatchObject({ maturity: 'ratified', selfRatified: true });
  }
  // ia_next
  const next = call('ia_next', { seat: 'work-system/definition/plan/door-plan' }) as {
    ok: boolean;
    result: {
      maturity: string;
      tasks: readonly {
        identity: string;
        maturity: string;
        prerequisites: readonly { basis: string; maturity?: string }[];
      }[];
      review: readonly { kind: string; records: readonly string[] }[];
    };
  };
  expect(next.ok).toBe(true);
  expect(next.result.maturity).toBe('provisional');
  expect(next.result.tasks[0]).toMatchObject({
    identity: 'work-system/definition/task/door-t1',
    maturity: 'provisional',
    prerequisites: [{ maturity: 'provisional', basis: expect.stringContaining('(provisional)') }],
  });
  expect(next.result.review).toContainEqual(
    expect.objectContaining({ kind: 'ratification', records: ['work-system/definition/decision/self-made-dec'] }),
  );
  // ia_kb_read, ia_kb_search, ia_kb_resolve
  const kbRead = call('ia_kb_read', { locator: 'work-system/definition/decision/self-made-dec' }) as {
    ok: boolean;
    value: { maturity: string; selfRatified: boolean; citation: unknown };
  };
  expect(kbRead).toMatchObject({ ok: true, value: { maturity: 'ratified', selfRatified: true } });
  expect(call('ia_kb_resolve', { citation: kbRead.value.citation })).toMatchObject({
    ok: true,
    value: { maturity: 'ratified', selfRatified: true },
  });
  const kbSearch = call('ia_kb_search', { query: 'Door parity' }) as {
    ok: boolean;
    value: { results: readonly Record<string, unknown>[] };
  };
  expect(kbSearch.ok).toBe(true);
  expect(
    kbSearch.value.results.find((r) => r['identity'] === 'work-system/contract/spec/ratified-spec')?.['maturity'],
  ).toBe('ratified');
  expect(
    kbSearch.value.results.find((r) => r['identity'] === 'work-system/definition/decision/open-dec')?.['maturity'],
  ).toBe('provisional');
});

it('agrees between Door ia_read and unnarrowed ia_kb_read on satisfied milestones and plans, and fails closed under narrowed within', () => {
  const { root } = fixture(0, false, {
    'delivery.ia': [
      '#! ia 1.0',
      '',
      '@plan door-closed-plan',
      '  meaning',
      '    says "Closed plan for Door agreement."',
      '  work',
      '    title "Door closed plan"',
      '    status closed',
      '',
      '@milestone door-closed-m',
      '  meaning',
      '    says "Closed milestone for Door agreement."',
      '  work',
      '    title "Door closed milestone"',
      '    status closed',
      '    plan @plan door-closed-plan',
      '    exit "Done."',
      '',
      '@task door-closed-t',
      '  meaning',
      '    says "Closed task for Door agreement."',
      '  work',
      '    title "Door closed task"',
      '    status closed',
      '    milestone @milestone door-closed-m',
      '    owner "alice"',
      '',
    ].join('\n'),
  });
  const firstDoor = new Door(root, { cache: false });
  let tDigest: string;
  try {
    const pos = firstDoor.request({
      operation: 'position',
      params: {
        seat: 'work-system/definition/task/door-closed-t',
        shape: 'context',
        phase: 'orient',
        depth: 0,
        budget: 1,
      },
    }) as { ok: boolean; result: { body: { loaded: readonly { identity: string; digest: string }[] } } };
    expect(pos.ok).toBe(true);
    tDigest = pos.result.body.loaded.find((r) => r.identity === 'work-system/definition/task/door-closed-t')!.digest;
  } finally {
    firstDoor.close();
  }
  writeFileSync(
    join(root, '.ia/src/knowledge/delivery-obs.ia'),
    [
      '#! ia 1.0',
      '',
      '@observation door-closed-t-ok',
      '  meaning',
      '    says "Independent evidence for Door closed task."',
      '    answers "Did door-closed-t pass?"',
      '  evidence',
      '    origin check',
      '    actor "reviewer"',
      '    observed-at "2026-10-08T00:00:00Z"',
      '    captured-at "2026-10-08T00:00:00Z"',
      '    workspace "demo"',
      '    locator "work-system/definition/task/door-closed-t"',
      `    revision "${tDigest}"`,
      '    bundle ".ia/learning/observations/door-closed-t-ok.json"',
      `    digest "${'0'.repeat(64)}"`,
      '    availability unavailable',
      '    subject @task door-closed-t',
      `    subject-revision "${tDigest}"`,
      '    evaluator "ia-compliance@1.1.0"',
      '    move Verification',
      '    verdict success',
      '  interpretation',
      '    applies "Current revision."',
      '    limits "Fixture."',
      '    reason "Independent evidence."',
      '    basis inference',
      '  retention',
      '    status retained',
      '',
    ].join('\n'),
  );
  const door = new Door(root, { cache: false });
  try {
    for (const id of [
      'work-system/definition/task/door-closed-t',
      'work-system/definition/milestone/door-closed-m',
      'work-system/definition/plan/door-closed-plan',
    ]) {
      expect(door.request({ operation: 'read', params: { locator: id } }), `ia_read ${id}`).toMatchObject({
        ok: true,
        result: { maturity: 'ratified' },
      });
      expect(knowledgeTool(root, door, 'read', { locator: id }), `ia_kb_read ${id}`).toMatchObject({
        ok: true,
        value: { maturity: 'ratified' },
      });
    }
    // Narrowed Door scope without the task fails closed to provisional on milestone/plan.
    const scoped = door.request({
      operation: 'scope',
      params: {
        identities: ['work-system/definition/plan/door-closed-plan', 'work-system/definition/milestone/door-closed-m'],
      },
    }) as { ok: boolean; result: { token: string } };
    expect(scoped.ok).toBe(true);
    const narrowed = scoped.result.token;
    expect(
      knowledgeTool(root, door, 'read', {
        within: narrowed,
        locator: 'work-system/definition/milestone/door-closed-m',
      }),
    ).toMatchObject({ ok: true, value: { maturity: 'provisional' } });
    expect(
      knowledgeTool(root, door, 'read', { within: narrowed, locator: 'work-system/definition/plan/door-closed-plan' }),
    ).toMatchObject({ ok: true, value: { maturity: 'provisional' } });
  } finally {
    door.close();
  }
});

it('keeps readable records and search working in the Door when .ia/knowledge.json lists a missing or unassociated document', () => {
  const { root, call } = fixture();
  writeFileSync(
    join(root, '.ia/knowledge.json'),
    JSON.stringify({
      format: 'ia.kb.selection.v1',
      sourceId: 'workspace',
      records: [ID, HIDDEN],
      resources: ['alpha.md', 'hidden.md', 'unassociated.md'],
    }),
  );
  rmSync(join(root, 'hidden.md'), { force: true });
  expect(call('ia_kb_read', { locator: ID })).toMatchObject({ ok: true, value: { identity: ID } });
  expect(call('ia_kb_search', { query: 'Alpha' })).toMatchObject({ ok: true });
});
