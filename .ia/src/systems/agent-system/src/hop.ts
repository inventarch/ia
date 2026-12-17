import { copy, digest } from '@inventarch/session-system';
import type { Json, Recovery } from '@inventarch/session-system';
import { check, validateShape } from './action.js';
import { manifestDigest } from './engine.js';
import { COMPLETION_EVALUATOR } from './types.js';
import type { Grant, Manifest, OperationDefinition, Profile } from './types.js';

export const PASS_TO_PRIVATE_OPERATION_ID = 'pass-to-private' as const;
export const ASK_WORKSPACE_OPERATION_ID = 'ask-workspace' as const;
export const HOP_REQUEST_KINDS = ['work', 'private-context', 'change'] as const;
export type HopRequestKind = (typeof HOP_REQUEST_KINDS)[number];
export const HOP_RESULT_STATUSES = ['answered', 'refused', 'pending'] as const;
export type HopResultStatus = (typeof HOP_RESULT_STATUSES)[number];

export const DEFAULT_PASS_TO_PRIVATE_HANDLER = 'ia.hop.pass-to-private' as const;
export const DEFAULT_ASK_WORKSPACE_HANDLER = 'ia.hop.ask-workspace' as const;
export const DEFAULT_HOP_TIMEOUT_MS = 30_000;
export const DEFAULT_HOP_MAX_OUTPUT_BYTES = 65_536;

const SHA256_RE = /^[a-f0-9]{64}$/;
const HOP_OPERATION_IDS = new Set<string>([PASS_TO_PRIVATE_OPERATION_ID, ASK_WORKSPACE_OPERATION_ID]);

export interface HopOperationOptions {
  handler?: string;
  recovery?: Exclude<Recovery, 'repeatable'>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  digest?: string;
}

export interface HopInjectionOptions {
  publicProfiles?: readonly string[];
  privateProfiles?: readonly string[];
  passToPrivate?: HopOperationOptions;
  askWorkspace?: HopOperationOptions;
}

export interface HopProvenance {
  version: 1;
  parentManifestDigest: string;
  operations: {
    'pass-to-private': { handler: string; digest: string };
    'ask-workspace': { handler: string; digest: string };
  };
  profiles: {
    public: string[];
    private: string[];
  };
  updatedContracts: Record<string, { before: string | null; after: string | null }>;
}

export type HopAttribution = {
  agent: string;
  workspace: string;
  profile: string;
  session: string;
  revision: string;
  delegate?: string;
};

export type PassToPrivateInput = {
  kind: HopRequestKind;
  request: string;
};

export type AskWorkspaceInput = {
  workspace: string;
  kind: HopRequestKind;
  request: string;
};

export type HopResult = {
  status: HopResultStatus;
  answer?: string;
  reason?: string;
  destination?: string;
  handle?: string;
  attribution?: HopAttribution;
};

export const PASS_TO_PRIVATE_INPUT_SCHEMA: Json = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...HOP_REQUEST_KINDS] },
    request: { type: 'string', maxLength: 32_768 },
  },
  required: ['kind', 'request'],
  additionalProperties: false,
};

export const ASK_WORKSPACE_INPUT_SCHEMA: Json = {
  type: 'object',
  properties: {
    workspace: { type: 'string', maxLength: 512 },
    kind: { type: 'string', enum: [...HOP_REQUEST_KINDS] },
    request: { type: 'string', maxLength: 32_768 },
  },
  required: ['workspace', 'kind', 'request'],
  additionalProperties: false,
};

