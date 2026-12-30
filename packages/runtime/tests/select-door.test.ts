import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { KINDS } from '@inventarch/language';
import { expect, it } from 'vitest';
import { Door, MACHINE_PROTOCOL, context, select } from '../src/index.js';
import type { ContextRequest, Scope } from '../src/index.js';
import { envelopeBytes } from '../src/context.js';
import type { Node } from '@inventarch/graph';
import { database, methodId, playbook, put, workspace } from './workspace.js';

it('refuses equal leading choices and resolves a stronger applicable selector without ordering bias', () => {
  const root = workspace();
  for (const name of ['one', 'two'])
    put(
      root,
      `.ia/src/${name}.ia`,
      playbook(
        name,
        '  activation\n    activate when category is decision\n',
        '    learn\n      primary Learning\n      Learning means "Later"\n',
      ),
    );
  const db = database(root),
    within = db.resolveScope().token,
    prefix = 'governance-system/definition/procedure/';
  const request = { within, text: '', coordinate: { phase: 'act', primitive: 'Decision', category: 'decision' } },
    candidates = [prefix + 'one', prefix + 'two'];
  expect(select(db, request, candidates)).toMatchObject({ ok: false, escalation: 'deny-wins-tie' });
  expect(select(db, request, [...candidates].reverse())).toMatchObject({ ok: false, escalation: 'deny-wins-tie' });
  put(
    root,
    '.ia/src/one.ia',
    playbook(
      'one',
      '  activation\n    activate when category is decision and primitive is Decision\n',
      '    learn\n      primary Learning\n      Learning means "Later"\n',
    ),
  );
  db.refresh();
  expect(select(db, { ...request, within: db.resolveScope().token }, candidates)).toMatchObject({
    ok: true,
    selection: { entry: { identity: prefix + 'one', score: 2 } },
  });
});
it('requires missing selector axes for exclusive selection while retaining topical context eligibility', () => {
  const root = workspace();
  put(
    root,
    '.ia/src/partial.ia',
    playbook(
      'partial',
      '  activation\n    activate when category is decision and move is Verification\n',
      '    learn\n      primary Learning\n      Learning means "Later"\n',
    ),
  );
  const db = database(root),
    within = db.resolveScope().token,
    request = { within, text: 'partial', coordinate: { phase: 'act', primitive: 'Decision', category: 'decision' } },
    candidates = ['governance-system/definition/procedure/partial'];
  expect(context(db, request, { tokens: 10000, records: 100 })).toMatchObject({ ok: true });
  expect(select(db, request, candidates)).toMatchObject({
    ok: false,
    escalation: 'coordinate-incomplete',
    missing: ['move'],
  });
  expect(
    select(db, { ...request, coordinate: { ...request.coordinate, move: 'Verification' } }, candidates),
  ).toMatchObject({ ok: true });
});
it('refuses missing host declarations, extra required axes and empty/outside candidate sets', () => {
  const db = database(workspace()),
    within = db.resolveScope({ identities: [methodId] }).token;
  const request = { within, text: '', coordinate: { phase: 'act', primitive: 'Decision', category: 'process' } };
  expect(select(db, { ...request, coordinate: { phase: 'act' } }, [methodId])).toMatchObject({
    escalation: 'coordinate-incomplete',
    missing: ['primitive'],
  });
  expect(select(db, request, [methodId], { requiredAxes: ['move'] })).toMatchObject({
    escalation: 'coordinate-incomplete',
    missing: ['move'],
  });
  expect(select(db, request, ['outside'])).toMatchObject({ escalation: 'no-candidate' });
  expect(select(db, request, [])).toMatchObject({ escalation: 'no-candidate' });
  expect(() => context(db, { text: '', coordinate: {} } as ContextRequest, { tokens: 1, records: 1 })).toThrow(
    'IA-RUNTIME-REQUEST-INVALID',
  );
});
// This full-native admission and multi-operation fixture took 9.8s on Windows CI.
// Keep its allowance separate from production budgets and ordinary unit tests.
it('serves scoped JSON operations from a privately owned door and rejects unknown parameters', () => {
  const door = new Door(workspace(), { cache: false, boundary: { root: 'team', identities: [methodId] } });
  try {
    const scoped = door.request({ operation: 'scope' });
    expect(scoped.ok).toBe(true);
    if (!scoped.ok) return;
    const scope = scoped.result as Scope;
    expect(door.request({ operation: 'get', params: { within: scope.token, identity: methodId } })).toMatchObject({
      ok: true,
      result: { identity: methodId },
    });
    expect(door.request({ operation: 'scope', params: { root: '' } })).toMatchObject({
      ok: false,
      code: 'IA-DB-SCOPE-MISMATCH',
    });
    expect(door.request({ operation: 'records' })).toMatchObject({
      ok: true,
      result: { root: 'team', records: [expect.objectContaining({ identity: methodId })] },
    });
    // A root names no view of its own, and an answer still names the root it was asked for (db D08c).
    const deeper = door.request({ operation: 'scope', params: { root: 'team/deep/er' } });
    expect(deeper).toMatchObject({ ok: true, result: { root: 'team/deep/er' } });
    if (!deeper.ok) return;
    expect(
      door.request({ operation: 'records', params: { within: (deeper.result as Scope).token, root: 'team/deep/er' } }),
    ).toMatchObject({ ok: true, result: { root: 'team/deep/er' } });
    expect(
      door.request({
        operation: 'resolve',
        params: { reference: { kind: 'ref', discriminator: 'playbook', name: 'sample-procedure' } },
      }),
    ).toMatchObject({ ok: true, result: { ok: true, identity: methodId } });
    expect(door.request({ operation: 'search', params: { text: 'fixture' } })).toMatchObject({
      ok: true,
      result: [expect.objectContaining({ identity: methodId })],
    });
    expect(door.request({ operation: 'traverse', params: { start: [methodId], follow: [] } })).toMatchObject({
      ok: true,
      result: { nodes: [{ identity: methodId, depth: 0 }], edges: [] },
    });
    // The Door asks for each cell's purpose, so its callers (ia context, the MCP ia_context tool) receive it.
    expect(
      door.request({
        operation: 'context',
        params: { text: '', coordinate: { phase: 'orient', primitive: 'Memory', category: 'process' } },
      }),
    ).toMatchObject({
      ok: true,
      result: {
        included: [
          expect.objectContaining({ identity: methodId, purpose: expect.stringMatching(/^says .+\nanswers /) }),
        ],
      },
    });
    const selected = door.request({
      operation: 'select',
      params: {
        text: '',
        coordinate: { phase: 'act', primitive: 'Decision', category: 'process' },
        candidates: [methodId],
      },
    });
    expect(selected).toMatchObject({ ok: true, result: { entry: { identity: methodId } } });
    if (!selected.ok) return;
    // select chooses one binding and delivers no context, so it does not ask for the purpose.
    expect((selected.result as { entry: object }).entry).not.toHaveProperty('purpose');
    for (const request of [
      null,
      [],
      { operation: 'write' },
      { operation: 'get', params: { identity: methodId, extra: true } },
      { operation: 'select', params: { text: '', candidates: 'bad' } },
      { operation: 'resolve', params: { reference: { kind: 'bad' } } },
      { operation: 'traverse', params: { start: [], filter: { unknown: true } } },
    ])
      expect(door.request(request)).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
  } finally {
    door.close();
  }
  expect(door.request({ operation: 'records' })).toMatchObject({ ok: false, code: 'IA-DB-CLOSED' });
}, 30_000);
it('preserves named lower-layer errors and guards privileged reports and foreign tokens', () => {
  const root = workspace(),
    door = new Door(root, { cache: false }),
    other = new Door(root, { cache: false, allowReport: true });
  try {
    expect(door.request({ operation: 'report' })).toMatchObject({ ok: false, code: 'IA-RUNTIME-REQUEST-INVALID' });
    expect(other.request({ operation: 'report' })).toMatchObject({ ok: true });
    const scope = other.request({ operation: 'scope' });
    if (!scope.ok) throw new Error('Fixture scope failed');
    expect(door.request({ operation: 'records', params: { within: (scope.result as Scope).token } })).toMatchObject({
      ok: false,
      code: 'IA-DB-SCOPE-UNAVAILABLE',
    });
    expect(door.request({ operation: 'get', params: { identity: 'outside' } })).toMatchObject({
      ok: false,
      code: 'IA-DB-OUT-OF-SCOPE',
    });
    expect(door.request({ operation: 'records', params: { revision: 'old' } })).toMatchObject({
      ok: false,
      code: 'IA-DB-SCOPE-MISMATCH',
    });
    expect(
      door.request({ operation: 'context', params: { text: '', coordinate: { primitive: 'Thinking' } } }),
    ).toMatchObject({ ok: false, code: 'IA-GRAPH-COORDINATE-VALUE-UNKNOWN' });
    expect(door.request({ operation: 'context', params: { text: '', coordinate: { phase: 'act' } } })).toMatchObject({
      ok: false,
      escalation: 'coordinate-incomplete',
    });
    expect(door.request({ operation: 'traverse', params: { start: [], follow: ['invented'] } })).toMatchObject({
      ok: false,
      code: 'IA-GRAPH-VERB-UNKNOWN',
    });
  } finally {
    door.close();
    other.close();
  }
});
it('answers IA-DB-STALE for a token it evicted, on every operation, and keeps serving its initial boundary unread', () => {
  const door = new Door(workspace(), { cache: false, boundary: { identities: [methodId, 'outside'] } });
  const issue = (params: object): string => {
    const got = door.request({ operation: 'scope', params });
    if (!got.ok) throw new Error('Fixture scope failed');
    return (got.result as Scope).token;
  };
  try {
    const kept = issue({}),
      evicted = issue({ identities: [methodId] }),
      coordinate = { phase: 'act', primitive: 'Decision' };
    // Issued through `kept`, which that keeps recently used, so that no call here reads the initial scope (db D08c).
    for (let held = 0; held < 4096; held++) issue({ within: kept });
    const stale = { ok: false, code: 'IA-DB-STALE', message: expect.stringContaining('issue a new scope') };
    for (const [operation, params] of [
      ['scope', {}],
      ['context', { text: 'x', coordinate }],
      ['select', { text: 'x', coordinate, candidates: [methodId] }],
      // A text over its bounds still answers the token's own refusal first.
      ['context', { text: 'x'.repeat(262_145), coordinate }],
      ['select', { text: 'x'.repeat(262_145), coordinate, candidates: [methodId] }],
      // So does an unknown coordinate value: the token is checked before the coordinate is judged.
      ['context', { text: 'x', coordinate: { ...coordinate, phase: 'unknown' } }],
      ['select', { text: 'x', coordinate: { ...coordinate, phase: 'unknown' }, candidates: [methodId] }],
      ['get', { identity: methodId }],
      ['records', {}],
      ['resolve', { reference: { kind: 'identity', identity: methodId } }],
      ['search', { text: 'fixture' }],
      ['traverse', { start: [methodId] }],
      ['read', { locator: methodId }],
      ['next', {}],
      ['position', {}],
    ] as const)
      expect(door.request({ operation, params: { ...params, within: evicted } }), operation).toEqual(stale);
    for (const params of [{ within: kept }, {}])
      expect(door.request({ operation: 'records', params })).toMatchObject({
        ok: true,
        result: { records: [expect.objectContaining({ identity: methodId })] },
      });
    // Only a host pins a scope: a client that could would hold scopes past the bound.
    expect(door.request({ operation: 'scope', params: { pinned: true } })).toMatchObject({
      ok: false,
      code: 'IA-RUNTIME-REQUEST-INVALID',
    });
    // What the door never issued keeps the published refusal, a token of another door among them.
    const other = new Door(workspace(), { cache: false });
    try {
      const foreign = other.request({ operation: 'scope' });
      if (!foreign.ok) throw new Error('Fixture scope failed');
      for (const within of ['forged', (foreign.result as Scope).token])
        expect(door.request({ operation: 'records', params: { within } })).toEqual({
          ok: false,
          code: 'IA-DB-SCOPE-UNAVAILABLE',
          message: 'IA-DB-SCOPE-UNAVAILABLE: Token was not issued by this door',
        });
    } finally {
      other.close();
    }
  } finally {
    door.close();
  }
  expect(door.request({ operation: 'records' })).toMatchObject({ ok: false, code: 'IA-DB-CLOSED' });
});
it('keeps its pinned initial scope out of the bound, so 4,096 ordinary tokens fit beside it', () => {
  const door = new Door(workspace(), { cache: false });
  const issue = (): string => {
    const got = door.request({ operation: 'scope' });
    if (!got.ok) throw new Error('Fixture scope failed');
    return (got.result as Scope).token;
  };
  try {
    const oldest = issue();
    for (let newer = 0; newer < 4095; newer++) issue();
    expect(door.request({ operation: 'records', params: { within: oldest } })).toMatchObject({ ok: true });
  } finally {
    door.close();
  }
});
// The MCP door parses each stdin line as JSON and hands the tool arguments to Door.request as its params; a door
// coordinate reaches graph validateCoordinate directly (traverse) and through prepareCoordinate (context and select).
const parsed = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;
const axes = 'shape, category, phase, primitive, move, kind, lane, predicate, artifact-set, severity, provenance';
it('refuses a parsed prototype key as an unknown axis on the door coordinate paths', () => {
  const door = new Door(workspace(), { cache: false });
  try {
    expect(
      door.request({ operation: 'traverse', params: parsed('{"start":[],"coordinate":{"phase":"act"}}') }),
    ).toMatchObject({ ok: true, result: { nodes: [] } });
    for (const name of ['__proto__', 'constructor', 'toString']) {
      const coordinate = `{"${name}":"act"}`,
        message = `Unknown coordinate axis '${name}'; admitted: ${axes}`;
      for (const [operation, params] of [
        ['traverse', `{"start":[],"coordinate":${coordinate}}`],
        ['context', `{"text":"","coordinate":${coordinate}}`],
        ['select', `{"text":"","candidates":["x"],"coordinate":${coordinate}}`],
      ] as const)
        expect(door.request({ operation, params: parsed(params) })).toEqual({
          ok: false,
          code: 'IA-GRAPH-COORDINATE-VALUE-UNKNOWN',
          message,
        });
    }
  } finally {
    door.close();
  }
});
it('refuses a parsed value String() cannot render as an unknown value on the door phase paths', () => {
  const door = new Door(workspace(), { cache: false });
  try {
    const value = '{"toString":1}',
      refusal = {
        ok: false,
        code: 'IA-GRAPH-COORDINATE-VALUE-UNKNOWN',
        message: "Unknown phase value '<unprintable>'; admitted: orient, plan, act, learn",
      };
    for (const [operation, params] of [
      ['traverse', `{"start":[],"coordinate":{"phase":${value}}}`],
      ['context', `{"text":"","coordinate":{"phase":${value}}}`],
      ['select', `{"text":"","candidates":["x"],"coordinate":{"phase":${value}}}`],
      ['scope', `{"phase":${value}}`],
      ['get', `{"identity":"x","phase":${value}}`],
      ['records', `{"phase":${value}}`],
      ['resolve', `{"reference":{"kind":"identity","identity":"x"},"phase":${value}}`],
      ['search', `{"text":"x","phase":${value}}`],
      ['traverse', `{"start":[],"phase":${value}}`],
    ] as const)
      expect(door.request({ operation, params: parsed(params) })).toEqual(refusal);
  } finally {
    door.close();
  }
});
it('preserves the published 1.2.0 get and records shape, including spelling but without digest or membership', () => {
  const root = workspace(),
    door = new Door(root, { cache: false }),
    db = database(root);
  try {
    // 1.2.0 shipped authored spelling; only the per-record digest is omitted from machine records.
    const versionOne = ({ digest: _digest, ...node }: Node) => node;
    const { digest } = db.get(methodId)!;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(db.get(methodId)!.edges.map((edge) => edge.spelling)).toEqual(['cites', 'uses']);
    expect(JSON.stringify(door.request({ operation: 'get', params: { identity: methodId } }))).toBe(
      JSON.stringify({ ok: true, result: versionOne(db.get(methodId)!) }),
    );
    const snapshot = db.snapshot(),
      records = door.request({ operation: 'records' });
    expect(snapshot.membership).toHaveLength(snapshot.records.length);
    if (!records.ok) throw new Error('Fixture records failed');
    expect(Object.keys(records.result as object)).toEqual(['revision', 'root', 'records', 'systems']);
    expect(JSON.stringify(records.result)).toBe(
      JSON.stringify({
        revision: snapshot.revision,
        root: snapshot.root,
        records: snapshot.records.map(versionOne),
        systems: snapshot.systems,
      }),
    );
  } finally {
    door.close();
  }
});

