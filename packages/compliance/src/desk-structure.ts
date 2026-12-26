import { BUILTIN_SYSTEMS, PHASES, SHAPES } from '@inventarch/language';
import type { Band, CompiledValue } from '@inventarch/language';
import type { Edge, Graph, Node } from '@inventarch/graph';
import { DESK_STRUCTURE_CHECKS } from './check-ids.js';
import { fields } from './graph-checks.js';
import { assess } from './types.js';
import type { Assessment, Finding } from './types.js';
import { WORKSPACE_STRUCTURE_CODE } from './workspace-structure.js';

/**
 * The desk structure checks: rules 1 to 4 of docs/specs/desks, section 3, built into the language beside the workspace
 * structure checks and reported under their code. Each reads the admitted `@desk` records and reports at warning
 * severity only: a finding never refuses a run, and a law enforcing the check does not raise it. What a check cannot
 * see, a workspace, an agent or a desk that is not among the admitted records, it reports as `not-checked-here`, never
 * as a pass, and it still reports what the records it does see decide. The message names its trace right after the
 * location. A repository that declares a desk gets a verdict for each of the four checks, and one that declares no
 * desk gets none. A verdict's outcome is `not-evaluated` where the check reports `not-checked-here`, and while the check
 * did not read a `@desk` declaration, or a line that may declare one, and `pass` otherwise, since a breach is a warning.
 * A verdict whose rule is broken is marked `breached` (C34), so a check, a law or an obligation reads it as `fail`.
 */
export { DESK_STRUCTURE_CHECKS } from './check-ids.js';
type CheckId = (typeof DESK_STRUCTURE_CHECKS)[keyof typeof DESK_STRUCTURE_CHECKS];

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/**
 * A declared desk is `workspace-system/binding/desk/<name>` (docs/specs/desks, section 2): a record of the `desk` word
 * as workspace-system registers it. A workspace's own word named `desk`, or a registration that replaces the public one
 * with another kind or facet, gives records of another identity, and those are not declared desks.
 */
const DESK = { word: 'desk', system: 'workspace-system', kind: 'binding', facet: 'desk' } as const;
const DESK_IDENTITY = `${DESK.system}/${DESK.kind}/${DESK.facet}/`;
/** Whether an identity is a declared desk's: the three parts, then a name, which holds no slash. */
const isDeskIdentity = (identity: string): boolean =>
  identity.startsWith(DESK_IDENTITY) && !identity.slice(DESK_IDENTITY.length).includes('/');
const isDesk = (node: Node): boolean =>
  node.discriminator === DESK.word &&
  node.system === DESK.system &&
  node.kind === DESK.kind &&
  node.facet === DESK.facet;
/** A desk name leads a binding key: lowercase letters, with single hyphens allowed between them. */
const DESK_NAME = /^[a-z]+(?:-[a-z]+)*$/;
/** An activity name is the activity part of a binding key, and never the wildcard. */
const ACTIVITY_NAME = /^[a-z][a-z0-9-]*$/;
/**
 * The built-in entry points and the retired one: a key that starts with one of them never names a declared desk. The
 * runtime owns those lists (`ENTRIES` and `RENAMED` of its method entry) and depends on this package through
 * `@inventarch/db`, so they are repeated here. The CLI case "reserves as a desk name every entry point the runtime
 * names" (apps/cli/tests/init.test.ts) holds this copy, and the message that lists it, to the runtime's.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['work', 'delivery', 'knowledge', 'development']);

/** A flag is set when it is written bare or as `true`. */
const isSet = (value: CompiledValue): boolean =>
  value.kind === 'none' || (value.kind === 'scalar' && value.text === 'true');
const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const append = <T>(lists: Map<string, T[]>, key: string, value: T): void => {
  const list = lists.get(key);
  if (list === undefined) lists.set(key, [value]);
  else list.push(value);
};

interface Named {
  /** The name as written. */
  readonly name: string;
  /** The record the reference resolves to, when it is among the admitted records. */
  readonly node: Node | undefined;
  readonly line: number;
}
/**
 * The reference to a `word` record that a record holds in one field. Undefined when the field is absent, written more
 * than once or not a reference to that word: the record's schema reports a required field that is absent, a field
 * written twice and a reference to another word. The graph indexes a reference on a line nested under the field at the
 * field's own path, so the row is the one written on the field's line.
 */