export const HOP_OUTPUT_SCHEMA: Json = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: [...HOP_RESULT_STATUSES] },
    answer: { type: 'string', maxLength: 32_768 },
    reason: { type: 'string', maxLength: 1024 },
    destination: { type: 'string', maxLength: 512 },
    handle: { type: 'string', maxLength: 512 },
    attribution: {
      type: 'object',
      properties: {
        agent: { type: 'string', maxLength: 512 },
        workspace: { type: 'string', maxLength: 512 },
        profile: { type: 'string', maxLength: 512 },
        session: { type: 'string', maxLength: 512 },
        revision: { type: 'string', maxLength: 512 },
        delegate: { type: 'string', maxLength: 512 },
      },
      required: ['agent', 'workspace', 'profile', 'session', 'revision'],
      additionalProperties: false,
    },
  },
  required: ['status'],
  additionalProperties: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateHopOperationDefinition(
  op: OperationDefinition,
  expectedId: typeof PASS_TO_PRIVATE_OPERATION_ID | typeof ASK_WORKSPACE_OPERATION_ID,
  expectedInputSchema: Json,
): void {
  check(op.id === expectedId, 'IA-ENGINE-HOP-INVALID', `Unexpected hop operation id ${String(op.id)}`);
  check(
    typeof op.handler === 'string' && op.handler.trim().length > 0 && op.handler.length <= 512,
    'IA-ENGINE-HOP-INVALID',
    `Invalid handler for ${expectedId}`,
  );
  check(
    op.recovery === 'idempotent' || op.recovery === 'reconcile' || op.recovery === 'manual',
    'IA-ENGINE-HOP-INVALID',
    `Hop operation ${expectedId} cannot use recovery mode ${String(op.recovery)}`,
  );
  check(
    Number.isSafeInteger(op.timeoutMs) && op.timeoutMs > 0,
    'IA-ENGINE-HOP-INVALID',
    `Invalid timeoutMs for ${expectedId}`,
  );
  check(
    op.maxOutputBytes !== undefined && Number.isSafeInteger(op.maxOutputBytes) && op.maxOutputBytes > 0,
    'IA-ENGINE-HOP-INVALID',
    `Invalid maxOutputBytes for ${expectedId}`,
  );
  check(
    Array.isArray(op.effects) && op.effects.length === 0,
    'IA-ENGINE-HOP-INVALID',
    `Hop operation ${expectedId} must have empty effects`,
  );
  check(
    typeof op.digest === 'string' && SHA256_RE.test(op.digest),
    'IA-ENGINE-HOP-INVALID',
    `Invalid digest for ${expectedId}`,
  );
  check(
    digest(op.input) === digest(expectedInputSchema) && digest(op.output) === digest(HOP_OUTPUT_SCHEMA),
    'IA-ENGINE-HOP-INVALID',
    `Hop operation ${expectedId} schema mismatch`,
  );
}

function buildHopOperation(
  id: typeof PASS_TO_PRIVATE_OPERATION_ID | typeof ASK_WORKSPACE_OPERATION_ID,
  defaultHandler: string,
  inputSchema: Json,
  options: HopOperationOptions = {},
): OperationDefinition {
  const handler = options.handler ?? defaultHandler;
  const recovery = options.recovery ?? 'idempotent';
  const timeoutMs = options.timeoutMs ?? DEFAULT_HOP_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_HOP_MAX_OUTPUT_BYTES;
  const input = copy(inputSchema);
  const output = copy(HOP_OUTPUT_SCHEMA);
  const operationDigest = options.digest ?? digest({ id, handler, effects: [], input, output });
  const operation: OperationDefinition = {
    id,
    handler,
    digest: operationDigest,
    effects: [],
    recovery,
    timeoutMs,
    input,
    output,
    maxOutputBytes,
  };
  validateHopOperationDefinition(operation, id, inputSchema);
  return operation;
}

/** Canonical host-injected operation definition for public intake -> private agent handoff. */
export function passToPrivateOperation(options?: HopOperationOptions): OperationDefinition {
  return buildHopOperation(
    PASS_TO_PRIVATE_OPERATION_ID,
    DEFAULT_PASS_TO_PRIVATE_HANDLER,
    PASS_TO_PRIVATE_INPUT_SCHEMA,
    options,
  );
}

/** Canonical host-injected operation definition for private agent -> target workspace referral/ask. */
export function askWorkspaceOperation(options?: HopOperationOptions): OperationDefinition {
  return buildHopOperation(
    ASK_WORKSPACE_OPERATION_ID,
    DEFAULT_ASK_WORKSPACE_HANDLER,
    ASK_WORKSPACE_INPUT_SCHEMA,
    options,
  );
}

export const PASS_TO_PRIVATE_OPERATION: OperationDefinition = passToPrivateOperation();
export const ASK_WORKSPACE_OPERATION: OperationDefinition = askWorkspaceOperation();

/**
 * Verify that a public profile lists only read operations (non-empty effects all equal to `'read'`)
 * and at most `pass-to-private`.
 */
