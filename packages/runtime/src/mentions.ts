import { KINDS } from '@inventarch/language';
import type { EdgeReference } from '@inventarch/language';
import type { Node } from '@inventarch/graph';
import type { ReadHandle } from '@inventarch/db';
import { RuntimeError } from './errors.js';
import { fragmentText } from './locator.js';

interface Mention {
  readonly address: string;
  readonly reference?: EdgeReference;
  readonly kind?: string;
  readonly name?: string;
  readonly fragment?: string;
}
const SIGIL = /^@([a-z][a-z0-9-]*)\s+("(?:\\.|[^"\\])*"|[^\s#]+)(?:#([^\s]+))?$/i;
/**
 * A typed reference's fields as resolution reads them, read once into a plain copy, so the address, the remembered
 * answer and the lookup all see the same values; a reference of another kind is kept as given, and its lookup refuses.
 */
function typedReference(subject: EdgeReference): EdgeReference {
  const kind = subject.kind,
    fragment = subject.fragment,
    at = fragment === undefined ? {} : { fragment };
  if (kind === 'identity') return { kind, identity: subject.identity, ...at };
  if (kind === 'ref') return { kind, discriminator: subject.discriminator, name: subject.name, ...at };
  return subject;
}
export function subjectMention(subject: string | EdgeReference): Mention {
  if (typeof subject !== 'string') {
    const reference = typedReference(subject);
    return {
      address: reference.kind === 'identity' ? reference.identity : `@${reference.discriminator} ${reference.name}`,
      reference,
    };
  }
  const sigil = SIGIL.exec(subject);
  if (sigil !== null) {
    let name = sigil[2]!;
    if (name.startsWith('"'))
      try {
        name = JSON.parse(name) as string;
      } catch {
        return { address: subject };
      }
    return {
      address: subject,
      reference: {
        kind: 'ref',
        discriminator: sigil[1]!.toLowerCase(),
        name,
        ...(sigil[3] === undefined ? {} : { fragment: sigil[3] }),
      },
    };
  }
  const [base = '', fragment] = subject.split('#'),
    pieces = base.split('/');
  if (pieces.length === 4)
    return {
      address: subject,
      reference: { kind: 'identity', identity: base, ...(fragment === undefined ? {} : { fragment }) },
    };
  return {
    address: subject,
    ...(pieces.length === 2 ? { kind: pieces[0]!, name: pieces[1]! } : { name: base }),
    ...(fragment === undefined ? {} : { fragment }),
  };
}
/**
 * The most UTF-16 code units a context or select request's text may hold. The lifecycle profiles admit a prompt of up to
 * 256 KiB of UTF-8, and no text has more UTF-16 code units than UTF-8 bytes, so no prompt they admit is refused here.
 */
export const REQUEST_TEXT_LIMIT = 262_144;
/** The most mentions a request's text may hold once overlapping matches are resolved; one more refuses. */
export const MENTION_LIMIT = 4_096;
const KIND_WORDS = KINDS.join('|');
/** `@<word> <name>` or `@<word> "<quoted name>"`, with an optional fragment; every start is an `@`. */
const SIGIL_MENTION = /@[a-z][a-z0-9-]*\s+(?:"(?:\\.|[^"\\])*"|[a-z0-9][a-z0-9_-]*)(?:#[a-z0-9/-]+)?/gi;
/** `<kind>/<name>` standing alone, with an optional fragment; every start opens a run the lookbehind admits. */
const KIND_MENTION = new RegExp(`(?<![a-z0-9/-])(?:${KIND_WORDS})/[a-z0-9-]+(?:#[a-z0-9/-]+)?(?![a-z0-9/-])`, 'gi');
/** What follows the system of an identity mention, `/<kind>/<word>/<name>` and an optional fragment, read in place. */
const IDENTITY_TAIL = new RegExp(`/(?:${KIND_WORDS})/[a-z0-9-]+/[a-z0-9-]+(?:#[a-z0-9/-]+)?`, 'iy');
const inSystem = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x2d;
const inWord = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
/** A match's place in the text: `start` inclusive, `end` exclusive. */
export interface Span {
  readonly start: number;
  readonly end: number;
}
/**
 * The identity mentions `\b<system>/<kind>/<word>/<name>[#fragment]` (case-insensitive) in one pass. Every start inside
 * one run of system characters (`[a-z0-9-]`) ends its system where the run ends, so all of them match alike from there:
 * only the run's first word boundary, the start a regular expression would try first, is tried, and no run is read twice.
 */