function referenceIn(node: Node, section: string, key: string, word: string, graph: Graph): Named | undefined {
  const declared = fields(node, section, key);
  const field = declared.length === 1 ? declared[0] : undefined;
  if (field === undefined || field.value.kind !== 'ref' || field.value.discriminator !== word) return undefined;
  const resolved = (graph.referencesFrom.get(node.identity) ?? []).find(
    (row) => row.field === `${section}.${key}` && row.source.line === field.span.line,
  );
  const target = resolved === undefined ? undefined : graph.nodes.get(resolved.to);
  return { name: field.value.name, node: target?.discriminator === word ? target : undefined, line: field.span.line };
}

/** Where a desk sits, read from its `seat.workspace`. */
interface Seat {
  readonly desk: Node;
  /**
   * The workspace, the same for every desk that sits in it: its identity when it is admitted, else its name as
   * written, lowercased. An identity holds slashes and a name holds none, so the two never meet.
   */
  readonly key: string;
  /** The workspace record, when it is among the admitted records. */
  readonly workspace: Node | undefined;
  /** The workspace's name: the record's own, else as the desk wrote it. */
  readonly named: string;
  /** The line of `seat.workspace`. */
  readonly line: number;
}
/**
 * One occurrence that the caller's view lists as left out of the admitted records: a record that admission refused, one
 * of the occurrences of a tie, or a record or line of a file refused whole. It is no node of the graph, and no rule
 * reads what it wrote: the checks only know that it is there.
 */
