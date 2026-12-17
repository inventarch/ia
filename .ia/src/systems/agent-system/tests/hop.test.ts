import { expect, it } from 'vitest';
import { copy, digest, JournalStore, MemoryBackend } from '@inventarch/session-system';
import {
  ASK_WORKSPACE_OPERATION,
  ASK_WORKSPACE_OPERATION_ID,
  askWorkspaceOperation,
  checkHopRequest,
  Engine,
  INDEPENDENT_REVIEW_RULE,
  injectHopOperations,
  manifestDigest,
  PASS_TO_PRIVATE_OPERATION,
  PASS_TO_PRIVATE_OPERATION_ID,
  passToPrivateOperation,
  validateShape,
  verifyHopManifest,
  verifyPublicHopProfile,
} from '../src/index.js';
import type {
  AskWorkspaceInput,
  EngineHost,
  Grant,
  HopResult,
  Manifest,
  ModelAction,
  OperationContext,
  OperationDefinition,
  OperationResult,
  PassToPrivateInput,
  Profile,
} from '../src/index.js';

function baseManifest(): Manifest {
  const readOp: OperationDefinition = {
    id: 'read',
    handler: 'ia.read.v1',
    digest: digest('ia.read.v1'),
    effects: ['read'],
    recovery: 'repeatable',
    timeoutMs: 5_000,
    input: { type: 'string' },
    output: { type: 'string' },
  };
  const writeOp: OperationDefinition = {
    id: 'write',
    handler: 'ia.write.v1',
    digest: digest('ia.write.v1'),
    effects: ['local-write'],
    recovery: 'idempotent',
    timeoutMs: 5_000,
    input: { type: 'string' },
    output: { type: 'string' },
  };
  const publicBase: Profile = {
    id: 'public',
    agent: 'public-agent',
    role: 'public',
    voice: 'plain',
    instructions: ['Triage requests.'],
    operations: ['read'],
    capabilities: ['inspect'],
    delegates: [],
    outcomes: ['answer', 'refusal'],
    completion: 'response',
    checks: [],
    model: 'test/model',
  };
  const privateBase: Profile = {
    id: 'private',
    agent: 'private-agent',
    role: 'private',
    voice: 'plain',
    instructions: ['Coordinate work.'],
    operations: ['read', 'write'],
    capabilities: ['author'],
    delegates: [],
    outcomes: ['answer', 'proposal', 'refusal'],
    completion: 'proposal',
    checks: [],
    model: 'test/model',
  };
  const publicProfile: Profile = {
    ...publicBase,
    contract: {
      id: digest(publicBase),
      mandateContracts: ['m-pub'],
      inputContracts: [{ id: 'task', schema: { type: 'string' } }],
      effects: ['read'],
      limits: { modelCalls: 4 },
      delegation: [],
      checks: [],
      completionEvaluator: 'completion',
      repairAttempts: 1,
      maxAttempts: 2,
    },
  };
  const privateProfile: Profile = {
    ...privateBase,
    contract: {
      id: digest(privateBase),
      review: {
        rule: INDEPENDENT_REVIEW_RULE,
        reviewer: 'reviewer-1',
        mandate: 'm-review',
        policyRevision: 'rev-1',
      },
      mandateContracts: ['m-priv'],
      inputContracts: [{ id: 'task', schema: { type: 'string' } }],
      effects: ['read', 'local-write'],
      limits: { modelCalls: 8 },
      delegation: [],
      checks: [],
      completionEvaluator: 'completion',
      repairAttempts: 1,
      maxAttempts: 2,
    },
  };
  const body: Omit<Manifest, 'digest'> = {
    version: 1,
    id: 'hop-fixture',
    workspace: 'marketing',
    sourceDigest: 'capture-1',
    profiles: { public: publicProfile, private: privateProfile },
    operations: { read: readOp, write: writeOp },
    reactions: [],
    provenance: {},
  };
  return { ...body, digest: manifestDigest(body) };
}

function makeGrant(operations: string[]): Grant {
  return {
    id: 'grant-1',
    principal: 'alice',
    workspace: 'marketing',
    expiresAt: Date.now() + 60_000,
    profiles: ['public', 'private'],
    operations,
    effects: ['read', 'local-write'],
    sources: ['capture-1'],
    models: ['test/model'],
    limits: {
      steps: 20,
      modelCalls: 10,
      operations: 10,
      tokens: 100_000,
      children: 4,
      depth: 2,
      bytes: 1_000_000,
      deadline: Date.now() + 60_000,
    },
  };
}

