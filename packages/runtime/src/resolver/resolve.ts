/**
 * Shared deterministic 4-outcome intent resolver (`inventarch/ia#446`).
 *
 * Zero model calls, zero side effects, privacy-preserving trace digests.
 * Defaults to suggestion-only mode (`autoSelectEnabled: false`): explicit qualified `workspace#local-id`
 * mentions and confirmed personal exact `(workspace, localId)` aliases resolve directly, while all inferred
 * semantic or workspace-level routes downgrade to `ask` (`step: 'suggestion-only'`) with ranked suggestions.
 */
import { resolveAliases } from './aliases.js';
import { formatDisplayTarget } from './cards.js';
import {
  buildModeIndexes,
  effectiveFloors,
  isPathWithin,
  judgeSingleRanking,
  lobbyNormalize,
  normalizePosixPath,
  rankCandidatesForQuery,
  sanitizeDisplayText,
  sha256Digest,
  splitCandidateClauses,
  stripPhraseFromText,
  tokenize,
} from './score.js';
import type { ScoringConfig } from './score.js';
import { FROZEN_RESOLVER_PARAMS } from './types.js';
import type {
  DecisionStep,
  IntentTraceEvent,
  InvalidatedAlias,
  LaunchContextInfo,
  ResolveAction,
  ResolveCandidate,
  ResolveOptions,
  ResolveRequest,
  ResolveResponse,
  ResolveResult,
  ResolverConfig,
  ResolverMode,
  ScopedCardSet,
  UnreadableWorkspaceRef,
  WorkKindCard,
  WorkspacePurposeCard,
} from './types.js';

const MAX_QUALIFIED_MENTIONS = 32;

function modeFlags(mode: ResolverMode): {
  readonly enableBm25: boolean;
  readonly includeKindAndDelivery: boolean;
  readonly includeSelectWhen: boolean;
} {
  switch (mode) {
    case 'exact-only':
      return { enableBm25: false, includeKindAndDelivery: false, includeSelectWhen: false };
    case 'purpose-only':
      return { enableBm25: true, includeKindAndDelivery: false, includeSelectWhen: false };
    case 'purpose-kind-delivery':
      return { enableBm25: true, includeKindAndDelivery: true, includeSelectWhen: false };
    case 'with-select-when':
      return { enableBm25: true, includeKindAndDelivery: true, includeSelectWhen: true };
  }
}

function buildDeliverySummary(kind: WorkKindCard | null): string {
  if (kind === null) return 'Workspace orientation only (no work-kind selected).';
  const payload =
    kind.delivery.form === 'artifact'
      ? `${sanitizeDisplayText(kind.delivery.artifactType, 80) ?? 'artifact'}${
          kind.delivery.artifactSet ? ` (${sanitizeDisplayText(kind.delivery.artifactSet, 40) ?? 'artifact-set'})` : ''
        }`
      : (kind.delivery.words ?? [])
          .slice(0, 8)
          .map((word) => sanitizeDisplayText(word, 40))
          .filter((word): word is string => word !== null)
          .map((word) => `@${word}`)
          .join(', ') || 'record';
  const destination = sanitizeDisplayText(kind.delivery.destination, 80);
  return sanitizeDisplayText(`${payload}${destination !== null ? ` -> ${destination}` : ''}`, 160) ?? 'delivery';
}

function makeCandidate(
  card: WorkspacePurposeCard,
  kind: WorkKindCard | null,
  details: {
    readonly score: number;
    readonly matchedEvidence: readonly string[];
    readonly matchedFields: readonly string[];
    readonly duplicateWorkspaceIds: ReadonlySet<string>;
  },
): ResolveCandidate {
  const key =
    kind !== null
      ? kind.key
      : Object.freeze({
          canonicalRoot: card.canonicalRoot,
          rootKey: card.rootKey,
          locationId: card.locationId,
          workspaceId: card.workspaceId,
          localId: null,
        });
  const locationLabel = sanitizeDisplayText(card.label, 60);
  return Object.freeze({
    key,
    displayTarget: formatDisplayTarget(key, details.duplicateWorkspaceIds),
    ...(locationLabel !== null ? { locationLabel } : {}),
    score: Number(details.score.toFixed(6)),
    matchedEvidence: Object.freeze([...new Set(details.matchedEvidence)].slice(0, 12)),
    matchedFields: Object.freeze([...new Set(details.matchedFields)]),
    deliverySummary: buildDeliverySummary(kind),
    avoidWhen: sanitizeDisplayText(card.avoidWhen, 160),
    executionAvailability:
      kind !== null
        ? kind.executionAvailability
        : Object.freeze({
            available: false,
            bindingState: 'unchecked' as const,
            mandateState: 'unchecked' as const,
            reason: 'Select a specific work-kind before execution.',
          }),
    untrustedData: true as const,
  });
}

function interleaveByGroup<T>(groups: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  let maxLen = 0;
  for (const group of groups) maxLen = Math.max(maxLen, group.length);
  for (let i = 0; i < maxLen; i += 1) {
    for (const group of groups) {
      const item = group[i];
      if (item !== undefined) out.push(item);
    }
  }
  return out;
}

function buildClarifyingQuestion(
  reason: string,
  candidates: readonly ResolveCandidate[],
  invalidatedAliases: readonly InvalidatedAlias[],
  unmatchedMentions: readonly string[] = [],
): string {
  if (reason === 'scope-incomplete') {
    return 'One or more registered workspaces could not be read. Run "ia workspaces registered" to check for missing or replaced folders and "ia validate" for record errors, or specify an explicit workspace#work-kind target in a healthy workspace.';
  }
  if (reason === 'negated-mention') {
    const choices = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return choices.length > 0
      ? `This request negates or excludes an explicit target. Confirm which outcome should own this request: ${choices}.`
      : 'This request negates or excludes an explicit target. Confirm which workspace and work-kind should own this request.';
  }
  if (reason === 'too-many-targets') {
    return 'Too many targets in one request. Specify one or a small number of explicit workspace#work-kind targets, or split the request.';
  }
  if (reason === 'unmatched-qualified-mention') {
    const quoted = unmatchedMentions
      .slice(0, 3)
      .map((token) => `"${sanitizeDisplayText(token, 80) ?? token}"`)
      .join(', ');
    const choices = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return choices.length > 0
      ? `Target ${quoted} is not available in your current visible scope. Confirm which workspace and outcome should own this request (visible options: ${choices}).`
      : `Target ${quoted} is not available in your current visible scope. Confirm which workspace and work-kind should own this request.`;
  }
  if (invalidatedAliases.length > 0) {
    const first = invalidatedAliases[0]!;
    if (first.reason === 'superseded') {
      return `Alias "${sanitizeDisplayText(first.phrase, 60)}" points to a retired work-kind superseded by ${first.visibleReplacement ?? 'a newer work-kind'}. Confirm whether to target ${first.visibleReplacement ?? 'the replacement'} and update the alias entry in intent-aliases.json.`;
    }
    if (first.reason === 'ambiguous') {
      return `Alias "${sanitizeDisplayText(first.phrase, 60)}" matches multiple visible targets (${(first.visibleClaimants ?? []).join(', ')}). Confirm which target owns this request and update or remove the entry in intent-aliases.json.`;
    }
    return `Alias "${sanitizeDisplayText(first.phrase, 60)}" no longer points to an available target in your current scope. Confirm which workspace and outcome you want and update or remove the entry in intent-aliases.json.`;
  }
  if (reason === 'suggestion-only') {
    const choices = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return choices.length > 0
      ? `Automatic routing is disabled (suggestion-only mode). Confirm which outcome should own this request: ${choices}.`
      : 'Automatic routing is disabled (suggestion-only mode). Confirm which workspace and work-kind should own this request.';
  }
  if (reason === 'current-path-context') {
    const names = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return names.length > 0
      ? `Your current path belongs to a registered workspace. Confirm which work-kind should own this request: ${names}.`
      : 'Confirm which workspace and work-kind should own this request.';
  }
  if (reason === 'parent-child-overlap') {
    const names = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return `This path is covered by overlapping parent and child workspaces (${names}). Which owner and deliverable outcome should take this request?`;
  }
  if (reason === 'conflicting-explicit-workspaces') {
    const names = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return `This request names conflicting workspaces (${names}). Which workspace and outcome should take this request, or should it be split into separate requests?`;
  }
  if (reason === 'ambiguous-workspace-name') {
    const names = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return `Multiple registered checkouts share this workspace name (${names}). Which checkout and outcome should take this request?`;
  }
  if (candidates.length > 0) {
    const choices = candidates
      .slice(0, 5)
      .map((candidate) => candidate.displayTarget)
      .join(', ');
    return `Which outcome should be delivered? Eligible candidates: ${choices}.`;
  }
  return 'Which workspace and work-kind should own this request?';
}