export interface UnadmittedOccurrence {
  /** The canonical identity, where the view gives one. */
  readonly identity?: string;
  /** The word the view lists it under, lowercased: its header's or one its line mentions; absent without either. */
  readonly word?: string;
  /** The name its header spells, lowercased, where it has a header that spells one. */
  readonly name?: string;
  /** The band of the placement its source was read at. */
  readonly band: Band;
  readonly path: string;
  /** The line it stands on: its header's, where it has one. */
  readonly line: number;
}
interface Desks {
  /** Every admitted desk, by path, then line. */
  readonly all: readonly Node[];
  readonly byIdentity: ReadonlyMap<string, Node>;
  /** The seat of each desk whose `seat.workspace` names a workspace, by the desk's identity. */
  readonly seats: ReadonlyMap<string, Seat>;
  /** The desks whose `seat.workspace` cannot be read, in the order of `all`: rules 1 to 3 leave them to their schema. */
  readonly unseated: readonly Node[];
  /**
   * The desk declarations that the view left out: the occurrences it lists with the identity of a declared desk, by
   * path, then line. One that an admitted desk of the same identity outranks could not take its place, whatever it
   * wrote, and is not kept. No rule reads the ones that are.
   */
  readonly leftOut: readonly UnadmittedOccurrence[];
  /**
   * The lines that the view left out and that may declare a desk, by path, then line, each once. One is listed under
   * the `desk` word with no identity: a header that could not be read, or a line that only mentions the word. It
   * counts while the word is registered in a way that can give a declared desk. The other is listed under no word:
   * it may declare a record of any word, so a reader that asks about one word counts it as possibly that word.
   */
  readonly possible: readonly UnadmittedOccurrence[];
  /**
   * Whether the repository declares a desk: it has an admitted desk, a declaration left out, or a line under the
   * `desk` word that may declare one. A line under no word does not make it one.
   */
  readonly declares: boolean;
  /** The line of `seat.entry` on each entry desk, by the desk's identity. */
  readonly entries: ReadonlyMap<string, number>;
  /** The seats of each workspace, by its key, in the order of `all`. */
  readonly groups: ReadonlyMap<string, readonly Seat[]>;
  /** The entry desks of each workspace, by its key, in the order of `all`. */
  readonly fronts: ReadonlyMap<string, readonly Node[]>;
}
function desksOf(nodes: readonly Node[], graph: Graph, unadmitted: readonly UnadmittedOccurrence[]): Desks {
  const all = nodes
    .filter(isDesk)
    .sort(
      (a, b) =>
        compare(a.source.path, b.source.path) || a.source.line - b.source.line || compare(a.identity, b.identity),
    );
  const seats = new Map<string, Seat>();
  const unseated: Node[] = [];
  const entries = new Map<string, number>();
  const groups = new Map<string, Seat[]>();
  const fronts = new Map<string, Node[]>();
  for (const desk of all) {
    const entry = fields(desk, 'seat', 'entry').find((field) => isSet(field.value));
    if (entry !== undefined) entries.set(desk.identity, entry.span.line);
    const workspace = referenceIn(desk, 'seat', 'workspace', 'workspace', graph);
    if (workspace === undefined) {
      unseated.push(desk);
      continue;
    }
    const seat: Seat = {
      desk,
      key: workspace.node?.identity ?? workspace.name.toLowerCase(),
      workspace: workspace.node,
      named: workspace.node?.name ?? workspace.name,
      line: workspace.line,
    };
    seats.set(desk.identity, seat);
    append(groups, seat.key, seat);
    if (entry !== undefined) append(fronts, seat.key, desk);
  }
  const byIdentity = new Map(all.map((desk) => [desk.identity, desk] as const));
  /** By path, then line, each line once. */
  const once = (occurrences: readonly UnadmittedOccurrence[]): readonly UnadmittedOccurrence[] =>
    [...occurrences]
      .sort((a, b) => compare(a.path, b.path) || a.line - b.line)
      .filter((occurrence, index, list) => {
        const before = list[index - 1];
        return before === undefined || before.path !== occurrence.path || before.line !== occurrence.line;
      });
  // A header that the view could not read has no identity. A record of the word is a declared desk only under a
  // registration by workspace-system as a binding that lists the desk facet, which a header may name.
  const registration = graph.registry.registrations.get(DESK.word);
  const registered =
    registration !== undefined &&
    registration.system === DESK.system &&
    registration.kind === DESK.kind &&
    registration.facets.includes(DESK.facet);
  const leftOut = once(
    unadmitted.filter((occurrence) => {
      if (occurrence.word !== DESK.word || occurrence.identity === undefined) return false;
      if (!isDeskIdentity(occurrence.identity)) return false;
      // The graph admits the occurrence of the highest band, so a lower one does not come back when it is repaired.
      const admitted = byIdentity.get(occurrence.identity);
      return admitted === undefined || admitted.band <= occurrence.band;
    }),
  );
  const mentions = unadmitted.filter(
    (occurrence) => registered && occurrence.word === DESK.word && occurrence.identity === undefined,
  );
  const possible = once([...mentions, ...unadmitted.filter((occurrence) => occurrence.word === undefined)]);
  const declares = all.length > 0 || leftOut.length > 0 || mentions.length > 0;
  return { all, byIdentity, seats, unseated, leftOut, possible, declares, entries, groups, fronts };
}

type Report = (check: CheckId, path: string, line: number, identity: string, trace: string, text: string) => void;

/** The systems a workspace composes: the names its `composition.systems` lists. */
const composedSystems = (workspace: Node): ReadonlySet<string> =>
  new Set(
    fields(workspace, 'composition', 'systems').flatMap((field) =>
      field.value.kind === 'list'
        ? field.value.items.flatMap((item) =>
            item.kind === 'ref' && item.discriminator === 'system' ? [item.name.toLowerCase()] : [],
          )
        : [],
    ),
  );

