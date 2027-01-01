import type { Phase } from '@inventarch/language';
import { GraphUsageError, cell, effectiveSeverity, selectors, variants } from '@inventarch/graph';
import type { ReadHandle, Scope } from '@inventarch/db';
import { contradictions } from './activation.js';
import { prepareCoordinate } from './coordinate.js';
import type { PreparedCoordinate } from './coordinate.js';
import { boundedMentions, mentionIndex, resolveMention, subjectMention } from './mentions.js';
import { createMaturityEvaluator } from './maturity.js';
import { clausesOf, purposeOf, recordText } from './render.js';
import type { ContextOptions, ContextRequest, Entry, Omission, Refusal } from './types.js';
import { freeze } from './types.js';
import { RuntimeError } from './errors.js';

export interface Candidate {
  readonly entry: Entry;
  readonly blocking: boolean;
}
export interface Collected {
  readonly scope: Scope;
  readonly coordinate: PreparedCoordinate;
  readonly candidates: readonly Candidate[];
  readonly omitted: readonly Omission[];
  /** The request's text as it was read once and bounded: every later stage uses this value, never the request's own. */
  readonly text: string;
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export function entryOrder(a: Entry, b: Entry): number {
  return (
    a.step - b.step ||
    (a.step >= 4 ? b.score - a.score : 0) ||
    b.band - a.band ||
    compare(a.identity, b.identity) ||
    compare(a.address, b.address)
  );
}
export function collect(handle: ReadHandle, request: ContextRequest, options: ContextOptions): Collected | Refusal {
  // The request is read once: an in-process caller's request cannot offer one value to a check and another later.
  const text: unknown = request.text,
    within: unknown = request.within,
    revision = request.revision;
  if (typeof within !== 'string' || within.length === 0)
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  // The token first, even when the coordinate is incomplete, so an evicted token answers its own refusal whatever the
  // text. Its check costs what it costs any request.
  handle.snapshot({ within, ...(revision === undefined ? {} : { revision }) });
  // The bounds (R06), before the text is classified, a scope resolved or the text searched, and before an incomplete
  // coordinate: its length, then its mentions.
  const found = boundedMentions(text);
  const coordinate = prepareCoordinate(text as string, request.coordinate, options),
    values = coordinate.values;
  const missing = ['phase', 'primitive'].filter((axis) => values[axis as 'phase' | 'primitive'] === undefined);
  if (missing.length > 0)
    return freeze({
      ok: false,
      code: 'coordinate-incomplete',
      escalation: 'coordinate-incomplete',
      message: `Declare ${missing.join(', ')} on the request`,
      missing,
    });
  const scope = handle.resolveScope({
    within,
    phase: values.phase as Phase,
    ...(revision === undefined ? {} : { revision }),
  });
  const nodes = handle.records({ within: scope.token }),
    hits = handle.search(text as string, { within: scope.token });
  const textScores = new Map(hits.map((hit) => [hit.identity, hit.score])),
    maximum = Math.max(0, ...hits.map((hit) => hit.score));
  const candidates: Candidate[] = [],
    omitted: Omission[] = [],
    mentioned = new Map<string, string>();
  // The subject, read once too, after the token, the bounds and the coordinate: a request they refuse never reads it.
  const subject = request.subject;
  const references = [...(subject === undefined ? [] : [subjectMention(subject)]), ...found];
  // Built only for a request that names a subject or holds a mention: plain prose resolves nothing.
  const index = references.length === 0 ? undefined : mentionIndex(nodes);
  const maturityEvaluator = createMaturityEvaluator(handle, {
    ...(within === undefined ? {} : { within }),
    includeRuntimeObservations: true,
  });
  for (const mention of index === undefined ? [] : references) {
    const resolved = resolveMention(handle, scope.token, index!, mention);
    if ('detail' in resolved) omitted.push({ address: mention.address, reason: 'unresolved', detail: resolved.detail });
    else mentioned.set(resolved.node.identity, mention.address);
  }
  for (const node of nodes) {
    const match = selectors(node, values);
    if (match.status === 'disqualified') {
      omitted.push({ address: node.identity, reason: 'disqualified', detail: contradictions(node, values) });
      continue;
    }
    const selected = variants(node, values);
    if (selected.diagnostics.length > 0)
      throw new GraphUsageError('IA-GRAPH-VARIANT-AMBIGUOUS', selected.diagnostics[0]!.message);
    const clauses = clausesOf(node, selected.selected),
      selectedCell = cell(node, values),
      assessed = maturityEvaluator.assess(node);
    const base = {
      identity: node.identity,
      kind: node.kind,
      band: node.band,
      ...(assessed === undefined ? {} : { maturity: assessed.maturity }),
      ...(assessed?.selfRatified === true ? { selfRatified: true } : {}),
    };
    let delivered = false;
    if (selectedCell !== undefined) {
      const value = selectedCell.cell,
        purpose = options.purpose === true ? purposeOf(node) : undefined;
      candidates.push({
        blocking: false,
        entry: {
          ...base,
          address: `${node.identity}#${value.phase}/${value.primitive}`,
          step: selectedCell.kind === 'exact' ? 1 : 2,
          score: 0,
          why:
            selectedCell.kind === 'exact'
              ? 'Exact phase/primitive cell'
              : 'Primary cell fallback for the requested phase',
          text: value.text,
          citations: [{ path: node.source.path, ...value.span }],
          ...(value.condition === undefined ? {} : { condition: value.condition }),
          ...(purpose === undefined ? {} : { purpose }),
        },
      });
      delivered = true;
    }
    if (node.kind === 'governance') {
      const severity = effectiveSeverity(node.dimensions, values);
      candidates.push({
        blocking: severity === 'blocking',
        entry: {
          ...base,
          address: node.identity,
          step: 3,
          score: 0,
          why: 'Applicable governance with maximum-specificity obligations',
          ...(severity === undefined ? {} : { severity }),
          text: recordText(node, values, clauses),
          clauses,
          citations: [node.source, ...clauses.map((clause) => clause.citation)],
        },
      });
      delivered = true;
    }
    if (delivered) continue;
    const score = match.specificity + (maximum === 0 ? 0 : (textScores.get(node.identity) ?? 0) / maximum);
    const step =
      match.status === 'matched' ? 4 : mentioned.has(node.identity) ? 5 : textScores.has(node.identity) ? 6 : undefined;
    if (step === undefined) continue;
    candidates.push({
      blocking: false,
      entry: {
        ...base,
        address: node.identity,
        step,
        score,
        why:
          step === 4
            ? `Satisfied selector group (${match.specificity} terms)`
            : step === 5
              ? `Resolved subject or mention: ${mentioned.get(node.identity)}`
              : 'Scoped topical text match',
        text: recordText(node, values, clauses),
        citations: [node.source],
        ...(clauses.length === 0 ? {} : { clauses }),
      },
    });
  }
  candidates.sort((a, b) => entryOrder(a.entry, b.entry));
  const uniqueOmissions = [...new Map(omitted.map((item) => [JSON.stringify(item), item])).values()];
  return { scope, coordinate, candidates, omitted: uniqueOmissions, text: text as string };
}
