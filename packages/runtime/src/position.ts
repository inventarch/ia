import { PHASES, SEVERITIES, SHAPE_ROWS } from '@inventarch/language';
import type { Band, Kind, Lane, Phase, Predicate } from '@inventarch/language';
import { conditionHolds, digest, effectiveSeverity, laneOf, reaches } from '@inventarch/graph';
import type { ClaimMatch, DirectedEdgeRow, DirectedRow, Node } from '@inventarch/graph';
import type { ReadHandle, SeatResolution } from '@inventarch/db';
import { activationAt } from './activation.js';
import type { Activation } from './activation.js';
import { RuntimeError } from './errors.js';
import { fragmentText } from './locator.js';
import { rootWorkspace } from './mandate-modes.js';
import { statedText } from './render.js';
import { SCOPE_KEY_CAPS, normalizeScopeKey, resolveScopeKey } from './scope-key.js';
import type { ResolvedScopeKey, ResolvedSeat, ScopeKey } from './scope-key.js';
import { freeze } from './types.js';
import { atKeyPhase, keyPhaseRead } from './key-phase.js';
import { writeStamp } from './plain-format.js';
import {
  boundWorkspacePurposeView,
  hasPurposeSurface,
  projectWorkKind,
  projectWorkspacePurpose,
} from './workspace-purpose.js';
import type { WorkKindView, WorkspacePurposeView } from './workspace-purpose.js';
import {
  buildSeatedWorkContext,
  resolveCapabilityWorkKind,
  resolveWorkKindSeat,
  validateWorkKindSelector,
} from './work-context.js';
import type { SeatedWorkContext } from './work-context.js';

/**
 * The position body: body(K), with its bound, order keys, quantification and traversal (SPEC R15 and R17). `position`
 * returns it with its digest and the host note (R16).
 *
 * One scope key, resolved through one scope token, gives one body: the seat, the composition one level from it at cost
 * 0, the seeds the shape's kind or lane focus picks from it, the records reached by hops along the shape's predicate
 * focus, the blocking governance reserved outside the budget, the loaded set cut at the budget, the pointers and their
 * tallies, the rules and playbooks that apply by word to the loaded and reserved records and their playbooks' cells
 * (R17), the mandates that govern the seat, the frontier one hop past the loaded set, the unknowns, the counts and the
 * two widening keys.
 * It is a pure function of the key and the admitted records the token reads, a token bound to another phase than the
 * key's read at the key's, and only a whole-workspace token (db PT5) also reads the admission findings it alone may
 * disclose: no root path, token, time, request text or capture state enters it, and nothing is written. Record bodies
 * are never in it, only the cells delivered; `ia read` fetches a body on demand. A record at runtime placement (band 0)
 * is never entered, listed, tallied or reached through (runtime-band evidence is admitted below authored and must not
 * move what agents are given), and the body's revision is the authored revision (db `Snapshot.authoredRevision`), which
 * no runtime-band source moves. The database's seat and root decisions and admission's findings still read every
 * placement (R15, R16).
 */

/** One way an entry was first reached: a row, a field reference, or one of the composition classes (R15). */
export type PositionVia =
  /** One directed-view edge row read from `from`'s side, as the record that states it spelled it (G06b). */
  | {
      readonly by: 'row';
      readonly from: string;
      readonly predicate: Predicate;
      readonly spelling: string;
      readonly declaredBy: 'source' | 'target';
    }
  /** A typed field reference read from `from`'s side: `out` when `from` holds `field`, `in` when the entry does. */
  | { readonly by: 'field'; readonly from: string; readonly field: string; readonly direction: 'out' | 'in' }
  /** Capture membership at a workspace seat: the entry was captured under `root`, which the workspace declares. */
  | { readonly by: 'membership'; readonly root: string }
  /** Word membership at a @system seat: `system` registers the entry's word. */
  | { readonly by: 'word'; readonly system: string }
  /** A claimant of a location seat, with each of its selections that selects the path (graph G06c). */
  | { readonly by: 'claim'; readonly matches: readonly ClaimMatch[] }
  /**
   * The record a location seat is declared at, and the rule that declares it (db D02b); for a root several workspaces
   * share, `shared`, each of its declarers.
   */
  | { readonly by: 'declared-at'; readonly rule: 'system' | 'root' | 'shared' | 'repository' }
  /**
   * A field match, not a row: the entry's `subject.subject-word` names the word, or its
   * `subject.subject-kind` the kind, of a record. It costs no hop and claims no relation or consent (R17).
   */
  | { readonly by: 'subject'; readonly label: 'field match, not a row'; readonly matches: readonly SubjectMatch[] };
/** One subject field a rule or playbook states that the word or kind of a record answers (R17). */
export interface SubjectMatch {
  readonly field: 'subject.subject-word' | 'subject.subject-kind';
  /** The word or kind the field states. */
  readonly value: string;
  /**
   * The first record of that word or kind: in `loaded` order, then `rules` order, for an applies-by-word entry, and
   * among the candidates, the seat first and then by identity, for a rule reserved by word.
   */
  readonly record: string;
}
/** The pointer 9-tuple: (id, word, kind, lane, owner system, steward, band, hop, reaching row/field). */
export interface PositionRecord {
  readonly identity: string;
  readonly word: string;
  readonly kind: Kind;
  readonly lane: Lane;
  /** The owner system, the system that registers the record's word. */
  readonly system: string;
  /** The `head.steward` of the owner system's @system record, when the scope admits that record and it names one. */
  readonly steward?: string;
  readonly band: Band;
  /**
   * 0 for the seat, the seeds, a composition record no hop reaches, a mandate and a field match; else the hop that
   * first reached it (a composition record a hop reaches included), or for a pointer read from a loaded record, that
   * record's hop.
   */
  readonly hop: number;
  /** Absent for the seat; the first row that reached a hop-reached record, else its composition class. */
  readonly via?: PositionVia;
}
/** A loaded or reserved record: the tuple and the per-record digest (graph G13) of the occurrence the scope admits. */
export interface LoadedRecord extends PositionRecord {
  readonly digest: string;
  /**
   * Present only when the record's selectors leave it undecided at the key's coordinate (an axis they name, such as
   * move or artifact-set, is unbound): the undecided groups, `axis is value and ...`, joined by `or`. A record without
   * it applies at the coordinate. The seat's loaded entry, which the key names, is never tested and never carries it.
   * A delivered record's tuple, band and digest are those of the occurrence delivered at the key's phase.
   */
  readonly activation?: string;
}
/** A reserved rule: a loaded record, `activation` marking one whose selectors leave it undecided at the coordinate. */
export interface RuleRecord extends LoadedRecord {}
/**
 * A record left out because its activation contradicts the key's coordinate, or because the view at the key's phase
 * does not admit it, as `ia context` leaves it out: a blocking rule `rules` would reserve, a record `loaded` would
 * hold, or a rule or playbook that would apply by word.
 */
