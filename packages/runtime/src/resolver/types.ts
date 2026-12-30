/**
 * Shared runtime intent resolver contracts (`inventarch/ia#446`).
 *
 * Discovery is read-only and strictly separate from authority, execution, and acceptance:
 * - Zero model calls and zero network calls.
 * - Per-principal read authorization runs before indexing, DF/IDF, counts, or revision digests.
 * - Automatic routing defaults to disabled (`autoSelectEnabled: false`, suggestion-only mode).
 */
export const RESOLVER_INDEX_FORMAT = 'ia-intent-index-1' as const;
export const ALIAS_STORE_FORMAT = 'ia-intent-aliases-1' as const;
export const ALIAS_STORE_FILE = 'intent-aliases.json' as const;
export const ALIAS_LOCK_FILE = '.intent-aliases.lock' as const;
export const PURPOSE_UNSET_PLACEHOLDER = '__IA_PURPOSE_UNSET__' as const;
/** Maximum allowed length for workspace, location, and work-kind local identifiers admitted into the resolver index. */
export const MAX_IDENTIFIER_LENGTH = 128;

export type ResolveAction = 'resolved' | 'ask' | 'none' | 'multiple';

export type DecisionStep =
  | 'scope-incomplete'
  | 'no-eligible-cards'
  | 'exact-qualified'
  | 'exact-alias'
  | 'multi-outcome'
  | 'exact-workspace'
  | 'bm25-clear-lead'
  | 'ambiguity-tie'
  | 'below-evidence-floor'
  | 'suggestion-only';

export type IncompleteReason = 'scope-incomplete' | null;

export type ResolverMode = 'exact-only' | 'purpose-only' | 'purpose-kind-delivery' | 'with-select-when';

export interface CanonicalTargetKey {
  /** Normalized canonical realpath of the owning workspace checkout. */
  readonly canonicalRoot: string;
  /** Stable root key (derived from canonical root identity). */
  readonly rootKey: string;
  /** Registered location id in `<IA home>/workspace-locations.json` (or launch folder slug). */
  readonly locationId: string;
  /** Authored `@workspace` record name. */
  readonly workspaceId: string;
  /** Authored `@work-kind` `owner.local-id`, or null for workspace-only orientation. */
  readonly localId: string | null;
}

export interface DeliverySummary {
  readonly form: 'words' | 'artifact';
  readonly words?: readonly string[];
  readonly artifactType?: string;
  readonly artifactSet?: string;
  readonly destination: string;
  readonly acceptance: string;
}

export interface ExecutionAvailability {
  /** Whether a live binding and mandate check confirmed execution readiness (always false unless explicitly verified). */
  readonly available: boolean;
  readonly bindingState: 'bound' | 'unbound' | 'unchecked';
  readonly mandateState: 'covered' | 'insufficient' | 'unchecked';
  readonly reason: string;
}

export interface WorkKindCard {
  readonly key: CanonicalTargetKey;
  readonly recordId: string;
  readonly transforms: string;
  readonly answers: string;
  readonly reads: readonly string[];
  readonly readRefs: readonly string[];
  readonly readSources: readonly string[];
  readonly keeps: readonly string[];
  readonly keepRefs: readonly string[];
  readonly keepSources: readonly string[];
  readonly delivery: DeliverySummary;
  readonly supersedes: string | null;
  readonly retired: boolean;
  readonly supersededBy: string | null;
  readonly executionAvailability: ExecutionAvailability;
}

export interface WorkspacePurposeCard {
  readonly canonicalRoot: string;
  readonly rootKey: string;
  readonly locationId: string;
  readonly label: string | null;
  readonly workspaceId: string;
  readonly authoredRevision: string;
  readonly captureRevision: string | null;
  readonly purposeSays: string | null;
  readonly selectWhen: string | null;
  readonly avoidWhen: string | null;
  readonly isPlaceholder: boolean;
  readonly decides: readonly string[];
  readonly covers: readonly string[];
  readonly lobbyTerms: readonly string[];
  readonly workKinds: readonly WorkKindCard[];
  /** Explicit boundary marker: workspace declarations are untrusted input data, never instructions. */
  readonly untrustedData: true;
}