/** Rule 1: a desk sits in one workspace, which composes the systems that register its `takes` and `gives` words. */
function checkSeats(desks: Desks, graph: Graph, report: Report): void {
  // Read once for each workspace, whatever the number of desks that sit in it.
  const composedBy = new Map<string, ReadonlySet<string>>();
  for (const seat of desks.seats.values()) {
    const { desk, workspace } = seat;
    let composed: ReadonlySet<string> | undefined;
    if (workspace === undefined)
      report(
        DESK_STRUCTURE_CHECKS.seat,
        desk.source.path,
        seat.line,
        desk.identity,
        'not-checked-here',
        `${desk.name} sits in ${seat.named}, a workspace that is not admitted here; whether it composes the systems that register the desk's words is not checked here, and no pass is claimed for it.`,
      );
    else {
      composed = composedBy.get(workspace.identity);
      if (composed === undefined) {
        composed = composedSystems(workspace);
        composedBy.set(workspace.identity, composed);
      }
    }
    for (const key of ['takes', 'gives'] as const) {
      const seen = new Set<string>();
      for (const field of fields(desk, 'work', key)) {
        if (field.value.kind !== 'list') continue;
        for (const item of field.value.items) {
          if (!('text' in item) || seen.has(item.text)) continue;
          seen.add(item.text);
          const system = graph.registry.registrations.get(item.text)?.system;
          // The registry needs no workspace, so a word that no system registers is reported wherever the desk sits.
          if (system === undefined)
            report(
              DESK_STRUCTURE_CHECKS.seat,
              desk.source.path,
              field.span.line,
              desk.identity,
              'unregistered-word',
              `${desk.name} lists ${item.text} in work.${key}, and no system registers that word here; a desk takes and gives words of the systems its workspace composes.`,
            );
          else if (composed !== undefined && !BUILTIN_SYSTEMS.includes(system) && !composed.has(system))
            report(
              DESK_STRUCTURE_CHECKS.seat,
              desk.source.path,
              field.span.line,
              desk.identity,
              'word-outside-workspace',
              `${desk.name} lists ${item.text} in work.${key}; ${system} registers that word, and ${seat.named} does not compose ${system}.`,
            );
        }
      }
    }
  }
}