export function verifyPublicHopProfile(manifest: Manifest, profileId: string): void {
  const profile = manifest.profiles[profileId];
  check(profile !== undefined, 'IA-ENGINE-HOP-INVALID', `Unknown profile ${profileId}`);
  for (const opId of profile.operations) {
    if (opId === PASS_TO_PRIVATE_OPERATION_ID) continue;
    const operation = manifest.operations[opId];
    check(
      operation !== undefined && operation.effects.length > 0 && operation.effects.every((effect) => effect === 'read'),
      'IA-ENGINE-HOP-INVALID',
      `Public profile ${profileId} cannot admit non-read operation ${opId}`,
    );
  }
}

/**
 * Fail-closed admission check for a hop invocation: verifies explicit grant permission,
 * closed input schema, non-empty required strings, and permitted request kinds.
 */
export function checkHopRequest(
  operationId: typeof PASS_TO_PRIVATE_OPERATION_ID,
  input: Json,
  options: { grant: Grant; allowedKinds?: readonly HopRequestKind[] },
): PassToPrivateInput;
export function checkHopRequest(
  operationId: typeof ASK_WORKSPACE_OPERATION_ID,
  input: Json,
  options: { grant: Grant; allowedKinds?: readonly HopRequestKind[] },
): AskWorkspaceInput;
export function checkHopRequest(
  operationId: typeof PASS_TO_PRIVATE_OPERATION_ID | typeof ASK_WORKSPACE_OPERATION_ID,
  input: Json,
  options: { grant: Grant; allowedKinds?: readonly HopRequestKind[] },
): PassToPrivateInput | AskWorkspaceInput {
  check(
    options.grant.operations.includes(operationId),
    'IA-ENGINE-OPERATION-DENIED',
    `Grant does not admit hop operation ${operationId}`,
  );
  const schema =
    operationId === PASS_TO_PRIVATE_OPERATION_ID ? PASS_TO_PRIVATE_INPUT_SCHEMA : ASK_WORKSPACE_INPUT_SCHEMA;
  check(validateShape(schema, input), 'IA-ENGINE-INPUT-INVALID', `Hop input failed closed schema for ${operationId}`);
  const parsed = input as unknown as PassToPrivateInput | AskWorkspaceInput;
  check(parsed.request.trim().length > 0, 'IA-ENGINE-INPUT-INVALID', `Hop request text cannot be empty`);
  if (operationId === ASK_WORKSPACE_OPERATION_ID) {
    const ask = parsed as AskWorkspaceInput;
    check(ask.workspace.trim().length > 0, 'IA-ENGINE-INPUT-INVALID', 'Target workspace cannot be empty');
  }
  const allowedKinds = options.allowedKinds ?? HOP_REQUEST_KINDS;
  check(
    allowedKinds.includes(parsed.kind),
    'IA-ENGINE-OPERATION-DENIED',
    `Hop kind ${parsed.kind} is not admitted for ${operationId}`,
  );
  return copy(parsed as unknown as Json) as unknown as PassToPrivateInput | AskWorkspaceInput;
}

function profileContractDigest(profile: Profile): string {
  const { contract: _contract, ...body } = profile;
  return digest(body);
}

function verifyCompiledProvenance(provenance: Record<string, unknown>): Record<string, unknown> | undefined {
  const compiled = provenance['compiled'];
  if (compiled === undefined) return undefined;
  check(
    isRecord(compiled) && typeof compiled['digest'] === 'string',
    'IA-ENGINE-MANIFEST-INVALID',
    'Invalid compiled provenance',
  );
  const { digest: expected, ...body } = compiled;
  check(digest(body) === expected, 'IA-ENGINE-MANIFEST-INVALID', 'Compiled provenance digest mismatch');
  return compiled;
}