export interface OmittedRule {
  readonly identity: string;
  /** The record's word, as the pointer tuple names it. */
  readonly word: string;
  /**
   * The contradictory terms, `axis is value, request is other`, joined by `; `; or, for a record whose own activation
   * admits the coordinate but which the view at the key's phase does not admit, `not admitted at phase <phase>`.
   */
  readonly detail: string;
}
/** The loaded entry of a seat that is no record: a location, or a workspace seat no record declares (`''`). */
export interface LoadedPlace {
  readonly path: string;
  /** Under a root several workspaces share (db D02b `shared`): every declarer, in identity order. */
  readonly declarers?: readonly string[];
}
export type LoadedEntry = LoadedRecord | LoadedPlace;
export interface PositionPointer extends PositionRecord {
  readonly via: PositionVia;
  /** For a record outside the seat's closure, never entered: the @workspace whose declared root holds it, if any. */
  readonly workspace?: string;
}
/** The pointers past the listed ones, per (word, owner system). */
export interface PointerTally {
  readonly system: string;
  readonly word: string;
  readonly steward?: string;
  readonly count: number;
}
/**
 * An applies-by-word entry (R17): a @law, @convention, @principle or @playbook whose
 * subject names the word or kind of a loaded record or of a blocking candidate reserved in `rules`. It is a field
 * match, listed whether or not the record is also loaded or a pointer, and carries the key that seats at it.
 */
export interface AppliesByWord extends PositionRecord {
  readonly via: Extract<PositionVia, { readonly by: 'subject' }>;
  /** (x, H, P, 1, 16, no word): the re-seat key at this entry. */
  readonly reseat: ScopeKey;
  /** As on a loaded record: the groups the entry's activation waits on, when an axis they name is unbound. */
  readonly activation?: string;
}
/**
 * A playbook's cell at (P, the explicit primitive or primitive(H)): the text of its cells at that address, as `ia read <address>` reads it, or,
 * when it has none there, the nearest phase whose cells include that primitive's. The text is that of the occurrence
 * delivered at P, which `ia read`, reading the whole-workspace winner, also reads unless that winner shadows it.
 * `activation` is the playbook's, as on its applies-by-word entry, which may be past the listed ones.
 */
export type PositionCell =
  | {
      readonly playbook: string;
      /** `<identity>#<phase>/<Primitive>`. */
      readonly address: string;
      readonly text: string;
      readonly activation?: string;
    }
  | {
      readonly playbook: string;
      /** The address that has no cell. */
      readonly missing: string;
      /**
       * The nearest phase in the cycle orient, plan, act, learn with a cell of the primitive, a tie going to the phase
       * that order lists first (from learn, orient before act).
       */
      readonly nearest?: Phase;
      readonly message: string;
      readonly activation?: string;
    };
/** The frontier, per (owner system, kind): records one hop past the loaded set, never entered. */
export interface FrontierTally {
  readonly system: string;
  readonly kind: Kind;
  readonly steward?: string;
  readonly count: number;
}
export interface PositionUnknown {
  /**
   * `seat`: the seat's own unknown, or a location no record claims; `sources`: the seat's workspace declares no root,
   * or no workspace holds the seat; `finding`: an admission finding on a loaded record; `unread`: a narrowed scope,
   * which reads no admission finding.
   */
  readonly kind: 'seat' | 'sources' | 'finding' | 'unread';
  /** The record, workspace or path it is about. */
  readonly subject?: string;
  readonly code?: string;
  readonly path?: string;
  readonly line?: number;
  readonly message: string;
}
export interface PositionCounts {
  /** |C0|: the composition inside the seat's closure, after the word filter. */
  readonly composition: number;
  /** |Σ|, the seat included. */
  readonly seeds: number;
  /** |L|, the seat included. */
  readonly loaded: number;
  readonly rules: number;
  /** Every pointer, listed or tallied. */
  readonly pointers: number;
  /** |A|: every applies-by-word entry, listed or tallied. */
  readonly appliesByWord: number;
  readonly frontier: number;
  /** Seeds and reached records the budget left out of `loaded`; each is a pointer. */
  readonly truncatedLoaded: number;
  /** Pointers past the first 48, counted in the tallies. */
  readonly truncatedPointers: number;
  /** Applies-by-word entries past the first 48, counted in their tallies. */
  readonly truncatedAppliesByWord: number;
}
export interface PositionWidening {
  /** (S, H, P, d + 1, n, w); absent at the depth cap. */
  readonly deeper?: ScopeKey;
  /** (x, H, P, 1, 16, no word): seat it at any pointer x; with no seat it is the repository's workspace. */
  readonly reseat: Pick<ScopeKey, 'shape' | 'phase' | 'depth' | 'budget' | 'primitive'>;
}
export interface PositionBody {
  readonly format: 'position-body' | 'ia.position-body.v1';
  readonly formatVersion?: 1;
  /**
   * The authored revision of the view the scope reads (db `Snapshot.authoredRevision`): its graph revision without the
   * sources at runtime placement, so a runtime-band source leaves it unchanged. The format keeps its name; earlier,
   * this was the view's graph revision.
   */
  readonly revision: string;
  readonly key: ScopeKey;
  readonly seat: ResolvedSeat;
  /**
   * The seat first, then the first n of the other seeds and the reached records, in the shape's order, of w only. Only
   * a record whose activation admits the key's coordinate is loaded (R04); one left undecided carries `activation`.
   */
  readonly loaded: readonly LoadedEntry[];
  /**
   * The blocking governance candidates, and the blocking rules that apply by word to a candidate (R17), reserved
   * outside the budget, in the governance order: the candidates of the walk without the word, so w hides none. Only a
   * rule whose activation admits the key's coordinate is listed (R04); one left undecided carries `activation`.
   */
  readonly rules: readonly RuleRecord[];
  /**
   * Every record the body would otherwise deliver that the key's coordinate disqualifies by activation, or that the
   * view at the key's phase does not admit, by identity: a reserved rule, a record that would load and a rule or
   * playbook that would apply by word. A rule or record left out of `rules` or `loaded` is never entered, pointed to or
   * on the frontier.
   */
  readonly omittedRules: readonly OmittedRule[];
  /** The first 48 pointers in the shape's order, of w only. */
  readonly pointers: readonly PositionPointer[];
  readonly pointerTallies: readonly PointerTally[];
  /**
   * The first 48 rules and playbooks outside `rules` that apply by word to a loaded record or a blocking candidate in
   * `rules`, by band ↓, identity ↑, of any word whatever w is. Only one whose activation admits the key's coordinate
   * applies (R04); one left undecided carries `activation`.
   */
  readonly appliesByWord: readonly AppliesByWord[];
  /** The applies-by-word entries past the listed ones, per (word, owner system). */
  readonly appliesByWordTallies: readonly PointerTally[];
  /** The cells at (P, the explicit primitive or primitive(H)) of the first four playbooks that apply by word. */
  readonly cells: readonly PositionCell[];
  /**
   * The @mandate records that claim a location seat or whose `authority.scope` names the seat's workspace, whatever w
   * is.
   */
  readonly mandates: readonly PositionPointer[];
  readonly frontier: readonly FrontierTally[];
  readonly unknowns: readonly PositionUnknown[];
  readonly counts: PositionCounts;
  readonly widening: PositionWidening;
  /**
   * Scoped workspace purpose and admitted `@work-kind` projection when seated on a `@workspace` or `@work-kind`
   * (WIR-4). Omitted when neither `purpose`, `@work-kind`, nor an invalid-revision gate applies, keeping legacy
   * position bodies and digests byte-identical.
   */
  readonly workspacePurpose?: WorkspacePurposeView;
  /** Structured `@work-kind` view when seated directly on an admitted `@work-kind` record (WIR-4). */
  readonly workKind?: WorkKindView;
  /**
   * Seated work-kind packet context (knowledge with standing, keeps, delivery, mandate authority summary, capability
   * availability) when seated on an admitted `@work-kind` whose workspace revision is valid (WIR-9). Strictly omitted
   * for non-work-kind seats so every existing position body and digest stays byte-identical.
   */
  readonly workContext?: SeatedWorkContext;
}
/** Additional non-key selector options for `position()` (WIR-9). */
export interface PositionOptions {
  /** Optional `@work-kind` identity or `<workspace>#<local-id>` shorthand to seat at; mutually exclusive with `seat`. */
  readonly workKind?: string;
}
/** The host note's freshness: the capture `ia capture` last wrote against the authored revision the handle reads. */
export type Freshness = 'current' | 'stale' | 'no-capture';
/**
 * The host note: host state printed beside the body, never digested and never claimed identical across hosts or
 * working trees. Installed state is not reported.
 */