function* identitySpans(text: string): Generator<Span> {
  let at = 0;
  while (at < text.length) {
    let start = at;
    while (start < text.length && !inSystem(text.charCodeAt(start))) start++;
    if (start === text.length) return;
    let end = start;
    while (end < text.length && inSystem(text.charCodeAt(end))) end++;
    let first = -1;
    for (let p = start; p < end && first === -1; p++)
      if ((p > 0 && inWord(text.charCodeAt(p - 1))) !== inWord(text.charCodeAt(p))) first = p;
    if (first !== -1 && text.charCodeAt(end) === 0x2f) {
      IDENTITY_TAIL.lastIndex = end;
      const tail = IDENTITY_TAIL.exec(text);
      if (tail !== null) {
        yield { start: first, end: end + tail[0].length };
        at = end + tail[0].length;
        continue;
      }
    }
    at = end;
  }
}
function* matchSpans(pattern: RegExp, text: string): Generator<Span> {
  for (const match of text.matchAll(pattern)) yield { start: match.index, end: match.index + match[0].length };
}
/**
 * The spans already kept, in order and disjoint, with each of `found` (one pattern's matches, in order and disjoint)
 * that overlaps none of them, merged in order: one pass over both, so no match is compared with every earlier one.
 */
export function admit(kept: readonly Span[], found: Iterable<Span>): Span[] {
  const merged: Span[] = [];
  let next = 0;
  for (const span of found) {
    while (next < kept.length && kept[next]!.end <= span.start) merged.push(kept[next++]!);
    if (next < kept.length && kept[next]!.start < span.end) continue;
    merged.push(span);
    if (merged.length + kept.length - next > MENTION_LIMIT)
      throw new RuntimeError(
        'IA-RUNTIME-REQUEST-INVALID',
        `Request text holds more than ${MENTION_LIMIT} mentions; send at most ${MENTION_LIMIT}`,
      );
  }
  while (next < kept.length) merged.push(kept[next++]!);
  return merged;
}
/**
 * The mentions in a request's text, in order: sigils first, then identities, then kind/name pairs, a later match kept
 * only where it overlaps no earlier one. The scan is linear in the text and refuses more than `MENTION_LIMIT` mentions.
 */
export function mentions(text: string): readonly Mention[] {
  let kept = admit([], matchSpans(SIGIL_MENTION, text));
  kept = admit(kept, identitySpans(text));
  kept = admit(kept, matchSpans(KIND_MENTION, text));
  return kept.map((span) => subjectMention(text.slice(span.start, span.end)));
}
/**
 * The mentions of a request's text once the text is known to be within the request bounds (R06): a string of at most
 * `REQUEST_TEXT_LIMIT` UTF-16 code units holding at most `MENTION_LIMIT` mentions. Anything else refuses
 * IA-RUNTIME-REQUEST-INVALID with a message that states the limit. `collect` checks every context and select request's
 * text with it, and a lifecycle host checks a prompt with it before it asks for context.
 */
export function boundedMentions(text: unknown): readonly Mention[] {
  return mentionsWithin(text);
}
/** Whether a request's text is within the request bounds (R06), refusing as `boundedMentions` does; it returns nothing. */
export function checkRequestText(text: unknown): void {
  mentionsWithin(text);
}
function mentionsWithin(text: unknown): readonly Mention[] {
  if (typeof text !== 'string') throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Request text must be a string');
  if (text.length > REQUEST_TEXT_LIMIT)
    throw new RuntimeError(
      'IA-RUNTIME-REQUEST-INVALID',
      `Request text holds ${text.length} UTF-16 code units; send at most ${REQUEST_TEXT_LIMIT}`,
    );
  return mentions(text);
}
/**
 * The records a request's mentions resolve among, by name and lower-cased display name and by identity, read once, and
 * each mention's answer once it is known, so a mention repeated, or spelled in another case, is not resolved again.
 */