/** Rule 2: a workspace that declares desks has exactly one entry desk, and its public agent is that desk's occupant. */
function checkEntries(desks: Desks, graph: Graph, report: Report): void {
  for (const [key, group] of desks.groups) {
    const { desk: first, workspace, named, line } = group[0]!;
    const entries = desks.fronts.get(key) ?? [];
    const entry = entries[0];
    // Two entry desks are a breach wherever their workspace is held.
    if (entry !== undefined)
      for (const second of entries.slice(1))
        report(
          DESK_STRUCTURE_CHECKS.entry,
          second.source.path,
          desks.entries.get(second.identity)!,
          second.identity,
          'second-entry-desk',
          `${second.name} is a second entry desk of ${named}; ${entry.name} is its entry desk already (${entry.source.path}:${entry.source.line}), and a workspace has exactly one.`,
        );
    if (workspace === undefined) {
      const names = group.map((seat) => seat.desk.name);
      // A second entry desk among these desks settles the count, and only the occupants are left open.
      const open =
        entries.length > 1
          ? 'whether the occupant of each entry desk is its public agent'
          : 'whether it has exactly one entry desk, occupied by its public agent,';
      report(
        DESK_STRUCTURE_CHECKS.entry,
        first.source.path,
        line,
        first.identity,
        'not-checked-here',
        `${listed(names)} ${names.length === 1 ? 'sits' : 'sit'} in ${named}, a workspace that is not admitted here; ${open} is not checked here, and no pass is claimed for it.`,
      );
      continue;
    }
    if (entry === undefined) {
      const names = group.map((seat) => seat.desk.name);
      // A desk that is written and was not read may be the entry desk this workspace is missing: a declaration that the
      // view left out, whatever it wrote, a line it left out that may declare a desk, or a desk that sets seat.entry
      // on a seat that cannot be read. The finding that refused it, or its file, says what is wrong, and the workspace
      // is not told that it has no entry desk.
      const leftOut = desks.leftOut.map(
        (occurrence) => `${occurrence.name ?? 'a desk'} (${occurrence.path}:${occurrence.line})`,
      );
      const shown = leftOut.length > 3 ? [...leftOut.slice(0, 3), `${leftOut.length - 3} more`] : leftOut;
      const [stray] = desks.possible;
      const unseated = desks.unseated.filter((desk) => desks.entries.has(desk.identity)).map((desk) => desk.name);
      const written = [
        ...(leftOut.length === 0
          ? []
          : [`${listed(shown)} ${leftOut.length === 1 ? 'is' : 'are'} declared and not admitted here`]),
        ...(stray === undefined
          ? []
          : [
              desks.possible.length === 1
                ? `1 line that may declare a desk is not read here (${stray.path}:${stray.line})`
                : `${desks.possible.length} lines that may declare a desk are not read here (the first at ${stray.path}:${stray.line})`,
            ]),
        ...(unseated.length === 0
          ? []
          : [
              `${listed(unseated)} ${unseated.length === 1 ? 'sets' : 'set'} seat.entry on a seat whose workspace cannot be read`,
            ]),
      ];
      if (written.length > 0)
        report(
          DESK_STRUCTURE_CHECKS.entry,
          workspace.source.path,
          workspace.source.line,
          workspace.identity,
          'not-checked-here',
          `${listed(names)} ${names.length === 1 ? 'sits' : 'sit'} in ${named}, and none of the desks read here is its entry desk; ${written.join(
            ', and ',
          )}, so whether ${named} has exactly one entry desk is not checked here, and no pass is claimed for it.`,
        );
      else
        report(
          DESK_STRUCTURE_CHECKS.entry,
          workspace.source.path,
          workspace.source.line,
          workspace.identity,
          'no-entry-desk',
          `${named} declares ${names.length} ${names.length === 1 ? 'desk' : 'desks'} (${names.join(
            ', ',
          )}) and no entry desk; a workspace that declares desks has exactly one, the desk whose seat.entry is true.`,
        );
      continue;
    }
    // A workspace that names no public agent, as one that ia init creates, has no occupant to compare.
    const agent = referenceIn(workspace, 'composition', 'public-agent', 'agent', graph);
    if (agent === undefined) continue;
    // The two are compared as admitted records: a name alone does not say which agent it is.
    if (agent.node === undefined) {
      report(
        DESK_STRUCTURE_CHECKS.entry,
        workspace.source.path,
        agent.line,
        workspace.identity,
        'not-checked-here',
        `${named} names the public agent ${agent.name}, which is not admitted here; whether that agent is the occupant of its entry desk is not checked here, and no pass is claimed for it.`,
      );
      continue;
    }
    // Every entry desk is compared, however many there are: a second one does not excuse the occupant of either.
    const article = entries.length === 1 ? 'the' : 'an';
    for (const desk of entries) {
      const occupant = referenceIn(desk, 'seat', 'occupant', 'agent', graph);
      if (occupant === undefined) continue;
      if (occupant.node === undefined)
        report(
          DESK_STRUCTURE_CHECKS.entry,
          desk.source.path,
          occupant.line,
          desk.identity,
          'not-checked-here',
          `${desk.name} is ${article} entry desk of ${named}, and its occupant ${occupant.name} is not admitted here; whether that occupant is the workspace's public agent, ${agent.node.name}, is not checked here, and no pass is claimed for it.`,
        );
      else if (occupant.node.identity !== agent.node.identity)
        report(
          DESK_STRUCTURE_CHECKS.entry,
          desk.source.path,
          occupant.line,
          desk.identity,
          'entry-occupant',
          `${desk.name} is ${article} entry desk of ${named}, and its occupant is ${occupant.node.name}; ${article} entry desk's occupant is the workspace's public agent, ${agent.node.name}.`,
        );
    }
  }
}

