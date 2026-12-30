// Closed constants are generated from schema-validated native kernel records.
import {
  KINDS,
  CATEGORIES,
  PREDICATE_PAIRS,
  PHASES,
  PRIMITIVES,
  MOVES,
  AXES,
  LANES,
  SHAPES,
  ARTIFACT_SETS,
  SEVERITIES,
  PROVENANCES,
  BANDS,
  PLACEMENT_KINDS,
  VALUE_TYPES,
  CARDINALITIES,
} from './kernel.generated.js';
export {
  KINDS,
  CATEGORIES,
  PREDICATE_PAIRS,
  PHASES,
  PRIMITIVES,
  MOVES,
  AXES,
  LANES,
  SHAPES,
  ARTIFACT_SETS,
  SEVERITIES,
  PROVENANCES,
  BANDS,
  PLACEMENT_KINDS,
  VALUE_TYPES,
  CARDINALITIES,
  BAND_OF,
  PRESENT_PHRASES,
  DIMENSION_PATHS,
  KIND_LANES,
  PRIMITIVE_ANCHORS,
  SHAPE_ROWS,
  KERNEL_DIGEST,
} from './kernel.generated.js';

export type Kind = (typeof KINDS)[number];

export type Category = (typeof CATEGORIES)[number];

/** The eighteen active predicates with their inverses; semantic/vocabulary adds exact present-tense phrases. */
export type Predicate = (typeof PREDICATE_PAIRS)[number][0];
export const PREDICATES: readonly Predicate[] = PREDICATE_PAIRS.map((pair) => pair[0]);
export const INVERSE_OF: ReadonlyMap<Predicate, string> = new Map(
  PREDICATE_PAIRS.map((pair) => [pair[0], pair[1]] as const),
);

export type Phase = (typeof PHASES)[number];
export type Primitive = (typeof PRIMITIVES)[number];
export type Move = (typeof MOVES)[number];
/** The nine routing axes a selector or condition may name (spec 5.3). */
export type Axis = (typeof AXES)[number];
export type Lane = (typeof LANES)[number];
export type Shape = (typeof SHAPES)[number];
export type ArtifactSet = (typeof ARTIFACT_SETS)[number];

export type Severity = (typeof SEVERITIES)[number];
export type Provenance = (typeof PROVENANCES)[number];

/** Authority bands (graph spec 3.3): the closed set and nothing else. */
export type Band = (typeof BANDS)[number];
export type PlacementKind = (typeof PLACEMENT_KINDS)[number];

/** The kernel's value types for schema fields (spec 4.3) and the edge cardinalities. */
export type ValueType = (typeof VALUE_TYPES)[number];
export type Cardinality = (typeof CARDINALITIES)[number];
/** A schema field type: a value type, or `list of` one. */
export type FieldType = ValueType | `list of ${ValueType}`;
/**
 * The closed table of text forms a schema may require with `as text form <form>` (L19a). Language-owned, not a
 * kernel value type: adding a form changes this table and the compliance predicate for it, never the kernel.
 */
export const TEXT_FORMS = ['iso-date'] as const;
export type TextForm = (typeof TEXT_FORMS)[number];