it('defines closed, zero-effect hop operations and rejects undeclared keys or repeatable recovery', () => {
  expect(PASS_TO_PRIVATE_OPERATION.id).toBe(PASS_TO_PRIVATE_OPERATION_ID);
  expect(PASS_TO_PRIVATE_OPERATION.effects).toEqual([]);
  expect(PASS_TO_PRIVATE_OPERATION.recovery).toBe('idempotent');
  expect(ASK_WORKSPACE_OPERATION.id).toBe(ASK_WORKSPACE_OPERATION_ID);
  expect(ASK_WORKSPACE_OPERATION.effects).toEqual([]);
  expect(ASK_WORKSPACE_OPERATION.recovery).toBe('idempotent');

  expect(validateShape(PASS_TO_PRIVATE_OPERATION.input, { kind: 'work', request: 'Draft copy' })).toBe(true);
  expect(
    validateShape(PASS_TO_PRIVATE_OPERATION.input, {
      kind: 'work',
      request: 'Draft copy',
      history: ['leaked'],
    }),
  ).toBe(false);
  expect(validateShape(PASS_TO_PRIVATE_OPERATION.input, { kind: 'other', request: 'Draft copy' })).toBe(false);

  expect(
    validateShape(ASK_WORKSPACE_OPERATION.input, {
      workspace: 'design',
      kind: 'work',
      request: 'Pick image',
    }),
  ).toBe(true);
  expect(
    validateShape(ASK_WORKSPACE_OPERATION.input, {
      workspace: 'design',
      agent: 'design-private',
      kind: 'work',
      request: 'Pick image',
    }),
  ).toBe(false);
  expect(
    validateShape(ASK_WORKSPACE_OPERATION.input, {
      workspace: 'design',
      kind: 'work',
      request: 'Pick image',
      privateRecords: ['secret'],
    }),
  ).toBe(false);

  expect(() => passToPrivateOperation({ recovery: 'repeatable' as unknown as 'idempotent' })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );
  expect(() => askWorkspaceOperation({ handler: '   ' })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );
});

it('verifyPublicHopProfile allows reads + pass-to-private and rejects writes, ask-workspace, unknown, or zero-effect ops', () => {
  const base = baseManifest();
  expect(() => verifyPublicHopProfile(base, 'public')).not.toThrow();

  const withPass = injectHopOperations(base, {
    publicProfiles: ['public'],
    privateProfiles: ['private'],
  });
  expect(() => verifyPublicHopProfile(withPass, 'public')).not.toThrow();

  // Local-write on public profile
  const withWrite = copy(base);
  withWrite.profiles['public']!.operations.push('write');
  expect(() => verifyPublicHopProfile(withWrite, 'public')).toThrow(/public.*write/);

  // ask-workspace on public profile
  const withAsk = copy(withPass);
  withAsk.profiles['public']!.operations.push('ask-workspace');
  expect(() => verifyPublicHopProfile(withAsk, 'public')).toThrow(/public.*ask-workspace/);

  // Arbitrary zero-effect op on public profile must also be rejected
  const withZeroEffect = copy(base);
  withZeroEffect.operations['noop'] = {
    id: 'noop',
    handler: 'noop.v1',
    digest: digest('noop.v1'),
    effects: [],
    recovery: 'idempotent',
    timeoutMs: 1_000,
    input: { type: 'string' },
    output: { type: 'string' },
  };
  withZeroEffect.profiles['public']!.operations.push('noop');
  expect(() => verifyPublicHopProfile(withZeroEffect, 'public')).toThrow(/public.*noop/);

  // Unknown op
  const withUnknown = copy(base);
  withUnknown.profiles['public']!.operations.push('missing-op');
  expect(() => verifyPublicHopProfile(withUnknown, 'public')).toThrow(/public.*missing-op/);
});