/** The keys the Door names when it refuses an unknown one: what it accepts, in its own words. */
function admittedKeys(door: Door, operation: string, params: Record<string, unknown>): ReadonlySet<string> {
  const response = door.request({ operation, params });
  if (response.ok) throw new Error(`${operation} accepted an unlisted parameter`);
  const listed = /; admitted: (.*)$/.exec(response.message)?.[1];
  if (listed === undefined) throw new Error(`${operation}: ${response.message}`);
  return new Set(listed === '' ? [] : listed.split(', '));
}
const keysOf = (schema: unknown): ReadonlySet<string> =>
  new Set(Object.keys((schema as { properties?: object }).properties ?? {}));
const propertiesOf = (name: string): Record<string, unknown> =>
  (
    MACHINE_PROTOCOL.operations.find((operation) => operation.name === name)!.params as {
      properties: Record<string, unknown>;
    }
  ).properties;
// The machine protocol description names exactly what the Door admits; the Door, not the table, is the authority.
it('describes exactly the operations and parameters the Door admits', () => {
  const door = new Door(workspace(), { cache: false, allowReport: true });
  try {
    const unknown = door.request({ operation: 'unlisted' });
    const operations = unknown.ok ? [] : /admitted: (.*)$/.exec(unknown.message)?.[1]?.split(', ');
    expect(MACHINE_PROTOCOL.operations.map((operation) => operation.name)).toEqual(operations);
    for (const operation of MACHINE_PROTOCOL.operations)
      expect(admittedKeys(door, operation.name, { unlisted: 1 }), operation.name).toEqual(keysOf(operation.params));
    const coordinate = { phase: 'orient', primitive: 'Decision' },
      start = [methodId];
    expect(
      admittedKeys(door, 'context', { text: '', coordinate, budget: { tokens: 1, records: 1, unlisted: 1 } }),
    ).toEqual(keysOf(propertiesOf('context')['budget']));
    expect(admittedKeys(door, 'traverse', { start, filter: { unlisted: 1 } })).toEqual(
      keysOf(propertiesOf('traverse')['filter']),
    );
    const [identity, named] = (propertiesOf('resolve')['reference'] as { oneOf: readonly unknown[] }).oneOf;
    expect(admittedKeys(door, 'resolve', { reference: { kind: 'identity', identity: methodId, unlisted: 1 } })).toEqual(
      keysOf(identity),
    );
    expect(
      admittedKeys(door, 'resolve', {
        reference: { kind: 'ref', discriminator: 'playbook', name: 'sample-procedure', unlisted: 1 },
      }),
    ).toEqual(keysOf(named));
    const filter = propertiesOf('traverse')['filter'] as { properties: { kind: { enum: readonly string[] } } };
    expect([...filter.properties.kind.enum].sort()).toEqual([...KINDS].sort());
    const depth = (propertiesOf('traverse')['depth'] as { maximum: number }).maximum;
    expect(door.request({ operation: 'traverse', params: { start, follow: [], depth } }).ok).toBe(true);
    expect(door.request({ operation: 'traverse', params: { start, follow: [], depth: depth + 1 } })).toMatchObject({
      ok: false,
      code: 'IA-GRAPH-TRAVERSAL-INVALID',
    });
  } finally {
    door.close();
  }
  // A door serving version 1, as the CLI's machine routes do, names exactly the version 1 rows, and refuses a later
  // version's operation before reading its parameters, with the bytes of 1.1.0's unknown operation.
  const routes = new Door(workspace(), { cache: false, allowReport: true, protocol: 1 });
  try {
    const unknown = routes.request({ operation: 'unlisted' });
    expect(unknown.ok ? [] : /admitted: (.*)$/.exec(unknown.message)?.[1]?.split(', ')).toEqual(
      MACHINE_PROTOCOL.operations
        .filter((operation) => operation.since === undefined)
        .map((operation) => operation.name),
    );
    for (const operation of MACHINE_PROTOCOL.operations.filter((row) => row.since !== undefined))
      expect(
        routes.request({ operation: operation.name, params: { ...operation.example, unlisted: 1 } }),
        operation.name,
      ).toEqual({
        ok: false,
        code: 'IA-RUNTIME-REQUEST-INVALID',
        message: `IA-RUNTIME-REQUEST-INVALID: Unknown operation '${operation.name}'; admitted: scope, context, select, get, records, resolve, search, traverse, report`,
      });
  } finally {
    routes.close();
  }
  for (const protocol of [0, 1.5, MACHINE_PROTOCOL.version + 1])
    expect(() => new Door(workspace(), { cache: false, protocol }), String(protocol)).toThrow(TypeError);
}, 30_000);