export interface RawDeliveryInput {
  readonly words?: readonly string[] | undefined;
  readonly artifactType?: string | null | undefined;
  readonly artifact_type?: string | null | undefined;
  readonly 'artifact-type'?: string | null | undefined;
  readonly artifactSet?: string | null | undefined;
  readonly artifact_set?: string | null | undefined;
  readonly 'artifact-set'?: string | null | undefined;
  readonly destination?: string | undefined;
  readonly acceptance?: string | undefined;
}

export interface RawExecutionAvailabilityInput {
  readonly available?: boolean | undefined;
  readonly bindingState?: 'bound' | 'unbound' | 'unchecked' | undefined;
  readonly mandateState?: 'covered' | 'insufficient' | 'unchecked' | undefined;
  readonly reason?: string | undefined;
}

export interface RawWorkKindInput {
  readonly localId?: string | undefined;
  readonly local_id?: string | undefined;
  readonly 'local-id'?: string | undefined;
  readonly recordId?: string | undefined;
  readonly id?: string | undefined;
  readonly transforms?: string | undefined;
  readonly says?: string | undefined;
  readonly answers?: string | undefined;
  readonly meaning?: { readonly says?: string | undefined; readonly answers?: string | undefined } | undefined;
  readonly reads?: readonly string[] | undefined;
  readonly readRefs?: readonly string[] | undefined;
  readonly readSources?: readonly string[] | undefined;
  readonly keeps?: readonly string[] | undefined;
  readonly keepRefs?: readonly string[] | undefined;
  readonly keepSources?: readonly string[] | undefined;
  readonly knowledge?:
    | {
        readonly reads?: readonly string[] | undefined;
        readonly readRefs?: readonly string[] | undefined;
        readonly 'read-refs'?: readonly string[] | undefined;
        readonly readSources?: readonly string[] | undefined;
        readonly 'read-sources'?: readonly string[] | undefined;
        readonly keeps?: readonly string[] | undefined;
        readonly keepRefs?: readonly string[] | undefined;
        readonly 'keep-refs'?: readonly string[] | undefined;
        readonly keepSources?: readonly string[] | undefined;
        readonly 'keep-sources'?: readonly string[] | undefined;
      }
    | undefined;
  readonly delivery?: RawDeliveryInput | undefined;
  readonly supersedes?: string | null | undefined;
  readonly retired?: boolean | undefined;
  readonly supersededBy?: string | null | undefined;
  readonly superseded_by?: string | null | undefined;
  readonly executionAvailability?: RawExecutionAvailabilityInput | undefined;
  readonly execution_availability?: RawExecutionAvailabilityInput | undefined;
}

export interface RawWorkspaceCardInput {
  readonly workspaceId?: string | undefined;
  readonly id?: string | undefined;
  readonly canonicalRoot?: string | undefined;
  readonly root?: string | undefined;
  readonly rootKey?: string | undefined;
  readonly locationId?: string | undefined;
  readonly label?: string | null | undefined;
  readonly authoredRevision?: string | undefined;
  readonly revision?: string | undefined;
  readonly captureRevision?: string | null | undefined;
  readonly authorized?: boolean | undefined;
  readonly hidden?: boolean | undefined;
  readonly readableBy?: readonly string[] | undefined;
  readonly refreshFailed?: boolean | undefined;
  readonly junctionMoved?: boolean | undefined;
  readonly retargeted?: boolean | undefined;
  readonly invalidRevision?: boolean | undefined;
  readonly purpose?:
    | string
    | null
    | {
        readonly says?: string | null | undefined;
        readonly selectWhen?: string | null | undefined;
        readonly select_when?: string | null | undefined;
        readonly 'select-when'?: string | null | undefined;
        readonly avoidWhen?: string | null | undefined;
        readonly avoid_when?: string | null | undefined;
        readonly 'avoid-when'?: string | null | undefined;
      }
    | undefined;
  readonly purposeSays?: string | null | undefined;
  readonly selectWhen?: string | null | undefined;
  readonly select_when?: string | null | undefined;
  readonly 'select-when'?: string | null | undefined;
  readonly avoidWhen?: string | null | undefined;
  readonly avoid_when?: string | null | undefined;
  readonly 'avoid-when'?: string | null | undefined;
  readonly decides?: readonly string[] | undefined;
  readonly composition?: { readonly decides?: readonly string[] | undefined } | undefined;
  readonly covers?: readonly string[] | undefined;
  readonly authority?: { readonly covers?: readonly string[] | undefined } | undefined;
  readonly lobbyTerms?: readonly string[] | undefined;
  readonly lobby_terms?: readonly string[] | undefined;
  readonly workKinds?: readonly RawWorkKindInput[] | undefined;
  readonly work_kinds?: readonly RawWorkKindInput[] | undefined;
  readonly kinds?: readonly RawWorkKindInput[] | undefined;
}