interface QualifiedMention {
  readonly raw: string;
  readonly workspaceId: string;
  readonly locationId: string | null;
  readonly localId: string;
  readonly start: number;
  readonly end: number;
  readonly negated: boolean;
}

const NEGATION_CUES =
  /\b(?:do\s+not|don't|dont|cannot|can't|cant|not|never|except|without|instead\s+of|rather\s+than|skip|avoid|ignore|excluding|exclude)\b(?:\s+[\p{L}\p{N}'-]+){0,3}\s*$/iu;

const POSITIVE_NEGATION_IDIOMS = /\b(?:(?:do\s+not|don't|dont)\s+forget|not\s+only)\b/giu;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>()"'`,;]+/gi;
const URL_TRAILING_PUNCT = /[.,;:!?\]\}'"]+$/;

/** Mask full HTTP(S) URLs with equal-length spaces while keeping trailing sentence/clause punctuation intact. */
function maskUrls(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
    const trimmed = match.replace(URL_TRAILING_PUNCT, '');
    return ' '.repeat(trimmed.length) + match.slice(trimmed.length);
  });
}

function hasNegationBefore(text: string, index: number): boolean {
  const windowStart = Math.max(0, index - 64);
  const rawWindow = text.slice(windowStart, index);
  const clauseBreak = Math.max(
    rawWindow.lastIndexOf(';'),
    rawWindow.lastIndexOf('.'),
    rawWindow.lastIndexOf('!'),
    rawWindow.lastIndexOf('?'),
    rawWindow.lastIndexOf('\n'),
  );
  const clausePrefix = clauseBreak >= 0 ? rawWindow.slice(clauseBreak + 1) : rawWindow;
  // Normalize curly apostrophes, unwrap quotes/backticks/colons/markdown emphasis, and drop positive idioms
  // ("do not forget", "not only") before testing negation cues.
  const normalized = clausePrefix
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[*_`"<>()[\]\u201c\u201d:]+/g, ' ')
    .replace(/(?<!\p{L})'(?!\p{L})/gu, ' ')
    .replace(POSITIVE_NEGATION_IDIOMS, ' ');
  return NEGATION_CUES.test(normalized);
}

/** Bounded Levenshtein distance up to `limit`; returns `limit + 1` immediately when exceeded. */
function boundedEditDistance(a: string, b: string, limit: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > limit) return limit + 1;
  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;
  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > limit) return limit + 1;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[lb]!;
}

/** Single-pass O(n) removal of sorted `[start, end)` spans from `text`. */
function stripSpans(text: string, spans: readonly { readonly start: number; readonly end: number }[]): string {
  if (spans.length === 0) return text;
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) chunks.push(text.slice(cursor, span.start));
    chunks.push(' ');
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < text.length) chunks.push(text.slice(cursor));
  return chunks.join('');
}

interface MentionScopeNames {
  readonly visibleWorkspaceIds: ReadonlySet<string>;
  readonly knownWorkspaceLower: readonly string[];
  readonly knownWorkspaceLowerSet: ReadonlySet<string>;
  readonly knownLocationLowerSet: ReadonlySet<string>;
  readonly unreadableNameLowerSet: ReadonlySet<string>;
  readonly visibleLocalIds: ReadonlySet<string>;
}

function buildMentionScopeNames(
  allVisibleCards: readonly WorkspacePurposeCard[],
  unreadable: readonly UnreadableWorkspaceRef[],
): MentionScopeNames {
  const visibleWorkspaceIds = new Set<string>();
  const knownWorkspaceLowerSet = new Set<string>();
  const knownLocationLowerSet = new Set<string>();
  const unreadableNameLowerSet = new Set<string>();
  const visibleLocalIds = new Set<string>();
  for (const card of allVisibleCards) {
    visibleWorkspaceIds.add(card.workspaceId);
    knownWorkspaceLowerSet.add(card.workspaceId.toLowerCase());
    if (card.locationId.length > 0) knownLocationLowerSet.add(card.locationId.toLowerCase());
    for (const kind of card.workKinds) {
      if (!kind.retired && kind.key.localId !== null) visibleLocalIds.add(kind.key.localId);
    }
  }
  for (const ref of unreadable) {
    if (ref.locationId.length > 0) {
      const lowerId = ref.locationId.toLowerCase();
      unreadableNameLowerSet.add(lowerId);
      knownWorkspaceLowerSet.add(lowerId);
      knownLocationLowerSet.add(lowerId);
    }
    if (typeof ref.label === 'string' && ref.label.trim().length > 0) {
      const lowerLabel = ref.label.trim().toLowerCase();
      unreadableNameLowerSet.add(lowerLabel);
      knownWorkspaceLowerSet.add(lowerLabel);
    }
  }
  return {
    visibleWorkspaceIds,
    knownWorkspaceLower: [...knownWorkspaceLowerSet],
    knownWorkspaceLowerSet,
    knownLocationLowerSet,
    unreadableNameLowerSet,
    visibleLocalIds,
  };
}

