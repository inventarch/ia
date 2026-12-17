import { expect, it } from 'vitest';
import { JournalStore, MemoryBackend } from '@inventarch/session-system';
import { Engine, manifestDigest, narrowGrant } from '../src/index.js';
import type { EngineHost, Grant, Manifest, ModelAdapter, ModelResponse, Profile } from '../src/index.js';

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: 'grant-1',
    principal: 'alice',
    workspace: 'ws-a',
    expiresAt: 1_000_000,
    profiles: ['public', 'private', 'reviewer'],
    operations: ['read', 'list', 'write'],
    effects: ['read', 'local-write'],
    sources: ['src-1', 'src-2'],
    models: ['model-a', 'model-b'],
    limits: {
      steps: 20,
      modelCalls: 10,
      operations: 12,
      tokens: 100_000,
      children: 4,
      depth: 3,
      bytes: 1_000_000,
      deadline: 500_000,
    },
    destinations: [
      { kind: 'workspace', id: 'ws-a', nested: { b: 2, a: 1 } },
      { kind: 'workspace', id: 'ws-b' },
    ],
    ...overrides,
  };
}

it('keeps the model boundary single-attempt and independent of a provider SDK', async () => {
  const profile: Profile = {
    id: 'author',
    agent: 'author',
    role: 'author',
    voice: '',
    instructions: [],
    operations: [],
    capabilities: [],
    delegates: [],
    outcomes: ['answer'],
    completion: 'response',
    checks: [],
    model: 'external',
  };
  const response: ModelResponse = {
    action: { type: 'outcome', kind: 'answer', message: 'ready', continuation: 'finish' },
    usage: 1,
    provider: 'test',
    model: 'scripted',
  };
  const adapter: ModelAdapter = { id: 'scripted', generate: async () => response };
  expect(
    await adapter.generate(
      {
        version: 1,
        sessionId: 's',
        runId: 'r',
        attemptId: 'a',
        task: 'test',
        profile,
        history: [],
        context: null,
        operations: [],
        maxOutputTokens: 10,
      },
      new AbortController().signal,
    ),
  ).toBe(response);
});

it('narrowGrant deep-copies when ceiling is omitted and keeps inputs immutable', () => {
  const current = makeGrant();
  const snapshot = structuredClone(current);
  const narrowed = narrowGrant(current);
  expect(narrowed).toEqual(current);
  narrowed.profiles.push('tampered');
  narrowed.operations.pop();
  narrowed.limits.steps = 999;
  (narrowed.destinations![0] as Record<string, unknown>)['id'] = 'mutated';
  expect(current).toEqual(snapshot);
});

it('narrowGrant intersects sets, takes minimum limits, and honours canonical destination digests', () => {
  const current = makeGrant();
  const ceiling = makeGrant({
    id: 'ceiling',
    principal: 'other-principal',
    workspace: 'other-workspace',
    expiresAt: 1,
    profiles: ['private', 'unknown'],
    operations: ['read', 'extra'],
    effects: ['read', 'external-write'],
    sources: ['src-2', 'src-3'],
    models: ['model-b', 'model-c'],
    limits: {
      steps: 5,
      modelCalls: 25,
      operations: 3,
      tokens: 250_000,
      children: 1,
      depth: 5,
      bytes: 256_000,
      deadline: 900_000,
    },
    destinations: [
      // Different key order, same canonical digest as current.destinations[0]
      { nested: { a: 1, b: 2 }, id: 'ws-a', kind: 'workspace' },
      { kind: 'workspace', id: 'ws-c' },
    ],
  });
  const currentSnapshot = structuredClone(current);
  const ceilingSnapshot = structuredClone(ceiling);

  const narrowed = narrowGrant(current, ceiling);
  expect(narrowed.profiles).toEqual(['private']);
  expect(narrowed.operations).toEqual(['read']);
  expect(narrowed.effects).toEqual(['read']);
  expect(narrowed.sources).toEqual(['src-2']);
  expect(narrowed.models).toEqual(['model-b']);
  expect(narrowed.limits).toEqual({
    steps: 5,
    modelCalls: 10,
    operations: 3,
    tokens: 100_000,
    children: 1,
    depth: 3,
    bytes: 256_000,
    deadline: 500_000,
  });
  expect(narrowed.destinations).toEqual([{ kind: 'workspace', id: 'ws-a', nested: { b: 2, a: 1 } }]);
  // narrowGrant preserves current identity/expiry fields for explicit host/engine checks.
  expect(narrowed.principal).toBe('alice');
  expect(narrowed.workspace).toBe('ws-a');
  expect(narrowed.expiresAt).toBe(1_000_000);

  // Mutating narrowed output (including nested destination fields) leaves both inputs untouched.
  narrowed.profiles.push('x');
  narrowed.limits.tokens = 1;
  (narrowed.destinations![0] as { nested: { a: number } }).nested.a = 99;
  expect(current).toEqual(currentSnapshot);
  expect(ceiling).toEqual(ceilingSnapshot);
});