/**
 * The parameter digest each description version carries, over the operations that version describes: version 1's
 * nine, frozen, and every later version's over its own rows and the rows before it.
 */
const PARAMS_DIGESTS: Readonly<Record<number, string>> = {
  1: 'b92e71f8d59eadd34034974eb77cdc868ccd33b34a6c3c73fe2b2999707f7206',
  2: '09cfa22896d7f1738bc0aa339991fe24a6b87e1c8a902dbb56b96c24fb8412c0',
  3: '3163b418c8d24bed0ceebbac18c66660e1cd5871e727f1e7ca5f2e82ac51eb42',
  4: '0382e9e3a4dc9dd601947b90608b958a577c43a54d087202693b32e336061815',
};
it("bumps the protocol description version whenever an operation's parameters change", () => {
  const strip = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(strip)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== 'description')
              .map(([key, child]) => [key, strip(child)]),
          )
        : value;
  const digest = (version: number): string =>
    createHash('sha256')
      .update(
        JSON.stringify(
          MACHINE_PROTOCOL.operations
            .filter((operation) => (operation.since ?? 1) <= version)
            .map((operation) => [operation.name, strip(operation.params)]),
        ),
      )
      .digest('hex');
  // Rewording a description keeps the digest; a changed key, type or closed set changes it and needs a new version.
  expect(digest(1), 'A version 1 operation changed its params, which the frozen version 1 rows never do').toBe(
    PARAMS_DIGESTS[1],
  );
  expect(
    digest(MACHINE_PROTOCOL.version),
    "An operation's params changed: bump MACHINE_PROTOCOL.version and pin its digest here",
  ).toBe(PARAMS_DIGESTS[MACHINE_PROTOCOL.version]);
  expect(Math.max(...Object.keys(PARAMS_DIGESTS).map(Number))).toBe(MACHINE_PROTOCOL.version);
});