it('injectHopOperations updates contract digests, records provenance, leaves input immutable, and verifies tamper checks', () => {
  const base = baseManifest();
  const snapshot = structuredClone(base);
  const beforePublicContractId = base.profiles['public']!.contract!.id;
  const beforePrivateContractId = base.profiles['private']!.contract!.id;

  const injected = injectHopOperations(base, {
    publicProfiles: ['public'],
    privateProfiles: ['private'],
  });

  // Input manifest stays untouched.
  expect(base).toEqual(snapshot);
  expect(injected.digest).not.toBe(base.digest);
  expect(injected.digest).toBe(manifestDigest(injected));
  expect(injected.profiles['public']!.operations).toEqual(['read', 'pass-to-private']);
  expect(injected.profiles['private']!.operations).toEqual(['read', 'write', 'ask-workspace']);
  expect(injected.profiles['public']!.contract!.id).not.toBe(beforePublicContractId);
  expect(injected.profiles['private']!.contract!.id).not.toBe(beforePrivateContractId);
  expect(injected.profiles['private']!.contract!.review).toEqual(base.profiles['private']!.contract!.review);

  const expectedPublicOpIds = [...base.profiles['public']!.operations, PASS_TO_PRIVATE_OPERATION_ID];
  const expectedPrivateOpIds = [...base.profiles['private']!.operations, ASK_WORKSPACE_OPERATION_ID];
  const { contract: _pc, ...publicBaseWithoutContract } = base.profiles['public']!;
  const { contract: _rc, ...privateBaseWithoutContract } = base.profiles['private']!;
  const expectedPublicContractId = digest({ ...publicBaseWithoutContract, operations: expectedPublicOpIds });
  const expectedPrivateContractId = digest({ ...privateBaseWithoutContract, operations: expectedPrivateOpIds });
  expect(injected.profiles['public']!.contract!.id).toBe(expectedPublicContractId);
  expect(injected.profiles['private']!.contract!.id).toBe(expectedPrivateContractId);

  const provenance = verifyHopManifest(injected);
  expect(provenance.parentManifestDigest).toBe(base.digest);
  expect(provenance.profiles).toEqual({ public: ['public'], private: ['private'] });
  expect(provenance.updatedContracts['public']).toEqual({
    before: beforePublicContractId,
    after: expectedPublicContractId,
  });
  expect(provenance.updatedContracts['private']).toEqual({
    before: beforePrivateContractId,
    after: expectedPrivateContractId,
  });

  // Contractless profile, public-only, duplicate profile selection, existing identical op, custom options.
  const noContractBase = copy(base);
  delete noContractBase.profiles['public']!.contract;
  noContractBase.digest = manifestDigest(noContractBase);
  const customPass = passToPrivateOperation({
    handler: 'custom.pass.v2',
    recovery: 'reconcile',
    timeoutMs: 12_000,
    maxOutputBytes: 4096,
  });
  const noContractInjected = injectHopOperations(noContractBase, {
    publicProfiles: ['public', 'public'],
    passToPrivate: { handler: 'custom.pass.v2', recovery: 'reconcile', timeoutMs: 12_000, maxOutputBytes: 4096 },
  });
  expect(noContractInjected.operations['pass-to-private']!.digest).toBe(customPass.digest);
  expect(verifyHopManifest(noContractInjected).updatedContracts['public']).toEqual({ before: null, after: null });

  const withIdenticalOp = copy(noContractInjected);
  delete (withIdenticalOp.provenance as Record<string, unknown>)['hopInjection'];
  withIdenticalOp.digest = manifestDigest(withIdenticalOp);
  expect(() =>
    injectHopOperations(withIdenticalOp, {
      publicProfiles: ['public'],
      passToPrivate: { handler: 'custom.pass.v2', recovery: 'reconcile', timeoutMs: 12_000, maxOutputBytes: 4096 },
    }),
  ).not.toThrow();

  const withConflictingOp = copy(withIdenticalOp);
  withConflictingOp.operations['pass-to-private']!.handler = 'other.handler';
  withConflictingOp.digest = manifestDigest(withConflictingOp);
  expect(() => injectHopOperations(withConflictingOp, { publicProfiles: ['public'] })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );

  // Tamper: overlapping public/private
  expect(() => injectHopOperations(base, { publicProfiles: ['public'], privateProfiles: ['public'] })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );

  // Tamper: double injection
  expect(() => injectHopOperations(injected, { publicProfiles: ['public'], privateProfiles: ['private'] })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );

  // Tamper: bad manifest digest before injection
  const badBase = copy(base);
  badBase.digest = '0'.repeat(64);
  expect(() => injectHopOperations(badBase, { publicProfiles: ['public'], privateProfiles: ['private'] })).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-MANIFEST-INVALID' }),
  );

  // Tamper: altered handler digest after injection even if manifest.digest is re-signed
  const tamperedOp = copy(injected);
  tamperedOp.operations['pass-to-private']!.digest = 'f'.repeat(64);
  tamperedOp.digest = manifestDigest(tamperedOp);
  expect(() => verifyHopManifest(tamperedOp)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  // Tamper: stale contract.id even if manifest.digest is re-signed
  const tamperedContract = copy(injected);
  tamperedContract.profiles['private']!.contract!.id = beforePrivateContractId;
  tamperedContract.digest = manifestDigest(tamperedContract);
  expect(() => verifyHopManifest(tamperedContract)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  // Tamper: extra operation on public profile even if manifest.digest is re-signed
  const tamperedPublic = copy(injected);
  tamperedPublic.profiles['public']!.operations.push('write');
  tamperedPublic.digest = manifestDigest(tamperedPublic);
  expect(() => verifyHopManifest(tamperedPublic)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  // Tamper: invalid timeoutMs or non-hex digest on hop operation fails shared validation
  const badTimeout = copy(injected);
  badTimeout.operations['pass-to-private']!.timeoutMs = 0;
  badTimeout.digest = manifestDigest(badTimeout);
  expect(() => verifyHopManifest(badTimeout)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  const badDigest = copy(injected);
  badDigest.operations['pass-to-private']!.digest = 'not-a-sha256';
  (
    badDigest.provenance as { hopInjection: { operations: { 'pass-to-private': { digest: string } } } }
  ).hopInjection.operations['pass-to-private'].digest = 'not-a-sha256';
  badDigest.digest = manifestDigest(badDigest);
  expect(() => verifyHopManifest(badDigest)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));
});

it('checkHopRequest enforces explicit grant admission, closed input, non-empty strings, and allowed kinds', () => {
  const admitted = checkHopRequest(
    PASS_TO_PRIVATE_OPERATION_ID,
    { kind: 'work', request: 'Prepare caption' },
    { grant: makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]), allowedKinds: ['work'] },
  );
  expect(admitted).toEqual({ kind: 'work', request: 'Prepare caption' });

  // Disallowed kind (e.g. campaign allows draft work only)
  expect(() =>
    checkHopRequest(
      PASS_TO_PRIVATE_OPERATION_ID,
      { kind: 'change', request: 'Publish post' },
      { grant: makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]), allowedKinds: ['work'] },
    ),
  ).toThrow(expect.objectContaining({ code: 'IA-ENGINE-OPERATION-DENIED' }));

  // Missing operation in grant
  expect(() =>
    checkHopRequest(
      ASK_WORKSPACE_OPERATION_ID,
      { workspace: 'design', kind: 'work', request: 'Pick image' },
      { grant: makeGrant(['read']) },
    ),
  ).toThrow(expect.objectContaining({ code: 'IA-ENGINE-OPERATION-DENIED' }));

  // Whitespace-only request / workspace refused
  expect(() =>
    checkHopRequest(
      ASK_WORKSPACE_OPERATION_ID,
      { workspace: '   ', kind: 'work', request: 'Pick image' },
      { grant: makeGrant([ASK_WORKSPACE_OPERATION_ID]) },
    ),
  ).toThrow(expect.objectContaining({ code: 'IA-ENGINE-INPUT-INVALID' }));
});