function extractQualifiedMentions(
  maskedText: string,
  scopeNames: MentionScopeNames,
): {
  readonly mentions: readonly QualifiedMention[];
  readonly spans: readonly { readonly start: number; readonly end: number }[];
  readonly ignoredRefSpans: readonly { readonly start: number; readonly end: number }[];
  readonly allRefSpans: readonly { readonly start: number; readonly end: number }[];
  readonly overflow: boolean;
} {
  const byKey = new Map<string, QualifiedMention>();
  const spans: { readonly start: number; readonly end: number }[] = [];
  const ignoredRefSpans: { readonly start: number; readonly end: number }[] = [];
  const allRefSpans: { readonly start: number; readonly end: number }[] = [];
  const prefixCache = new Map<string, boolean>();
  let fuzzyChecks = 0;

  const isCloseWorkspacePrefix = (candidate: string): boolean => {
    const lower = candidate.toLowerCase();
    const cached = prefixCache.get(lower);
    if (cached !== undefined) return cached;
    if (scopeNames.knownWorkspaceLowerSet.has(lower) || scopeNames.knownLocationLowerSet.has(lower)) {
      prefixCache.set(lower, true);
      return true;
    }
    // Keep short 1-2 char tokens exact-only so ordinary refs like `PR#450` or `ia#446` never fuzzy-match.
    if (lower.length < 3 || fuzzyChecks >= 256) {
      prefixCache.set(lower, false);
      return false;
    }
    fuzzyChecks += 1;
    let close = false;
    for (const known of scopeNames.knownWorkspaceLower) {
      if (known.length < 3) continue;
      const limit = Math.min(lower.length, known.length) >= 6 ? 2 : 1;
      if (boundedEditDistance(lower, known, limit) <= limit) {
        close = true;
        break;
      }
    }
    prefixCache.set(lower, close);
    return close;
  };

  // Match `workspace#local-id` or `workspace@location#local-id`, requiring the local-id to start and end on a
  // letter, digit, or `_` so sentence-ending `.` or trailing `-` stay outside the target token.
  const regex =
    /(?<![\p{L}\p{N}._/-])([\p{L}\p{N}][\p{L}\p{N}._-]*)(?:@([\p{L}\p{N}][\p{L}\p{N}._-]*))?#([\p{L}\p{N}_](?:[\p{L}\p{N}._-]*[\p{L}\p{N}_])?)(?![\p{L}\p{N}_])/gu;
  for (const match of maskedText.matchAll(regex)) {
    const workspaceId = match[1]!;
    const locationId = match[2] ?? null;
    const localId = match[3]!;
    const start = match.index ?? 0;
    const raw = match[0]!;
    const end = start + raw.length;
    const wsLower = workspaceId.toLowerCase();
    const locLower = locationId?.toLowerCase() ?? null;
    const isUnreadablePrefix =
      scopeNames.unreadableNameLowerSet.has(wsLower) ||
      (locLower !== null && scopeNames.unreadableNameLowerSet.has(locLower));
    const isExactVisibleLocalId = scopeNames.visibleLocalIds.has(localId);
    const isPureDigits = /^\d+$/.test(localId);

    // Treat `prefix#suffix` as a target mention when:
    // - `prefix` (or `@location`) names an unreadable row's id or label (even with numeric `#<digits>`), OR
    // - `suffix` is an exact visible work-kind `local-id` (e.g. `apps#change-service`), OR
    // - it is not a bare pure-digit issue/PR ref (`issue#12`, `PR#450`, `ia#446`) AND `prefix` matches or closely
    //   resembles any visible workspace name/locationId (filled-in, placeholder, or missing purpose) or known `@location`.
    const isTarget =
      isUnreadablePrefix ||
      isExactVisibleLocalId ||
      ((!isPureDigits || locationId !== null) &&
        (isCloseWorkspacePrefix(workspaceId) || (locLower !== null && scopeNames.knownLocationLowerSet.has(locLower))));
    if (!isTarget) {
      const span = { start, end };
      ignoredRefSpans.push(span);
      allRefSpans.push(span);
      continue;
    }

    const negated = hasNegationBefore(maskedText, start);
    const dedupKey = `${workspaceId}@${locationId ?? ''}#${localId}`;
    const span = { start, end };
    spans.push(span);
    allRefSpans.push(span);

    const existing = byKey.get(dedupKey);
    if (existing !== undefined) {
      if (negated && !existing.negated) {
        byKey.set(dedupKey, { ...existing, negated: true });
      }
      continue;
    }
    if (byKey.size >= MAX_QUALIFIED_MENTIONS) {
      return { mentions: [...byKey.values()], spans, ignoredRefSpans, allRefSpans, overflow: true };
    }
    byKey.set(dedupKey, { raw, workspaceId, locationId, localId, start, end, negated });
  }
  return { mentions: [...byKey.values()], spans, ignoredRefSpans, allRefSpans, overflow: false };
}

