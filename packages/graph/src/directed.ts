import { INVERSE_OF } from '@inventarch/language';
import type { Predicate, Term } from '@inventarch/language';
import { snapshot } from './immutable.js';
import { admitEdge } from './load.js';
import { compare, stableSerialize } from './revision.js';
import type { Edge, EdgeAssertion, Graph, Node } from './types.js';

interface DirectedRowBase {
  /** The side the viewed record reads the row from: `out` when it is the active source, `in` when the active target. */
  readonly direction: 'out' | 'in';
  /** The other endpoint, always an admitted winner: a dangling or consent-refused assertion is a finding, not a row. */
  readonly counterpart: string;
  /** The record whose text states the row: the viewed record or its counterpart. */
  readonly declaredOn: string;
  /** Where `declaredOn` states it: the assertion's lines, or the line of the field holding the ref. */
  readonly source: EdgeAssertion['source'];
}
/**
 * G06b: one edge assertion read from one endpoint. `edge` is the declaration of the viewed record itself, in the verb
 * its author wrote; `inverse` is the counterpart's declaration read from this side in the kernel's spelling for it,
 * the active predicate at the source and its `INVERSE_OF` spelling at the target. Only `edge` rows are declared.
 */
export interface DirectedEdgeRow extends DirectedRowBase {
  readonly kind: 'edge' | 'inverse';
  /** True exactly for `inverse`: a view over the counterpart's declaration, never authoritative over it. */
  readonly derived: boolean;
  readonly predicate: Predicate;
  readonly spelling: string;
  /** Which active endpoint declared the assertion, whichever side reads it: `declared by source` or `by target`. */
  readonly declaredBy: 'source' | 'target';
  /** The edge's fragment, on the record its declaration references: an `edge` row's counterpart, an `inverse` row's own record. */
  readonly fragment?: string;
  readonly condition?: readonly Term[];
}
/** G06b: one G06a typed field reference read from one end; `field` is the holder's field path, `declaredOn` the holder. */
export interface DirectedFieldRow extends DirectedRowBase {
  readonly kind: 'field-ref';
  readonly derived: true;
  readonly field: string;
}
export type DirectedRow = DirectedEdgeRow | DirectedFieldRow;
/** G06d: one edge row and the record whose side it is read from. */
export interface StatedRow {
  readonly viewed: string;
  readonly row: DirectedEdgeRow;
}

const KINDS: readonly DirectedRow['kind'][] = ['edge', 'inverse', 'field-ref'];
const DIRECTIONS: readonly DirectedRow['direction'][] = ['out', 'in'];
const rowOrder = (a: DirectedRow, b: DirectedRow): number =>
  KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
  DIRECTIONS.indexOf(a.direction) - DIRECTIONS.indexOf(b.direction) ||
  compare('predicate' in a ? a.predicate : a.field, 'predicate' in b ? b.predicate : b.field) ||
  compare(a.counterpart, b.counterpart) ||
  compare(a.declaredOn, b.declaredOn) ||
  compare(a.source.path, b.source.path) ||
  a.source.line - b.source.line ||
  compare(stableSerialize(a), stableSerialize(b));

/** `assertion` of `edge` read from the end that stands on its `direction` side, `counterpart` at the other. */
const edgeRow = (
  edge: Pick<Edge, 'predicate' | 'fragment' | 'condition'>,
  assertion: EdgeAssertion,
  direction: 'out' | 'in',
  counterpart: string,
): DirectedEdgeRow => {
  // An author always stands at the active endpoint its spelling names: `out` at the source, `in` at the target.
  const declared = assertion.direction === direction;
  return {
    kind: declared ? 'edge' : 'inverse',
    derived: !declared,
    direction,
    predicate: edge.predicate,
    spelling: declared ? assertion.spelling : direction === 'out' ? edge.predicate : INVERSE_OF.get(edge.predicate)!,
    declaredBy: assertion.direction === 'out' ? 'source' : 'target',
    declaredOn: assertion.author,
    counterpart,
    source: assertion.source,
    ...(edge.fragment === undefined ? {} : { fragment: edge.fragment }),
    ...(edge.condition === undefined ? {} : { condition: edge.condition }),
  };
};

/**
 * G06d: the edge rows `occurrence` states to the winners the graph holds, each read from both of its ends as G06b reads an
 * admitted assertion, in the order its text states them. The graph need not hold `occurrence`: it can hold another one of
 * that identity, or none. Its edges are admitted as on load, so a missing, ambiguous or refused one (G07) gives no row,
 * and none does where the graph's registry does not register the occurrence's word as its system's.
 */
export function statedRows(graph: Graph, occurrence: Node): readonly StatedRow[] {
  const author = occurrence.identity;
  if (graph.registry.registrations.get(occurrence.discriminator)?.system !== occurrence.system)
    return Object.freeze([]);
  return Object.freeze(
    occurrence.edges.flatMap((edge): StatedRow[] => {
      const { resolved, refusal } = admitEdge(occurrence, edge, graph);
      if (!resolved.ok || refusal !== undefined) return [];
      const { reference, direction, spelling, span } = edge,
        target = resolved.identity,
        source = Object.freeze({ path: occurrence.source.path, ...span }),
        assertion: EdgeAssertion = { author, direction, spelling, reference, source };
      // Every part of a row is new or, as the condition of a graph's node is, frozen already, so nothing is copied to
      // freeze it.
      const from = (viewed: string, side: 'out' | 'in', counterpart: string): StatedRow =>
        Object.freeze({ viewed, row: Object.freeze(edgeRow(edge, assertion, side, counterpart)) });
      return [from(author, direction, target), from(target, direction === 'out' ? 'in' : 'out', author)];
    }),
  );
}

/**
 * G06b: every row the graph holds at `identity`, read from its side. Each assertion of an edge it is an endpoint of
 * gives one row per side it occupies (both sides of a self-relation), so an edge asserted from both ends keeps both
 * declarations; each G06a field reference it holds or is named by gives one `field-ref` row. Derived on read from the
 * load-time `out`, `in`, `referencesFrom` and `referencedBy` indexes, so no call scans the graph; it adds no index,
 * diagnostic or revision input. An identity that is not an admitted winner has no rows.
 */
export function directedView(graph: Graph, identity: string): readonly DirectedRow[] {
  const rows: DirectedRow[] = [];
  const read = (edge: Edge, direction: 'out' | 'in'): void => {
    const counterpart = direction === 'out' ? edge.to : edge.from;
    if (counterpart === null) return;
    for (const assertion of edge.assertions) rows.push(edgeRow(edge, assertion, direction, counterpart));
  };
  if (graph.nodes.has(identity)) {
    for (const edges of graph.out.get(identity)?.values() ?? []) for (const edge of edges) read(edge, 'out');
    for (const edges of graph.in.get(identity)?.values() ?? []) for (const edge of edges) read(edge, 'in');
    for (const reference of graph.referencesFrom.get(identity) ?? [])
      rows.push({
        kind: 'field-ref',
        derived: true,
        direction: 'out',
        field: reference.field,
        counterpart: reference.to,
        declaredOn: identity,
        source: reference.source,
      });
    for (const reference of graph.referencedBy.get(identity) ?? [])
      rows.push({
        kind: 'field-ref',
        derived: true,
        direction: 'in',
        field: reference.field,
        counterpart: reference.from,
        declaredOn: reference.from,
        source: reference.source,
      });
  }
  return snapshot(rows.sort(rowOrder));
}
