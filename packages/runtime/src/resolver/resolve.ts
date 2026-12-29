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
  WorkKindCard,
  WorkspacePurposeCard,
} from './types.js';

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
      ? `${kind.delivery.artifactType ?? 'artifact'}${kind.delivery.artifactSet ? ` (${kind.delivery.artifactSet})` : ''}`
      : `@${(kind.delivery.words ?? []).join(', @')}`;
  const destination = sanitizeDisplayText(kind.delivery.destination, 80);
  return `${payload}${destination !== null ? ` -> ${destination}` : ''}`;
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
  return Object.freeze({
    key,
    displayTarget: formatDisplayTarget(key, details.duplicateWorkspaceIds, card.label),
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

function buildClarifyingQuestion(
  reason: string,
  candidates: readonly ResolveCandidate[],
  invalidatedAliases: readonly InvalidatedAlias[],
): string {
  if (reason === 'scope-incomplete') {
    return 'One or more eligible workspaces could not be refreshed. Retry after restoring workspace readability or specify an explicit workspace#work-kind target.';
  }
  if (invalidatedAliases.length > 0) {
    const first = invalidatedAliases[0]!;
    if (first.reason === 'superseded') {
      return `Alias "${sanitizeDisplayText(first.phrase, 60)}" points to a retired work-kind superseded by ${first.visibleReplacement ?? 'a newer work-kind'}. Confirm whether to target ${first.visibleReplacement ?? 'the replacement'} and update the alias.`;
    }
    if (first.reason === 'ambiguous') {
      return `Alias "${sanitizeDisplayText(first.phrase, 60)}" matches multiple visible targets (${(first.visibleClaimants ?? []).join(', ')}). Confirm which target owns this request and update or remove the alias.`;
    }
    return `Alias "${sanitizeDisplayText(first.phrase, 60)}" no longer points to an available target in your current scope. Confirm which workspace and outcome you want and revoke or update the alias.`;
  }
  if (reason === 'suggestion-only') {
    const choices = candidates
      .slice(0, 5)
      .map((candidate) => `${candidate.displayTarget} (${candidate.deliverySummary})`)
      .join('; ');
    return choices.length > 0
      ? `Automatic routing is disabled (suggestion-only mode). Confirm which outcome should own this request: ${choices}.`
      : 'Automatic routing is disabled (suggestion-only mode). Confirm which workspace and work-kind should own this request.';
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
      .map((candidate) => `${candidate.displayTarget} (${candidate.deliverySummary})`)
      .join('; ');
    return `Which outcome should be delivered? Eligible candidates: ${choices}.`;
  }
  return 'Which workspace and work-kind should own this request?';
}

interface QualifiedMention {
  readonly workspaceId: string;
  readonly localId: string;
}

function extractQualifiedMentions(text: string): readonly QualifiedMention[] {
  const matches: QualifiedMention[] = [];
  const regex = /(?:^|[\s([{"'`])([A-Za-z0-9][A-Za-z0-9._-]*)#([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=$|[\s)\]}"'`,.;:!?])/g;
  for (const match of text.matchAll(regex)) {
    matches.push({ workspaceId: match[1]!, localId: match[2]! });
  }
  return matches;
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
    /** True only for explicit canonical `workspace#local-id` or confirmed exact `(workspace, localId)` alias. */
    readonly explicitDirect?: boolean;
  }): ResolveResult => {
    let action = params.action;
    let step = params.step;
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
      autoSelectEnabled: config.autoSelectEnabled,
      targets: Object.freeze([...targets]),
      suggestions: Object.freeze(dedupSuggestions),
      clarifyingQuestion:
        action === 'ask' ? buildClarifyingQuestion(clarifyingReason ?? step, dedupSuggestions, cleanInvalidated) : null,
      scopeComplete: scopedCardSet.scopeComplete,
      incompleteReason: scopedCardSet.incompleteReason,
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
      autoSelectEnabled: config.autoSelectEnabled,
      scopeComplete: scopedCardSet.scopeComplete,
      incompleteReason: scopedCardSet.incompleteReason,
      indexRevision: scopedCardSet.indexRevision,
      visibleWorkspaceCount: scopedCardSet.cards.length,
      resultTargetCount: targets.length,
      suggestionCount: dedupSuggestions.length,
      durationMs: Math.max(0, Date.now() - startedAt),
    });

    return Object.freeze({ response, trace });
  };

  // Step 0: Scope completeness gate — never return `none` or auto-select over incomplete coverage.
  if (!scopedCardSet.scopeComplete) {
    return finalize({
      action: 'ask',
      step: 'scope-incomplete',
      clarifyingReason: 'scope-incomplete',
    });
  }

  if (eligibleCards.length === 0) {
    return finalize({
      action: 'none',
      step: 'no-eligible-cards',
    });
  }

  // Step 1: Explicit qualified target(s) `workspace#local-id`.
  const qualifiedMentions = extractQualifiedMentions(text);
  if (qualifiedMentions.length > 0) {
    const resolved: ResolveCandidate[] = [];
    const ambiguous: ResolveCandidate[] = [];

    for (const mention of qualifiedMentions) {
      if (scopedCardSet.duplicateWorkspaceIds.has(mention.workspaceId)) {
        const duplicateCards = eligibleCards.filter((card) => card.workspaceId === mention.workspaceId);
        for (const card of duplicateCards) {
          const kind = card.workKinds.find(
            (candidate) => !candidate.retired && candidate.key.localId === mention.localId,
          );
          if (kind !== undefined) {
            ambiguous.push(
              makeCandidate(card, kind, {
                score: 10,
                matchedEvidence: [`${mention.workspaceId}#${mention.localId}`],
                matchedFields: ['exact-qualified'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            );
          }
        }
        continue;
      }
      const card = eligibleCards.find((candidate) => candidate.workspaceId === mention.workspaceId);
      const kind =
        card?.workKinds.find((candidate) => !candidate.retired && candidate.key.localId === mention.localId) ?? null;
      if (card !== undefined && kind !== null) {
        resolved.push(
          makeCandidate(card, kind, {
            score: 10,
            matchedEvidence: [`${mention.workspaceId}#${mention.localId}`],
            matchedFields: ['exact-qualified'],
            duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
          }),
        );
      }
    }

    if (ambiguous.length > 0) {
      return finalize({
        action: 'ask',
        step: 'exact-qualified',
        suggestions: ambiguous,
        clarifyingReason: 'ambiguous-workspace-name',
      });
    }
    if (resolved.length === 1) {
      return finalize({
        action: 'resolved',
        step: 'exact-qualified',
        targets: resolved,
        suggestions: resolved,
        explicitDirect: true,
      });
    }
    if (resolved.length > 1) {
      return finalize({
        action: 'multiple',
        step: 'exact-qualified',
        targets: resolved,
        suggestions: resolved,
        explicitDirect: true,
      });
    }
  }

  // Step 2a: Approved personal aliases (checked for staleness, supersession, and visible collisions).
  const aliasCheck = resolveAliases(text, scopedCardSet, aliases);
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

    if (kindMatches.length === 1 && wsOnlyMatches.length === 0) {
      const match = kindMatches[0]!;
      const candidate = makeCandidate(match.card, match.kind, {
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
        explicitDirect: true,
      });
    }
    if (kindMatches.length > 1 && wsOnlyMatches.length === 0) {
      const candidates = kindMatches.map((match) =>
        makeCandidate(match.card, match.kind, {
          score: 9,
          matchedEvidence: [match.entry.phrase],
          matchedFields: ['exact-alias'],
          duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
        }),
      );
      return finalize({
        action: 'multiple',
        step: 'exact-alias',
        targets: candidates,
        suggestions: candidates,
        explicitDirect: true,
      });
    }
    if (wsOnlyMatches.length === 1) {
      const match = wsOnlyMatches[0]!;
      const ws = match.card;
      const liveKinds = ws.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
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
      if (enableBm25 && includeKindAndDelivery) {
        const indexes = buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen });
        const wsKeySet = new Set([`${ws.rootKey}::${ws.workspaceId}`]);
        const narrowedQuery = stripPhraseFromText(text, match.entry.phrase);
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
    const clauses = splitCandidateClauses(text);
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
  const explicitWsHits = findExplicitWorkspaceMentions(text, scopedCardSet.cards);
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
      const duplicateCandidates = sameNameCards.flatMap((card) => {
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
        suggestions: duplicateCandidates,
        clarifyingReason: 'ambiguous-workspace-name',
      });
    }

    if (eligibleHits.length === 1) {
      const hit = eligibleHits[0]!;
      const ws = hit.card;
      const wsKey = `${ws.rootKey}::${ws.workspaceId}`;
      const liveKinds = ws.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
      const narrowedQuery = stripPhraseFromText(text, hit.matchedName);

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

      const paddedText = ` ${lobbyNormalize(text)} `;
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
      const conflictCandidates = eligibleHits.flatMap((hit) => {
        const live = hit.card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.slice(0, 2).map((kind) =>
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
        suggestions: conflictCandidates,
        clarifyingReason: 'conflicting-explicit-workspaces',
      });
    }
  }

  // Step 2c: Explicit `currentPath` parent/child overlap guard.
  if (request.currentPath !== undefined && request.currentPath.length > 0) {
    const normCurrent = normalizePosixPath(request.currentPath);
    const coveringCards = eligibleCards.filter(
      (card) =>
        isPathWithin(normCurrent, card.canonicalRoot) || card.covers.some((cov) => isPathWithin(normCurrent, cov)),
    );
    if (coveringCards.length > 1) {
      const overlapCandidates = coveringCards.flatMap((card) => {
        const live = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);
        return live.length > 0
          ? live.map((kind) =>
              makeCandidate(card, kind, {
                score: 4,
                matchedEvidence: [normCurrent],
                matchedFields: ['shared-path'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            )
          : [
              makeCandidate(card, null, {
                score: 4,
                matchedEvidence: [normCurrent],
                matchedFields: ['shared-path'],
                duplicateWorkspaceIds: scopedCardSet.duplicateWorkspaceIds,
              }),
            ];
      });
      return finalize({
        action: 'ask',
        step: 'exact-workspace',
        suggestions: overlapCandidates,
        clarifyingReason: 'parent-child-overlap',
      });
    }
  }

  if (!enableBm25) {
    return finalize({
      action: 'none',
      step: 'below-evidence-floor',
    });
  }

  // Step 3/4: Unified positive BM25 ranking across visible eligible workspaces and work-kinds.
  const indexes = buildModeIndexes(eligibleCards, { includeKindAndDelivery, includeSelectWhen });
  const { ranked } = rankCandidatesForQuery(
    text,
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
    return finalize({
      action: 'ask',
      step: judgment.reason === 'ambiguity-tie' ? 'ambiguity-tie' : 'below-evidence-floor',
      suggestions: candidates,
      clarifyingReason: judgment.reason,
    });
  }

  return finalize({
    action: 'none',
    step: 'below-evidence-floor',
  });
}