export interface HostNote {
  /** The authored revision of the handle's root view (db `authoredRevision`), which a capture is compared with. */
  readonly revision: string;
  /** The authored revision of the capture at `.ia/work/snapshot/current.json` (db D08a), when there is one. */
  readonly capturedRevision?: string;
  /** The authored revision of the previous root snapshot the handle retains (db D08), when it retains one. */
  readonly previousRevision?: string;
  /**
   * `current` when the capture is at `revision`, `stale` when it is at another, `no-capture` when there is none; a
   * runtime-band source appearing since the capture leaves it as it was, but for the exceptions R16 names.
   */
  readonly freshness: Freshness;
  /** The key used: the partial key completed by normalizeScopeKey, a location as the caller spelled it. */
  readonly key: ScopeKey;
}
/** The two outputs of a position, always printed together and never merged. */
export interface PositionOutput {
  readonly body: PositionBody;
  /** Graph's codec digest of `body`, its canonical JSON text's SHA-256. */
  readonly digest: string;
  readonly hostNote: HostNote;
}

/** p, the listed pointer lines before the tallies (a rendering constant, not a key part). */
const LISTED = 48;
/** c, the playbook cells a body delivers (a rendering constant, not a key part). */
const CELLS = 4;
/** The depth and budget of a re-seat key. */
const RESEAT = { depth: 1, budget: 16 } as const;
/** The words whose subject fields apply them by word (R17). */
const SUBJECT_WORDS: readonly string[] = ['law', 'convention', 'principle', 'playbook'];
const FIELD_MATCH = 'field match, not a row';
const PRIMING: readonly string[] = SHAPE_ROWS.governance.priming;
/** The admission findings that make a loaded record's relations unknown: unresolved references and unconsented rows. */
const FINDINGS: ReadonlySet<string> = new Set([
  'IA-GRAPH-TARGET-MISSING',
  'IA-GRAPH-TARGET-AMBIGUOUS',
  'IA-GRAPH-EDGE-UNCONSENTED',
  'IA-COMP-FIELD-REF-MISSING',
]);
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The index of `value` in `list`, or the list's length for a value it does not hold: after every listed one. */
const rank = (list: readonly string[], value: string | undefined): number => {
  const at = value === undefined ? -1 : list.indexOf(value);
  return at < 0 ? list.length : at;
};

/** How far from the seat a record was first reached, and by what. */
interface Reach {
  readonly hop: number;
  readonly via?: PositionVia;
}
/** A rule or playbook of the closure that states a subject word or kind. */
interface Subject {
  readonly identity: string;
  readonly word?: string;
  readonly kind?: string;
}

/**
 * R16: the position of the partial key `partial` through the scope token `within`: body(K) for the key normalizeScopeKey
 * completes and resolveScopeKey resolves, its digest, and the host note. The key's parts are closed, so request text or
 * a token in it is refused as an unknown part, and nothing text-driven runs; the body reads no capture, and the note
 * reads the handle's capture pair, so writing a capture moves only the note. The note's revisions are authored ones, as
 * the body's is, so a runtime-band source moves neither. Refusals are those of the three steps. A token bound to another
 * phase than the key's is read through its child bound to the key's phase, issued once here for both steps, which then
 * issue nothing more, so the operation issues at most one scope (db D08c).
 */
export function position(
  handle: ReadHandle,
  within: string,
  partial: Partial<ScopeKey> = {},
  options?: PositionOptions,
): PositionOutput {
  let key: ScopeKey;
  let reads: string;
  if (options?.workKind !== undefined) {
    if (partial !== null && typeof partial === 'object' && 'seat' in partial && partial.seat !== undefined) {
      throw new RuntimeError(
        'IA-RUNTIME-REQUEST-INVALID',
        'Cannot specify both seat and workKind; pass one or the other',
        'ia position',
      );
    }
    const selector = validateWorkKindSelector(options.workKind);
    const previewKey = normalizeScopeKey({ ...partial, seat: 'workspace-system/definition/work-kind/pending' });
    reads = atKeyPhase(handle, within, previewKey.phase);
    const seatId = resolveWorkKindSeat(handle, reads, selector);
    key = normalizeScopeKey({ ...partial, seat: seatId });
  } else {
    key = normalizeScopeKey(partial);
    reads = atKeyPhase(handle, within, key.phase);
  }
  const body = positionBody(handle, reads, resolveScopeKey(handle, reads, key));
  const revision = handle.authoredRevision,
    captured = handle.capturedAuthoredRevision,
    previous = handle.previousAuthoredRevision;
  return freeze({
    body,
    digest: digest(body),
    hostNote: {
      revision,
      ...(captured === undefined ? {} : { capturedRevision: captured }),
      ...(previous === undefined ? {} : { previousRevision: previous }),
      freshness: captured === undefined ? 'no-capture' : captured === revision ? 'current' : 'stale',
      key,
    },
  });
}

/**
 * R15: body(K) for the key `resolved` that resolveScopeKey returned for the same scope token `within`. Every read goes
 * through `within`, a token bound to another phase than the key's through its child bound to the key's phase, as
 * resolveScopeKey reads it, and admission findings are read only on a whole-workspace one (db PT5). A missing token, or
 * a seat at runtime placement, is IA-RUNTIME-REQUEST-INVALID, and an unknown, stale or closed token keeps its database
 * code. R17 adds the sections that apply by word, their cells and the mandates, and reserves blocking rules by word too.
 */