it('executes injected hop operations in Engine only when granted and with valid closed inputs', async () => {
  const injected = injectHopOperations(baseManifest(), {
    publicProfiles: ['public'],
    privateProfiles: ['private'],
  });
  let grant = makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]);
  const actions: ModelAction[] = [
    {
      type: 'invoke',
      operation: PASS_TO_PRIVATE_OPERATION_ID,
      input: { kind: 'work', request: 'Prepare campaign draft' },
    },
    {
      type: 'outcome',
      kind: 'answer',
      message: 'Handed off to private agent',
      continuation: 'finish',
    },
  ];
  const host: EngineHost = {
    store: new JournalStore(new MemoryBackend()),
    model: {
      id: 'scripted',
      generate: async () => ({
        action: actions.shift()!,
        usage: 5,
        provider: 'test',
        model: 'test/model',
      }),
    },
    operations: {
      'ia.read.v1': {
        id: 'ia.read.v1',
        execute: async () => ({ output: 'ok', effect: 'none' }),
      },
      [PASS_TO_PRIVATE_OPERATION.handler]: {
        id: PASS_TO_PRIVATE_OPERATION.handler,
        execute: async (input, context) => {
          const parsed = checkHopRequest(PASS_TO_PRIVATE_OPERATION_ID, input, {
            grant: context.grant,
            allowedKinds: ['work'],
          });
          return {
            effect: 'none',
            output: {
              status: 'pending',
              handle: `hop:${parsed.kind}`,
              attribution: {
                agent: 'marketing-private',
                workspace: 'marketing',
                profile: 'private',
                session: 's-priv',
                revision: 'rev-1',
              },
            },
          };
        },
      },
    },
    authorize: async () => grant,
    context: async () => ({ sources: ['capture-1'] }),
    verifyManifest: async (m) => m.digest === injected.digest,
    evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
  };

  const engine = new Engine(injected, host);
  await engine.start({
    sessionId: 's-hop',
    commandId: 'start',
    principal: 'alice',
    profile: 'public',
    task: 'Start campaign',
  });
  const state = await engine.advance('s-hop', 'alice');
  expect(state.runs['root']!.status).toBe('completed');
  expect(state.receipts.find((r) => r.target === PASS_TO_PRIVATE_OPERATION_ID)?.output).toMatchObject({
    status: 'pending',
    handle: 'hop:work',
  });

  // Without grant permission, Engine denies invocation.
  grant = makeGrant(['read']);
  actions.push({
    type: 'invoke',
    operation: PASS_TO_PRIVATE_OPERATION_ID,
    input: { kind: 'work', request: 'Should fail' },
  });
  const deniedHost: EngineHost = {
    ...host,
    store: new JournalStore(new MemoryBackend()),
  };
  const deniedEngine = new Engine(injected, deniedHost);
  await deniedEngine.start({
    sessionId: 's-denied',
    commandId: 'start',
    principal: 'alice',
    profile: 'public',
    task: 'Start campaign',
  });
  await expect(deniedEngine.advance('s-denied', 'alice')).rejects.toMatchObject({
    code: 'IA-ENGINE-OPERATION-DENIED',
  });
});