export interface MentionIndex {
  readonly named: ReadonlyMap<string, readonly Node[]>;
  readonly identities: ReadonlyMap<string, Node>;
  readonly answers: Map<string, ReturnType<typeof resolveMention>>;
  /** Each kind and lower-cased name's one record, or why there is none, whatever fragment a mention of it asks for. */
  readonly byName: Map<string, { readonly identity: string } | { readonly detail: string }>;
}
export function mentionIndex(nodes: readonly Node[]): MentionIndex {
  const named = new Map<string, Node[]>(),
    identities = new Map<string, Node>();
  for (const node of nodes) {
    if (!identities.has(node.identity)) identities.set(node.identity, node);
    for (const key of new Set([node.name, node.displayName.toLowerCase()])) {
      const list = named.get(key);
      if (list === undefined) named.set(key, [node]);
      else list.push(node);
    }
  }
  return { named, identities, answers: new Map(), byName: new Map() };
}
/**
 * What decides a mention's answer, and nothing else: an identity and its fragment; a sigil's word, its name lower-cased
 * as resolution reads it, and its fragment; or a kind, a lower-cased name and a fragment. A typed reference of any other
 * shape is not remembered, and is resolved each time.
 */
function answerKey(mention: Mention): string | undefined {
  const reference = mention.reference;
  if (reference === undefined)
    return JSON.stringify(['n', mention.kind ?? null, mention.name?.toLowerCase() ?? null, mention.fragment ?? null]);
  const fragment: unknown = reference.fragment;
  if (fragment !== undefined && typeof fragment !== 'string') return undefined;
  if (reference.kind === 'identity')
    return typeof reference.identity === 'string'
      ? JSON.stringify(['i', reference.identity, fragment ?? null])
      : undefined;
  if (reference.kind === 'ref')
    return typeof reference.discriminator === 'string' && typeof reference.name === 'string'
      ? JSON.stringify(['r', reference.discriminator, reference.name.toLowerCase(), fragment ?? null])
      : undefined;
  return undefined;
}
export function resolveMention(
  handle: ReadHandle,
  within: string,
  index: MentionIndex,
  mention: Mention,
): { readonly node: Node; readonly fragment?: string } | { readonly detail: string } {
  const key = answerKey(mention);
  if (key === undefined) return resolveOnce(handle, within, index, mention);
  const known = index.answers.get(key);
  if (known !== undefined) return known;
  const answer = resolveOnce(handle, within, index, mention);
  index.answers.set(key, answer);
  return answer;
}
function resolveOnce(
  handle: ReadHandle,
  within: string,
  index: MentionIndex,
  mention: Mention,
): { readonly node: Node; readonly fragment?: string } | { readonly detail: string } {
  let identity: string,
    fragment = mention.fragment;
  if (mention.reference !== undefined) {
    const result = handle.resolve(mention.reference, { within });
    if (!result.ok) return { detail: result.code };
    identity = result.identity;
    fragment = result.fragment;
  } else {
    const name = mention.name?.toLowerCase(),
      nameKey = JSON.stringify([mention.kind ?? null, name ?? null]);
    let named = index.byName.get(nameKey);
    if (named === undefined) {
      const matches = (name === undefined ? [] : (index.named.get(name) ?? [])).filter(
        (n) => mention.kind === undefined || n.kind === mention.kind,
      );
      named =
        matches.length === 1
          ? { identity: matches[0]!.identity }
          : { detail: matches.length === 0 ? 'IA-GRAPH-TARGET-MISSING' : 'IA-GRAPH-TARGET-AMBIGUOUS' };
      index.byName.set(nameKey, named);
    }
    if ('detail' in named) return { detail: named.detail };
    identity = named.identity;
  }
  const node = index.identities.get(identity)!;
  if (fragment !== undefined && fragmentText(node, fragment) === undefined)
    return { detail: `No cell or requirement fragment '${fragment}'` };
  return { node, ...(fragment === undefined ? {} : { fragment }) };
}