export function positionBody(handle: ReadHandle, within: string, resolved: ResolvedScopeKey): PositionBody {
  if (typeof within !== 'string' || within.length === 0)
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  // A record at runtime placement (band 0) is no part of a body: neither the seat's composition, a seed, a hop or
  // waypoint, loaded, reserved, a pointer, tallied nor frontier, and no row or claim of one ranks or reaches another,
  // nor is one the record a location is declared at. A token bound to another phase holds only the records in force
  // there, so walking its own view would never reach a record only the key's phase admits, a blocking one going
  // unreserved and unnamed, and would reach the claims and rows of occurrences delivery never delivers: it is read, as
  // resolveScopeKey reads the seat, through its child bound to the key's phase. A token kept as it is was read once to
  // learn its phase, and that snapshot is the walk's.
  const aligned = keyPhaseRead(handle, within, resolved.key.phase),
    read = { within: aligned.within },
    snapshot = aligned.snapshot ?? handle.snapshot(read),
    records = snapshot.records.filter((node) => node.placement.kind !== 'runtime'),
    nodes = new Map(records.map((node) => [node.identity, node])),
    rootOf = new Map(snapshot.membership.map((row) => [row.identity, row.root])),
    roots = handle.roots(read);
  const { key, seat, resolution, coordinate } = resolved,
    { kinds, lanes, predicates } = coordinate.focus,
    values = coordinate.values,
    seatId = seat.identity,
    word = key.word;
  // Each seat refusal names the one command to run, as a key refusal does (R14): the position without
  // that seat, K0, unless the seat at runtime placement is the one K0 takes, the repository's own @workspace, whether
  // the key names it or not, which K0 refuses alike; then the overview of what the workspace admits.
  if (seatId !== undefined && !nodes.has(seatId)) {
    const placed = snapshot.records.some((node) => node.identity === seatId);
    throw new RuntimeError(
      'IA-RUNTIME-REQUEST-INVALID',
      placed
        ? `The seat '${seatId}' is at runtime placement (band 0), which no position body enters`
        : `The seat '${seatId}' is not an admitted record in this scope`,
      placed && (seat.kind === 'workspace' || seatId === handle.resolveSeat('', read).seat)
        ? 'ia inspect'
        : 'ia position',
    );
  }
  // A row with a condition is a row of the body only where its condition holds at the key's coordinate (R15), read as
  // graph traversal reads it for the same coordinate: graph `conditionHolds`
  // over the coordinate scopeCoordinate builds, the condition's subject being the record that states the row, the
  // author graph G06 keeps as an edge's condition subject. A row that does not hold is never followed, primes nothing
  // and names no pointer or frontier record, so nothing is reached through it. A conditional row stated by a record the
  // body does not enter (a runtime-band @workspace's, read when one is the home) holds for nothing in it.
  const rowHolds = (row: DirectedRow, held: ReadonlyMap<string, Node>): boolean => {
    if (row.kind === 'field-ref' || row.condition === undefined) return true;
    const subject = held.get(row.declaredOn);
    return subject !== undefined && conditionHolds(row.condition, subject.dimensions, values);
  };
  const live = (row: DirectedRow): boolean => rowHolds(row, nodes);
  // Delivery reads one view, always: the one `ia context` reads at the key's phase, a child scope of `within` bound to
  // that phase (db D07). Graph G04 selects there by phase before band and admission runs there, so it holds for each
  // identity the occurrence in force at the phase, or nothing: an override that holds at plan alone falls back at act
  // to the record it overrides, and a record whose system's steward cannot hold at the phase is not admitted there. A
  // token bound to another phase changes nothing: the child selects each winner at the key's phase and admits it where
  // its occurrence is in its parent's boundary (D07), and the walk reads the token at the key's phase too, so the view
  // the walk reads is then this view, as is a token bound to the key's phase: neither issues a scope or reads it again.
  // A record the walk reaches is delivered only as this view holds it: its activation, severity, subject fields, cells,
  // band, digest and order, the rows its priming reads included, are that occurrence's, and one it does not hold is
  // left out.
  // The view the walk reads (`nodes`) keeps what `ia context` does not do: the walk, the closure, the pointers and their
  // order, the frontier, the mandates, the seat's own entry, and the reason a record is left out; whether admission
  // findings are disclosed stays `within`'s own (db PT5). The steward an entry names is read there too: it is the agent
  // the phase view names, as a system has one @system record (a second is IA-COMP-SYSTEM-MALFORMED) naming it by
  // identity.
  const atPhase =
      snapshot.phase === key.phase ? read : { within: handle.resolveScope({ within, phase: key.phase }).token },
    delivery: ReadonlyMap<string, Node> =
      atPhase === read
        ? nodes
        : new Map(
            handle
              .snapshot(atPhase)
              .records.filter((node) => node.placement.kind !== 'runtime')
              .map((node) => [node.identity, node]),
          );
  // A location seat's claimants, and those of a workspace seat whose root is shared, are composition and govern the body by
  // claim as this view holds them, the occurrences delivery delivers (#386). Through a token bound to the key's phase,
  // as #385 aligns one bound to another, that is the view resolveScopeKey read them in. Through one bound to no phase,
  // resolveScopeKey read each claimant's no-phase winner, which at act can be an override that holds at plan alone, so
  // they are read again here, through this view; the seat, its declared-at record and declarers stay the token's. A
  // no-phase claimant delivery does not hold stays a claimant, so it is treated as before; one delivery holds
  // claims only as it holds it. A record at runtime placement claims nothing (R15), so of this view's claimants only
  // those delivery holds count, which also keeps the two lists apart. Only a location seat, or a workspace seat whose
  // root is shared, composes or governs by claim, so no other seat reads them again.
  const claims = seat.kind === 'location' || (seat.kind !== 'record' && resolution?.by === 'shared');
  const claimants: SeatResolution['claimants'] =
    resolution === undefined
      ? []
      : atPhase === read || !claims
        ? resolution.claimants
        : [
            ...handle
              .resolveSeat(resolution.path, atPhase)
              .claimants.filter((claimant) => delivery.has(claimant.identity)),
            ...resolution.claimants.filter((claimant) => !delivery.has(claimant.identity)),
          ];
  const viewed = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = viewed.get(identity);
    if (rows === undefined)
      viewed.set(
        identity,
        (rows = handle.directedView(identity, read).filter((row) => nodes.has(row.counterpart) && live(row))),
      );
    return rows;
  };
  /**
   * The word filter (w restricts seeds and tallies): with w set, only records of w are
   * composition, seeds, loaded, pointers, pointer tallies or frontier. The blocking rules reserved outside the budget,
   * the applies-by-word section, its cells and the mandates are never filtered, so no rule that governs the loaded
   * records is hidden by the word.
   */
  const wanted = (identity: string): boolean => word === undefined || nodes.get(identity)!.discriminator === word;
  /** The rows a hop may follow: edge rows, either direction, whose predicate is in the shape's focus. */
  const inFocus = (row: DirectedRow): row is DirectedEdgeRow =>
    row.kind !== 'field-ref' && predicates.includes(row.predicate);
  const viaRow = (from: string, row: DirectedRow): PositionVia =>
    row.kind === 'field-ref'
      ? { by: 'field', from, field: row.field, direction: row.direction }
      : { by: 'row', from, predicate: row.predicate, spelling: row.spelling, declaredBy: row.declaredBy };

  // A workspace's closure: the floor and adopted bands, and the members of its own declared roots, or, while it
  // declares none (or no workspace holds the seat), every record no workspace declares a root for. A record of another
  // workspace's root is never entered.
  const declared = new Set(roots.map((r) => r.root));
  const ownOf = (workspace: string | undefined): ReadonlySet<string> =>
    new Set(roots.filter((r) => r.workspace === workspace).map((r) => r.root));
  const holds = (own: ReadonlySet<string>, identity: string): boolean => {
    const band = nodes.get(identity)!.band,
      root = rootOf.get(identity)!;
    return band === 10 || band === 90 || (own.size > 0 ? own.has(root) : !declared.has(root));
  };
  // The seat's workspace: the seat itself when it is a @workspace; else, of the repository's own @workspace and the
  // workspace whose declared root holds the seat record's membership root (a location's: the record it is declared at),
  // the first whose closure holds that record. A floor or adopted record, an installed one included, is in every
  // closure, so it is seated in the repository's workspace with the records the repository authors, even when the
  // installed or adopted @workspace that ships it declares the root it sits in (the fallback: the floor, the adopted
  // records and the repository's own roots). When neither closure holds the record, no workspace holds the seat: the
  // seat is never outside its own closure.
  const repository = (): string | undefined => {
    const at = rootWorkspace(handle, read);
    return at !== undefined && nodes.get(at)?.discriminator === 'workspace' ? at : undefined;
  };
  const workspaceOf = (identity: string | undefined): string | undefined => {
    if (identity === undefined || !nodes.has(identity)) return repository();
    if (nodes.get(identity)!.discriminator === 'workspace') return identity;
    const root = rootOf.get(identity);
    if (root === undefined) return repository();
    const holder = roots.find((r) => reaches(r.root, root))?.workspace;
    return [repository(), holder].find((at) => at !== undefined && holds(ownOf(at), identity));
  };
  // A seat under a root several workspaces share (db D02b `shared`) belongs to each equally, so no one of them is its
  // home: its closure is the union of every declarer's.
  const declarers = seat.kind !== 'record' && resolution?.by === 'shared' ? resolution.declarers! : undefined;
  const home = declarers !== undefined ? undefined : workspaceOf(seat.kind === 'location' ? resolution?.seat : seatId),
    own = declarers !== undefined ? new Set(declarers.flatMap((declarer) => [...ownOf(declarer)])) : ownOf(home);
  const inside = (identity: string): boolean =>
    declarers !== undefined ? declarers.some((declarer) => holds(ownOf(declarer), identity)) : holds(own, identity);

  // C0, at cost 0 and one level from the seat: its field references both ways; a workspace seat's capture members; a
  // @system seat's word members; a location's declared-at record and claimants. The first class to reach one names it.
  const composition = new Map<string, PositionVia>();
  const compose = (identity: string | undefined, via: PositionVia): void => {
    if (identity !== undefined && identity !== seatId && nodes.has(identity) && !composition.has(identity))
      composition.set(identity, via);
  };
  if (seatId !== undefined) {
    const node = nodes.get(seatId)!;
    for (const row of rowsOf(seatId)) if (row.kind === 'field-ref') compose(row.counterpart, viaRow(seatId, row));
    if (node.discriminator === 'workspace')
      for (const row of snapshot.membership)
        if (own.has(row.root)) compose(row.identity, { by: 'membership', root: row.root });
    if (node.discriminator === 'system')
      for (const record of records)
        if (record.system === node.name) compose(record.identity, { by: 'word', system: node.name });
  }
  // A workspace seat whose root `''` is shared is that location: no record, its declarers and claimants its composition.
  const placed = seat.kind === 'location' || declarers !== undefined;
  if (placed && resolution !== undefined) {
    if (resolution.seat !== undefined) compose(resolution.seat, { by: 'declared-at', rule: resolution.by! });
    for (const declarer of declarers ?? []) compose(declarer, { by: 'declared-at', rule: 'shared' });
    for (const claimant of claimants) compose(claimant.identity, { by: 'claim', matches: claimant.matches });
  }
  /**
   * C0, Σ and the hops under one word filter `keep`. With w set the body walks twice: under the filter for what loads,
   * the pointers, their tallies and the frontier, and without it for the candidates whose blocking rules are reserved.
   */
  const traverse = (keep: (identity: string) => boolean) => {
    const c0 = new Map<string, PositionVia>(),
      boundary = new Map<string, Reach>();
    for (const [identity, via] of composition)
      if (keep(identity)) {
        if (inside(identity)) c0.set(identity, via);
        else boundary.set(identity, { hop: 0, via });
      }
    // Σ = {S} ∪ {r ∈ C0 : kind(r) ∈ kind focus ∨ lane(r) ∈ lane focus}.
    const seeds = [...c0.keys()]
      .filter((identity) => {
        const node = nodes.get(identity)!;
        return kinds.includes(node.kind) || lanes.includes(laneOf(node));
      })
      .sort(order);

    // Hops 1..d from Σ over edge rows in predicate focus, either direction, never leaving the closure: a record outside
    // it is a pointer, not entered; with w set, a record of another word is a waypoint, followed, never loaded or
    // listed.
    const reached = new Map<string, Reach>(seeds.map((identity) => [identity, { hop: 0, via: c0.get(identity)! }])),
      waypoints = new Set<string>();
    let level = [...(seatId === undefined ? [] : [seatId]), ...seeds];
    for (let hop = 1; hop <= key.depth; hop++) {
      const next: string[] = [];
      for (const from of level)
        for (const row of rowsOf(from)) {
          const to = row.counterpart;
          if (!inFocus(row) || to === seatId || reached.has(to) || boundary.has(to)) continue;
          if (!inside(to)) {
            if (keep(to)) boundary.set(to, { hop, via: viaRow(from, row) });
            continue;
          }
          reached.set(to, { hop, via: viaRow(from, row) });
          if (!keep(to)) waypoints.add(to);
          next.push(to);
        }
      level = next.sort(order);
    }
    const hopReached = [...reached.keys()].filter(
      (identity) => reached.get(identity)!.hop > 0 && !waypoints.has(identity),
    );
    return { c0, boundary, seeds, reached, hopReached };
  };
  const unfiltered = traverse(() => true),
    { c0, boundary, seeds, reached, hopReached } = word === undefined ? unfiltered : traverse(wanted);
  /** How a record of the word's walk was first reached: the seat, a hop, else its composition class. */
  const reachOf = (identity: string): Reach =>
    identity === seatId ? { hop: 0 } : (reached.get(identity) ?? { hop: 0, via: c0.get(identity)! });
  // The blocking rules reserved by word alone (R17), which no composition class or hop reaches.
  const matched = new Map<string, Reach>();
  /** How a reserved rule was first reached, in the walk without the word, or by its field match. */
  const ruleReach = (identity: string): Reach =>
    unfiltered.reached.get(identity) ?? matched.get(identity) ?? { hop: 0, via: unfiltered.c0.get(identity)! };

  /** The record delivered for an identity, as the key's phase view holds it; else the walk's, to explain why not. */
  const occurrence = (identity: string): Node => delivery.get(identity) ?? nodes.get(identity)!;
  const deliveredViewed = new Map<string, readonly DirectedRow[]>();
  /**
   * A delivered record's rows as the key's phase view holds them, each condition decided on the record that states it
   * there: what ranks the record, where `rowsOf`, the token view's, walks. Only a record that view holds is asked for.
   */
  const deliveredRowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = deliveredViewed.get(identity);
    if (rows === undefined)
      deliveredViewed.set(
        identity,
        (rows = handle
          .directedView(identity, atPhase)
          .filter((row) => delivery.has(row.counterpart) && rowHolds(row, delivery))),
      );
    return rows;
  };

  // Applies by word (R17): the @law, @convention, @principle and @playbook records of
  // the closure whose `subject.subject-word` is the word, or `subject.subject-kind` the kind, of a record, of any word
  // whatever w is. A field match, not a row: it costs no hop and claims no relation or consent. The subject fields are
  // read from the record delivered at the key's phase.
  const subjects: readonly Subject[] = records.flatMap((node) => {
    if (!SUBJECT_WORDS.includes(node.discriminator) || !inside(node.identity)) return [];
    const at = occurrence(node.identity),
      word = statedText(at, 'subject.subject-word'),
      kind = statedText(at, 'subject.subject-kind');
    return word === undefined && kind === undefined
      ? []
      : [{ identity: node.identity, ...(word === undefined ? {} : { word }), ...(kind === undefined ? {} : { kind }) }];
  });
  /** The subject fields of `subject` that the word or kind of a record of `against` answers, each with the first. */
  const matchesOf = (subject: Subject, against: readonly string[]): readonly SubjectMatch[] => {
    const first = (value: string | undefined, of: (node: Node) => string) =>
      value === undefined ? undefined : against.find((identity) => of(nodes.get(identity)!) === value);
    const byWord = first(subject.word, (node) => node.discriminator),
      byKind = first(subject.kind, (node) => node.kind);
    return [
      ...(byWord === undefined
        ? []
        : [{ field: 'subject.subject-word' as const, value: subject.word!, record: byWord }]),
      ...(byKind === undefined
        ? []
        : [{ field: 'subject.subject-kind' as const, value: subject.kind!, record: byKind }]),
    ];
  };
  /** Whether the record delivered at the key's phase (else the walk's, to explain its omission) is blocking. */
  const blocking = (identity: string): boolean => {
    const node = occurrence(identity);
    return node.kind === 'governance' && effectiveSeverity(node.dimensions, values) === 'blocking';
  };

  // The order keys, total: governance (prime, band ↓, hop, sev, id), every other shape (band ↓, hop,
  // lane, id). prime is the least priming index of a row incident to the record, sev its severity's rank. A delivered
  // section (`asDelivered`) ranks each record as the key's phase view holds it, its band, severity and lane and the
  // rows its prime reads; the pointers rank as the token's view holds them. hop is the walk's either way.
  const sorted = (
    identities: Iterable<string>,
    hopOf: (identity: string) => number,
    governance: boolean,
    asDelivered = false,
  ) =>
    [...identities]
      .map((identity) => {
        const node = asDelivered ? occurrence(identity) : nodes.get(identity)!,
          rows = governance ? (asDelivered ? deliveredRowsOf(identity) : rowsOf(identity)) : [];
        return {
          identity,
          band: node.band,
          hop: hopOf(identity),
          prime: governance
            ? Math.min(
                PRIMING.length,
                ...rows.flatMap((row) => (row.kind === 'field-ref' ? [] : [rank(PRIMING, row.predicate)])),
              )
            : 0,
          sev: governance ? rank(SEVERITIES, effectiveSeverity(node.dimensions, values)) : 0,
          lane: governance ? 0 : rank(lanes, laneOf(node)),
        };
      })
      .sort(
        (a, b) =>
          a.prime - b.prime ||
          b.band - a.band ||
          a.hop - b.hop ||
          a.sev - b.sev ||
          a.lane - b.lane ||
          order(a.identity, b.identity),
      )
      .map((entry) => entry.identity);
  const governance = key.shape === 'governance',
    hopOfReach = (identity: string): number => reachOf(identity).hop;

  // K = {S} ∪ C0 ∪ Σ ∪ C before truncation, and before the word filter. R, its blocking governance, and the blocking
  // rules that apply by word to a record of K, whichever records n truncates or w leaves out (R17), are reserved
  // outside n, then L = {S} ∪ first n of sort(((Σ \ {S}) ∪ C) \ R), Σ and C under the word.
  const candidates = new Set([...unfiltered.c0.keys(), ...unfiltered.hopReached]),
    among = [...(seatId === undefined ? [] : [seatId]), ...[...candidates].sort(order)];
  for (const subject of subjects)
    if (subject.identity !== seatId && !candidates.has(subject.identity) && blocking(subject.identity)) {
      const matches = matchesOf(subject, among);
      if (matches.length > 0)
        matched.set(subject.identity, { hop: 0, via: { by: 'subject', label: FIELD_MATCH, matches } });
    }
  // The delivery decision, cached per record: the activation at the key's coordinate of the record the key's phase view
  // holds, read with graph `selectors` as `ia context` reads it for every record before it delivers any (R04). A record
  // the coordinate contradicts, or the view does not hold, is delivered nowhere, neither reserved in `rules`, loaded
  // nor applying by word with a cell, and `omittedRules` names it: by its own contradictory terms, or, when its own
  // activation admits the coordinate, as not admitted at the phase. One the coordinate leaves undecided is delivered
  // with the groups it waits on. The seat's loaded entry, which the key names, is never tested; a seat that applies by
  // word to itself is tested there as any subject is.
  const activations = new Map<string, Activation>();
  const activation = (identity: string): Activation => {
    let found = activations.get(identity);
    if (found === undefined) {
      const held = delivery.get(identity);
      if (held !== undefined) found = activationAt(held, values);
      else {
        const own = activationAt(nodes.get(identity)!, values);
        found = own.status === 'omitted' ? own : { status: 'omitted', detail: `not admitted at phase ${key.phase}` };
      }
      activations.set(identity, found);
    }
    return found;
  };
  const active = (identity: string): boolean => activation(identity).status !== 'omitted';
  /** The mark of a delivered record its activation leaves undecided: the groups it waits on. */
  const marked = (identity: string): { readonly activation?: string } => {
    const found = activation(identity);
    return found.status === 'conditional' ? { activation: found.detail } : {};
  };
  // R is reserved whatever its activation; `rules` lists the members it admits, and a contradicted one stays out of L,
  // the pointers and the frontier.
  const reservable = [...[...candidates].filter(blocking), ...matched.keys()];
  const rules = sorted(reservable.filter(active), (identity) => ruleReach(identity).hop, true, true);
  const reserved = new Set(reservable);
  // A record activation leaves out of L takes no slot of the budget and, like a reserved rule, is never pointed to or
  // on the frontier: `omittedRules` alone names it.
  const loadable = [...seeds, ...hopReached].filter((identity) => !reserved.has(identity)),
    withheld = new Set([...reserved, ...loadable.filter((identity) => !active(identity))]);
  const pool = sorted(new Set(loadable.filter(active)), hopOfReach, governance, true);
  const chosen = pool.slice(0, key.budget),
    entered = [...(seatId === undefined ? [] : [seatId]), ...chosen],
    inLoaded = new Set(entered);

  // Pointers: (C0 ∪ C ∪ the out-of-focus rows and field references of L) \ (L ∪ R), and the records outside the
  // closure that composition or a hop reached; each once, by the first that reaches it.
  const pointed = new Map<string, Reach>();
  const point = (identity: string, reach: Reach): void => {
    if (identity === seatId || inLoaded.has(identity) || withheld.has(identity) || pointed.has(identity)) return;
    if (wanted(identity)) pointed.set(identity, reach);
  };
  for (const identity of [...c0.keys(), ...hopReached]) point(identity, reachOf(identity));
  for (const [identity, reach] of boundary) point(identity, reach);
  for (const from of entered)
    for (const row of rowsOf(from))
      if (!inFocus(row)) point(row.counterpart, { hop: reachOf(from).hop, via: viaRow(from, row) });
  const pointers = sorted(pointed.keys(), (identity) => pointed.get(identity)!.hop, governance);

  // The frontier: hop d + 1 from L, records nothing above lists or reached, never entered.
  const frontier = new Set<string>();
  for (const from of entered)
    if (reachOf(from).hop === key.depth)
      for (const row of rowsOf(from)) {
        const to = row.counterpart;
        if (
          inFocus(row) &&
          wanted(to) &&
          to !== seatId &&
          !inLoaded.has(to) &&
          !withheld.has(to) &&
          !pointed.has(to) &&
          !reached.has(to) &&
          !boundary.has(to)
        )
          frontier.add(to);
      }

  // The rules and playbooks outside `rules` that apply by word to a record of L or of R: R is delivered in full, as L
  // is, so reserving a blocking candidate outside n keeps what applies to it. A rule `rules` holds by word alone is a
  // field match itself, not a record of L or R, so matches never chain. Each is listed once, whichever of its fields
  // match and however many records answer them, and with no row or hop to rank by, it ranks by band ↓ then identity,
  // as claimants and cells do.
  const delivered = [...entered, ...rules.filter((identity) => candidates.has(identity))];
  const byBand = (a: string, b: string): number => nodes.get(b)!.band - nodes.get(a)!.band || order(a, b);
  // A subject applies by word only where its own activation admits the coordinate: one it contradicts is no entry, so
  // it delivers no cell, and `omittedRules` names it.
  const matching = subjects
    .filter((subject) => !reserved.has(subject.identity))
    .map((subject) => ({ identity: subject.identity, matches: matchesOf(subject, delivered) }))
    .filter((entry) => entry.matches.length > 0);
  const applies = matching
    .filter((entry) => active(entry.identity))
    .sort((a, b) => occurrence(b.identity).band - occurrence(a.identity).band || order(a.identity, b.identity));
  // Every record left out by activation that the body would otherwise deliver, once each, by identity.
  const omittedRules = [...new Set([...reservable, ...loadable, ...matching.map((entry) => entry.identity)])]
    .sort(order)
    .flatMap((identity) => {
      const found = activation(identity);
      return found.status === 'omitted'
        ? [{ identity, word: occurrence(identity).discriminator, detail: found.detail }]
        : [];
    });

  // The cells at (P, the explicit primitive or primitive(H)) of the first c playbooks that apply by word: the text of
  // the occurrence delivered at the key's phase, every cell there in source order, conditions unevaluated, which is
  // what `ia read` reads at the address unless that occurrence is one the whole-workspace winner shadows; else the
  // nearest phase with a cell of that primitive, by distance in the cycle orient, plan, act, learn, a tie going to the
  // phase that order lists first. Each carries its playbook's `activation`, since its entry may be past the listed 48.
  const primitive = key.primitive ?? SHAPE_ROWS[key.shape].primitive,
    phaseAt = PHASES.indexOf(key.phase);
  const cellOf = (identity: string): PositionCell => {
    const node = occurrence(identity),
      fragment = `${key.phase}/${primitive}`,
      text = fragmentText(node, fragment);
    if (text !== undefined)
      return { playbook: identity, address: `${identity}#${fragment}`, text, ...marked(identity) };
    const has = (phase: Phase): boolean =>
      node.cells.some((cell) => cell.phase === phase && cell.primitive === primitive);
    const distance = (phase: Phase): number => {
      const apart = Math.abs(PHASES.indexOf(phase) - phaseAt);
      return Math.min(apart, PHASES.length - apart);
    };
    const nearest = PHASES.filter(has).sort(
      (a, b) => distance(a) - distance(b) || PHASES.indexOf(a) - PHASES.indexOf(b),
    )[0];
    return {
      playbook: identity,
      missing: `${identity}#${fragment}`,
      ...(nearest === undefined ? {} : { nearest }),
      message:
        nearest === undefined
          ? `no cell; no phase has a cell at ${primitive}`
          : `no cell; nearest phase with a cell: ${nearest}`,
      ...marked(identity),
    };
  };
  const cells = applies
    .filter((entry) => nodes.get(entry.identity)!.discriminator === 'playbook')
    .slice(0, CELLS)
    .map((entry) => cellOf(entry.identity));

  // The mandates (a body matches no participant, which the position packet selects over body(K0)'s
  // mandates, R19): those of the closure that claim a location seat or whose `authority.scope` names the seat's
  // workspace, each once, a mandate that does both keeping its claim, all ranked by band ↓ then identity.
  const governing = new Map<string, PositionVia>();
  const govern = (identity: string, via: PositionVia): void => {
    if (nodes.get(identity)?.discriminator === 'mandate' && inside(identity) && !governing.has(identity))
      governing.set(identity, via);
  };
  if (placed && resolution !== undefined)
    for (const claimant of claimants) govern(claimant.identity, { by: 'claim', matches: claimant.matches });
  if (home !== undefined)
    for (const row of rowsOf(home))
      if (row.kind === 'field-ref' && row.direction === 'in' && row.field === 'authority.scope')
        govern(row.counterpart, viaRow(home, row));
  // Under a shared root, a scope governs only when it names every declarer: one naming some of them does not. A declarer
  // at runtime placement is no part of the body, so none is asked for by it, as mandate resolution reads it.
  const admittedDeclarers = declarers?.filter((declarer) => nodes.has(declarer)) ?? [];
  if (admittedDeclarers.length > 0) {
    const scopes = (declarer: string, identity: string): boolean =>
      rowsOf(declarer).some(
        (row) =>
          row.kind === 'field-ref' &&
          row.direction === 'in' &&
          row.field === 'authority.scope' &&
          row.counterpart === identity,
      );
    for (const row of rowsOf(admittedDeclarers[0]!))
      if (row.kind === 'field-ref' && row.direction === 'in' && row.field === 'authority.scope')
        if (admittedDeclarers.every((declarer) => scopes(declarer, row.counterpart)))
          govern(row.counterpart, viaRow(admittedDeclarers[0]!, row));
  }
  const mandates = [...governing.keys()].sort(byBand);

  /** The steward the @system `system` names in `head.steward`, when the scope admits that @system. */
  const stewardOf = (system: string): string | undefined => {
    const identity = `floor/definition/system/${system}`;
    return nodes.has(identity)
      ? rowsOf(identity).find(
          (row) => row.kind === 'field-ref' && row.field === 'head.steward' && row.direction === 'out',
        )?.counterpart
      : undefined;
  };
  /** The tuple of `node`: the record the token's view holds, or for a delivered record the key's phase view's. */
  const record = (identity: string, reach: Reach, node = nodes.get(identity)!): PositionRecord => {
    const steward = stewardOf(node.system);
    return {
      identity,
      word: node.discriminator,
      kind: node.kind,
      lane: laneOf(node),
      system: node.system,
      ...(steward === undefined ? {} : { steward }),
      band: node.band,
      hop: reach.hop,
      ...(reach.via === undefined ? {} : { via: reach.via }),
    };
  };
  const loadedRecord = (identity: string, reach: Reach, node = nodes.get(identity)!): LoadedRecord => ({
    ...record(identity, reach, node),
    digest: node.digest,
  });
  /** A delivered record's entry: the occurrence delivered at the key's phase, marked when it is undecided. */
  const deliveredRecord = (identity: string, reach: Reach): LoadedRecord => ({
    ...loadedRecord(identity, reach, occurrence(identity)),
    ...marked(identity),
  });
  const pointer = (identity: string): PositionPointer => {
    const reach = pointed.get(identity)!,
      holder = inside(identity) ? undefined : roots.find((r) => r.root === rootOf.get(identity))?.workspace;
    return { ...record(identity, reach), via: reach.via!, ...(holder === undefined ? {} : { workspace: holder }) };
  };
  /** Per-group counts, the groups in key order. */
  const tally = <T extends string>(
    identities: readonly string[],
    group: (identity: string) => readonly [string, T],
  ) => {
    const counts = new Map<string, { readonly system: string; readonly value: T; count: number }>();
    for (const identity of identities) {
      const [system, value] = group(identity),
        at = JSON.stringify([system, value]);
      const entry = counts.get(at) ?? { system, value, count: 0 };
      entry.count++;
      counts.set(at, entry);
    }
    return [...counts.values()].sort((a, b) => order(a.system, b.system) || order(a.value, b.value));
  };
  const withSteward = (system: string) => {
    const steward = stewardOf(system);
    return steward === undefined ? {} : { steward };
  };
  /** The entries past the listed ones, per (word, owner system). */
  const wordTallies = (identities: readonly string[]): readonly PointerTally[] =>
    tally(identities, (identity) => [nodes.get(identity)!.system, nodes.get(identity)!.discriminator]).map(
      ({ system, value, count }) => ({ system, word: value, ...withSteward(system), count }),
    );

  // Unknowns: the seat's, its workspace's sources, and on a whole-workspace scope the unresolved references and
  // unconsented rows admission found on a loaded record.
  const unknowns: PositionUnknown[] = [];
  if (seat.kind === 'location') {
    const path = seat.path!,
      declaredAt =
        (resolution?.seat !== undefined && nodes.has(resolution.seat)) ||
        (declarers?.some((declarer) => nodes.has(declarer)) ?? false);
    // A narrowed scope prunes the claimants it does not admit (db D09), so it can say only that none in it claims.
    if (!declaredAt && !claimants.some((claimant) => nodes.has(claimant.identity)))
      unknowns.push({
        kind: 'seat',
        subject: path,
        message: handle.isCompleteScope(within)
          ? `no record claims '${path}' and none is declared at it; widening key: the workspace`
          : `no record in this scope claims '${path}' and none in it is declared at it; widening key: the workspace`,
      });
    else if (!declaredAt)
      unknowns.push({
        kind: 'seat',
        subject: path,
        message: `no admitted record in this scope is declared at '${path}'`,
      });
  } else if (seat.unknown !== undefined)
    unknowns.push({ kind: 'seat', message: 'no admitted @workspace in this scope is declared at the repository root' });
  const fallback = 'its closure is the floor, the adopted records and every record no workspace declares a root for';
  if (home !== undefined && own.size === 0)
    unknowns.push({
      kind: 'sources',
      subject: home,
      message: `workspace declares no sources: ${home} has no capture members, and ${fallback}`,
    });
  else if (home === undefined && declarers === undefined && seat.kind !== 'workspace')
    unknowns.push({ kind: 'sources', message: `no @workspace holds the seat, and ${fallback}` });
  if (handle.isCompleteScope(within)) {
    // The loaded records' spans: the seat's own, and for every other the occurrence delivered at the key's phase.
    const spans = entered.map((identity) => (identity === seatId ? nodes.get(identity)! : occurrence(identity)));
    for (const finding of handle.report.findings) {
      if (!FINDINGS.has(finding.code)) continue;
      // The innermost loaded record whose source span holds the finding's line.
      const subject = spans
        .filter((node) => node.source.path === finding.path && node.source.line <= finding.line)
        .filter((node) => finding.line <= node.source.endLine)
        .sort((a, b) => b.source.line - a.source.line)[0];
      if (subject !== undefined)
        unknowns.push({
          kind: 'finding',
          subject: subject.identity,
          code: finding.code,
          path: finding.path,
          line: finding.line,
          message: finding.message,
        });
    }
  } else
    unknowns.push({
      kind: 'unread',
      message: 'a narrowed scope reads no admission finding, so unresolved and unconsented rows are not named',
    });

  const seatNode = seatId === undefined ? undefined : nodes.get(seatId);
  let workspacePurpose: WorkspacePurposeView | undefined;
  let workKind: WorkKindView | undefined;
  let workContext: SeatedWorkContext | undefined;
  if (seatNode?.discriminator === 'workspace' && seatNode.system === 'workspace-system') {
    const projected = projectWorkspacePurpose(handle, seatNode.identity, aligned.within);
    if (hasPurposeSurface(projected)) workspacePurpose = boundWorkspacePurposeView(projected, LISTED);
  } else if (seatNode?.discriminator === 'work-kind' && seatNode.system === 'workspace-system') {
    workKind = projectWorkKind(handle, seatNode.identity, aligned.within);
    if (workKind !== undefined && nodes.has(workKind.ownerWorkspace)) {
      const projected = projectWorkspacePurpose(handle, workKind.ownerWorkspace, aligned.within);
      if (hasPurposeSurface(projected)) workspacePurpose = boundWorkspacePurposeView(projected, LISTED);
    }
    if (workKind !== undefined && workKind.status !== 'unknown' && workspacePurpose?.status !== 'invalid-revision') {
      workContext = buildSeatedWorkContext(handle, aligned.within, workKind, key);
    }
  } else if (seatNode?.discriminator === 'capability') {
    const boundWorkKindId = resolveCapabilityWorkKind(handle, aligned.within, seatNode.identity);
    if (boundWorkKindId !== undefined) {
      workKind = projectWorkKind(handle, boundWorkKindId, aligned.within);
      if (workKind !== undefined && nodes.has(workKind.ownerWorkspace)) {
        const projected = projectWorkspacePurpose(handle, workKind.ownerWorkspace, aligned.within);
        if (hasPurposeSurface(projected)) workspacePurpose = boundWorkspacePurposeView(projected, LISTED);
      }
      if (workKind !== undefined && workKind.status !== 'unknown' && workspacePurpose?.status !== 'invalid-revision') {
        workContext = buildSeatedWorkContext(handle, aligned.within, workKind, key);
      }
    }
  }

  const listed = pointers.slice(0, LISTED),
    tallied = pointers.slice(LISTED),
    frontierIds = [...frontier];
  const body: PositionBody = {
    ...writeStamp('position-body', 'ia.position-body.v1'),
    revision: snapshot.authoredRevision,
    key,
    seat,
    loaded: [
      seatId === undefined
        ? { path: seat.path ?? '', ...(declarers === undefined ? {} : { declarers }) }
        : loadedRecord(seatId, reachOf(seatId)),
      ...chosen.map((identity) => deliveredRecord(identity, reachOf(identity))),
    ],
    rules: rules.map((identity) => deliveredRecord(identity, ruleReach(identity))),
    omittedRules,
    pointers: listed.map(pointer),
    pointerTallies: wordTallies(tallied),
    appliesByWord: applies.slice(0, LISTED).map(({ identity, matches }) => {
      const via = { by: 'subject', label: FIELD_MATCH, matches } as const;
      return {
        ...record(identity, { hop: 0, via }, occurrence(identity)),
        via,
        reseat: {
          seat: identity,
          shape: key.shape,
          phase: key.phase,
          ...RESEAT,
          ...(key.primitive === undefined ? {} : { primitive: key.primitive }),
        },
        ...marked(identity),
      };
    }),
    appliesByWordTallies: wordTallies(applies.slice(LISTED).map((entry) => entry.identity)),
    cells,
    mandates: mandates.map((identity) => {
      const via = governing.get(identity)!;
      return { ...record(identity, { hop: 0, via }), via };
    }),
    frontier: tally(frontierIds, (identity) => [nodes.get(identity)!.system, nodes.get(identity)!.kind]).map(
      ({ system, value, count }) => ({ system, kind: value, ...withSteward(system), count }),
    ),
    unknowns,
    counts: {
      composition: c0.size,
      seeds: seeds.length + 1,
      loaded: 1 + chosen.length,
      rules: rules.length,
      pointers: pointers.length,
      appliesByWord: applies.length,
      frontier: frontier.size,
      truncatedLoaded: pool.length - chosen.length,
      truncatedPointers: tallied.length,
      truncatedAppliesByWord: Math.max(0, applies.length - LISTED),
    },
    widening: {
      ...(key.depth < SCOPE_KEY_CAPS.depth ? { deeper: { ...key, depth: key.depth + 1 } } : {}),
      reseat: {
        shape: key.shape,
        phase: key.phase,
        ...RESEAT,
        ...(key.primitive === undefined ? {} : { primitive: key.primitive }),
      },
    },
    ...(workspacePurpose === undefined ? {} : { workspacePurpose }),
    ...(workKind === undefined ? {} : { workKind }),
    ...(workContext === undefined ? {} : { workContext }),
  };
  return freeze(body);
}