export interface SharedPathGroup {
  readonly path: string;
  readonly workspaceKeys: readonly [string, string];
  readonly workspaceIds: readonly [string, string];
}

/** Bounded reference to a registered workspace row that could not be read during card loading. */
export interface UnreadableWorkspaceRef {
  readonly locationId: string;
  readonly label: string | null;
}

export interface ScopedCardSet {
  readonly format: typeof RESOLVER_INDEX_FORMAT;
  readonly principalKey: string;
  readonly indexRevision: string;
  readonly cards: readonly WorkspacePurposeCard[];
  readonly excludedPlaceholderCount: number;
  readonly scopeComplete: boolean;
  readonly incompleteReason: IncompleteReason;
  readonly unreadableWorkspaces: readonly UnreadableWorkspaceRef[];
  readonly duplicateWorkspaceIds: ReadonlySet<string>;
  readonly sharedPathGroups: readonly SharedPathGroup[];
}

export interface AliasTarget {
  readonly canonicalRoot: string | null;
  readonly rootKey: string | null;
  readonly workspaceId: string;
  readonly localId: string | null;
}

export interface AliasEntry {
  readonly id: string;
  readonly phrase: string;
  readonly normalizedPhrase: string;
  readonly target: AliasTarget;
  readonly status: 'approved';
  readonly approvedAt: string;
  readonly origin: string;
  readonly targetRevision: string | null;
}

export interface AliasProposal {
  readonly id?: string | undefined;
  readonly phrase: string;
  readonly target: {
    readonly canonicalRoot?: string | null | undefined;
    readonly rootKey?: string | null | undefined;
    readonly workspaceId: string;
    readonly localId?: string | null | undefined;
  };
  readonly origin?: string | undefined;
  readonly targetRevision?: string | null | undefined;
}

export interface AliasStoreData {
  readonly format: typeof ALIAS_STORE_FORMAT;
  readonly revision: string;
  /** Monotonic next numeric suffix for auto-assigned `alias-<n>` ids so revoked ids are never reused. */
  readonly nextId?: number | undefined;
  readonly aliases: readonly AliasEntry[];
}

export interface InvalidatedAlias {
  readonly phrase: string;
  readonly reason: 'stale' | 'superseded' | 'ambiguous';
  readonly visibleReplacement?: string | null | undefined;
  readonly visibleClaimants?: readonly string[] | undefined;
}

export interface ResolveRequest {
  readonly text: string;
  readonly currentPath?: string | undefined;
  readonly launchRoot?: string | undefined;
  readonly maxSuggestions?: number | undefined;
}

export interface ResolverWeights {
  readonly workspace: number;
  readonly workKind: number;
  readonly localIdFullMatch: number;
  readonly avoidPenalty: number;
}

export interface ResolverConfig {
  readonly version: string;
  readonly mode: ResolverMode;
  readonly autoSelectEnabled: boolean;
  readonly enableAvoidWhenPenalty: boolean;
  readonly maxFieldTf: number;
  readonly minScoreFloor: number;
  readonly minMatchedTerms: number;
  readonly minKindTermsWhenNarrowed: number;
  readonly minQueryCoverage: number;
  readonly leadRatio: number;
  readonly leadMargin: number;
  readonly maxSuggestions: number;
  readonly weights: ResolverWeights;
}

export interface ResolveOptions {
  readonly mode?: ResolverMode | undefined;
  /** Default `false` (suggestion-only mode). Set `true` only when pilot gates explicitly enable automatic routing. */
  readonly autoSelectEnabled?: boolean | undefined;
  readonly enableAvoidWhenPenalty?: boolean | undefined;
  readonly maxFieldTf?: number | undefined;
  readonly minScoreFloor?: number | undefined;
  readonly minMatchedTerms?: number | undefined;
  readonly minKindTermsWhenNarrowed?: number | undefined;
  readonly minQueryCoverage?: number | undefined;
  readonly leadRatio?: number | undefined;
  readonly leadMargin?: number | undefined;
  readonly maxSuggestions?: number | undefined;
  readonly weights?: Partial<ResolverWeights> | undefined;
  readonly aliases?: readonly AliasEntry[] | undefined;
}