// Versions append rows or revise later rows' parameters; the nine version 1 rows keep the bytes 1.1.0 exported. The
// golden holds the rows as tag v1.1.0 exports them: it was written from a build whose src/machine-protocol.ts was the
// tag's, unchanged, and whose dist/machine-protocol.js was the published 1.1.0 file's.
it('keeps the nine version 1 rows byte-identical to 1.1.0 and marks each later row with its version', () => {
  const golden = readFileSync(resolve(import.meta.dirname, 'golden/machine-protocol-v1.json'), 'utf8'),
    rows = MACHINE_PROTOCOL.operations;
  expect(JSON.stringify(rows.slice(0, 9), null, 2) + '\n').toBe(golden);
  // No version 1 row carries the key, not even undefined, which JSON would not show.
  expect(rows.slice(0, 9).every((operation) => !('since' in operation))).toBe(true);
  const since = rows.slice(9).map((operation) => operation.since!);
  expect(since.length).toBeGreaterThan(0);
  expect(
    since.every(
      (version, index) => version >= 2 && version <= MACHINE_PROTOCOL.version && version >= (since[index - 1] ?? 2),
    ),
  ).toBe(true);
  const revisions = rows.flatMap((operation) => (operation.paramsSince === undefined ? [] : [operation.paramsSince]));
  for (const operation of rows)
    if (operation.paramsSince !== undefined) expect(operation.paramsSince).toBeGreaterThan(operation.since ?? 1);
  expect(Math.max(...since, ...revisions)).toBe(MACHINE_PROTOCOL.version);
});