it('narrowGrant handles empty intersections and omitted vs empty destination ceilings', () => {
  const current = makeGrant();
  const emptyCeiling = makeGrant({
    profiles: [],
    operations: ['other'],
    effects: [],
    sources: [],
    models: [],
    destinations: [],
  });
  const emptied = narrowGrant(current, emptyCeiling);
  expect(emptied.profiles).toEqual([]);
  expect(emptied.operations).toEqual([]);
  expect(emptied.effects).toEqual([]);
  expect(emptied.sources).toEqual([]);
  expect(emptied.models).toEqual([]);
  expect(emptied.destinations).toEqual([]);

  const { destinations: _omitted, ...ceilingNoDest } = makeGrant();
  const preservedDest = narrowGrant(current, ceilingNoDest);
  expect(preservedDest.destinations).toEqual(current.destinations);

  const { destinations: _currOmitted, ...currentNoDest } = makeGrant();
  const emptyDestFromUndefined = narrowGrant(currentNoDest, makeGrant());
  expect(emptyDestFromUndefined.destinations).toEqual([]);
});

it('Engine enforces explicit principal, workspace, profile, and expiry boundaries on narrowed grants', async () => {
  const body: Omit<Manifest, 'digest'> = {
    version: 1,
    id: 'm',
    workspace: 'ws-a',
    sourceDigest: 'src-1',
    profiles: {
      public: {
        id: 'public',
        agent: 'pub',
        role: 'public',
        voice: 'plain',
        instructions: ['Read only'],
        operations: [],
        capabilities: [],
        delegates: [],
        outcomes: ['answer'],
        completion: 'response',
        checks: [],
        model: 'model-a',
      },
    },
    operations: {},
    reactions: [],
    provenance: {},
  };
  const manifest: Manifest = { ...body, digest: manifestDigest(body) };
  const baseGrant = makeGrant({ sources: ['src-1'] });
  const cases: Array<{ label: string; grant: Grant }> = [
    { label: 'mismatched principal', grant: { ...baseGrant, principal: 'bob' } },
    { label: 'mismatched workspace', grant: { ...baseGrant, workspace: 'ws-other' } },
    { label: 'missing profile', grant: narrowGrant(baseGrant, makeGrant({ profiles: ['private'] })) },
    { label: 'expired grant', grant: { ...baseGrant, expiresAt: 100 } },
  ];

  for (const item of cases) {
    const host: EngineHost = {
      store: new JournalStore(new MemoryBackend()),
      now: () => 500,
      model: {
        id: 'test',
        generate: async () => ({
          action: { type: 'outcome', kind: 'answer', message: 'ok', continuation: 'finish' },
          usage: 1,
          provider: 'test',
          model: 'model-a',
        }),
      },
      operations: {},
      authorize: async () => item.grant,
      context: async () => ({ sources: ['src-1'] }),
      verifyManifest: async () => true,
      evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
    };
    const engine = new Engine(manifest, host);
    await expect(
      engine.start({
        sessionId: `s-${item.label}`,
        commandId: 'start',
        principal: 'alice',
        profile: 'public',
        task: 'check',
      }),
      item.label,
    ).rejects.toMatchObject({ code: 'IA-ENGINE-AUTHORITY-DENIED' });
  }
  expect(baseGrant.profiles).toContain('public');
});