function member<T extends string>(set: readonly T[]): (x: string) => x is T {
  return (x: string): x is T => (set as readonly string[]).includes(x);
}
export const isKind: (x: string) => x is Kind = member(KINDS);
export const isCategory: (x: string) => x is Category = member(CATEGORIES);
export const isPredicate: (x: string) => x is Predicate = member(PREDICATES);
export const isPhase: (x: string) => x is Phase = member(PHASES);
export const isPrimitive: (x: string) => x is Primitive = member(PRIMITIVES);
export const isMove: (x: string) => x is Move = member(MOVES);
export const isArtifactSet: (x: string) => x is ArtifactSet = member(ARTIFACT_SETS);
export const isAxis: (x: string) => x is Axis = member(AXES);
export const isSeverity: (x: string) => x is Severity = member(SEVERITIES);
export const isProvenance: (x: string) => x is Provenance = member(PROVENANCES);
export const isPlacementKind: (x: string) => x is PlacementKind = member(PLACEMENT_KINDS);
export const isValueType: (x: string) => x is ValueType = member(VALUE_TYPES);
export const isCardinality: (x: string) => x is Cardinality = member(CARDINALITIES);
export const isTextForm: (x: string) => x is TextForm = member(TEXT_FORMS);
/** The `id` value rule (compliance C05): an ASCII letter, then letters, digits or hyphens. */
export const isId = (x: string): boolean => /^[A-Za-z][A-Za-z0-9-]*$/.test(x);
/** The `number` value rule (compliance C05): a decimal with an optional sign, fraction and exponent, and finite. */
export const isNumberText = (x: string): boolean =>
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(x) && Number.isFinite(Number(x));
/** The `qname` value rule (compliance C05): `system/kind/facet/name`, each a lowercase word, the kind a kernel kind. */
export function isQualifiedName(x: string): boolean {
  const slots = x.split('/');
  return slots.length === 4 && slots.every((slot) => /^[a-z][a-z0-9-]*$/.test(slot)) && isKind(slots[1]!);
}
/** The `iso-date` text form (L19a): `YYYY-MM-DD` and a real calendar date. */
export function isIsoDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match === null) return false;
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}
export function isBand(x: number): x is Band {
  return (BANDS as readonly number[]).includes(x);
}

/** The field type spelled by a run of words: `text`, or `list of text`. */
export function fieldTypeOf(words: readonly string[]): FieldType | undefined {
  const first = words[0];
  const third = words[2];
  if (words.length === 1 && first !== undefined && isValueType(first)) return first;
  if (words.length === 3 && first === 'list' && words[1] === 'of' && third !== undefined && isValueType(third))
    return `list of ${third}`;
  return undefined;
}

/** Attribution of exit evidence against the owning actor(s) of a work record (`inventarch/ia#156`). */
export type EvidenceAttribution = 'self' | 'other' | 'unknown';

export interface EvidenceAttributionInput {
  readonly owners: readonly (string | undefined)[];
  readonly ownerAgents: readonly (string | undefined)[];
  readonly hasUnresolvedOwnerAgent?: boolean | undefined;
  readonly evaluator?: string | undefined;
  readonly actor?: string | undefined;
}

function normalizedActorToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** Canonical, short-name and `@agent <name>` tokens (lowercased) that identify an agent record. */
export function agentMatchTokens(identity: string): readonly string[] {
  const trimmed = identity.trim().toLowerCase();
  if (trimmed.length === 0) return [];
  const slash = trimmed.lastIndexOf('/');
  const name = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const tokens = [trimmed];
  if (name.length > 0 && name !== trimmed) {
    tokens.push(name, `@agent ${name}`);
  } else if (name.length > 0) {
    tokens.push(`@agent ${name}`);
  }
  return tokens;
}

/**
 * Shared attribution classifier for exit evidence (`@inventarch/runtime` and `@inventarch/compliance`).
 *
 * Returns:
 * - `'self'` when the trimmed evaluator (or actor when evaluator is missing/blank) matches any known `work.owner` or
 *   `work.owner-agent` (canonical identity, short name, or `@agent <name>`, case-insensitively);
 * - `'unknown'` when `evidence.evaluator` is missing/blank, any declared `work.owner-agent` failed to resolve in scope,
 *   or no owner or owner-agent was declared to verify independence against;
 * - `'other'` only when a nonblank `evidence.evaluator` was compared against at least one known owner or owner-agent
 *   and matched none of them.
 */
export function classifyEvidenceAttribution(input: EvidenceAttributionInput): EvidenceAttribution {
  const selfTokens = new Set<string>();
  for (const owner of input.owners) {
    const token = normalizedActorToken(owner);
    if (token !== undefined) selfTokens.add(token);
  }
  for (const agent of input.ownerAgents) {
    if (agent === undefined) continue;
    for (const token of agentMatchTokens(agent)) selfTokens.add(token);
  }
  const evaluator = normalizedActorToken(input.evaluator);
  const actor = normalizedActorToken(input.actor);
  if (evaluator !== undefined) {
    if (selfTokens.has(evaluator)) return 'self';
  } else if (actor !== undefined && selfTokens.has(actor)) {
    return 'self';
  }
  if (evaluator === undefined) return 'unknown';
  if (input.hasUnresolvedOwnerAgent === true) return 'unknown';
  if (selfTokens.size === 0) return 'unknown';
  return 'other';
}