/** Rule 3: a desk routes to a desk of its own workspace, or to the entry desk of another. */
function checkRoutes(desks: Desks, graph: Graph, report: Report): void {
  const deskAt = (identity: string | null): Node | undefined =>
    identity === null ? undefined : desks.byIdentity.get(identity);
  // A reference written with the word resolves to a record of the first facet its registration lists, so `@desk` names
  // a declared desk only while the word is registered under workspace-system as a binding whose first facet is desk.
  const registration = graph.registry.registrations.get(DESK.word);
  const wordNamesDesk =
    registration !== undefined &&
    registration.system === DESK.system &&
    registration.kind === DESK.kind &&
    registration.facets[0] === DESK.facet;
  // A row that names another word, or the identity of another kind of record, is not a route between desks; the graph
  // refuses it once its target is admitted.
  const namesDesk = (edge: Edge): boolean =>
    edge.reference.kind === 'ref'
      ? wordNamesDesk && edge.reference.discriminator === DESK.word
      : edge.reference.identity.startsWith(DESK_IDENTITY);
  const named = (edge: Edge): string => (edge.reference.kind === 'ref' ? edge.reference.name : edge.reference.identity);
  for (const edge of graph.edges) {
    if (edge.predicate !== 'route') continue;
    // The graph sets both ends by each row's direction, so a row written routed-by has its author as the target.
    const from = deskAt(edge.from);
    const to = deskAt(edge.to);
    const held = from ?? to;
    // A desk whose seat names no workspace is the schema's finding: no route it holds is judged here, and that
    // includes a route whose other end is not admitted.
    if (held === undefined || !desks.seats.has(held.identity)) continue;
    // The finding is reported where the row is written, under the desk that wrote it: the routing desk's own row
    // when it wrote one, else the row of the desk that receives.
    const row = edge.assertions.find((assertion) => assertion.author === held.identity) ?? edge.assertions[0] ?? edge;
    const at = row.source;
    if (edge.from === null || edge.to === null) {
      if (namesDesk(edge))
        report(
          DESK_STRUCTURE_CHECKS.routes,
          at.path,
          at.line,
          row.author,
          'not-checked-here',
          `${held.name} ${edge.to === null ? 'routes to' : 'is routed-by'} ${named(edge)}, a desk that is not admitted here; whether the route stays inside one workspace or reaches an entry desk is not checked here, and no pass is claimed for it.`,
        );
      continue;
    }
    if (from === undefined || to === undefined) continue;
    const source = desks.seats.get(from.identity);
    const target = desks.seats.get(to.identity);
    // A desk whose seat names no workspace is the schema's finding; its routes are not judged here.
    if (source === undefined || target === undefined || source.key === target.key) continue;
    if (desks.entries.has(to.identity)) {
      // The rule allows the entry desk of another workspace whose records are admitted with it. Where that workspace
      // is not admitted the rule does not say the route is allowed, whatever rule 2 finds among the desks seated there.
      if (target.workspace === undefined)
        report(
          DESK_STRUCTURE_CHECKS.routes,
          at.path,
          at.line,
          row.author,
          'not-checked-here',
          `${from.name} of ${source.named} routes to ${to.name}, an entry desk of ${target.named}, a workspace that is not admitted here; a route may reach the entry desk of a workspace whose records are admitted with it, so this route is not checked here, and no pass is claimed for it.`,
        );
      continue;
    }
    const fronts = desks.fronts.get(target.key) ?? [];
    report(
      DESK_STRUCTURE_CHECKS.routes,
      at.path,
      at.line,
      row.author,
      'past-the-front-desk',
      `${from.name} of ${source.named} routes to ${to.name}, a desk of ${target.named} that is not its entry desk; work crosses between workspaces through the entry desk${
        fronts.length === 1 ? `, ${fronts[0]!.name}` : ''
      }.`,
    );
  }
}