function namesUnreadableWorkspace(
  text: string,
  unreadable: readonly UnreadableWorkspaceRef[],
  mentions: readonly QualifiedMention[] = [],
): boolean {
  if (unreadable.length === 0) return false;
  const padded = ` ${lobbyNormalize(text)} `;
  for (const ref of unreadable) {
    const names = [ref.locationId, ref.label].filter(
      (name): name is string => typeof name === 'string' && name.length > 0,
    );
    for (const name of names) {
      const normalized = lobbyNormalize(name);
      const lowerName = name.trim().toLowerCase();
      if (normalized.length >= 2 && padded.includes(` ${normalized} `)) return true;
      if (
        mentions.some(
          (m) =>
            m.workspaceId.toLowerCase() === lowerName ||
            (m.locationId !== null && m.locationId.toLowerCase() === lowerName),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function phraseHasNegation(text: string, phrase: string): boolean {
  const normPhrase = lobbyNormalize(phrase);
  if (normPhrase.length === 0) return false;
  const escaped = normPhrase
    .split(' ')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^\\p{L}\\p{N}]+');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
  for (const match of text.matchAll(pattern)) {
    if (hasNegationBefore(text, match.index ?? 0)) return true;
  }
  return false;
}

interface ExplicitWorkspaceHit {
  readonly card: WorkspacePurposeCard;
  readonly matchedName: string;
}

function findExplicitWorkspaceMentions(
  text: string,
  cards: readonly WorkspacePurposeCard[],
): readonly ExplicitWorkspaceHit[] {
  const padded = ` ${lobbyNormalize(text)} `;
  const hits: ExplicitWorkspaceHit[] = [];
  for (const card of cards) {
    const names = [card.workspaceId, card.locationId, card.label].filter(
      (name): name is string => typeof name === 'string' && name.length > 0,
    );
    const matchedName = names.find((name) => {
      const normalized = lobbyNormalize(name);
      return normalized.length >= 2 && padded.includes(` ${normalized} `);
    });
    if (matchedName !== undefined) hits.push({ card, matchedName });
  }
  return hits;
}

/**
 * Resolve a plain-language request against a compiled `ScopedCardSet`.
 * Zero model calls, zero side effects, deterministic, privacy-preserving.
 */
export function resolveIntent(
  request: ResolveRequest,
  scopedCardSet: ScopedCardSet,
  options: ResolveOptions = {},
): ResolveResult {
  const startedAt = Date.now();
  const config: ResolverConfig = {
    version: FROZEN_RESOLVER_PARAMS.version,
    mode: options.mode ?? FROZEN_RESOLVER_PARAMS.mode,
    autoSelectEnabled: options.autoSelectEnabled ?? FROZEN_RESOLVER_PARAMS.autoSelectEnabled,
    enableAvoidWhenPenalty: options.enableAvoidWhenPenalty ?? FROZEN_RESOLVER_PARAMS.enableAvoidWhenPenalty,
    maxFieldTf: options.maxFieldTf ?? FROZEN_RESOLVER_PARAMS.maxFieldTf,
    minScoreFloor: options.minScoreFloor ?? FROZEN_RESOLVER_PARAMS.minScoreFloor,
    minMatchedTerms: options.minMatchedTerms ?? FROZEN_RESOLVER_PARAMS.minMatchedTerms,
    minKindTermsWhenNarrowed: options.minKindTermsWhenNarrowed ?? FROZEN_RESOLVER_PARAMS.minKindTermsWhenNarrowed,
    minQueryCoverage: options.minQueryCoverage ?? FROZEN_RESOLVER_PARAMS.minQueryCoverage,
    leadRatio: options.leadRatio ?? FROZEN_RESOLVER_PARAMS.leadRatio,
    leadMargin: options.leadMargin ?? FROZEN_RESOLVER_PARAMS.leadMargin,
    maxSuggestions: options.maxSuggestions ?? FROZEN_RESOLVER_PARAMS.maxSuggestions,
    weights: {
      workspace: options.weights?.workspace ?? FROZEN_RESOLVER_PARAMS.weights.workspace,
      workKind: options.weights?.workKind ?? FROZEN_RESOLVER_PARAMS.weights.workKind,
      localIdFullMatch: options.weights?.localIdFullMatch ?? FROZEN_RESOLVER_PARAMS.weights.localIdFullMatch,
      avoidPenalty: options.weights?.avoidPenalty ?? FROZEN_RESOLVER_PARAMS.weights.avoidPenalty,
    },
  };

  const { enableBm25, includeKindAndDelivery, includeSelectWhen } = modeFlags(config.mode);
  const scoringConfig: ScoringConfig = { ...config, includeKindAndDelivery, includeSelectWhen };
  const maxSuggestions = Math.min(5, Math.max(1, request.maxSuggestions ?? config.maxSuggestions));
  const text = String(request.text ?? '');
  const aliases = options.aliases ?? [];
  const eligibleCards = scopedCardSet.cards.filter((card) => !card.isPlaceholder);

  let launchContext: LaunchContextInfo | null = null;
  if (request.launchRoot !== undefined && request.launchRoot.length > 0) {
    const normLaunch = normalizePosixPath(request.launchRoot);
    const launchCard = scopedCardSet.cards.find((card) => card.canonicalRoot === normLaunch) ?? null;
    launchContext = {
      canonicalRoot: normLaunch,
      workspaceId: launchCard?.workspaceId ?? null,
      crossWorkspace: false,
      preservedSeparately: true,
    };
  }

  const finalize = (params: {
    readonly action: ResolveAction;
    readonly step: DecisionStep;
    readonly targets?: readonly ResolveCandidate[];
    readonly suggestions?: readonly ResolveCandidate[];
    readonly clarifyingReason?: string | null;
    readonly invalidatedAliases?: readonly InvalidatedAlias[];
    readonly unmatchedMentions?: readonly string[];
    /** True only for explicit canonical `workspace#local-id` or confirmed exact `(workspace, localId)` alias. */
    readonly explicitDirect?: boolean;
  }): ResolveResult => {
    let action = params.action;
    let step = params.step;
    const decidingStep = params.step;
    let targets = params.targets ?? [];
    let clarifyingReason = params.clarifyingReason ?? null;

    // Suggestion-only default gate: inferred routes downgrade to `ask` unless `autoSelectEnabled === true`.
    if (
      !config.autoSelectEnabled &&
      params.explicitDirect !== true &&
      (action === 'resolved' || action === 'multiple')
    ) {
      action = 'ask';
      step = 'suggestion-only';
      clarifyingReason = 'suggestion-only';
      targets = [];
    }

    const dedupSuggestions: ResolveCandidate[] = [];
    const seen = new Set<string>();
    for (const item of [...(params.targets ?? []), ...(params.suggestions ?? [])]) {
      const dedupKey = `${item.key.rootKey}::${item.key.workspaceId}::${item.key.localId ?? ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      dedupSuggestions.push(item);
      if (dedupSuggestions.length >= maxSuggestions) break;
    }

    const finalLaunch: LaunchContextInfo | null =
      launchContext !== null
        ? Object.freeze({
            ...launchContext,
            crossWorkspace:
              targets.length > 0
                ? targets.some((target) => target.key.canonicalRoot !== launchContext.canonicalRoot)
                : dedupSuggestions.length > 0 && dedupSuggestions[0]!.key.canonicalRoot !== launchContext.canonicalRoot,
          })
        : null;

    const cleanInvalidated: readonly InvalidatedAlias[] = Object.freeze(
      (params.invalidatedAliases ?? []).map((inv) =>
        Object.freeze({
          phrase: inv.phrase,
          reason: inv.reason,
          ...(inv.visibleReplacement !== undefined ? { visibleReplacement: inv.visibleReplacement } : {}),
          ...(inv.visibleClaimants !== undefined ? { visibleClaimants: Object.freeze([...inv.visibleClaimants]) } : {}),
        }),
      ),
    );

    const response: ResolveResponse = Object.freeze({
      version: 1 as const,
      action,
      step,
      decidingStep,
      autoSelectEnabled: config.autoSelectEnabled,
      targets: Object.freeze([...targets]),
      suggestions: Object.freeze(dedupSuggestions),
      clarifyingQuestion:
        action === 'ask'
          ? buildClarifyingQuestion(
              clarifyingReason ?? step,
              dedupSuggestions,
              cleanInvalidated,
              params.unmatchedMentions ?? [],
            )
          : null,
      scopeComplete: scopedCardSet.scopeComplete,
      incompleteReason: scopedCardSet.incompleteReason,
      unreadableWorkspaces: scopedCardSet.unreadableWorkspaces,
      indexRevision: scopedCardSet.indexRevision,
      visibleWorkspaceCount: scopedCardSet.cards.length,
      excludedPlaceholderCount: scopedCardSet.excludedPlaceholderCount,
      launchContext: finalLaunch,
      invalidatedAliases: cleanInvalidated,
      grantsAuthority: false as const,
      authorityTransferred: false as const,
      requiresDestinationRevalidation: true as const,
      untrustedCardData: true as const,
    });

    const trace: IntentTraceEvent = Object.freeze({
      event: 'ia_resolve_intent' as const,
      requestDigest: sha256Digest(text),
      tokenCount: tokenize(text).length,
      action,
      step,
      decidingStep,
      autoSelectEnabled: config.autoSelectEnabled,
      scopeComplete: scopedCardSet.scopeComplete,
      incompleteReason: scopedCardSet.incompleteReason,
      unreadableWorkspaceCount: scopedCardSet.unreadableWorkspaces.length,
      indexRevision: scopedCardSet.indexRevision,
      visibleWorkspaceCount: scopedCardSet.cards.length,
      resultTargetCount: targets.length,
      suggestionCount: dedupSuggestions.length,
      durationMs: Math.max(0, Date.now() - startedAt),
    });

    return Object.freeze({ response, trace });
  };

  const cleanText = maskUrls(text);
  const mentionScopeNames = buildMentionScopeNames(scopedCardSet.cards, scopedCardSet.unreadableWorkspaces);
  const extractedMentions = extractQualifiedMentions(cleanText, mentionScopeNames);
  const textWithoutNonTargetRefs = stripSpans(cleanText, extractedMentions.ignoredRefSpans);

  const rankSuggestionsFor = (queryText: string): readonly ResolveCandidate[] => {
    if (!enableBm25 || eligibleCards.length === 0) return [];
    const idx = buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen });
    const { ranked } = rankCandidatesForQuery(
      queryText,
      eligibleCards,
      idx,
      scopedCardSet.duplicateWorkspaceIds,
      scoringConfig,
    );
    return ranked.slice(0, maxSuggestions).map((item) =>
      makeCandidate(item.card, item.kind, {
        score: item.score,
        matchedEvidence: item.matchedTerms,
        matchedFields: item.matchedFields,
        duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
      }),
    );
  };

  /** Evaluates explicit `workspace#local-id` or `workspace@location#local-id` mentions. */
  const evaluateQualifiedMentions = (): {
    readonly resolved: readonly ResolveCandidate[];
    readonly ambiguous: readonly ResolveCandidate[];
    readonly unmatched: readonly string[];
    readonly otherExplicitWs: readonly WorkspacePurposeCard[];
    readonly hasNegated: boolean;
    readonly unreadableMentioned: boolean;
    readonly overflow: boolean;
    readonly textWithoutMentions: string;
  } | null => {
    const extracted = extractedMentions;
    if (extracted.mentions.length === 0) return null;
    if (extracted.overflow) {
      return {
        resolved: [],
        ambiguous: [],
        unmatched: [],
        otherExplicitWs: [],
        hasNegated: false,
        unreadableMentioned: false,
        overflow: true,
        textWithoutMentions: cleanText,
      };
    }

    const qualifiedMentions = extracted.mentions;
    const resolved: ResolveCandidate[] = [];
    const seenResolved = new Set<string>();
    const ambiguousGroups: ResolveCandidate[][] = [];
    const unmatched: string[] = [];
    const mentionedWsKeys = new Set<string>();
    let hasNegated = false;

    for (const mention of qualifiedMentions) {
      if (mention.negated) hasNegated = true;
      let matchingCards = eligibleCards.filter((card) => card.workspaceId === mention.workspaceId);
      if (mention.locationId !== null) {
        matchingCards = matchingCards.filter(
          (card) => card.locationId === mention.locationId || card.label === mention.locationId,
        );
      }

      if (
        matchingCards.length > 1 ||
        (mention.locationId === null && scopedCardSet.duplicateWorkspaceIds.has(mention.workspaceId))
      ) {
        let foundAny = false;
        for (const card of matchingCards) {
          const kind = card.workKinds.find(
            (candidate) => !candidate.retired && candidate.key.localId === mention.localId,
          );
          if (kind !== undefined) {
            foundAny = true;
            ambiguousGroups.push([
              makeCandidate(card, kind, {
                score: 10,
                matchedEvidence: [mention.raw],
                matchedFields: ['exact-qualified'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ]);
          }
        }
        if (!foundAny) unmatched.push(mention.raw);
        continue;
      }

      const card = matchingCards[0];
      const kind =
        card?.workKinds.find((candidate) => !candidate.retired && candidate.key.localId === mention.localId) ?? null;
      if (card !== undefined && kind !== null) {
        const wsKey = `${card.rootKey}::${card.workspaceId}`;
        mentionedWsKeys.add(wsKey);
        const dedupKey = `${wsKey}::${kind.key.localId ?? ''}`;
        if (!seenResolved.has(dedupKey)) {
          seenResolved.add(dedupKey);
          resolved.push(
            makeCandidate(card, kind, {
              score: 10,
              matchedEvidence: [mention.raw],
              matchedFields: ['exact-qualified'],
              duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
            }),
          );
        }
      } else {
        unmatched.push(mention.raw);
      }
    }

    // Single-pass O(n) mention stripping (both target mentions and ignored non-target `#` refs) so requests
    // containing many mentions never run quadratic regex loops and ordinary refs like `ia#446` never trigger
    // false workspace-name conflicts.
    const textWithoutMentions = stripSpans(cleanText, extracted.allRefSpans);
    const otherExplicitWs = findExplicitWorkspaceMentions(textWithoutMentions, eligibleCards)
      .map((hit) => hit.card)
      .filter((card) => !mentionedWsKeys.has(`${card.rootKey}::${card.workspaceId}`));
    const unreadableMentioned = namesUnreadableWorkspace(
      textWithoutMentions,
      scopedCardSet.unreadableWorkspaces,
      qualifiedMentions,
    );

    return {
      resolved,
      ambiguous: interleaveByGroup(ambiguousGroups),
      unmatched,
      otherExplicitWs,
      hasNegated,
      unreadableMentioned,
      overflow: false,
      textWithoutMentions,
    };
  };

  // Step 0: Scope completeness gate — never return `none` or auto-select over incomplete coverage,
  // EXCEPT an unambiguous, non-negated explicit qualified target in a healthy visible workspace when the text names
  // no other visible or unreadable workspace (`unreadableWorkspaces` is still returned on the response).
  if (!scopedCardSet.scopeComplete) {
    const qualified = evaluateQualifiedMentions();
    if (
      qualified !== null &&
      !qualified.overflow &&
      qualified.ambiguous.length === 0 &&
      qualified.unmatched.length === 0 &&
      qualified.otherExplicitWs.length === 0 &&
      !qualified.hasNegated &&
      !qualified.unreadableMentioned &&
      qualified.resolved.length >= 1
    ) {
      return finalize({
        action: qualified.resolved.length === 1 ? 'resolved' : 'multiple',
        step: 'exact-qualified',
        targets: qualified.resolved,
        suggestions: qualified.resolved,
        explicitDirect: true,
      });
    }
    return finalize({
      action: 'ask',
      step: qualified?.overflow ? 'exact-qualified' : 'scope-incomplete',
      clarifyingReason: qualified?.overflow ? 'too-many-targets' : 'scope-incomplete',
      ...(qualified !== null && qualified.resolved.length > 0 ? { suggestions: qualified.resolved } : {}),
    });
  }

  if (eligibleCards.length === 0) {
    return finalize({
      action: 'none',
      step: 'no-eligible-cards',
    });
  }

  // Step 1: Explicit qualified target(s) `workspace#local-id` or `workspace@location#local-id`.
  const qualified = evaluateQualifiedMentions();
  if (qualified !== null) {
    if (qualified.overflow) {
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: [],
        clarifyingReason: 'too-many-targets',
      });
    }
    if (qualified.ambiguous.length > 0) {
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: qualified.ambiguous,
        clarifyingReason: 'ambiguous-workspace-name',
      });
    }
    if (qualified.unmatched.length > 0) {
      const rankedSuggestions = rankSuggestionsFor(qualified.textWithoutMentions);
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: [...qualified.resolved, ...rankedSuggestions],
        clarifyingReason: 'unmatched-qualified-mention',
        unmatchedMentions: qualified.unmatched,
      });
    }
    if (qualified.hasNegated && qualified.resolved.length > 0) {
      const aliasSuggestions = resolveAliases(qualified.textWithoutMentions, scopedCardSet, aliases).validMatches.map(
        (match) =>
          makeCandidate(match.card, match.kind, {
            score: 9,
            matchedEvidence: [match.entry.phrase],
            matchedFields: ['exact-alias'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
      );
      const otherGroups = qualified.otherExplicitWs.map((card) => {
        const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(card, kind, {
                score: 4,
                matchedEvidence: [card.workspaceId],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(card, null, {
                score: 4,
                matchedEvidence: [card.workspaceId],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: interleaveByGroup([
          ...(aliasSuggestions.length > 0 ? [aliasSuggestions] : []),
          ...otherGroups,
          qualified.resolved,
        ]),
        clarifyingReason: 'negated-mention',
      });
    }
    if (qualified.otherExplicitWs.length > 0 && qualified.resolved.length > 0) {
      const otherGroups = qualified.otherExplicitWs.map((card) => {
        const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(card, kind, {
                score: 4,
                matchedEvidence: [card.workspaceId],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(card, null, {
                score: 4,
                matchedEvidence: [card.workspaceId],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: interleaveByGroup([qualified.resolved, ...otherGroups]),
        clarifyingReason: 'conflicting-explicit-workspaces',
      });
    }
    if (qualified.resolved.length === 1) {
      return finalize({
        action: 'resolved',
        step: 'exact-qualified',
        targets: qualified.resolved,
        suggestions: qualified.resolved,
        explicitDirect: true,
      });
    }
    if (qualified.resolved.length > 1) {
      return finalize({
        action: 'multiple',
        step: 'exact-qualified',
        targets: qualified.resolved,
        suggestions: qualified.resolved,
        explicitDirect: true,
      });
    }
  }

  // Step 2a: Approved personal aliases (checked for staleness, supersession, and visible collisions).
  const aliasCheck = resolveAliases(cleanText, scopedCardSet, aliases);
  if (aliasCheck.invalidated.length > 0) {
    const suggestions: ResolveCandidate[] = [];
    for (const inv of aliasCheck.invalidated) {
      if (inv.replacementCard !== undefined && inv.replacementKind !== undefined) {
        suggestions.push(
          makeCandidate(inv.replacementCard, inv.replacementKind, {
            score: 5,
            matchedEvidence: [inv.phrase],
            matchedFields: ['alias-superseded'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
      }
      for (const target of inv.claimantTargets ?? []) {
        suggestions.push(
          makeCandidate(target.card, target.kind, {
            score: 5,
            matchedEvidence: [inv.phrase],
            matchedFields: ['alias-ambiguous'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
      }
    }
    return finalize({
      action: 'ask',
      step: 'exact-alias',
      suggestions,
      invalidatedAliases: aliasCheck.invalidated,
    });
  }

  if (aliasCheck.validMatches.length > 0) {
    const kindMatches = aliasCheck.validMatches.filter((match) => match.kind !== null);
    const wsOnlyMatches = aliasCheck.validMatches.filter((match) => match.kind === null);

    if (kindMatches.length >= 1 && wsOnlyMatches.length === 0) {
      const aliasWsKeys = new Set(kindMatches.map((m) => `${m.card.rootKey}::${m.card.workspaceId}`));
      let textWithoutAliases = textWithoutNonTargetRefs;
      let aliasNegated = false;
      for (const match of kindMatches) {
        if (phraseHasNegation(cleanText, match.entry.phrase)) aliasNegated = true;
        textWithoutAliases = stripPhraseFromText(textWithoutAliases, match.entry.phrase);
      }
      const otherExplicitWs = findExplicitWorkspaceMentions(textWithoutAliases, eligibleCards)
        .map((hit) => hit.card)
        .filter((card) => !aliasWsKeys.has(`${card.rootKey}::${card.workspaceId}`));
      const candidates = kindMatches.map((match) =>
        makeCandidate(match.card, match.kind, {
          score: 9,
          matchedEvidence: [match.entry.phrase],
          matchedFields: ['exact-alias'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        }),
      );
      if (aliasNegated || otherExplicitWs.length > 0) {
        const otherGroups = otherExplicitWs.map((card) => {
          const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
          return live.length > 0
            ? live.map((kind) =>
                makeCandidate(card, kind, {
                  score: 4,
                  matchedEvidence: [card.workspaceId],
                  matchedFields: ['exact-workspace'],
                  duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
                }),
              )
            : [
                makeCandidate(card, null, {
                  score: 4,
                  matchedEvidence: [card.workspaceId],
                  matchedFields: ['exact-workspace'],
                  duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
                }),
              ];
        });
        return finalize({
          action: 'ask',
          step: 'exact-alias',
          suggestions: interleaveByGroup([candidates, ...otherGroups]),
          clarifyingReason: aliasNegated ? 'negated-mention' : 'conflicting-explicit-workspaces',
        });
      }
      return finalize({
        action: candidates.length === 1 ? 'resolved' : 'multiple',
        step: 'exact-alias',
        targets: candidates,
        suggestions: candidates,
        explicitDirect: true,
      });
    }
    if (wsOnlyMatches.length === 1) {
      const match = wsOnlyMatches[0]!;
      const ws = match.card;
      const wsKey = `${ws.rootKey}::${ws.workspaceId}`;
      const liveKinds = ws.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
      const narrowedQuery = stripPhraseFromText(textWithoutNonTargetRefs, match.entry.phrase);
      const indexes =
        enableBm25 && includeKindAndDelivery
          ? buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen })
          : null;

      // Apply the same global cross-workspace rival check as `exact-workspace` before narrowing to the aliased workspace.
      if (indexes !== null) {
        const { ranked: globalRanked } = rankCandidatesForQuery(
          narrowedQuery,
          eligibleCards,
          indexes,
          scopedCardSet.duplicateWorkspaceIds,
          scoringConfig,
          null,
        );
        const bestRival =
          globalRanked.find((candidate) => `${candidate.card.rootKey}::${candidate.card.workspaceId}` !== wsKey) ??
          null;
        const bestInW =
          globalRanked.find((candidate) => `${candidate.card.rootKey}::${candidate.card.workspaceId}` === wsKey) ??
          null;
        const { effectiveMinScore } = effectiveFloors(eligibleCards.length, config);
        const rivalPassesFloor =
          bestRival !== null &&
          bestRival.score >= effectiveMinScore &&
          bestRival.matchedTerms.length >= config.minMatchedTerms;
        const rivalCompetes =
          rivalPassesFloor &&
          (bestInW === null || bestRival.score >= bestInW.score || bestInW.score / bestRival.score < config.leadRatio);
        if (rivalCompetes) {
          const conflictCandidates: ResolveCandidate[] = [
            makeCandidate(bestRival.card, bestRival.kind, {
              score: bestRival.score,
              matchedEvidence: bestRival.matchedTerms,
              matchedFields: bestRival.matchedFields,
              duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
            }),
            bestInW !== null
              ? makeCandidate(bestInW.card, bestInW.kind, {
                  score: bestInW.score,
                  matchedEvidence: [match.entry.phrase, ...bestInW.matchedTerms],
                  matchedFields: ['exact-alias', ...bestInW.matchedFields],
                  duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
                })
              : makeCandidate(ws, liveKinds[0] ?? null, {
                  score: 4,
                  matchedEvidence: [match.entry.phrase],
                  matchedFields: ['exact-alias'],
                  duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
                }),
          ];
          return finalize({
            action: 'ask',
            step: 'exact-alias',
            suggestions: conflictCandidates,
            clarifyingReason: 'conflicting-explicit-workspaces',
          });
        }
      }

      if (liveKinds.length === 1) {
        const candidate = makeCandidate(ws, liveKinds[0]!, {
          score: 9,
          matchedEvidence: [match.entry.phrase],
          matchedFields: ['exact-alias'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        });
        return finalize({
          action: 'resolved',
          step: 'exact-alias',
          targets: [candidate],
          suggestions: [candidate],
        });
      }
      if (indexes !== null) {
        const wsKeySet = new Set([wsKey]);
        const { ranked } = rankCandidatesForQuery(
          narrowedQuery,
          eligibleCards,
          indexes,
          scopedCardSet.duplicateWorkspaceIds,
          scoringConfig,
          wsKeySet,
        );
        const judgment = judgeSingleRanking(
          ranked,
          scopedCardSet.duplicateWorkspaceIds,
          eligibleCards.length,
          config,
          true,
        );
        const candidates = ranked.map((item) =>
          makeCandidate(item.card, item.kind, {
            score: item.score,
            matchedEvidence: [match.entry.phrase, ...item.matchedTerms],
            matchedFields: ['exact-alias', ...item.matchedFields],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
        if (judgment.verdict === 'resolved' && candidates[0] !== undefined) {
          return finalize({
            action: 'resolved',
            step: 'exact-alias',
            targets: [candidates[0]],
            suggestions: candidates,
          });
        }
        const remainingKinds = liveKinds.map((kind) =>
          makeCandidate(ws, kind, {
            score: 0,
            matchedEvidence: [match.entry.phrase],
            matchedFields: ['exact-alias'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
        return finalize({
          action: 'ask',
          step: 'exact-alias',
          suggestions: [...candidates, ...remainingKinds],
        });
      }
      const allKindCandidates = liveKinds.map((kind) =>
        makeCandidate(ws, kind, {
          score: 5,
          matchedEvidence: [match.entry.phrase],
          matchedFields: ['exact-alias'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        }),
      );
      return finalize({
        action: 'ask',
        step: 'exact-alias',
        suggestions: allKindCandidates,
      });
    }
  }

  // Step 2a-pre-multi: Coordinated multi-outcome clause detection before single-workspace narrowing.
  if (enableBm25 && includeKindAndDelivery) {
    const clauses = splitCandidateClauses(textWithoutNonTargetRefs);
    if (clauses.length >= 2) {
      const preIndexes = buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen });
      const clauseWinners: ResolveCandidate[] = [];
      const seenTargets = new Set<string>();

      for (const clause of clauses) {
        const clauseWsHits = findExplicitWorkspaceMentions(clause, eligibleCards);
        let restrictKeys: Set<string> | null = null;
        let clauseQuery = clause;
        if (clauseWsHits.length === 1 && !scopedCardSet.duplicateWorkspaceIds.has(clauseWsHits[0]!.card.workspaceId)) {
          const ws = clauseWsHits[0]!.card;
          restrictKeys = new Set([`${ws.rootKey}::${ws.workspaceId}`]);
          clauseQuery = stripPhraseFromText(clause, clauseWsHits[0]!.matchedName);
        }
        const { ranked } = rankCandidatesForQuery(
          clauseQuery,
          eligibleCards,
          preIndexes,
          scopedCardSet.duplicateWorkspaceIds,
          scoringConfig,
          restrictKeys,
        );
        const judgment = judgeSingleRanking(
          ranked,
          scopedCardSet.duplicateWorkspaceIds,
          eligibleCards.length,
          config,
          restrictKeys !== null,
        );
        const top = ranked[0];
        if (judgment.verdict === 'resolved' && top !== undefined && top.kind !== null) {
          const targetKey = `${top.card.rootKey}::${top.card.workspaceId}#${top.kind.key.localId ?? ''}`;
          if (!seenTargets.has(targetKey)) {
            seenTargets.add(targetKey);
            clauseWinners.push(
              makeCandidate(top.card, top.kind, {
                score: top.score,
                matchedEvidence: top.matchedTerms,
                matchedFields: top.matchedFields,
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          }
        }
      }

      const distinctWorkspaces = new Set(
        clauseWinners.map((winner) => `${winner.key.rootKey}::${winner.key.workspaceId}`),
      );
      if (clauseWinners.length >= 2 && distinctWorkspaces.size >= 2) {
        return finalize({
          action: 'multiple',
          step: 'multi-outcome',
          targets: clauseWinners,
          suggestions: clauseWinners,
        });
      }
    }
  }

  // Step 2b: Explicit workspace mentions (with global cross-workspace rival check before narrowing).
  const explicitWsHits = findExplicitWorkspaceMentions(textWithoutNonTargetRefs, scopedCardSet.cards);
  if (explicitWsHits.length > 0) {
    if (explicitWsHits.every((hit) => hit.card.isPlaceholder)) {
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
      });
    }

    const eligibleHits = explicitWsHits.filter((hit) => !hit.card.isPlaceholder);
    const duplicateHit = eligibleHits.find((hit) => scopedCardSet.duplicateWorkspaceIds.has(hit.card.workspaceId));
    if (duplicateHit !== undefined) {
      const sameNameCards = eligibleCards.filter((card) => card.workspaceId === duplicateHit.card.workspaceId);
      const duplicateGroups = sameNameCards.map((card) => {
        const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(card, kind, {
                score: 5,
                matchedEvidence: [duplicateHit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(card, null, {
                score: 5,
                matchedEvidence: [duplicateHit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
        suggestions: interleaveByGroup(duplicateGroups),
        clarifyingReason: 'ambiguous-workspace-name',
      });
    }

    if (eligibleHits.length === 1) {
      const hit = eligibleHits[0]!;
      const ws = hit.card;
      const wsKey = `${ws.rootKey}::${ws.workspaceId}`;
      const liveKinds = ws.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
      const narrowedQuery = stripPhraseFromText(textWithoutNonTargetRefs, hit.matchedName);

      // Global cross-workspace rival check (WIR-EVAL-067): if a non-mentioned peer workspace strongly
      // competes on independent positive terms (e.g., possessive/dependency mention "using X's schema"),
      // refuse hard-narrowing to W and ask with both competing candidates visible.
      const indexes =
        enableBm25 && includeKindAndDelivery
          ? buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen })
          : null;
      if (indexes !== null) {
        const { ranked: globalRanked } = rankCandidatesForQuery(
          narrowedQuery,
          eligibleCards,
          indexes,
          scopedCardSet.duplicateWorkspaceIds,
          scoringConfig,
          null,
        );
        const bestRival =
          globalRanked.find((candidate) => `${candidate.card.rootKey}::${candidate.card.workspaceId}` !== wsKey) ??
          null;
        const bestInW =
          globalRanked.find((candidate) => `${candidate.card.rootKey}::${candidate.card.workspaceId}` === wsKey) ??
          null;
        const { effectiveMinScore } = effectiveFloors(eligibleCards.length, config);
        const rivalPassesFloor =
          bestRival !== null &&
          bestRival.score >= effectiveMinScore &&
          bestRival.matchedTerms.length >= config.minMatchedTerms;
        const rivalCompetes =
          rivalPassesFloor &&
          (bestInW === null || bestRival.score >= bestInW.score || bestInW.score / bestRival.score < config.leadRatio);
        if (rivalCompetes) {
          const conflictCandidates: ResolveCandidate[] = [
            makeCandidate(bestRival.card, bestRival.kind, {
              score: bestRival.score,
              matchedEvidence: bestRival.matchedTerms,
              matchedFields: bestRival.matchedFields,
              duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
            }),
          ];
          if (bestInW !== null) {
            conflictCandidates.push(
              makeCandidate(bestInW.card, bestInW.kind, {
                score: bestInW.score,
                matchedEvidence: [hit.matchedName, ...bestInW.matchedTerms],
                matchedFields: ['exact-workspace', ...bestInW.matchedFields],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          } else if (liveKinds.length > 0) {
            conflictCandidates.push(
              makeCandidate(ws, liveKinds[0]!, {
                score: 4,
                matchedEvidence: [hit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          } else {
            conflictCandidates.push(
              makeCandidate(ws, null, {
                score: 4,
                matchedEvidence: [hit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          }
          for (const extra of globalRanked) {
            if (conflictCandidates.length >= maxSuggestions) break;
            conflictCandidates.push(
              makeCandidate(extra.card, extra.kind, {
                score: extra.score,
                matchedEvidence: extra.matchedTerms,
                matchedFields: extra.matchedFields,
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          }
          return finalize({
            action: 'ask',
            step: 'exact-workspace',
            suggestions: conflictCandidates,
            clarifyingReason: 'conflicting-explicit-workspaces',
          });
        }
      }

      if (liveKinds.length === 1) {
        const candidate = makeCandidate(ws, liveKinds[0]!, {
          score: 8,
          matchedEvidence: [hit.matchedName],
          matchedFields: ['exact-workspace'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        });
        return finalize({
          action: 'resolved',
          step: 'exact-workspace',
          targets: [candidate],
          suggestions: [candidate],
        });
      }

      const paddedText = ` ${lobbyNormalize(textWithoutNonTargetRefs)} `;
      const exactKindHits = liveKinds.filter((kind) => paddedText.includes(` ${lobbyNormalize(kind.key.localId!)} `));
      if (exactKindHits.length === 1) {
        const matchedKind = exactKindHits[0]!;
        const candidate = makeCandidate(ws, matchedKind, {
          score: 9,
          matchedEvidence: [hit.matchedName, matchedKind.key.localId!],
          matchedFields: ['exact-workspace', 'work-kind.local-id'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        });
        return finalize({
          action: 'resolved',
          step: 'exact-workspace',
          targets: [candidate],
          suggestions: [candidate],
        });
      }

      if (indexes !== null) {
        const wsKeySet = new Set([wsKey]);
        const { ranked } = rankCandidatesForQuery(
          narrowedQuery,
          eligibleCards,
          indexes,
          scopedCardSet.duplicateWorkspaceIds,
          scoringConfig,
          wsKeySet,
        );
        const judgment = judgeSingleRanking(
          ranked,
          scopedCardSet.duplicateWorkspaceIds,
          eligibleCards.length,
          config,
          true,
        );
        const candidates = ranked.map((item) =>
          makeCandidate(item.card, item.kind, {
            score: item.score,
            matchedEvidence: [hit.matchedName, ...item.matchedTerms],
            matchedFields: ['exact-workspace', ...item.matchedFields],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
        if (judgment.verdict === 'resolved' && candidates[0] !== undefined) {
          return finalize({
            action: 'resolved',
            step: 'exact-workspace',
            targets: [candidates[0]],
            suggestions: candidates,
          });
        }
        const remainingKinds = liveKinds.map((kind) =>
          makeCandidate(ws, kind, {
            score: 0,
            matchedEvidence: [hit.matchedName],
            matchedFields: ['exact-workspace'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
        return finalize({
          action: 'ask',
          step: 'exact-workspace',
          suggestions: [...candidates, ...remainingKinds],
        });
      }

      const fallback = liveKinds.map((kind) =>
        makeCandidate(ws, kind, {
          score: 4,
          matchedEvidence: [hit.matchedName],
          matchedFields: ['exact-workspace'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        }),
      );
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
        suggestions: fallback,
      });
    }

    if (eligibleHits.length >= 2) {
      const conflictGroups = eligibleHits.map((hit) => {
        const live = hit.card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(hit.card, kind, {
                score: 4,
                matchedEvidence: [hit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(hit.card, null, {
                score: 4,
                matchedEvidence: [hit.matchedName],
                matchedFields: ['exact-workspace'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
        suggestions: interleaveByGroup(conflictGroups),
        clarifyingReason: 'conflicting-explicit-workspaces',
      });
    }
  }

  // Step 2c: Explicit `currentPath` parent/child overlap guard (and weak context fallback when one workspace covers it).
  let singlePathCoverCard: WorkspacePurposeCard | null = null;
  let normCurrentPath: string | null = null;
  if (request.currentPath !== undefined && request.currentPath.length > 0) {
    normCurrentPath = normalizePosixPath(request.currentPath);
    const coveringCards = eligibleCards.filter(
      (card) =>
        isPathWithin(normCurrentPath!, card.canonicalRoot) ||
        card.covers.some((cov) => isPathWithin(normCurrentPath!, cov)),
    );
    if (coveringCards.length > 1) {
      const overlapGroups = coveringCards.map((card) => {
        const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(card, kind, {
                score: 4,
                matchedEvidence: [normCurrentPath!],
                matchedFields: ['shared-path'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(card, null, {
                score: 4,
                matchedEvidence: [normCurrentPath!],
                matchedFields: ['shared-path'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
        suggestions: interleaveByGroup(overlapGroups),
        clarifyingReason: 'parent-child-overlap',
      });
    }
    if (coveringCards.length === 1) {
      singlePathCoverCard = coveringCards[0]!;
    }
  }

  const singlePathContextFallback = (): ResolveResult | null => {
    if (singlePathCoverCard === null || normCurrentPath === null) return null;
    const live = singlePathCoverCard.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
    const pathCandidates =
      live.length > 0
        ? live.map((kind) =>
            makeCandidate(singlePathCoverCard, kind, {
              score: 1,
              matchedEvidence: [normCurrentPath],
              matchedFields: ['current-path'],
              duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
            }),
          )
        : [
            makeCandidate(singlePathCoverCard, null, {
              score: 1,
              matchedEvidence: [normCurrentPath],
              matchedFields: ['current-path'],
              duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
            }),
          ];
    return finalize({
      action: 'ask',
      step: 'exact-workspace',
      suggestions: pathCandidates,
      clarifyingReason: 'current-path-context',
    });
  };

  if (!enableBm25) {
    const pathFallback = singlePathContextFallback();
    if (pathFallback !== null) return pathFallback;
    return finalize({
      action: 'none',
      step: 'below-evidence-floor',
    });
  }

  // Step 3/4: Unified positive BM25 ranking across visible eligible workspaces and work-kinds.
  const indexes = buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen });
  const { ranked } = rankCandidatesForQuery(
    textWithoutNonTargetRefs,
    eligibleCards,
    indexes,
    scopedCardSet.duplicateWorkspaceIds,
    scoringConfig,
  );
  const judgment = judgeSingleRanking(ranked, scopedCardSet.duplicateWorkspaceIds, eligibleCards.length, config, false);

  const candidates = ranked.slice(0, maxSuggestions).map((item) =>
    makeCandidate(item.card, item.kind, {
      score: item.score,
      matchedEvidence: item.matchedTerms,
      matchedFields: item.matchedFields,
      duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
    }),
  );

  if (judgment.verdict === 'resolved' && candidates[0] !== undefined) {
    return finalize({
      action: 'resolved',
      step: 'bm25-clear-lead',
      targets: [candidates[0]],
      suggestions: candidates,
    });
  }

  if (judgment.verdict === 'ask') {
    if (judgment.reason === 'below-evidence-floor') {
      const pathFallback = singlePathContextFallback();
      if (pathFallback !== null) return pathFallback;
    }
    return finalize({
      action: 'ask',
      step: judgment.reason === 'ambiguity-tie' ? 'ambiguity-tie' : 'below-evidence-floor',
      suggestions: candidates,
      clarifyingReason: judgment.reason,
    });
  }

  const pathFallback = singlePathContextFallback();
  if (pathFallback !== null) return pathFallback;

  return finalize({
    action: 'none',
    step: 'below-evidence-floor',
  });
}
