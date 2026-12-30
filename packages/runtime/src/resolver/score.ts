/**
 * Deterministic tokenizer, normalization, and two-level BM25 scoring for the shared intent resolver.
 *
 * Reuses `fold` and `tokenize` directly from `@inventarch/graph` (`packages/graph/src/text.ts`) so token
 * folding, splitting, length caps, and stopword removal stay strictly aligned across the toolchain.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { fold, tokenize } from '@inventarch/graph';
import type { ResolverConfig, WorkKindCard, WorkspacePurposeCard } from './types.js';

export { fold, tokenize };

/**
 * Closed-class English function words (including 2-letter function words not excluded by `@inventarch/graph`'s
 * `STOPWORDS`) filtered from BM25 scoring, matched-term counts, and query coverage so unrelated natural-language
 * questions (e.g. "How do I boil an egg?", "How do we choose a pull-out sofa?") cannot pass evidence floors on
 * function words like `an`, `do`, `we`, `in`, or `to`.
 */
const FUNCTION_STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'am',
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'go',
  'he',
  'her',
  'him',
  'his',
  'if',
  'in',
  'is',
  'it',
  'me',
  'my',
  'no',
  'of',
  'off',
  'on',
  'or',
  'out',
  'she',
  'so',
  'to',
  'too',
  'up',
  'us',
  'we',
  'also',
  'now',
  'only',
  'onto',
  'over',
  'under',
  'very',
]);

/** Filters short closed-class function words from `@inventarch/graph` tokens for resolver evidence counting. */
export function evidenceTokens(text: string): readonly string[] {
  return tokenize(text).filter((token) => !FUNCTION_STOPWORDS.has(token));
}

export function sha256Digest(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Lowercase Unicode alphanumeric phrase normalization matching Personal Lobby whole-phrase matching. */
export function lobbyNormalize(text: string): string {
  return (
    text
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(' ') ?? ''
  );
}

export function normalizePosixPath(value: string): string {
  if (!value) return '';
  let normalized = value.replace(/\\/g, '/').trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i.exec(normalized);
  if (schemeMatch !== null) {
    const rest = posix.normalize(schemeMatch[2]!).replace(/^\/+/, '');
    const cleanRest = rest.length > 1 && rest.endsWith('/') ? rest.slice(0, -1) : rest;
    return `${schemeMatch[1]!.toLowerCase()}${cleanRest}`;
  }
  if (/^[A-Za-z]:/.test(normalized)) normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  normalized = posix.normalize(normalized);
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

export function isPathWithin(childPath: string, parentPath: string): boolean {
  const child = normalizePosixPath(childPath);
  const parent = normalizePosixPath(parentPath);
  if (!child || !parent) return false;
  if (child === parent) return true;
  return child.startsWith(`${parent}/`);
}

export function sanitizeDisplayText(text: string | null | undefined, maxLen = 180): string | null {
  if (text == null) return null;
  // Strip C0 and DEL control characters before rendering untrusted declaration prose.
  const cleaned = [...text]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? ' ' : ch;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function stripPhraseFromText(text: string, phrase: string): string {
  if (!text || !phrase || phrase.length > 512) return text;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-_\s]+/g, '[-_\\s]+');
  return text.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'giu'), '$1 ');
}

export interface PositiveDocument {
  readonly id: string;
  readonly text: string;
}

export interface PositiveIndexEntry {
  readonly id: string;
  readonly length: number;
  readonly counts: ReadonlyMap<string, number>;
}

export interface PositiveIndex {
  readonly docs: ReadonlyMap<string, PositiveIndexEntry>;
  readonly postings: ReadonlyMap<string, readonly (readonly [string, number])[]>;
}