/** Rule 4: a desk's name and its activity names fit a binding key, and each activity is a name, a shape and a phase. */
function checkNames(desks: Desks, report: Report): void {
  for (const desk of desks.all) {
    const { path, line } = desk.source;
    if (!DESK_NAME.test(desk.displayName))
      report(
        DESK_STRUCTURE_CHECKS.names,
        path,
        line,
        desk.identity,
        'desk-name',
        `the desk name ${desk.displayName} does not fit a binding key; a desk name is lowercase letters, with single hyphens allowed between them.`,
      );
    if (RESERVED_NAMES.has(desk.name))
      report(
        DESK_STRUCTURE_CHECKS.names,
        path,
        line,
        desk.identity,
        'reserved-name',
        `the desk name ${desk.displayName} is reserved; work, delivery and knowledge are the built-in entry points, and development is the retired one.`,
      );
    // A list field may be written more than once, so a name is counted across every occurrence of work.activities.
    const uses = new Map<string, { readonly count: number; readonly line: number }>();
    for (const field of fields(desk, 'work', 'activities')) {
      if (field.value.kind !== 'list') continue;
      for (const item of field.value.items) {
        if (!('text' in item)) continue;
        const words = item.text.split(/\s+/).filter((word) => word !== '');
        const [name, shape, phase] = words;
        if (
          name === undefined ||
          shape === undefined ||
          phase === undefined ||
          words.length !== 3 ||
          !(SHAPES as readonly string[]).includes(shape) ||
          !(PHASES as readonly string[]).includes(phase)
        )
          report(
            DESK_STRUCTURE_CHECKS.names,
            path,
            field.span.line,
            desk.identity,
            'activity-form',
            `${desk.name} lists the activity "${item.text}"; an activity is <name> <shape> <phase>, the shape one of ${SHAPES.join(', ')} and the phase one of ${PHASES.join(', ')}.`,
          );
        // Only an activity of three words has a name to read.
        if (name === undefined || words.length !== 3) continue;
        if (!ACTIVITY_NAME.test(name))
          report(
            DESK_STRUCTURE_CHECKS.names,
            path,
            field.span.line,
            desk.identity,
            'activity-name',
            `${desk.name} lists the activity "${item.text}", whose name ${name} does not fit a binding key; an activity name starts with a lowercase letter and holds lowercase letters, digits and hyphens.`,
          );
        const use = uses.get(name);
        uses.set(
          name,
          use === undefined
            ? { count: 1, line: field.span.line }
            : { count: use.count + 1, line: use.count === 1 ? field.span.line : use.line },
        );
      }
    }
    for (const [name, use] of uses)
      if (use.count > 1)
        report(
          DESK_STRUCTURE_CHECKS.names,
          path,
          use.line,
          desk.identity,
          'duplicate-activity',
          `${desk.name} names the activity ${name} ${use.count} times; an activity name is used once within a desk.`,
        );
  }
}

/**
 * The desk structure checks as assessments. A repository that declares a desk gets one for each of the four checks,
 * also where the view left out every desk it declares, and then with no desk finding; one that declares no desk gets
 * none. A check reads `not-evaluated` where it reports `not-checked-here`, and while it did not read a desk declaration
 * or a line that may declare one, since it claims no pass over that desk. No rule reads an occurrence of `unadmitted`,
 * which the caller's view lists as left out, and rules 1 to 3 leave an admitted desk whose `seat.workspace` cannot be
 * read to its schema. Under the shipped `@desk` schema admission refuses such a desk, so it is among `nodes` only where
 * a graph is evaluated without admission. The outcome of every other assessment is `pass`, since every finding is a
 * warning, and one with a finding other than `not-checked-here` is marked `breached`: its rule is broken (C34).
 */
export function deskStructureAssessments(
  nodes: readonly Node[],
  graph: Graph,
  unadmitted: readonly UnadmittedOccurrence[] = [],
): readonly Assessment[] {
  const desks = desksOf(nodes, graph, unadmitted);
  if (!desks.declares) return [];
  const found = new Map<CheckId, Finding[]>();
  const unavailable = new Set<CheckId>();
  const broken = new Set<CheckId>();
  const report: Report = (check, path, line, identity, trace, text) => {
    if (trace === 'not-checked-here') unavailable.add(check);
    else broken.add(check);
    const finding: Finding = {
      code: WORKSPACE_STRUCTURE_CODE,
      severity: 'warning',
      path,
      line,
      identity,
      message: `${path}:${line}: ${trace}: ${text}`,
    };
    const findings = found.get(check);
    if (findings === undefined) found.set(check, [finding]);
    else findings.push(finding);
  };
  checkSeats(desks, graph, report);
  checkEntries(desks, graph, report);
  checkRoutes(desks, graph, report);
  checkNames(desks, report);
  if (desks.unseated.length > 0)
    for (const check of [DESK_STRUCTURE_CHECKS.seat, DESK_STRUCTURE_CHECKS.entry, DESK_STRUCTURE_CHECKS.routes])
      unavailable.add(check);
  if (desks.leftOut.length > 0 || desks.possible.length > 0)
    for (const check of Object.values(DESK_STRUCTURE_CHECKS)) unavailable.add(check);
  return Object.values(DESK_STRUCTURE_CHECKS)
    .sort(compare)
    .map((check) => assess(check, 'graph', found.get(check) ?? [], unavailable.has(check), broken.has(check)));
}