it('assigns exported hop payload types directly to Json engine contracts without casts', () => {
  const passInput: PassToPrivateInput = { kind: 'work', request: 'Route brief' };
  const askInput: AskWorkspaceInput = { workspace: 'design', kind: 'private-context', request: 'Need guidelines' };
  const hopOutput: HopResult = {
    status: 'answered',
    answer: 'Approved',
    attribution: {
      agent: 'design-public',
      workspace: 'design',
      profile: 'public',
      session: 's-1',
      revision: 'r-1',
    },
  };
  const passAction: ModelAction = { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: passInput };
  const askAction: ModelAction = { type: 'invoke', operation: ASK_WORKSPACE_OPERATION_ID, input: askInput };
  const opResult: OperationResult = { output: hopOutput, effect: 'none' };
  expect(passAction.input).toEqual(passInput);
  expect(askAction.input).toEqual(askInput);
  expect(opResult.output).toEqual(hopOutput);
});

it('handles failed, timed-out, invalid-output, and reconcilable hop recoveries without impossible retries', async () => {
  for (const mode of ['idempotent', 'manual'] as const) {
    const injected = injectHopOperations(baseManifest(), {
      publicProfiles: ['public'],
      privateProfiles: ['private'],
      passToPrivate: { recovery: mode, timeoutMs: 25 },
    });
    const grant = makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]);

    // 1. Adapter throw and 2. Invalid output both avoid advertising an impossible 'retry'.
    for (const kind of ['throw', 'invalid-output', 'timeout'] as const) {
      const actions: ModelAction[] = [
        { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: { kind: 'work', request: 'Run hop' } },
      ];
      const host: EngineHost = {
        store: new JournalStore(new MemoryBackend()),
        model: {
          id: 'scripted',
          generate: async () => ({ action: actions.shift()!, usage: 1, provider: 'test', model: 'test/model' }),
        },
        operations: {
          'ia.read.v1': { id: 'ia.read.v1', execute: async () => ({ output: 'ok', effect: 'none' }) },
          [PASS_TO_PRIVATE_OPERATION.handler]: {
            id: PASS_TO_PRIVATE_OPERATION.handler,
            execute: async () => {
              if (kind === 'throw') throw new Error('transport failed');
              if (kind === 'invalid-output') return { effect: 'none', output: { status: 'answered', extra: 1 } };
              return new Promise<OperationResult>(() => undefined);
            },
          },
        },
        authorize: async () => grant,
        context: async () => ({ sources: ['capture-1'] }),
        verifyManifest: async (m) => m.digest === injected.digest,
        evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
      };
      const engine = new Engine(injected, host);
      await engine.start({
        sessionId: `s-${mode}-${kind}`,
        commandId: 'start',
        principal: 'alice',
        profile: 'public',
        task: 'Run',
      });
      const first = await engine.advance(`s-${mode}-${kind}`, 'alice');
      const second = kind === 'invalid-output' ? first : await engine.advance(`s-${mode}-${kind}`, 'alice');
      expect(second.runs['root']!.status).toBe('waiting');
      expect(second.runs['root']!.wait!.continuation).not.toBe('retry');
      await expect(
        engine.retry(`s-${mode}-${kind}`, 'alice', second.runs['root']!.wait!.objectIds[0]!, 'retry-1'),
      ).rejects.toMatchObject({ code: 'IA-ENGINE-RECOVERY-UNAVAILABLE' });
    }
  }

  // 3. Reconcile mode supports reconcile -> absent -> retry -> completion.
  const reconcilable = injectHopOperations(baseManifest(), {
    publicProfiles: ['public'],
    privateProfiles: ['private'],
    passToPrivate: { recovery: 'reconcile' },
  });
  let reconcileOutcome: 'absent' | 'applied' = 'absent';
  let executeCalls = 0;
  const actions: ModelAction[] = [
    { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: { kind: 'work', request: 'Run hop' } },
    { type: 'outcome', kind: 'answer', message: 'Completed after reconcile', continuation: 'finish' },
  ];
  const reconcileHost: EngineHost = {
    store: new JournalStore(new MemoryBackend()),
    model: {
      id: 'scripted',
      generate: async () => ({ action: actions.shift()!, usage: 1, provider: 'test', model: 'test/model' }),
    },
    operations: {
      'ia.read.v1': { id: 'ia.read.v1', execute: async () => ({ output: 'ok', effect: 'none' }) },
      [PASS_TO_PRIVATE_OPERATION.handler]: {
        id: PASS_TO_PRIVATE_OPERATION.handler,
        execute: async () => {
          executeCalls++;
          if (executeCalls === 1) throw new Error('lost response');
          return { effect: 'none', output: { status: 'pending', handle: 'hop:recovered' } };
        },
        reconcile: async () =>
          reconcileOutcome === 'absent'
            ? { status: 'absent', output: null }
            : { status: 'applied', output: { status: 'pending', handle: 'hop:applied' } },
      },
    },
    authorize: async () => makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]),
    context: async () => ({ sources: ['capture-1'] }),
    verifyManifest: async (m) => m.digest === reconcilable.digest,
    evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
  };
  const reconcileEngine = new Engine(reconcilable, reconcileHost);
  await reconcileEngine.start({
    sessionId: 's-rec',
    commandId: 'start',
    principal: 'alice',
    profile: 'public',
    task: 'Run',
  });
  await reconcileEngine.advance('s-rec', 'alice');
  const waitingRetry = await reconcileEngine.advance('s-rec', 'alice');
  expect(waitingRetry.runs['root']!.wait!.continuation).toBe('retry');
  await reconcileEngine.retry('s-rec', 'alice', waitingRetry.runs['root']!.wait!.objectIds[0]!, 'retry-rec');
  const completed = await reconcileEngine.advance('s-rec', 'alice');
  expect(completed.runs['root']!.status).toBe('completed');
  expect(executeCalls).toBe(2);

  // 4. Reconcile mode supports reconcile -> applied without re-executing adapter.
  reconcileOutcome = 'applied';
  executeCalls = 0;
  let reconcileCalls = 0;
  const appliedActions: ModelAction[] = [
    { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: { kind: 'work', request: 'Run applied hop' } },
    { type: 'outcome', kind: 'answer', message: 'Completed from reconciled output', continuation: 'finish' },
  ];
  const appliedStore = new JournalStore(new MemoryBackend());
  const appliedHost: EngineHost = {
    ...reconcileHost,
    store: appliedStore,
    model: {
      id: 'scripted',
      generate: async () => ({ action: appliedActions.shift()!, usage: 1, provider: 'test', model: 'test/model' }),
    },
    operations: {
      ...reconcileHost.operations,
      [PASS_TO_PRIVATE_OPERATION.handler]: {
        id: PASS_TO_PRIVATE_OPERATION.handler,
        execute: async () => {
          executeCalls++;
          throw new Error('response dropped');
        },
        reconcile: async (_input, context: OperationContext) => {
          await context.assertCurrent!();
          reconcileCalls++;
          return { status: 'applied', output: { status: 'pending', handle: 'hop:applied' } };
        },
      },
    },
  };
  const appliedEngine = new Engine(reconcilable, appliedHost);
  await appliedEngine.start({
    sessionId: 's-applied',
    commandId: 'start',
    principal: 'alice',
    profile: 'public',
    task: 'Run',
  });
  const appliedState = await appliedEngine.advance('s-applied', 'alice');
  expect(appliedState.runs['root']!.status).toBe('completed');
  expect(executeCalls).toBe(1);
  expect(reconcileCalls).toBe(1);
  const reconciledAttempt = Object.values(appliedState.attempts).find(
    (a) => a.target === PASS_TO_PRIVATE_OPERATION_ID,
  )!;
  expect(reconciledAttempt).toMatchObject({
    status: 'observed',
    effect: 'applied',
    reconciliations: 1,
    output: { status: 'pending', handle: 'hop:applied' },
  });
  expect(
    appliedState.receipts.find((r) => r.target === PASS_TO_PRIVATE_OPERATION_ID && r.error === null)?.output,
  ).toEqual({
    status: 'pending',
    handle: 'hop:applied',
  });

  // 5. Prepared zero-effect attempt recovery: idempotent -> unsupported-recovery; reconcile -> retry -> completion.
  for (const recoveryMode of ['idempotent', 'reconcile'] as const) {
    const prepManifest = injectHopOperations(baseManifest(), {
      publicProfiles: ['public'],
      privateProfiles: ['private'],
      passToPrivate: { recovery: recoveryMode },
    });
    const prepStore = new JournalStore(new MemoryBackend());
    let prepExecutes = 0;
    const prepActions: ModelAction[] = [
      { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: { kind: 'work', request: 'Prepared hop' } },
      { type: 'outcome', kind: 'answer', message: 'Done', continuation: 'finish' },
    ];
    let simulatedCrash = true;
    const prepHost: EngineHost = {
      store: prepStore,
      model: {
        id: 'scripted',
        generate: async () => ({ action: prepActions.shift()!, usage: 1, provider: 'test', model: 'test/model' }),
      },
      operations: {
        'ia.read.v1': { id: 'ia.read.v1', execute: async () => ({ output: 'ok', effect: 'none' }) },
        [PASS_TO_PRIVATE_OPERATION.handler]: {
          id: PASS_TO_PRIVATE_OPERATION.handler,
          execute: async () => {
            prepExecutes++;
            return { effect: 'none', output: { status: 'pending', handle: 'hop:prep' } };
          },
          ...(recoveryMode === 'reconcile'
            ? { reconcile: async () => ({ status: 'absent' as const, output: null }) }
            : {}),
        },
      },
      authorize: async (_principal, _manifest, state) => {
        if (
          simulatedCrash &&
          state &&
          Object.values(state.attempts).some((a) => a.kind === 'operation' && a.status === 'prepared')
        ) {
          simulatedCrash = false;
          throw new Error('simulated crash after attempt.prepare');
        }
        return makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]);
      },
      context: async () => ({ sources: ['capture-1'] }),
      verifyManifest: async (m) => m.digest === prepManifest.digest,
      evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
    };
    const prepEngine = new Engine(prepManifest, prepHost);
    const sid = `s-prep-${recoveryMode}`;
    await prepEngine.start({ sessionId: sid, commandId: 'start', principal: 'alice', profile: 'public', task: 'Run' });
    await expect(prepEngine.advance(sid, 'alice')).rejects.toThrow('simulated crash after attempt.prepare');

    const crashedState = await prepStore.read(sid);
    const prepAttempt = Object.values(crashedState.attempts).find((a) => a.kind === 'operation')!;
    expect(prepAttempt.status).toBe('prepared');

    const recoveredEngine = new Engine(prepManifest, prepHost);
    const recovered = await recoveredEngine.advance(sid, 'alice');
    expect(prepExecutes).toBe(0);
    expect(recovered.attempts[prepAttempt.id]).toMatchObject({
      status: 'observed',
      effect: 'none',
      error: 'not-dispatched',
    });
    expect(recovered.runs['root']!.status).toBe('waiting');
    if (recoveryMode === 'idempotent') {
      expect(recovered.runs['root']!.wait!.continuation).toBe('unsupported-recovery');
      await expect(recoveredEngine.retry(sid, 'alice', prepAttempt.id, 'r-prep')).rejects.toMatchObject({
        code: 'IA-ENGINE-RECOVERY-UNAVAILABLE',
      });
    } else {
      expect(recovered.runs['root']!.wait!.continuation).toBe('retry');
      await recoveredEngine.retry(sid, 'alice', prepAttempt.id, 'r-prep');
      const done = await recoveredEngine.advance(sid, 'alice');
      expect(done.runs['root']!.status).toBe('completed');
      expect(prepExecutes).toBe(1);
    }
  }

  // 6. Adapter-side assertCurrent for zero-effect hops: passes when preflight absent or true; denies when preflight false.
  for (const preflightMode of ['absent', 'allowed', 'denied'] as const) {
    const assertManifest = injectHopOperations(baseManifest(), {
      publicProfiles: ['public'],
      privateProfiles: ['private'],
    });
    const assertActions: ModelAction[] = [
      { type: 'invoke', operation: PASS_TO_PRIVATE_OPERATION_ID, input: { kind: 'work', request: 'Assert hop' } },
      { type: 'outcome', kind: 'answer', message: 'Done', continuation: 'finish' },
    ];
    let assertError: unknown = null;
    const assertHost: EngineHost = {
      store: new JournalStore(new MemoryBackend()),
      model: {
        id: 'scripted',
        generate: async () => ({ action: assertActions.shift()!, usage: 1, provider: 'test', model: 'test/model' }),
      },
      operations: {
        'ia.read.v1': { id: 'ia.read.v1', execute: async () => ({ output: 'ok', effect: 'none' }) },
        [PASS_TO_PRIVATE_OPERATION.handler]: {
          id: PASS_TO_PRIVATE_OPERATION.handler,
          execute: async (_input, context) => {
            try {
              await context.assertCurrent!();
            } catch (error) {
              assertError = error;
              throw error;
            }
            return { effect: 'none', output: { status: 'pending', handle: 'hop:asserted' } };
          },
        },
      },
      ...(preflightMode === 'absent' ? {} : { preflight: async () => preflightMode === 'allowed' }),
      authorize: async () => makeGrant(['read', PASS_TO_PRIVATE_OPERATION_ID]),
      context: async () => ({ sources: ['capture-1'] }),
      verifyManifest: async (m) => m.digest === assertManifest.digest,
      evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
    };
    const assertEngine = new Engine(assertManifest, assertHost);
    const sid = `s-assert-${preflightMode}`;
    await assertEngine.start({
      sessionId: sid,
      commandId: 'start',
      principal: 'alice',
      profile: 'public',
      task: 'Run',
    });
    const out = await assertEngine.advance(sid, 'alice');
    if (preflightMode === 'denied') {
      expect(assertError).toMatchObject({ code: 'IA-ENGINE-DESTINATION-DENIED' });
      expect(out.runs['root']!.status).toBe('waiting');
      expect(out.runs['root']!.wait!.continuation).toBe('reconcile');
      await expect(
        assertEngine.retry(sid, 'alice', out.runs['root']!.wait!.objectIds[0]!, 'r-assert'),
      ).rejects.toMatchObject({ code: 'IA-ENGINE-RECOVERY-UNAVAILABLE' });
    } else {
      expect(assertError).toBeNull();
      expect(out.runs['root']!.status).toBe('completed');
    }
  }
});