export interface Bm25Hit {
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

export function buildPositiveIndex(documents: readonly PositiveDocument[]): PositiveIndex {
  const docs = new Map<string, PositiveIndexEntry>();
  const postings = new Map<string, (readonly [string, number])[]>();
  for (const doc of documents) {
    const tokens = evidenceTokens(doc.text);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    docs.set(doc.id, { id: doc.id, length: tokens.length, counts });
    for (const [term, tf] of counts) {
      let bucket = postings.get(term);
      if (bucket === undefined) {
        bucket = [];
        postings.set(term, bucket);
      }
      bucket.push([doc.id, tf]);
    }
  }
  return { docs, postings };
}

/**
 * Exact BM25 formula matching `packages/graph/src/text.ts` (`k1 = 1.2`, `b = 0.75`).
 * `maxTermFrequency` caps per-document TF while keeping full raw `length` in BM25 length normalization so
 * keyword stuffing in untrusted declarations lowers rather than boosts score.
 */
export function scoreBm25(
  index: PositiveIndex,
  query: string,
  options: { readonly visibleIds?: ReadonlySet<string> | null | undefined; readonly maxTermFrequency?: number } = {},
): ReadonlyMap<string, Bm25Hit> {
  const { visibleIds = null, maxTermFrequency = Number.POSITIVE_INFINITY } = options;
  const terms = [...new Set(evidenceTokens(query))];
  if (terms.length === 0) return new Map();

  const visible = visibleIds ?? new Set(index.docs.keys());
  let total = 0;
  let totalLength = 0;
  for (const id of visible) {
    const doc = index.docs.get(id);
    if (doc !== undefined) {
      total += 1;
      totalLength += doc.length;
    }
  }
  if (total === 0) return new Map();
  const average = totalLength / total || 1;

  const scores = new Map<string, number>();
  const matchedTermsByDoc = new Map<string, Set<string>>();

  for (const term of terms) {
    const rawPostings = index.postings.get(term) ?? [];
    const visiblePostings = rawPostings.filter(([id]) => visible.has(id));
    const df = visiblePostings.length;
    if (df === 0) continue;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    for (const [id, rawTf] of visiblePostings) {
      const doc = index.docs.get(id)!;
      const tf = Math.min(rawTf, maxTermFrequency);
      const denominator = tf + 1.2 * (1 - 0.75 + (0.75 * doc.length) / average);
      const contribution = (idf * tf * 2.2) / denominator;
      scores.set(id, (scores.get(id) ?? 0) + contribution);
      let matched = matchedTermsByDoc.get(id);
      if (matched === undefined) {
        matched = new Set();
        matchedTermsByDoc.set(id, matched);
      }
      matched.add(term);
    }
  }

  const results = new Map<string, Bm25Hit>();
  for (const [id, score] of scores) {
    results.set(id, { score, matchedTerms: [...(matchedTermsByDoc.get(id) ?? [])] });
  }
  return results;
}

export interface ModeIndexes {
  readonly wsCount: number;
  readonly wsPositive: PositiveIndex;
  readonly kindPositive: PositiveIndex | null;
  readonly avoidWhen: PositiveIndex;
}

export interface ScoringConfig extends ResolverConfig {
  readonly includeKindAndDelivery: boolean;
  readonly includeSelectWhen: boolean;
}

export interface RankedCandidate {
  readonly card: WorkspacePurposeCard;
  readonly kind: WorkKindCard | null;
  readonly score: number;
  readonly wsScore: number;
  readonly kindScore: number;
  readonly matchedTerms: readonly string[];
  readonly kindMatchedTerms: readonly string[];
  readonly matchedFields: readonly string[];
  readonly queryCoverage: number;
}

export function buildModeIndexes(
  eligibleCards: readonly WorkspacePurposeCard[],
  flags: { readonly includeKindAndDelivery: boolean; readonly includeSelectWhen: boolean },
): ModeIndexes {
  const wsDocs: PositiveDocument[] = [];
  const kindDocs: PositiveDocument[] = [];
  const avoidWhenDocs: PositiveDocument[] = [];

  for (const card of eligibleCards) {
    const wsKey = `${card.rootKey}::${card.workspaceId}`;
    const wsParts = [card.purposeSays ?? '', ...card.decides];
    if (flags.includeSelectWhen && card.selectWhen !== null) wsParts.push(card.selectWhen);
    wsDocs.push({ id: wsKey, text: wsParts.join(' ') });
    avoidWhenDocs.push({ id: wsKey, text: card.avoidWhen ?? '' });

    if (flags.includeKindAndDelivery) {
      for (const kind of card.workKinds) {
        if (kind.retired || kind.key.localId === null) continue;
        const kKey = `${wsKey}#${kind.key.localId}`;
        const cleanDestination = stripPhraseFromText(kind.delivery.destination, card.workspaceId);
        const kindParts = [
          kind.key.localId.replace(/-/g, ' '),
          kind.transforms,
          kind.answers,
          ...(kind.delivery.words ?? []),
          kind.delivery.artifactType ?? '',
          kind.delivery.artifactSet ?? '',
          cleanDestination,
          kind.delivery.acceptance,
          ...kind.reads,
          ...kind.keeps,
        ];
        kindDocs.push({ id: kKey, text: kindParts.join(' ') });
      }
    }
  }

  return {
    wsCount: eligibleCards.length,
    wsPositive: buildPositiveIndex(wsDocs),
    kindPositive: flags.includeKindAndDelivery ? buildPositiveIndex(kindDocs) : null,
    avoidWhen: buildPositiveIndex(avoidWhenDocs),
  };
}

export function effectiveFloors(
  wsCount: number,
  config: Pick<ResolverConfig, 'minScoreFloor' | 'leadMargin'>,
): { readonly effectiveMinScore: number; readonly effectiveLeadMargin: number } {
  // Scale absolute floor smoothly when N <= 2 because BM25 IDF is bounded by log(1 + (N - 0.5) / 1.5).
  const maxIdf = Math.log(1 + (Math.max(1, wsCount) - 0.5) / 1.5);
  const idfScale = Math.min(1, maxIdf / Math.log(4));
  const scale = Math.max(0.35, idfScale);
  return {
    effectiveMinScore: config.minScoreFloor * scale,
    effectiveLeadMargin: config.leadMargin * scale,
  };
}

export function formatCandidateSortKey(
  card: WorkspacePurposeCard,
  kind: WorkKindCard | null,
  duplicateWorkspaceIds: ReadonlySet<string>,
): string {
  const local = kind?.key.localId ? `#${kind.key.localId}` : '';
  if (duplicateWorkspaceIds.has(card.workspaceId)) {
    const qualifier = card.label || card.locationId || card.canonicalRoot;
    return `${card.workspaceId}@${qualifier}${local}`;
  }
  return `${card.workspaceId}${local}`;
}

export function rankCandidatesForQuery(
  queryText: string,
  eligibleCards: readonly WorkspacePurposeCard[],
  indexes: ModeIndexes,
  duplicateWorkspaceIds: ReadonlySet<string>,
  config: ScoringConfig,
  restrictedWsKeys: ReadonlySet<string> | null = null,
): { readonly ranked: readonly RankedCandidate[]; readonly queryTerms: readonly string[] } {
  const { includeKindAndDelivery, includeSelectWhen, enableAvoidWhenPenalty, maxFieldTf, weights } = config;
  const rawQueryTerms = [...new Set(tokenize(queryText))];
  const queryTerms = [...new Set(evidenceTokens(queryText))];
  if (queryTerms.length === 0) return { ranked: [], queryTerms };
  const queryTermSet = new Set(queryTerms);
  // Keep raw `@inventarch/graph` token count as the coverage denominator so stripping 2-letter function words
  // cannot inflate coverage of unrelated conversational questions (e.g. "Which service should I use to change my oil?").
  const coverageDenominator = Math.max(queryTerms.length, rawQueryTerms.length);

  const wsScores = scoreBm25(indexes.wsPositive, queryText, { maxTermFrequency: maxFieldTf });
  const kindScores =
    includeKindAndDelivery && indexes.kindPositive !== null
      ? scoreBm25(indexes.kindPositive, queryText, { maxTermFrequency: maxFieldTf })
      : new Map<string, Bm25Hit>();
  const avoidScores = enableAvoidWhenPenalty
    ? scoreBm25(indexes.avoidWhen, queryText, { maxTermFrequency: maxFieldTf })
    : new Map<string, Bm25Hit>();

  const ranked: RankedCandidate[] = [];

  for (const card of eligibleCards) {
    const wsKey = `${card.rootKey}::${card.workspaceId}`;
    if (restrictedWsKeys !== null && !restrictedWsKeys.has(wsKey)) continue;

    const wsHit = wsScores.get(wsKey);
    const aHit = avoidScores.get(wsKey);
    const wsScore = (wsHit?.score ?? 0) * weights.workspace;
    const wsMatchedTerms = new Set(wsHit?.matchedTerms ?? []);
    const wsMatchedFields =
      wsHit !== undefined
        ? includeSelectWhen && card.selectWhen !== null
          ? ['purpose.says', 'purpose.select-when']
          : ['purpose.says']
        : [];

    const liveKinds = card.workKinds.filter((kind) => !kind.retired && kind.key.localId !== null);

    if (liveKinds.length === 0) {
      if (wsScore > 0) {
        const penalty = enableAvoidWhenPenalty && aHit !== undefined ? aHit.score * weights.avoidPenalty : 0;
        const net = Math.max(0, wsScore - penalty);
        if (net > 0) {
          ranked.push({
            card,
            kind: null,
            score: net,
            wsScore,
            kindScore: 0,
            matchedTerms: [...wsMatchedTerms],
            kindMatchedTerms: [],
            matchedFields: wsMatchedFields,
            queryCoverage: wsMatchedTerms.size / coverageDenominator,
          });
        }
      }
      continue;
    }

    for (const kind of liveKinds) {
      const localId = kind.key.localId!;
      const kKey = `${wsKey}#${localId}`;
      const kHit = kindScores.get(kKey);
      const localTokens = evidenceTokens(localId.replace(/-/g, ' '));
      const fullLocalIdMatch =
        includeKindAndDelivery && localTokens.length >= 2 && localTokens.every((token) => queryTermSet.has(token));

      const kindScore = includeKindAndDelivery
        ? (kHit?.score ?? 0) * weights.workKind + (fullLocalIdMatch ? weights.localIdFullMatch : 0)
        : 0;

      const penalty = enableAvoidWhenPenalty && aHit !== undefined ? aHit.score * weights.avoidPenalty : 0;
      const baseScore = restrictedWsKeys !== null ? kindScore : wsScore + kindScore;
      const totalScore = Math.max(0, baseScore - penalty);
      if (totalScore <= 0) continue;

      const allTerms = new Set([...wsMatchedTerms, ...(kHit?.matchedTerms ?? [])]);
      const kindTerms = new Set(kHit?.matchedTerms ?? []);
      const fields = [...wsMatchedFields];
      if (kHit !== undefined) fields.push('work-kind.positive');
      if (fullLocalIdMatch) fields.push('work-kind.local-id-exact');
      if (enableAvoidWhenPenalty && aHit !== undefined) fields.push('purpose.avoid-when-penalty');

      ranked.push({
        card,
        kind,
        score: totalScore,
        wsScore,
        kindScore,
        matchedTerms: [...allTerms],
        kindMatchedTerms: [...kindTerms],
        matchedFields: fields,
        queryCoverage: allTerms.size / coverageDenominator,
      });
    }
  }

  // Deterministic tie display order only; judgeSingleRanking never breaks semantic ties by sort order.
  ranked.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    return formatCandidateSortKey(a.card, a.kind, duplicateWorkspaceIds).localeCompare(
      formatCandidateSortKey(b.card, b.kind, duplicateWorkspaceIds),
    );
  });

  return { ranked, queryTerms };
}

