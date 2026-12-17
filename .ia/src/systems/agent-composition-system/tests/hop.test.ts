import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  ASK_WORKSPACE_OPERATION,
  ASK_WORKSPACE_OPERATION_ID,
  checkHopRequest,
  Engine,
  INDEPENDENT_REVIEW_RULE,
  injectHopOperations,
  manifestDigest,
  PASS_TO_PRIVATE_OPERATION,
  PASS_TO_PRIVATE_OPERATION_ID,
  verifyHopManifest,
} from '@inventarch/agent-system';
import type { EngineHost, Grant, ModelAction } from '@inventarch/agent-system';
import { copy, digest, JournalStore, MemoryBackend } from '@inventarch/session-system';
import { Corpus } from '@inventarch/workspace-runtime';
import { compileHarness, executionManifest, installed, verifyExecutionManifest } from '../src/index.js';
import type { CompositionCatalog } from '../src/index.js';
import { compilerCapture, compilerCatalog } from './compiler-fixture.js';

const root = fileURLToPath(new URL('../../../../..', import.meta.url));
const captured = compilerCapture(root);
const implementationDigest = digest(readFileSync(`${root}/packages/workspace-runtime/src/corpus.ts`, 'utf8'));
const catalog = compilerCatalog('host-model', implementationDigest);

const PUBLIC_PROFILE = 'agent-composition-system/binding/agent-profile/sample-architect-profile';
const PRIVATE_PROFILE = 'agent-composition-system/binding/agent-profile/sample-author-profile';