function deduplicate(ids: readonly string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of ids ?? []) {
    check(typeof id === 'string' && id.length > 0, 'IA-ENGINE-HOP-INVALID', 'Profile id must be non-empty');
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Inject `pass-to-private` and `ask-workspace` into a compiled/executable manifest,
 * recompute changed profile `contract.id` digests, record provenance beside `compiled`, and
 * recompute `manifest.digest` without mutating the input manifest.
 */
export function injectHopOperations(manifest: Manifest, options: HopInjectionOptions): Manifest {
  check(
    manifest.version === 1 && manifest.digest === manifestDigest(manifest),
    'IA-ENGINE-MANIFEST-INVALID',
    'Manifest version/digest mismatch',
  );
  check(manifest.reactions.length === 0, 'IA-ENGINE-HOP-INVALID', 'Hop injection requires empty reactions');
  check(isRecord(manifest.provenance), 'IA-ENGINE-MANIFEST-INVALID', 'Manifest provenance must be an object');
  verifyCompiledProvenance(manifest.provenance);
  check(
    !Object.hasOwn(manifest.provenance, 'hopInjection'),
    'IA-ENGINE-HOP-INVALID',
    'Manifest already carries hopInjection provenance',
  );

  const publicProfiles = deduplicate(options.publicProfiles);
  const privateProfiles = deduplicate(options.privateProfiles);
  check(
    publicProfiles.length + privateProfiles.length > 0,
    'IA-ENGINE-HOP-INVALID',
    'At least one public or private profile must be declared for hop injection',
  );
  const publicSet = new Set(publicProfiles);
  for (const id of publicProfiles) {
    check(Object.hasOwn(manifest.profiles, id), 'IA-ENGINE-HOP-INVALID', `Unknown public profile ${id}`);
    verifyPublicHopProfile(manifest, id);
  }
  for (const id of privateProfiles) {
    check(Object.hasOwn(manifest.profiles, id), 'IA-ENGINE-HOP-INVALID', `Unknown private profile ${id}`);
    check(!publicSet.has(id), 'IA-ENGINE-HOP-INVALID', `Profile ${id} cannot be both public and private`);
  }

  const passOp = passToPrivateOperation(options.passToPrivate);
  const askOp = askWorkspaceOperation(options.askWorkspace);
  for (const op of [passOp, askOp]) {
    const existing = manifest.operations[op.id];
    check(
      existing === undefined || digest(existing) === digest(op),
      'IA-ENGINE-HOP-INVALID',
      `Operation ${op.id} already exists with a conflicting binding`,
    );
  }

  const next = copy(manifest);
  next.operations[passOp.id] = passOp;
  next.operations[askOp.id] = askOp;

  const updatedContracts: Record<string, { before: string | null; after: string | null }> = {};
  const attach = (profileId: string, opId: string) => {
    const profile = next.profiles[profileId]!;
    if (!profile.operations.includes(opId)) {
      const before = profile.contract ? profile.contract.id : null;
      profile.operations.push(opId);
      if (profile.contract) profile.contract.id = profileContractDigest(profile);
      const after = profile.contract ? profile.contract.id : null;
      updatedContracts[profileId] = { before, after };
    } else if (profile.contract) {
      updatedContracts[profileId] = { before: profile.contract.id, after: profile.contract.id };
    } else {
      updatedContracts[profileId] = { before: null, after: null };
    }
  };

  for (const id of publicProfiles) attach(id, PASS_TO_PRIVATE_OPERATION_ID);
  for (const id of privateProfiles) attach(id, ASK_WORKSPACE_OPERATION_ID);

  const hopInjection: HopProvenance = {
    version: 1,
    parentManifestDigest: manifest.digest,
    operations: {
      'pass-to-private': { handler: passOp.handler, digest: passOp.digest },
      'ask-workspace': { handler: askOp.handler, digest: askOp.digest },
    },
    profiles: {
      public: publicProfiles,
      private: privateProfiles,
    },
    updatedContracts,
  };

  (next.provenance as Record<string, Json>)['hopInjection'] = hopInjection as unknown as Json;
  next.digest = manifestDigest(next);
  return next;
}

/**
 * Verify a hop-injected manifest against its digest, `hopInjection` provenance, public-profile
 * constraints, operation bindings, recomputed `contract.id` digests, and preserved `compiled`
 * provenance/profile/operation constraints.
 */
export function verifyHopManifest(manifest: Manifest): HopProvenance {
  check(
    manifest.version === 1 && manifest.digest === manifestDigest(manifest),
    'IA-ENGINE-MANIFEST-INVALID',
    'Manifest version/digest mismatch',
  );
  check(manifest.reactions.length === 0, 'IA-ENGINE-HOP-INVALID', 'Hop-injected manifest cannot carry reactions');
  check(isRecord(manifest.provenance), 'IA-ENGINE-MANIFEST-INVALID', 'Manifest provenance must be an object');
  const compiled = verifyCompiledProvenance(manifest.provenance);
  const raw = manifest.provenance['hopInjection'];
  check(isRecord(raw) && raw['version'] === 1, 'IA-ENGINE-HOP-INVALID', 'Missing or invalid hopInjection provenance');
  check(
    typeof raw['parentManifestDigest'] === 'string' && SHA256_RE.test(raw['parentManifestDigest']),
    'IA-ENGINE-HOP-INVALID',
    'Invalid parentManifestDigest in hopInjection provenance',
  );
  check(isRecord(raw['operations']), 'IA-ENGINE-HOP-INVALID', 'Invalid operations in hopInjection provenance');
  check(
    isRecord(raw['profiles']) && Array.isArray(raw['profiles']['public']) && Array.isArray(raw['profiles']['private']),
    'IA-ENGINE-HOP-INVALID',
    'Invalid profiles in hopInjection provenance',
  );
  check(
    isRecord(raw['updatedContracts']),
    'IA-ENGINE-HOP-INVALID',
    'Invalid updatedContracts in hopInjection provenance',
  );

  const provenance = raw as unknown as HopProvenance;
  const expectedOps: Array<[typeof PASS_TO_PRIVATE_OPERATION_ID | typeof ASK_WORKSPACE_OPERATION_ID, Json]> = [
    [PASS_TO_PRIVATE_OPERATION_ID, PASS_TO_PRIVATE_INPUT_SCHEMA],
    [ASK_WORKSPACE_OPERATION_ID, ASK_WORKSPACE_INPUT_SCHEMA],
  ];
  for (const [opId, schema] of expectedOps) {
    const recorded = provenance.operations[opId];
    const actual = manifest.operations[opId];
    check(
      isRecord(recorded) &&
        typeof recorded.handler === 'string' &&
        typeof recorded.digest === 'string' &&
        actual !== undefined &&
        actual.handler === recorded.handler &&
        actual.digest === recorded.digest,
      'IA-ENGINE-HOP-INVALID',
      `Hop operation ${opId} failed integrity verification`,
    );
    validateHopOperationDefinition(actual, opId, schema);
  }

  const publicSet = new Set(provenance.profiles.public);
  const privateSet = new Set(provenance.profiles.private);
  check(
    publicSet.size === provenance.profiles.public.length &&
      privateSet.size === provenance.profiles.private.length &&
      publicSet.size + privateSet.size > 0,
    'IA-ENGINE-HOP-INVALID',
    'Invalid or empty hop profile sets in provenance',
  );

  for (const id of publicSet) {
    check(!privateSet.has(id), 'IA-ENGINE-HOP-INVALID', `Profile ${id} cannot be both public and private`);
    verifyPublicHopProfile(manifest, id);
    const profile = manifest.profiles[id]!;
    check(
      profile.operations.includes(PASS_TO_PRIVATE_OPERATION_ID),
      'IA-ENGINE-HOP-INVALID',
      `Public profile ${id} is missing ${PASS_TO_PRIVATE_OPERATION_ID}`,
    );
  }

  for (const id of privateSet) {
    const profile = manifest.profiles[id];
    check(profile !== undefined, 'IA-ENGINE-HOP-INVALID', `Unknown private profile ${id}`);
    check(
      profile.operations.includes(ASK_WORKSPACE_OPERATION_ID),
      'IA-ENGINE-HOP-INVALID',
      `Private profile ${id} is missing ${ASK_WORKSPACE_OPERATION_ID}`,
    );
  }

  const declaredProfiles = new Set([...publicSet, ...privateSet]);
  check(
    Object.keys(provenance.updatedContracts).every((id) => declaredProfiles.has(id)),
    'IA-ENGINE-HOP-INVALID',
    'Unexpected updatedContracts entry in hopInjection provenance',
  );
  for (const id of declaredProfiles) {
    const profile = manifest.profiles[id]!;
    const entry = provenance.updatedContracts[id];
    check(isRecord(entry), 'IA-ENGINE-HOP-INVALID', `Missing updatedContracts entry for ${id}`);
    if (profile.contract) {
      const recomputed = profileContractDigest(profile);
      check(
        typeof entry.before === 'string' &&
          SHA256_RE.test(entry.before) &&
          profile.contract.id === recomputed &&
          entry.after === recomputed,
        'IA-ENGINE-HOP-INVALID',
        `Contract digest mismatch on injected profile ${id}`,
      );
    } else {
      check(
        entry.before === null && entry.after === null,
        'IA-ENGINE-HOP-INVALID',
        `Unexpected contract change on ${id}`,
      );
    }
  }

  if (compiled) {
    check(
      manifest.id === compiled['id'] &&
        manifest.workspace === compiled['workspace'] &&
        manifest.sourceDigest === compiled['sourceDigest'],
      'IA-ENGINE-HOP-INVALID',
      'Manifest identity/workspace/sourceDigest differs from compiled provenance',
    );
    check(
      isRecord(compiled['operations']) && isRecord(compiled['profiles']),
      'IA-ENGINE-HOP-INVALID',
      'Compiled provenance must declare operations and profiles',
    );
    const compiledOperations = compiled['operations'] as Record<string, unknown>;
    for (const [opId, sourceOp] of Object.entries(compiledOperations)) {
      const actualOp = manifest.operations[opId];
      check(
        actualOp !== undefined && digest(actualOp) === digest(sourceOp as Json),
        'IA-ENGINE-HOP-INVALID',
        `Compiled operation ${opId} was modified or removed`,
      );
    }
    for (const opId of Object.keys(manifest.operations)) {
      check(
        Object.hasOwn(compiledOperations, opId) || HOP_OPERATION_IDS.has(opId),
        'IA-ENGINE-HOP-INVALID',
        `Manifest gained undeclared operation ${opId}`,
      );
    }
    const compiledProfiles = compiled['profiles'] as Record<string, Record<string, unknown>>;
    for (const id of Object.keys(compiledProfiles)) {
      check(
        Object.hasOwn(manifest.profiles, id),
        'IA-ENGINE-HOP-INVALID',
        `Compiled profile ${id} is missing from manifest`,
      );
    }
    for (const [id, profile] of Object.entries(manifest.profiles)) {
      const sourceProfile = compiledProfiles[id];
      check(
        sourceProfile !== undefined,
        'IA-ENGINE-HOP-INVALID',
        `Unexpected profile ${id} absent from compiled provenance`,
      );
      for (const field of [
        'id',
        'agent',
        'role',
        'voice',
        'instructions',
        'capabilities',
        'delegates',
        'outcomes',
        'completion',
        'checks',
        'model',
      ] as const) {
        check(
          digest(profile[field] as Json) === digest((sourceProfile[field] ?? null) as Json),
          'IA-ENGINE-HOP-INVALID',
          `Profile ${id} altered compiled field ${field}`,
        );
      }
      check(profile.contract !== undefined, 'IA-ENGINE-HOP-INVALID', `Profile ${id} is missing execution contract`);
      check(
        profile.contract.id === profileContractDigest(profile),
        'IA-ENGINE-HOP-INVALID',
        `Profile ${id} contract digest mismatch`,
      );
      check(
        profile.contract.completionEvaluator === COMPLETION_EVALUATOR &&
          profile.contract.repairAttempts === 1 &&
          profile.contract.maxAttempts === 2,
        'IA-ENGINE-HOP-INVALID',
        `Profile ${id} altered generated execution contract ceilings or completion evaluator`,
      );
      for (const field of ['mandateContracts', 'inputContracts', 'effects', 'limits', 'delegation'] as const) {
        check(
          digest(profile.contract[field] as Json) === digest((sourceProfile[field] ?? null) as Json),
          'IA-ENGINE-HOP-INVALID',
          `Profile ${id} altered compiled contract field ${field}`,
        );
      }
      check(
        digest((profile.contract.requestBytes ?? null) as Json) ===
          digest((sourceProfile['requestBytes'] ?? null) as Json),
        'IA-ENGINE-HOP-INVALID',
        `Profile ${id} altered compiled requestBytes`,
      );
      const compiledReview = sourceProfile['review'];
      const actualReview = profile.contract.review;
      check(
        digest((compiledReview ?? null) as Json) === digest((actualReview ?? null) as Json),
        'IA-ENGINE-HOP-INVALID',
        `Profile ${id} altered compiled review policy`,
      );
      const compiledOps = Array.isArray(sourceProfile['operations']) ? (sourceProfile['operations'] as string[]) : [];
      const expectedExtra = publicSet.has(id)
        ? PASS_TO_PRIVATE_OPERATION_ID
        : privateSet.has(id)
          ? ASK_WORKSPACE_OPERATION_ID
          : undefined;
      const expectedOps =
        expectedExtra !== undefined && !compiledOps.includes(expectedExtra)
          ? [...compiledOps, expectedExtra]
          : compiledOps;
      check(
        digest(profile.operations) === digest(expectedOps),
        'IA-ENGINE-HOP-INVALID',
        `Profile ${id} operations differ from compiled provenance`,
      );
    }
  }

  return copy(provenance as unknown as Json) as unknown as HopProvenance;
}