export interface RankingJudgment {
  readonly verdict: 'resolved' | 'ask' | 'none';
  readonly reason:
    | 'bm25-clear-lead'
    | 'ambiguity-tie'
    | 'below-evidence-floor'
    | 'ambiguous-workspace-name'
    | 'orientation-only';
}

export function judgeSingleRanking(
  ranked: readonly RankedCandidate[],
  duplicateWorkspaceIds: ReadonlySet<string>,
  wsCount: number,
  config: ResolverConfig,
  narrowedToWorkspace = false,
): RankingJudgment {
  if (ranked.length === 0) return { verdict: 'none', reason: 'below-evidence-floor' };

  const top1 = ranked[0]!;
  const top2 = ranked[1] ?? null;

  const { effectiveMinScore, effectiveLeadMargin } = effectiveFloors(wsCount, config);

  const minTermsRequired = narrowedToWorkspace ? config.minKindTermsWhenNarrowed : config.minMatchedTerms;
  const relevantMatchedCount = narrowedToWorkspace ? top1.kindMatchedTerms.length : top1.matchedTerms.length;
  const passesFloor =
    top1.score >= effectiveMinScore &&
    relevantMatchedCount >= minTermsRequired &&
    (narrowedToWorkspace || top1.queryCoverage >= config.minQueryCoverage);

  if (!passesFloor) {
    const hasSuggestionSignal =
      top1.matchedTerms.length >= 2 ||
      (top1.matchedTerms.length === 1 && (narrowedToWorkspace || top1.queryCoverage >= 0.5));
    return {
      verdict: hasSuggestionSignal ? 'ask' : 'none',
      reason: 'below-evidence-floor',
    };
  }

  if (duplicateWorkspaceIds.has(top1.card.workspaceId)) {
    return { verdict: 'ask', reason: 'ambiguous-workspace-name' };
  }
  if (top1.kind === null) {
    return { verdict: 'ask', reason: 'orientation-only' };
  }

  // Never break semantic ties by sort order.
  if (top2 !== null && Math.abs(top1.score - top2.score) <= 1e-9) {
    return { verdict: 'ask', reason: 'ambiguity-tie' };
  }

  const topWsKey = `${top1.card.rootKey}::${top1.card.workspaceId}`;
  const bestSibling =
    ranked.find(
      (candidate, index) => index > 0 && `${candidate.card.rootKey}::${candidate.card.workspaceId}` === topWsKey,
    ) ?? null;
  const bestOtherWs =
    ranked.find(
      (candidate, index) => index > 0 && `${candidate.card.rootKey}::${candidate.card.workspaceId}` !== topWsKey,
    ) ?? null;

  if (bestOtherWs !== null) {
    const ratio = bestOtherWs.score > 0 ? top1.score / bestOtherWs.score : Number.POSITIVE_INFINITY;
    const margin = top1.score - bestOtherWs.score;
    if (ratio < config.leadRatio || margin < effectiveLeadMargin) {
      return { verdict: 'ask', reason: 'ambiguity-tie' };
    }
  }

  if (bestSibling !== null) {
    if (top1.kindScore <= 0 || top1.kindMatchedTerms.length < config.minKindTermsWhenNarrowed) {
      return { verdict: 'ask', reason: 'ambiguity-tie' };
    }
    const sibRatio = bestSibling.kindScore > 0 ? top1.kindScore / bestSibling.kindScore : Number.POSITIVE_INFINITY;
    const sibMargin = top1.kindScore - bestSibling.kindScore;
    if (sibRatio < config.leadRatio || sibMargin < effectiveLeadMargin) {
      return { verdict: 'ask', reason: 'ambiguity-tie' };
    }
  }

  return { verdict: 'resolved', reason: 'bm25-clear-lead' };
}

/**
 * Segment coordinated multi-outcome requests into candidate sub-clauses.
 * Collapses whitespace in O(n) before splitting to avoid quadratic backtracking on long runs of spaces.
 * Only splits when at least two segments each contain at least two content tokens.
 */
export function splitCandidateClauses(text: string): readonly string[] {
  const raw = text.replace(/\s+/g, ' ').trim();
  if (raw.length === 0) return [];
  const delimiters = /(?: ?; ?| (?:\band also\b|\band then\b|\bas well as\b|\bplus\b|\band\b) )/i;
  const parts = raw
    .split(delimiters)
    .map((part) => part.trim())
    .filter((part) => evidenceTokens(part).length >= 2);
  return parts.length >= 2 ? parts : [];
}
