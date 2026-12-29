import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, relative, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readInputs } from '@inventarch/db';
import { stableSerialize } from '@inventarch/graph';
import { Door, MACHINE_PROTOCOL, openDatabase, position } from '@inventarch/runtime';
import { MAX_LINE_BYTES } from '../src/main.js';
import { Protocol, PROTOCOL_VERSION } from '../src/protocol.js';

const fixture = resolve(import.meta.dirname, '../../../packages/compliance/fixtures/loop'),
  instances: Protocol[] = [],
  temporary: string[] = [];
const message = (id: number | string, method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id, method, params });
function protocol(root = fixture) {
  const value = new Protocol(root);
  instances.push(value);
  return value;
}
function initialize(value: Protocol) {
  const response = value.request(
    message(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    }),
  );
  value.request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return response;
}
afterEach(() => {
  for (const value of instances.splice(0)) value.close();
  for (const root of temporary.splice(0)) {
    const path = relative(tmpdir(), root);
    if (path.startsWith('..') || !/^ia-mcp-(?:delivery|read)-/.test(path)) throw new Error('Unsafe test cleanup');
    rmSync(root, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});
/** The runtime's delivery fixture (one plan, two milestones, five tasks) laid over the conformance corpus. */
function delivery(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-mcp-delivery-'));
  temporary.push(root);
  for (const source of ['examples/conformance/native', 'packages/runtime/tests/fixtures/delivery/base'])
    cpSync(resolve(import.meta.dirname, '../../..', source), resolve(root, '.ia/src'), { recursive: true });
  return root;
}
const FOREIGN = 'governance-system/definition/procedure/foreign-procedure';
const spec = (name: string, source: string): string =>
  `\n@spec ${name}\n  meaning\n    says "The ${name} statement."\n  work\n    title "${name}"\n    status draft\n    source "${source}"\n`;
/**
 * The conformance corpus with a @playbook the agent system's folder cannot author, which admission refuses, and specs
 * whose documents lie under a junction to another directory and outside the workspace.
 */
function reading(): { readonly root: string; readonly target: string } {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-mcp-read-')),
    target = mkdtempSync(resolve(tmpdir(), 'ia-mcp-read-target-'));
  temporary.push(root, target);
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, '.ia/src'), {
    recursive: true,
  });
  writeFileSync(
    resolve(root, '.ia/src/systems/agent-system/records/foreign.ia'),
    '#! ia 1.0\n@playbook foreign-procedure\n  meaning\n    says "Foreign here."\n    answers "What is foreign?"\n  cognition\n    act\n      primary Decision\n      Decision means "Foreign."\n',
  );
  mkdirSync(resolve(root, '.ia/src/systems/work-system/records'), { recursive: true });
  writeFileSync(
    resolve(root, '.ia/src/systems/work-system/records/located.ia'),
    `#! ia 1.0\n${spec('linked-spec', 'linked/located.md')}${spec('escaping-spec', '../outside.md')}`,
  );
  writeFileSync(resolve(target, 'located.md'), '# Elsewhere\n');
  symlinkSync(target, resolve(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  return { root, target: realpathSync(target) };
}
it('negotiates the pinned profile, preserves twelve tools and adds five knowledge tools', () => {
  const value = protocol();
  expect(value.request(message(1, 'tools/list'))?.error?.code).toBe(-32000);
  expect(value.request(message(1, 'initialize', {}))?.error?.code).toBe(-32602);
  expect(
    value.request(
      message('init', 'initialize', {
        protocolVersion: 'future',
        capabilities: {},
        clientInfo: { name: 'fixture', version: '1' },
      }),
    ),
  ).toMatchObject({
    id: 'init',
    result: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: {
        name: 'ia-mcp-door',
        version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
      },
    },
  });
  expect(value.request(message(2, 'tools/list'))?.error?.code).toBe(-32000);
  expect(value.request({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
  const listed = value.request(message(3, 'tools/list'))?.result as {
    tools: { name: string; annotations: { readOnlyHint: boolean } }[];
  };
  // The eight version 1 door tools, ia_read, ia_next and ia_position from protocol version 2, ia_vocabulary, the five
  // knowledge tools, ia_resolve_intent, then the three method tools.
  expect(listed.tools).toHaveLength(21);
  expect(listed.tools.map((tool) => tool.name).slice(8, 11)).toEqual(['ia_read', 'ia_next', 'ia_position']);
  expect(listed.tools[11]?.name).toBe('ia_vocabulary');
  expect(listed.tools[17]?.name).toBe('ia_resolve_intent');
  expect(listed.tools.slice(0, 18).every((tool) => tool.annotations.readOnlyHint)).toBe(true);
  expect(listed.tools.slice(18).map((tool) => tool.name)).toEqual(['ia_session', 'ia_catalogue', 'ia_method']);
  expect(listed.tools.some((t) => t.name === 'ia_report')).toBe(false);
  expect(value.request(message(4, 'initialize'))?.error?.code).toBe(-32600);
});
it('returns exact door successes and refusals as matching text and structured tool content', () => {
  const value = protocol();
  initialize(value);
  const call = value.request(
    message(2, 'tools/call', {
      name: 'ia_context',
      arguments: { text: '', coordinate: { phase: 'orient', primitive: 'Decision', category: 'process' } },
    }),
  )?.result as { content: { text: string }[]; structuredContent: unknown; isError: boolean };
  expect(call.isError).toBe(false);
  expect(JSON.parse(call.content[0]!.text)).toEqual(call.structuredContent);
  const bad = value.request(message(3, 'tools/call', { name: 'ia_records', arguments: { within: 'forged' } }))?.result;
  expect(bad).toMatchObject({ isError: true, structuredContent: { ok: false, code: 'IA-DB-SCOPE-UNAVAILABLE' } });
  expect(value.request(message(4, 'tools/call', { name: 'ia_report' }))?.error?.code).toBe(-32602);
});
it('refuses ia_context and ia_select over the request text limit as a tool error and serves the next call', () => {
  const value = protocol();
  initialize(value);
  const coordinate = { phase: 'orient', primitive: 'Decision', category: 'process' };
  let id = 10;
  const request = (name: string, text: string) =>
    message(id++, 'tools/call', {
      name,
      arguments: { text, coordinate, ...(name === 'ia_select' ? { candidates: ['x/y/z/w'] } : {}) },
    });
  const call = (name: string, text: string) =>
    value.request(request(name, text))?.result as {
      structuredContent: { ok: boolean; code?: string; message?: string };
      isError: boolean;
    };
  for (const name of ['ia_context', 'ia_select']) {
    // The longest text a client can send: its whole line, newline included, at the transport's 4 MiB.
    const envelope = Buffer.byteLength(`${JSON.stringify(request(name, ''))}\n`);
    id -= 1;
    const long = 'a-'.repeat(Math.floor((MAX_LINE_BYTES - envelope) / 2));
    expect(Buffer.byteLength(`${JSON.stringify(request(name, long))}\n`)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    id -= 1;
    const started = performance.now();
    const refused = call(name, long);
    expect(performance.now() - started, name).toBeLessThan(1000);
    expect(refused, name).toMatchObject({
      isError: true,
      structuredContent: { ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' },
    });
    expect(refused.structuredContent.message, name).toMatch(/UTF-16 code units; send at most 262144/);
  }
  expect(call('ia_context', 'a-'.repeat(131_072))).toMatchObject({ isError: false, structuredContent: { ok: true } });
});
const PROCEDURE = 'governance-system/definition/procedure/sample-procedure';
it('serves ia_read through the door: the body inside the scope a token names, and one plain refusal outside it', () => {
  const value = protocol();
  initialize(value);
  const call = (id: number, args: unknown) =>
    value.request(message(id, 'tools/call', { name: 'ia_read', arguments: args }))?.result as {
      content: { text: string }[];
      structuredContent: unknown;
      isError: boolean;
    };
  const cell = call(2, { locator: `${PROCEDURE}#act/Decision` });
  expect(cell.isError).toBe(false);
  expect(JSON.parse(cell.content[0]!.text)).toEqual(cell.structuredContent);
  expect(cell.structuredContent).toEqual({
    ok: true,
    result: {
      locator: `${PROCEDURE}#act/Decision`,
      identity: PROCEDURE,
      kind: 'record',
      digest: createHash('sha256').update('Sample fixture statement 18.').digest('hex'),
      body: 'Sample fixture statement 18.',
      certified: false,
    },
  });
  // A token ia_scope issued narrows later reads in the same server process; outside it nothing is named.
  const scope = value.request(message(3, 'tools/call', { name: 'ia_scope', arguments: { identities: [PROCEDURE] } }))
    ?.result as { structuredContent: { result: { token: string } } };
  const within = scope.structuredContent.result.token;
  expect(call(4, { within, locator: PROCEDURE }).isError).toBe(false);
  expect(call(5, { within, locator: 'agent-system/binding/agent/agent-steward' })).toMatchObject({
    isError: true,
    structuredContent: { ok: false, code: 'IA-RUNTIME-READ-UNADMITTED', message: 'The locator is not in this scope' },
  });
  expect(call(6, { locator: PROCEDURE, unlisted: 1 })).toMatchObject({
    isError: true,
    structuredContent: { ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' },
  });
});
it("names a refused record through ia_read on a whole-workspace scope only, and never the server's root", () => {
  const { root, target } = reading(),
    value = protocol(root);
  initialize(value);
  const call = (id: number, args: unknown) =>
    value.request(message(id, 'tools/call', { name: 'ia_read', arguments: args }))?.result as {
      content: { text: string }[];
      structuredContent: { ok: boolean; code?: string; message?: string; reason?: string };
      isError: boolean;
    };
  // db PT5: the server's initial scope is the whole workspace, so a record admission refused is named with its reason.
  const refused = call(2, { locator: FOREIGN });
  expect(refused).toMatchObject({
    isError: true,
    structuredContent: {
      ok: false,
      code: 'IA-RUNTIME-READ-UNADMITTED',
      message: `${FOREIGN} is in this workspace's sources, but admission refused it`,
      path: '.ia/src/systems/agent-system/records/foreign.ia',
      file: 'refused',
      reason: expect.any(String),
    },
  });
  // A token ia_scope issued with identities, a phase or a root below the workspace root is narrower than the whole
  // workspace, so through it the same locator names nothing; one issued without narrowing is the whole workspace still.
  const token = (id: number, args: unknown) =>
    (
      value.request(message(id, 'tools/call', { name: 'ia_scope', arguments: args }))?.result as {
        structuredContent: { result: { token: string } };
      }
    ).structuredContent.result.token;
  expect(call(4, { within: token(3, { identities: [PROCEDURE] }), locator: FOREIGN }).structuredContent).toEqual({
    ok: false,
    code: 'IA-RUNTIME-READ-UNADMITTED',
    message: 'The locator is not in this scope',
  });
  expect(call(6, { within: token(5, {}), locator: FOREIGN }).structuredContent).toEqual(refused.structuredContent);
  // A document under a junction and one outside the workspace are refused by their workspace-relative paths alone.
  for (const [id, name, cause] of [
    [7, 'linked-spec', /Symlink\/junction traversal is not admitted: linked\/located\.md$/],
    [8, 'escaping-spec', /, \.\.\/outside\.md, is outside the workspace$/],
  ] as const) {
    const got = call(id, { locator: `work-system/contract/spec/${name}` });
    expect(got, name).toMatchObject({ isError: true, structuredContent: { code: 'IA-RUNTIME-READ-UNREACHABLE' } });
    expect(got.structuredContent.message, name).toMatch(cause);
    for (const directory of [root, realpathSync(root), target])
      for (const spelling of [directory, directory.replaceAll('\\', '/'), basename(directory)])
        expect(got.content[0]!.text, `${name} ${spelling}`).not.toContain(spelling);
  }
});
it('serves ia_position through the door: body(K) as runtime position reads it, and a key refusal naming its next command', () => {
  const value = protocol();
  initialize(value);
  const call = (id: number, args: unknown) =>
    value.request(message(id, 'tools/call', { name: 'ia_position', arguments: args }))?.result as {
      content: { text: string }[];
      structuredContent: unknown;
      isError: boolean;
    };
  const db = openDatabase(fixture, { cache: false });
  try {
    // K0 and a governance key, byte for byte what runtime position returns through the whole workspace's scope.
    for (const [id, key] of [
      [2, {}],
      [3, { seat: PROCEDURE, shape: 'governance' }],
      [30, { seat: PROCEDURE, primitive: 'Memory' }],
      [31, { seat: PROCEDURE, primitive: 'Escalation' }],
    ] as const) {
      const got = call(id, key);
      expect(got.isError).toBe(false);
      expect(got.content[0]!.text).toBe(JSON.stringify(got.structuredContent));
      expect(got.content[0]!.text).toBe(
        JSON.stringify({ ok: true, result: position(db, db.resolveScope().token, key) }),
      );
    }
    // A token ia_scope issued narrows the position in the same server process.
    const scope = value.request(message(4, 'tools/call', { name: 'ia_scope', arguments: { identities: [PROCEDURE] } }))
      ?.result as { structuredContent: { result: { token: string } } };
    const key = { seat: PROCEDURE, shape: 'governance' } as const;
    expect(call(5, { ...key, within: scope.structuredContent.result.token }).content[0]!.text).toBe(
      JSON.stringify({ ok: true, result: position(db, db.resolveScope({ identities: [PROCEDURE] }).token, key) }),
    );
  } finally {
    db.close();
  }
  // A refusal of the key carries the one command to run; the Door's own refusal of a parameter keeps three keys.
  expect(call(6, { depth: 3 })).toEqual({
    content: [{ type: 'text', text: expect.stringContaining('"next":"ia position --depth 2"') }],
    structuredContent: {
      ok: false,
      code: 'IA-RUNTIME-REQUEST-INVALID',
      message: 'IA-RUNTIME-REQUEST-INVALID: Scope key depth must be an integer in 0..2',
      next: 'ia position --depth 2',
    },
    isError: true,
  });
  expect(call(7, { text: 'what governs billing' }).structuredContent).toEqual({
    ok: false,
    code: 'IA-RUNTIME-REQUEST-INVALID',
    message:
      "IA-RUNTIME-REQUEST-INVALID: Unknown parameter 'text'; admitted: within, seat, shape, phase, depth, budget, word, primitive",
  });
});
it("serves ia_next through the door: one plan's delivery view inside the scope, and a refusal naming its next command", () => {
  const value = protocol(delivery());
  initialize(value);
  const call = (id: number, args: unknown, on = value) =>
    on.request(message(id, 'tools/call', { name: 'ia_next', arguments: args }))?.result as {
      content: { text: string }[];
      structuredContent: { ok: boolean; result?: { plan: string; tasks: { identity: string }[] } };
      isError: boolean;
    };
  const plan = 'work-system/definition/plan/release',
    task = (name: string) => `work-system/definition/task/${name}`;
  const view = call(2, {});
  expect(view.isError).toBe(false);
  expect(JSON.parse(view.content[0]!.text)).toEqual(view.structuredContent);
  expect(view.structuredContent).toMatchObject({
    ok: true,
    result: { format: 'ia.delivery-view.v1', plan, next: `ia position --seat ${task('guide')} --shape sequence` },
  });
  expect(view.structuredContent.result!.tasks.map((t) => t.identity)).toEqual(
    ['guide', 'schema', 'examples', 'package', 'release-notes'].map(task),
  );
  expect(call(3, { seat: task('package') }).structuredContent).toEqual(view.structuredContent);
  // A token ia_scope issued narrows the view in the same server process.
  const scope = value.request(
    message(4, 'tools/call', { name: 'ia_scope', arguments: { identities: [plan, task('schema')] } }),
  )?.result as { structuredContent: { result: { token: string } } };
  expect(call(5, { within: scope.structuredContent.result.token, seat: plan })).toMatchObject({
    isError: false,
    structuredContent: { ok: true, result: { plan, milestones: [], tasks: [] } },
  });
  // A version 2 refusal carries the one command deliveryView names; the loop fixture authors no plan.
  const loop = protocol();
  initialize(loop);
  expect(call(6, {}, loop)).toMatchObject({
    isError: true,
    structuredContent: {
      ok: false,
      code: 'IA-RUNTIME-NEXT-NO-PLAN',
      message: 'No admitted @plan at authored placement (band 100) in this scope',
      next: 'ia next --help',
    },
  });
  expect(call(7, { seat: plan, unlisted: 1 })).toMatchObject({
    isError: true,
    structuredContent: { ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' },
  });
});
// Runtime R18's conditional rows: ia_next reads a conditional row against the phase its token binds, and
// ia_position against its key's phase, as the Door does.
it('reads a conditional row through ia_next and ia_position at the phase the token or the key binds', () => {
  const root = delivery(),
    path = resolve(root, '.ia/src/work.ia');
  writeFileSync(
    path,
    readFileSync(path, 'utf8')
      .replace('    grounds @task guide\n', '    grounds @task guide when phase is act\n')
      .replace('    requires @task guide\n', '    requires @task guide when phase is act\n'),
  );
  const value = protocol(root);
  initialize(value);
  const call = (id: number, name: string, args: unknown) =>
    (value.request(message(id, 'tools/call', { name, arguments: args }))?.result as { structuredContent: unknown })
      .structuredContent as { ok: boolean; result: Record<string, unknown> };
  const guide = 'work-system/definition/task/guide',
    notes = 'work-system/definition/task/release-notes';
  const intent = (view: Record<string, unknown>) =>
    (view['tasks'] as { identity: string; states: { dimension: string; value: string; basis: string }[] }[])
      .find((task) => task.identity === guide)!
      .states.find((line) => line.dimension === 'intent')!;
  // The initial token binds no phase: the conditional grounding is undecided, never accepted.
  expect(intent(call(2, 'ia_next', {}).result)).toMatchObject({
    value: 'unknown',
    basis: expect.stringContaining('conditional on phase is act'),
  });
  let id = 3;
  for (const phase of ['orient', 'act'] as const) {
    const token = call(id++, 'ia_scope', { phase }).result['token'];
    expect(intent(call(id++, 'ia_next', { within: token }).result).value, phase).toBe(
      phase === 'act' ? 'accepted' : 'unknown',
    );
    const body = call(id++, 'ia_position', { seat: notes, shape: 'sequence', phase }).result['body'] as {
      loaded: { identity?: string }[];
    };
    expect(
      body.loaded.some((entry) => entry.identity === guide),
      phase,
    ).toBe(phase === 'act');
  }
});
// #385, from its review: through a token bound to another phase than the key's, ia_position reads at the key's phase,
// while ia_read through that token reads at the token's own phase. It refuses a record the key's phase admits and the
// token's does not, and for a record whose occurrence changes with the phase it reads the occurrence in force at the
// token's phase: here an authored law that holds at act alone overrides an adopted one. The ia_position description
// says how to read what the body names: ia_scope with the token as within and the key's phase, whose token keeps the
// root and identities of the one it is issued within. Shown through the whole boundary, fewer identities and a root.
it("says in ia_position's description how to read what the body names at the key's phase, and that read succeeds", () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-mcp-read-'));
  temporary.push(root);
  const vendor = resolve(root, 'vendor/foundation'),
    records = '.ia/src/systems/governance-system/records',
    law = (name: string, severity: string, says: string, act: boolean): string =>
      `#! ia 1.0\n@law ${name}\n  meaning\n    says "${says}"\n    answers "Which ${name} holds?"\n  governance\n    severity ${severity}\n${act ? '  activation\n    activate when phase is act\n' : ''}`;
  // The conformance corpus with an advisory phase-guard law, adopted as a vendored foundation.
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(vendor, '.ia/src'), {
    recursive: true,
  });
  writeFileSync(resolve(vendor, records, 'phase-guard.ia'), law('phase-guard', 'advisory', 'Adopted guard.', false));
  const pinned = readInputs(vendor, { adopted: [] })
    .sources.filter((source) => !source.path.startsWith('.ia/src/floor/'))
    .map(({ path, text }) => ({ path, text }));
  mkdirSync(resolve(root, records), { recursive: true });
  writeFileSync(
    resolve(root, '.ia/workspace.json'),
    JSON.stringify({
      version: 1,
      adopted: [
        {
          id: 'foundation',
          path: 'vendor/foundation',
          revision: createHash('sha256').update(stableSerialize(pinned)).digest('hex'),
        },
      ],
    }),
  );
  // A fresh init's records, an authored phase-guard that overrides the adopted one at act alone, and a law only act admits.
  cpSync(
    resolve(import.meta.dirname, '../../../packages/runtime/tests/fixtures/packet/workspace.ia'),
    resolve(root, '.ia/src/workspace.ia'),
  );
  writeFileSync(
    resolve(root, records, 'phase-guard.ia'),
    law('phase-guard', 'blocking', 'Authored guard at act.', true),
  );
  writeFileSync(resolve(root, records, 'act-only.ia'), law('act-only', 'blocking', 'Act-only law.', true));
  const value = protocol(root);
  initialize(value);
  let id = 2;
  const call = (name: string, args: unknown) =>
    (value.request(message(id++, 'tools/call', { name, arguments: args }))?.result as { structuredContent: unknown })
      .structuredContent as { ok: boolean; code?: string; result: Record<string, unknown> };
  const read = (within: unknown, locator: string) => call('ia_read', { within, locator });
  const seat = 'floor/definition/system/governance-system',
    actOnly = 'governance-system/governance/law/act-only',
    guard = 'governance-system/governance/law/phase-guard',
    sample = 'governance-system/governance/law/sample-rule';
  for (const [label, narrowing] of [
    ['whole boundary', {}],
    ['fewer identities', { identities: [seat, actOnly, guard] }],
    ['a root below the workspace root', { root: 'team' }],
  ] as const) {
    const plan = call('ia_scope', { ...narrowing, phase: 'plan' }).result['token'];
    const body = call('ia_position', { within: plan, seat, shape: 'governance', phase: 'act' }).result['body'] as {
      key: { phase: string };
      rules: { identity: string; band: number }[];
    };
    expect(body.key.phase, label).toBe('act');
    expect(body.rules.find((rule) => rule.identity === guard)?.band, label).toBe(100);
    expect(
      body.rules.some((rule) => rule.identity === actOnly),
      label,
    ).toBe(true);
    // The token the body was read through reads at plan: it refuses the law only act admits, and reads the adopted
    // phase-guard, not the authored one the body names.
    expect(read(plan, actOnly), label).toMatchObject({ ok: false, code: 'IA-RUNTIME-READ-UNADMITTED' });
    expect(read(plan, guard), label).toMatchObject({
      ok: true,
      result: { body: expect.stringContaining('Adopted guard.') },
    });
    // A token issued within it at the key's phase reads what the body names, and keeps its root and identities: the
    // sample rule, which every phase admits, is read through it only where the original token's identities include it.
    const derived = call('ia_scope', { within: plan, phase: body.key.phase }).result;
    expect([derived['phase'], derived['root']], label).toEqual(['act', 'root' in narrowing ? 'team' : '']);
    expect(read(derived['token'], actOnly), label).toMatchObject({ ok: true, result: { identity: actOnly } });
    expect(read(derived['token'], guard), label).toMatchObject({
      ok: true,
      result: { body: expect.stringContaining('Authored guard at act.') },
    });
    expect(read(derived['token'], sample).ok, label).toBe(!('identities' in narrowing));
  }
  // #386: with no within, the Door's initial scope binds no phase. The body at plan names the adopted phase-guard, as
  // the plan view holds it, while ia_read with no within reads the authored one, the highest band at any phase; a token
  // ia_scope issues at the key's phase reads the one the body names.
  const unphased = call('ia_position', { seat, shape: 'governance', phase: 'plan' }).result['body'] as {
    key: { phase: string };
    loaded: { identity?: string; band?: number }[];
    rules: { identity: string; band: number }[];
  };
  expect([...unphased.loaded, ...unphased.rules].find((entry) => entry.identity === guard)?.band).toBe(90);
  expect(call('ia_read', { locator: guard })).toMatchObject({
    ok: true,
    result: { body: expect.stringContaining('Authored guard at act.') },
  });
  const keyed = call('ia_scope', { phase: unphased.key.phase }).result['token'];
  expect(read(keyed, guard)).toMatchObject({ ok: true, result: { body: expect.stringContaining('Adopted guard.') } });
  // tools/list says so where a client reads the tool: the table's row, then this text word for word.
  const { tools } = value.request(message(id++, 'tools/list'))?.result as {
    tools: { name: string; description: string }[];
  };
  const row = MACHINE_PROTOCOL.operations.find((operation) => operation.name === 'position')!;
  expect(tools.find((tool) => tool.name === 'ia_position')!.description).toBe(
    `${row.description} A token bound to another phase than the key's is read at the key's phase, while ia_read through that token reads at the token's own phase: it refuses a record that the key's phase admits and the token's does not (IA-RUNTIME-READ-UNADMITTED), and for a record whose occurrence changes with the phase it reads the occurrence in force at the token's phase, not the one the body names. To read what the body names, call ia_scope with within set to that token and phase set to body.key.phase, then pass the token it returns to ia_read: issued within the first token, it keeps that token's root and identity narrowing. A token bound to no phase, as when within is omitted, gives the records a body loads after its seat, reserves and applies by word as the key's phase holds them too, while ia_read through it reads the highest-band occurrence at any phase, so for such a record whose occurrence changes with the phase it can read another one: read it the same way, omitting within if you passed none.`,
  );
});
it('names a record admission refused through ia_next on the initial whole-workspace scope only', () => {
  const root = delivery(),
    migrate = 'work-system/definition/task/migrate';
  writeFileSync(
    resolve(root, '.ia/src/migrate.ia'),
    '#! ia 1.0\n\n@task migrate\n  meaning\n    says "Migrate the fixture data."\n  work\n    title "Migrate"\n    status bogus\n    milestone @milestone foundation\n',
  );
  const value = protocol(root);
  initialize(value);
  const call = (id: number, name: string, args: unknown) =>
    (
      value.request(message(id, 'tools/call', { name, arguments: args }))?.result as {
        structuredContent: { result: { token?: string; review?: { kind: string; records: string[] }[] } };
      }
    ).structuredContent.result;
  expect(call(2, 'ia_next', {}).review).toMatchObject([{ kind: 'admission', records: [migrate] }]);
  // db PT5: a token ia_scope issued with identities is narrower than the whole workspace, so its view names no refused
  // record.
  const { token } = call(3, 'ia_scope', { identities: ['work-system/definition/plan/release'] });
  expect(call(4, 'ia_next', { within: token }).review).toEqual([]);
});
it('rejects malformed framing/envelopes/parameters and unknown methods while ignoring notifications', () => {
  const value = protocol();
  expect(value.line('{')?.error?.code).toBe(-32700);
  for (const input of [
    [],
    null,
    { jsonrpc: '1.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: null, method: 'ping' },
    { jsonrpc: '2.0', id: 1.5, method: 'ping' },
  ])
    expect(value.request(input)?.error?.code).toBe(-32600);
  expect(value.request(message(0, 'ping', null))?.error?.code).toBe(-32602);
  initialize(value);
  expect(value.request(message(2, 'invented'))?.error?.code).toBe(-32601);
  expect(value.request(message(3, 'tools/list', { cursor: 'not-issued' }))?.error?.code).toBe(-32602);
  expect(value.request(message(4, 'tools/call', { name: 'ia_scope', arguments: [] }))?.error?.code).toBe(-32602);
  expect(value.request({ jsonrpc: '2.0', method: 'notifications/unknown' })).toBeUndefined();
  expect(value.request(message('ping', 'ping'))).toEqual({ jsonrpc: '2.0', id: 'ping', result: {} });
});
it('contains an unexpected adapter failure and refuses use after closure', () => {
  const value = protocol();
  initialize(value);
  vi.spyOn(Door.prototype, 'request').mockImplementationOnce(() => {
    throw new Error('unexpected fixture failure');
  });
  expect(value.request(message(2, 'tools/call', { name: 'ia_scope' }))?.error?.code).toBe(-32603);
  value.close();
  expect(value.request(message(3, 'ping'))?.error?.code).toBe(-32000);
});
it('compacts diagnostics without changing delivered obligations or scope, and preserves refusals', () => {
  const value = protocol();
  initialize(value);
  const arguments_ = {
    text: 'review',
    coordinate: { phase: 'orient', primitive: 'Decision', category: 'process' },
    budget: { tokens: 4000, records: 50 },
  };
  const call = (format: string, extra = {}) =>
    value.request(message(2, 'tools/call', { name: 'ia_context', arguments: { ...arguments_, ...extra, format } }));
  const full = call('full')?.result as {
    structuredContent: { ok: true; result: import('@inventarch/runtime').Packet };
  };
  const compact = call('compact')?.result as {
    content: { text: string }[];
    structuredContent: {
      ok: true;
      result: { included: unknown[]; omissions: { total: number }; limits: { tokensUsed: number } };
    };
  };
  expect(compact.structuredContent.ok).toBe(true);
  expect(compact.structuredContent.result.included).toEqual(
    full.structuredContent.result.included.map(({ band: _band, score: _score, why: _why, ...entry }) => entry),
  );
  expect(compact.structuredContent.result.omissions.total).toBe(full.structuredContent.result.omitted.length);
  expect(compact.structuredContent.result.limits.tokensUsed).toBe(full.structuredContent.result.limits.tokensUsed);
  expect(JSON.parse(compact.content[0]!.text)).toEqual(compact.structuredContent);
  expect(call('compact', { within: 'forged' })?.result).toMatchObject({
    isError: true,
    structuredContent: { ok: false, code: 'IA-DB-SCOPE-UNAVAILABLE' },
  });
  expect(call('invented')?.error?.code).toBe(-32602);
});
it('answers ia_vocabulary from the shipped catalogue with door-shaped successes and refusals', () => {
  const value = protocol();
  initialize(value);
  const call = (id: number, args: unknown) =>
    value.request(message(id, 'tools/call', { name: 'ia_vocabulary', arguments: args }))?.result as {
      content: { text: string }[];
      structuredContent: {
        ok: boolean;
        code?: string;
        result?: { words: { word: string; schema: Record<string, unknown> }[] };
      };
      isError: boolean;
    };
  const one = call(2, { word: '@playbook', schema: true });
  expect(one.isError).toBe(false);
  expect(JSON.parse(one.content[0]!.text)).toEqual(one.structuredContent);
  expect(one.structuredContent.result?.words.map((word) => word.word)).toEqual(['playbook']);
  expect(one.structuredContent.result?.words[0]?.schema).toHaveProperty('fields');
  expect(call(3, { word: 'playbook' }).structuredContent.result?.words[0]?.schema).not.toHaveProperty('fields');
  expect(call(4, { word: 'invented-word' })).toMatchObject({
    isError: true,
    structuredContent: { ok: false, code: 'IA-VOCABULARY-UNKNOWN-WORD' },
  });
  for (const bad of [
    { within: 'token' },
    { word: 3 },
    { schema: 'yes' },
    { domain: 'taxonomy' },
    { search: 'x'.repeat(257) },
    { kind: Array.from({ length: 65 }, () => 'law') },
  ])
    expect(call(5, bad)).toMatchObject({
      isError: true,
      structuredContent: { ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' },
    });
});
// tools/list is the table's projection, plus only the documented MCP parts.
it('serves the door operations as the machine protocol table describes them', () => {
  const value = protocol();
  initialize(value);
  const listed = value.request(message(2, 'tools/list'))?.result as {
    tools: {
      name: string;
      description: string;
      inputSchema: { properties: Record<string, { description: string }> };
    }[];
  };
  const tools = listed.tools;
  const served = MACHINE_PROTOCOL.operations.filter((operation) => operation.mcp !== null);
  expect(tools.map((tool) => tool.name)).toEqual([
    ...served.map((operation) => operation.mcp),
    'ia_vocabulary',
    'ia_kb_check',
    'ia_kb_search',
    'ia_kb_read',
    'ia_kb_resolve',
    'ia_kb_traverse',
    'ia_resolve_intent',
    'ia_session',
    'ia_catalogue',
    'ia_method',
  ]);
  expect(
    MACHINE_PROTOCOL.operations.filter((operation) => operation.mcp === null).map((operation) => operation.name),
  ).toEqual(['report']);
  for (const operation of served) {
    const tool = tools.find((candidate) => candidate.name === operation.mcp)!;
    expect(tool.description.startsWith(operation.description), operation.name).toBe(true);
    const { format, within, text, ...properties } = tool.inputSchema.properties;
    // M04a: format is the one transport-only parameter, and only ia_context takes it.
    expect(format !== undefined, operation.name).toBe(operation.name === 'context');
    // within is the table's, with how a token expires after it: the frozen rows cannot say so.
    const rows = operation.params['properties'] as Record<string, { description: string }>;
    const row = rows['within']!;
    expect(within!.description.startsWith(`${row.description} `), operation.name).toBe(true);
    // text, on context and select, is the table's with its bounds after it, which the frozen rows cannot state either.
    const bounded = operation.name === 'context' || operation.name === 'select';
    if (text !== undefined)
      expect(text.description, operation.name).toBe(
        bounded
          ? `${rows['text']!.description} At most 262,144 UTF-16 code units and 4,096 mentions; a longer text, or one with more mentions, refuses IA-RUNTIME-REQUEST-INVALID.`
          : rows['text']!.description,
      );
    expect(
      {
        ...tool.inputSchema,
        // The text schema as served, its description aside: its type and bounds are the table's.
        properties: {
          ...properties,
          within: row,
          ...(text === undefined ? {} : { text: { ...text, description: rows['text']!.description } }),
        },
      },
      operation.name,
    ).toEqual(operation.params);
  }
});
// A token can expire within this process, and a client reads about tokens in these places, not in the protocol's prose.
it('tells a client wherever it reads about tokens that one can expire and how to recover', () => {
  const value = protocol(),
    { instructions } = initialize(value)?.result as { instructions: string },
    { tools } = value.request(message(2, 'tools/list'))?.result as {
      tools: {
        name: string;
        description: string;
        inputSchema: { properties: Record<string, { description: string } | undefined> };
      }[];
    };
  const recovers = (text: string, label: string): void => {
    expect(text, label).toMatch(/expire/);
    expect(text, label).toContain('ia_scope');
  };
  recovers(instructions, 'instructions');
  recovers(tools.find((tool) => tool.name === 'ia_scope')!.description, 'ia_scope');
  const within = tools.flatMap((tool) => {
    const parameter = tool.inputSchema.properties['within'];
    return parameter === undefined ? [] : [[tool.name, parameter.description] as const];
  });
  expect(within.map(([name]) => name)).toEqual(
    tools
      .map((tool) => tool.name)
      .filter(
        (name) => !['ia_vocabulary', 'ia_resolve_intent', 'ia_session', 'ia_catalogue', 'ia_method'].includes(name),
      ),
  );
  for (const [name, description] of within) recovers(description, name);
  const lifetime = MACHINE_PROTOCOL.differences.find((row) => row.topic === 'Token lifetime')!;
  recovers(lifetime.mcp, 'differences');
  expect(lifetime.mcp).not.toContain('until the server exits');
  const flow = MACHINE_PROTOCOL.flow.find((line) => line.startsWith('A token lives'))!;
  expect(flow).toContain('at most as long as the process');
  expect(flow).toContain('IA-DB-STALE');
});
// The token a client passes fails here, so the refusal itself has to say what to do next.
it('says in the refusal of a door tool and of a knowledge tool how to recover from an expired token', () => {
  const value = protocol();
  initialize(value);
  const call = (name: string, args: object) =>
    (
      value.request(message(3, 'tools/call', { name, arguments: args }))?.result as {
        structuredContent: { ok: boolean; result: { token: string }; message: string; error: { message: string } };
      }
    ).structuredContent;
  const expired = call('ia_scope', {}).result.token;
  for (let newer = 0; newer < 4096; newer++) call('ia_scope', {});
  expect(call('ia_records', { within: expired })).toMatchObject({
    ok: false,
    code: 'IA-DB-STALE',
    message: expect.stringContaining('issue a new scope'),
  });
  expect(call('ia_kb_check', { within: expired })).toMatchObject({
    ok: false,
    error: { code: 'IA-KB-SCOPE-UNAVAILABLE', message: expect.stringMatching(/expired.*ia_scope/) },
  });
  expect(call('ia_kb_check', { within: 'forged' })).toMatchObject({
    ok: false,
    error: { code: 'IA-KB-SCOPE-UNAVAILABLE', message: 'Knowledge scope unavailable' },
  });
});
it('refuses reads of a workspace past the analysis budget with the remedy, answers ia_session, and serves it once reduced', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-mcp-read-')),
    home = mkdtempSync(resolve(tmpdir(), 'ia-mcp-read-home-'));
  temporary.push(root, home);
  cpSync(resolve(import.meta.dirname, '../../../examples/conformance/native'), resolve(root, '.ia/src'), {
    recursive: true,
  });
  // 16 MiB of comments beside the corpus: past the 16 MiB analysis budget, well within the 64 MiB ia validate reads.
  const filler = `#! ia 1.0\n#${'#'.repeat(1048576 - 12)}\n`,
    fillers = Array.from({ length: 16 }, (_, index) => `.ia/src/filler-${String(index).padStart(2, '0')}.ia`);
  for (const path of fillers) writeFileSync(resolve(root, path), filler);
  const env = { ...process.env, IA_HOME: home },
    over = new Protocol(root, { env });
  instances.push(over);
  initialize(over);
  const call = (value: Protocol, id: number, name: string, args: unknown = {}) =>
    value.request(message(id, 'tools/call', { name, arguments: args }))?.result as {
      isError: boolean;
      structuredContent: { ok?: boolean; error?: { code: string; message: string } };
    };
  const refused = call(over, 2, 'ia_scope');
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent.error).toMatchObject({
    code: 'IA-DB-SOURCE-UNAVAILABLE',
    message: expect.stringMatching(
      /^IA-DB-SOURCE-UNAVAILABLE: Sources exceed 16777216 bytes in all at \.ia\/src\/.*; reduce the sources, or run ia validate, which reads up to 67108864 bytes$/,
    ),
  });
  // The method tools still answer, naming the same refusal.
  const session = over.request(message(3, 'tools/call', { name: 'ia_session', arguments: {} }));
  expect(session?.error).toBeUndefined();
  expect(JSON.stringify(session?.result)).toContain('Sources exceed 16777216 bytes in all');
  for (const path of fillers.slice(4)) rmSync(resolve(root, path));
  const reduced = new Protocol(root, { env });
  instances.push(reduced);
  initialize(reduced);
  expect(call(reduced, 2, 'ia_scope')).toMatchObject({ isError: false, structuredContent: { ok: true } });
}, 60_000);