// Existing routes retain the published 1.2.0 responses at protocol 1 and 2, including authored edge spelling.
// golden/machine-protocol-v1-wire.json is captured from the npm-published @inventarch/cli@1.2.0 runtime and checked
// against that CLI's machine routes over this corpus. Scope tokens and revisions are normalized. Examples and context
// pin key paths; deterministic edge, record, resolution and refusal cases pin full answers. Context scores depend on
// the bundled base. Never regenerate this baseline from the implementation under test.
const V1_WIRE = JSON.parse(
  readFileSync(resolve(import.meta.dirname, 'golden/machine-protocol-v1-wire.json'), 'utf8'),
) as {
  readonly examples: Readonly<Record<string, readonly string[]>>;
  readonly answers: readonly { readonly operation: string; readonly params: object; readonly answer: unknown }[];
  readonly shapes: readonly {
    readonly operation: string;
    readonly params: object;
    readonly paths: readonly string[];
  }[];
};
const keyPaths = (value: unknown, at = '', into = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) for (const item of value) keyPaths(item, `${at}[]`, into);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      into.add(`${at}.${key}`);
      keyPaths(child, `${at}.${key}`, into);
    }
  return into;
};
/** A door answer as the golden spells it: one JSON line, the scope token and the revision normalised. */
const wire = (response: unknown): string =>
  JSON.stringify(response)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<token>')
    .replace(/"revision":"[0-9a-f]{64}"/g, '"revision":"<revision>"');