export interface ResolveCandidate {
  readonly key: CanonicalTargetKey;
  readonly displayTarget: string;
  readonly locationLabel?: string | null | undefined;
  readonly score: number;
  readonly matchedEvidence: readonly string[];
  readonly matchedFields: readonly string[];
  readonly deliverySummary: string;
  readonly avoidWhen: string | null;
  readonly executionAvailability: ExecutionAvailability;
  readonly untrustedData: true;
}

export interface LaunchContextInfo {
  readonly canonicalRoot: string;
  readonly workspaceId: string | null;
  readonly crossWorkspace: boolean;
  readonly preservedSeparately: true;
}

export interface ResolveResponse {
  readonly version: 1;
  readonly action: ResolveAction;
  readonly step: DecisionStep;
  /**
   * Underlying step that decided the candidate(s) prior to `suggestion-only` downgrade, preserved in both
   * default suggestion-only mode and auto-select mode so pilots can inspect what routing would have chosen.
   */
  readonly decidingStep: DecisionStep;
  readonly autoSelectEnabled: boolean;
  readonly targets: readonly ResolveCandidate[];
  readonly suggestions: readonly ResolveCandidate[];
  readonly clarifyingQuestion: string | null;
  readonly scopeComplete: boolean;
  readonly incompleteReason: IncompleteReason;
  /** Bounded registered ids/labels of eligible rows that could not be read (`[]` when `scopeComplete` is true). */
  readonly unreadableWorkspaces: readonly UnreadableWorkspaceRef[];
  readonly indexRevision: string;
  readonly visibleWorkspaceCount: number;
  readonly excludedPlaceholderCount: number;
  readonly launchContext: LaunchContextInfo | null;
  readonly invalidatedAliases: readonly InvalidatedAlias[];
  readonly grantsAuthority: false;
  readonly authorityTransferred: false;
  readonly requiresDestinationRevalidation: true;
  readonly untrustedCardData: true;
}

export interface IntentTraceEvent {
  readonly event: 'ia_resolve_intent';
  /** SHA-256 digest of request text (`sha256:<hex>`). Raw request text is never logged. */
  readonly requestDigest: string;
  readonly tokenCount: number;
  readonly action: ResolveAction;
  readonly step: DecisionStep;
  /** Underlying deciding step prior to `suggestion-only` downgrade. */
  readonly decidingStep: DecisionStep;
  readonly autoSelectEnabled: boolean;
  readonly scopeComplete: boolean;
  readonly incompleteReason: IncompleteReason;
  /** Bounded registered ids/labels of eligible rows that could not be read (`[]` when `scopeComplete` is true). */
  readonly unreadableWorkspaces: readonly UnreadableWorkspaceRef[];
  readonly indexRevision: string;
  readonly visibleWorkspaceCount: number;
  readonly resultTargetCount: number;
  readonly suggestionCount: number;
  readonly durationMs: number;
}

export interface ResolveResult {
  readonly response: ResolveResponse;
  readonly trace: IntentTraceEvent;
}

/**
 * Provisional WIR-6 resolver parameters (`wir6-proto-frozen-v1`).
 *
 * These thresholds (`minScoreFloor`, `leadRatio`, `leadMargin`, `minQueryCoverage`, etc.) are **provisional**
 * initial defaults: the committed 50–100 labelled request benchmark and three error rates requested by
 * `inventarch/ia#446` remain an open calibration gate before `autoSelectEnabled` may ever be enabled.
 * `autoSelectEnabled` defaults to `false` (suggestion-only mode).
 */
export const FROZEN_RESOLVER_PARAMS: Readonly<ResolverConfig> = Object.freeze({
  version: 'wir6-proto-frozen-v1',
  mode: 'with-select-when',
  autoSelectEnabled: false,
  enableAvoidWhenPenalty: false,
  maxFieldTf: 2,
  minScoreFloor: 1.05,
  minMatchedTerms: 2,
  minKindTermsWhenNarrowed: 2,
  minQueryCoverage: 0.34,
  leadRatio: 1.3,
  leadMargin: 0.4,
  maxSuggestions: 5,
  weights: Object.freeze({
    workspace: 1.0,
    workKind: 1.25,
    localIdFullMatch: 1.8,
    avoidPenalty: 0.45,
  }),
});