function compiledExecutionManifest() {
  const result = compileHarness(captured, {
    harness: 'native-sample',
    entry: 'sample-entry',
    catalog,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return executionManifest(result.manifest, catalog);
}

it('injects hop operations onto a real compiled manifest without compiler changes', async () => {
  const base = compiledExecutionManifest();
  const injected = injectHopOperations(base, {
    publicProfiles: [PUBLIC_PROFILE],
    privateProfiles: [PRIVATE_PROFILE],
  });

  const provenance = verifyHopManifest(injected);
  expect(provenance.parentManifestDigest).toBe(base.digest);
  expect(verifyExecutionManifest(injected, catalog).id).toBe(base.id);
  expect(injected.provenance).toMatchObject({
    compiled: (base.provenance as { compiled: unknown }).compiled,
    hopInjection: provenance,
  });

  // Independent contract digest calculation against the base profile body + appended hop operation.
  const { contract: _pubContract, ...pubBody } = base.profiles[PUBLIC_PROFILE]!;
  expect(injected.profiles[PUBLIC_PROFILE]!.contract!.id).toBe(
    digest({ ...pubBody, operations: [...pubBody.operations, PASS_TO_PRIVATE_OPERATION_ID] }),
  );

  // Tampering checks on a genuinely compiled manifest
  const tamperedCompiled = copy(injected);
  (tamperedCompiled.provenance as { compiled: { workspace: string } }).compiled.workspace = 'tampered-ws';
  tamperedCompiled.digest = manifestDigest(tamperedCompiled);
  expect(() => verifyHopManifest(tamperedCompiled)).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-MANIFEST-INVALID' }),
  );

  // Dropping a compiled profile or mutating a compiled operation is refused even when manifest.digest is re-signed.
  const droppedProfile = copy(injected);
  delete droppedProfile.profiles[PRIVATE_PROFILE];
  droppedProfile.digest = manifestDigest(droppedProfile);
  expect(() => verifyHopManifest(droppedProfile)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  const tamperedOp = copy(injected);
  tamperedOp.operations['authoring-system/binding/operation/sample-read']!.timeoutMs = 1;
  tamperedOp.digest = manifestDigest(tamperedOp);
  expect(() => verifyHopManifest(tamperedOp)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  // Ordinary (non-hop) execution manifest verification & tamper resistance
  expect(verifyExecutionManifest(base, catalog).id).toBe(base.id);
  const tamperedBaseOp = copy(base);
  tamperedBaseOp.operations['authoring-system/binding/operation/sample-read']!.timeoutMs = 1;
  tamperedBaseOp.digest = manifestDigest(tamperedBaseOp);
  expect(() => verifyExecutionManifest(tamperedBaseOp, catalog)).toThrow();

  const tamperedBaseCeiling = copy(base);
  tamperedBaseCeiling.profiles[PRIVATE_PROFILE]!.contract!.maxAttempts = 99;
  tamperedBaseCeiling.digest = manifestDigest(tamperedBaseCeiling);
  expect(() => verifyExecutionManifest(tamperedBaseCeiling, catalog)).toThrow();

  // Weakening or adding a review policy mismatch relative to compiled provenance is refused
  const tamperedReview = copy(injected);
  tamperedReview.profiles[PRIVATE_PROFILE]!.contract!.review = {
    rule: INDEPENDENT_REVIEW_RULE,
    reviewer: 'self',
    mandate: 'm',
    policyRevision: 'r',
  };
  tamperedReview.digest = manifestDigest(tamperedReview);
  expect(() => verifyHopManifest(tamperedReview)).toThrow(expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }));

  const tamperedHopCeiling = copy(injected);
  tamperedHopCeiling.profiles[PRIVATE_PROFILE]!.contract!.repairAttempts = 99;
  tamperedHopCeiling.digest = manifestDigest(tamperedHopCeiling);
  expect(() => verifyHopManifest(tamperedHopCeiling)).toThrow(
    expect.objectContaining({ code: 'IA-ENGINE-HOP-INVALID' }),
  );

  const tamperedBefore = copy(injected);
  (tamperedBefore.provenance as { hopInjection: { updatedContracts: Record<string, { before: string }> } }).hopInjection
    .updatedContracts[PUBLIC_PROFILE]!.before = '0'.repeat(64);
  tamperedBefore.digest = manifestDigest(tamperedBefore);
  expect(() => verifyExecutionManifest(tamperedBefore, catalog)).toThrow();

  // Evaluator check & phase verification against installed catalog
  const checkedCatalog: CompositionCatalog = {
    ...copy(catalog),
    evaluators: { 'sample-ev': installed({ phases: ['before-effect'] }) },
    mandates: {
      'sample-task-v1': installed({
        ...catalog.mandates['sample-task-v1']!.value,
        checks: ['sample-ev'],
      }),
    },
  };
  const checkedResult = compileHarness(captured, {
    harness: 'native-sample',
    entry: 'sample-entry',
    catalog: checkedCatalog,
  });
  expect(checkedResult.ok).toBe(true);
  if (!checkedResult.ok) throw new Error(JSON.stringify(checkedResult));
  const checkedInjected = injectHopOperations(executionManifest(checkedResult.manifest, checkedCatalog), {
    publicProfiles: [PUBLIC_PROFILE],
    privateProfiles: [PRIVATE_PROFILE],
  });
  expect(verifyExecutionManifest(checkedInjected, checkedCatalog).id).toBe(base.id);

  const tamperedEvaluatorPhase = copy(checkedInjected);
  tamperedEvaluatorPhase.profiles[PRIVATE_PROFILE]!.contract!.checks[0]!.phases = ['completion'];
  tamperedEvaluatorPhase.digest = manifestDigest(tamperedEvaluatorPhase);
  expect(() => verifyExecutionManifest(tamperedEvaluatorPhase, checkedCatalog)).toThrow();

  const alteredPhaseCatalog: CompositionCatalog = {
    ...copy(checkedCatalog),
    evaluators: { 'sample-ev': installed({ phases: ['completion'] }) },
  };
  expect(() => verifyExecutionManifest(checkedInjected, alteredPhaseCatalog)).toThrow();

  // Execute both public (pass-to-private) and private (ask-workspace) runs through Engine
  const corpus = new Corpus(captured);
  const makeGrant = (operations: string[]): Grant => ({
    id: 'g-1',
    principal: 'alice',
    workspace: injected.workspace,
    expiresAt: Date.now() + 60_000,
    profiles: [PUBLIC_PROFILE, PRIVATE_PROFILE],
    operations,
    effects: ['read'],
    sources: [captured.revision],
    models: ['host-model'],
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
  });

  const publicActions: ModelAction[] = [
    {
      type: 'invoke',
      operation: PASS_TO_PRIVATE_OPERATION_ID,
      input: { kind: 'work', request: 'Route campaign brief to private agent' },
    },
    { type: 'outcome', kind: 'answer', message: 'Forwarded', continuation: 'finish' },
  ];
  const privateActions: ModelAction[] = [
    {
      type: 'invoke',
      operation: ASK_WORKSPACE_OPERATION_ID,
      input: { workspace: 'design', kind: 'work', request: 'Select approved listing photo' },
    },
    { type: 'outcome', kind: 'answer', message: 'Draft assembled', continuation: 'finish' },
  ];

  let activeGrant = makeGrant(['authoring-system/binding/operation/sample-read', PASS_TO_PRIVATE_OPERATION_ID]);
  const actionsQueue = [...publicActions];

  const host: EngineHost = {
    store: new JournalStore(new MemoryBackend()),
    model: {
      id: 'scripted',
      generate: async () => ({
        action: actionsQueue.shift()!,
        usage: 10,
        provider: 'test',
        model: 'host-model',
      }),
    },
    operations: {
      [corpus.adapter.id]: corpus.adapter,
      'fixture.secondary.v1': {
        id: 'fixture.secondary.v1',
        execute: async () => ({ output: 'secondary', effect: 'none' }),
      },
      [PASS_TO_PRIVATE_OPERATION.handler]: {
        id: PASS_TO_PRIVATE_OPERATION.handler,
        execute: async (input, context) => {
          const parsed = checkHopRequest(PASS_TO_PRIVATE_OPERATION_ID, input, {
            grant: context.grant,
            allowedKinds: ['work'],
          });
          return { effect: 'none', output: { status: 'pending', handle: `priv:${parsed.kind}` } };
        },
      },
      [ASK_WORKSPACE_OPERATION.handler]: {
        id: ASK_WORKSPACE_OPERATION.handler,
        execute: async (input, context) => {
          const parsed = checkHopRequest(ASK_WORKSPACE_OPERATION_ID, input, {
            grant: context.grant,
            allowedKinds: ['work'],
          });
          return {
            effect: 'none',
            output: {
              status: 'answered',
              answer: `Image from ${parsed.workspace}`,
              attribution: {
                agent: 'design-public',
                workspace: parsed.workspace,
                profile: PUBLIC_PROFILE,
                session: 's-design',
                revision: captured.revision,
              },
            },
          };
        },
      },
    },
    authorize: async () => activeGrant,
    context: async (_p, _t, g) => corpus.context(g),
    verifyManifest: async (m) => m.digest === injected.digest,
    evaluate: async () => ({ status: 'pass', evidence: [], message: 'ok' }),
  };

  try {
    const engine = new Engine(injected, host);
    await engine.start({
      sessionId: 's-public',
      commandId: 'start-pub',
      principal: 'alice',
      profile: PUBLIC_PROFILE,
      task: 'Prepare campaign',
    });
    const publicState = await engine.advance('s-public', 'alice');
    expect(publicState.runs['root']!.status).toBe('completed');
    expect(
      publicState.receipts.find((r) => r.runId === 'root' && r.target === PASS_TO_PRIVATE_OPERATION_ID)?.output,
    ).toEqual({ status: 'pending', handle: 'priv:work' });

    activeGrant = makeGrant(['authoring-system/binding/operation/sample-read', ASK_WORKSPACE_OPERATION_ID]);
    actionsQueue.push(...privateActions);
    await engine.start({
      sessionId: 's-private',
      commandId: 'start-priv',
      principal: 'alice',
      profile: PRIVATE_PROFILE,
      task: 'Coordinate campaign',
    });
    const privateState = await engine.advance('s-private', 'alice');
    expect(privateState.runs['root']!.status).toBe('completed');
    expect(privateState.receipts.find((r) => r.target === ASK_WORKSPACE_OPERATION_ID)?.output).toMatchObject({
      status: 'answered',
      answer: 'Image from design',
    });
  } finally {
    corpus.close();
  }
});