/** A version 1 answer still omits the per-record digest. */
const withoutRecordDigest = (answer: string, label: string): void => {
  const keys = [...keyPaths(JSON.parse(answer))].map((path) => path.slice(path.lastIndexOf('.') + 1));
  expect(
    keys.filter((key) => key === 'digest'),
    label,
  ).toEqual([]);
};
/** A context answer's envelope estimate is the one its own published shape gives (R12), its token and revision as read. */
const estimatedAsAnswered = (response: unknown, label: string): void => {
  const packet = (response as { result: Parameters<typeof envelopeBytes>[0] }).result;
  expect(packet.limits.envelopeBytes, label).toBe(envelopeBytes(packet));
};
it('answers the nine version 1 examples with the key paths 1.2.0 answers them with, at every supported protocol', () => {
  const root = workspace(),
    doors = Array.from(
      { length: MACHINE_PROTOCOL.version },
      (_, index) => new Door(root, { cache: false, allowReport: true, protocol: index + 1 }),
    );
  try {
    const rows = MACHINE_PROTOCOL.operations.filter((operation) => operation.since === undefined);
    expect(Object.keys(V1_WIRE.examples)).toEqual(rows.map((row) => row.name));
    for (const row of rows) {
      const responses = doors.map((door) => door.request({ operation: row.name, params: row.example })),
        [one, ...rest] = responses.map(wire);
      for (const response of rest) expect(response, row.name).toBe(one);
      expect([...keyPaths(JSON.parse(one!))].sort(), row.name).toEqual(V1_WIRE.examples[row.name]);
      withoutRecordDigest(one!, row.name);
      if (row.name === 'context') for (const response of responses) estimatedAsAnswered(response, row.name);
    }
  } finally {
    for (const door of doors) door.close();
  }
});
it('answers gated and dangling edges and each refusal as 1.2.0 does, byte for byte, at every supported protocol', () => {
  const root = workspace(),
    rule = resolve(root, '.ia/src/systems/governance-system/records/sample-rule.ia'),
    enforced = '    enforced-by @check instance-schema-check when phase is act and severity is blocking\n';
  const text = readFileSync(rule, 'utf8');
  expect(text).toContain(enforced);
  put(
    root,
    '.ia/src/systems/governance-system/records/sample-rule.ia',
    text.replace(enforced, `${enforced}    enforced-by @check absent-check\n`),
  );
  const doors = Array.from(
    { length: MACHINE_PROTOCOL.version },
    (_, index) => new Door(root, { cache: false, allowReport: true, protocol: index + 1 }),
  );
  try {
    for (const { operation, params, answer } of V1_WIRE.answers) {
      const label = `${operation} ${JSON.stringify(params)}`;
      for (const door of doors) expect(wire(door.request({ operation, params })), label).toBe(JSON.stringify(answer));
    }
    // The traversals gate the conditional row at plan and follow it at act, and name the dangling check at both.
    const [gated, followed] = V1_WIRE.answers
      .slice(0, 2)
      .map(({ answer }) => (answer as { result: { gated: unknown[]; edges: unknown[]; dangling: unknown[] } }).result);
    expect([gated!.gated.length, gated!.dangling.length, followed!.edges.length, followed!.dangling.length]).toEqual([
      1, 1, 1, 1,
    ]);
    for (const { operation, params, paths } of V1_WIRE.shapes) {
      const label = `${operation} ${JSON.stringify(params)}`,
        responses = doors.map((door) => door.request({ operation, params })),
        [one, ...rest] = responses.map(wire);
      for (const response of rest) expect(response, label).toBe(one);
      expect([...keyPaths(JSON.parse(one!))].sort(), label).toEqual(paths);
      withoutRecordDigest(one!, label);
      for (const response of responses) estimatedAsAnswered(response, label);
    }
  } finally {
    for (const door of doors) door.close();
  }
});
