import { BUILTIN_SYSTEMS, PHASES, SHAPES } from '@inventarch/language';
import type { CompiledValue } from '@inventarch/language';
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
 * as a pass. The message names its trace right after the location.
 */
export { DESK_STRUCTURE_CHECKS } from './check-ids.js';
type CheckId = (typeof DESK_STRUCTURE_CHECKS)[keyof typeof DESK_STRUCTURE_CHECKS];

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/**
 * The system that registers the `desk` word. A workspace's own word and schema named `desk` replace that pair, and a
 * record of such a word is not a declared desk: its identity is its own system's, and its schema states other fields.
 */
const DESK_SYSTEM = 'workspace-system';
/** A desk name leads a binding key: lowercase letters, with single hyphens allowed between them. */
const DESK_NAME = /^[a-z]+(?:-[a-z]+)*$/;
/** An activity name is the activity part of a binding key, and never the wildcard. */
const ACTIVITY_NAME = /^[a-z][a-z0-9-]*$/;
/** The built-in entry points and the retired one: a key that starts with one of them never names a declared desk. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['work', 'delivery', 'knowledge', 'development']);

/** A flag is set when it is written bare or as `true`. */
const isSet = (value: CompiledValue): boolean =>
  value.kind === 'none' || (value.kind === 'scalar' && value.text === 'true');
const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

interface Named {
  /** The name as written. */
  readonly name: string;
  /** The record the reference resolves to, when it is among the admitted records. */
  readonly node: Node | undefined;
  readonly line: number;
}
/**
 * The reference to a `word` record that a record holds in one field. Undefined when the field is absent, written more
 * than once or not a reference to that word: the record's schema reports each of those.
 */
function referenceIn(node: Node, section: string, key: string, word: string, graph: Graph): Named | undefined {
  const declared = fields(node, section, key);
  const field = declared.length === 1 ? declared[0] : undefined;
  if (field === undefined || field.value.kind !== 'ref' || field.value.discriminator !== word) return undefined;
  const resolved = (graph.referencesFrom.get(node.identity) ?? []).find((row) => row.field === `${section}.${key}`);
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
interface Desks {
  /** Every admitted desk, a record of the `desk` word that workspace-system registers, by path, then line. */
  readonly all: readonly Node[];
  readonly byIdentity: ReadonlyMap<string, Node>;
  /** The seat of each desk whose `seat.workspace` names a workspace, by the desk's identity. */
  readonly seats: ReadonlyMap<string, Seat>;
  /** The line of `seat.entry` on each entry desk, by the desk's identity. */
  readonly entries: ReadonlyMap<string, number>;
}
function desksOf(nodes: readonly Node[], graph: Graph): Desks {
  const all = nodes
    .filter((node) => node.discriminator === 'desk' && node.system === DESK_SYSTEM)
    .sort(
      (a, b) =>
        compare(a.source.path, b.source.path) || a.source.line - b.source.line || compare(a.identity, b.identity),
    );
  const seats = new Map<string, Seat>();
  const entries = new Map<string, number>();
  for (const desk of all) {
    const workspace = referenceIn(desk, 'seat', 'workspace', 'workspace', graph);
    if (workspace !== undefined)
      seats.set(desk.identity, {
        desk,
        key: workspace.node?.identity ?? workspace.name.toLowerCase(),
        workspace: workspace.node,
        named: workspace.node?.name ?? workspace.name,
        line: workspace.line,
      });
    const entry = fields(desk, 'seat', 'entry').find((field) => isSet(field.value));
    if (entry !== undefined) entries.set(desk.identity, entry.span.line);
  }
  return { all, byIdentity: new Map(all.map((desk) => [desk.identity, desk] as const)), seats, entries };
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
  for (const seat of desks.seats.values()) {
    const { desk, workspace } = seat;
    if (workspace === undefined) {
      report(
        DESK_STRUCTURE_CHECKS.seat,
        desk.source.path,
        seat.line,
        desk.identity,
        'not-checked-here',
        `${desk.name} sits in ${seat.named}, a workspace that is not admitted here; whether it composes the systems that register the desk's words is not checked here, and no pass is claimed for it.`,
      );
      continue;
    }
    const composed = composedSystems(workspace);
    for (const key of ['takes', 'gives'] as const) {
      const seen = new Set<string>();
      for (const field of fields(desk, 'work', key)) {
        if (field.value.kind !== 'list') continue;
        for (const item of field.value.items) {
          if (!('text' in item) || seen.has(item.text)) continue;
          seen.add(item.text);
          const system = graph.registry.registrations.get(item.text)?.system;
          if (system === undefined)
            report(
              DESK_STRUCTURE_CHECKS.seat,
              desk.source.path,
              field.span.line,
              desk.identity,
              'unregistered-word',
              `${desk.name} lists ${item.text} in work.${key}, and no system registers that word here; a desk takes and gives words of the systems its workspace composes.`,
            );
          else if (!BUILTIN_SYSTEMS.includes(system) && !composed.has(system))
            report(
              DESK_STRUCTURE_CHECKS.seat,
              desk.source.path,
              field.span.line,
              desk.identity,
              'word-outside-workspace',
              `${desk.name} lists ${item.text} in work.${key}; ${system} registers that word, and ${workspace.name} does not compose ${system}.`,
            );
        }
      }
    }
  }
}

/** Rule 2: a workspace that declares desks has exactly one entry desk, and its public agent is that desk's occupant. */
function checkEntries(desks: Desks, graph: Graph, report: Report): void {
  const groups = new Map<string, Seat[]>();
  for (const seat of desks.seats.values()) groups.set(seat.key, [...(groups.get(seat.key) ?? []), seat]);
  for (const group of groups.values()) {
    const { desk: first, workspace, named, line } = group[0]!;
    const entries = group.filter((seat) => desks.entries.has(seat.desk.identity)).map((seat) => seat.desk);
    const entry = entries[0];
    if (entry !== undefined && entries.length > 1) {
      // Two entry desks are a breach wherever their workspace is held.
      for (const second of entries.slice(1))
        report(
          DESK_STRUCTURE_CHECKS.entry,
          second.source.path,
          desks.entries.get(second.identity)!,
          second.identity,
          'second-entry-desk',
          `${second.name} is a second entry desk of ${named}; ${entry.name} is its entry desk already (${entry.source.path}:${entry.source.line}), and a workspace has exactly one.`,
        );
    } else if (workspace === undefined) {
      const names = group.map((seat) => seat.desk.name);
      report(
        DESK_STRUCTURE_CHECKS.entry,
        first.source.path,
        line,
        first.identity,
        'not-checked-here',
        `${listed(names)} ${names.length === 1 ? 'sits' : 'sit'} in ${named}, a workspace that is not admitted here; whether it has exactly one entry desk, occupied by its public agent, is not checked here, and no pass is claimed for it.`,
      );
    } else if (entry === undefined) {
      report(
        DESK_STRUCTURE_CHECKS.entry,
        workspace.source.path,
        workspace.source.line,
        workspace.identity,
        'no-entry-desk',
        `${named} declares ${group.length} ${group.length === 1 ? 'desk' : 'desks'} (${group
          .map((seat) => seat.desk.name)
          .join(
            ', ',
          )}) and no entry desk; a workspace that declares desks has exactly one, the desk whose seat.entry is true.`,
      );
    } else {
      // A workspace that names no public agent, as one that ia init creates, has no occupant to compare.
      const agent = referenceIn(workspace, 'composition', 'public-agent', 'agent', graph);
      const occupant = referenceIn(entry, 'seat', 'occupant', 'agent', graph);
      if (agent === undefined || occupant === undefined) continue;
      // The two are compared as admitted records: a name alone does not say which agent it is.
      if (agent.node === undefined || occupant.node === undefined) {
        const [holder, unseen] = agent.node === undefined ? [workspace, agent] : [entry, occupant];
        report(
          DESK_STRUCTURE_CHECKS.entry,
          holder.source.path,
          unseen.line,
          holder.identity,
          'not-checked-here',
          `${entry.name} is the entry desk of ${named}, whose public agent is ${agent.name}; ${
            agent.node === undefined ? 'that agent' : `the desk's occupant, ${occupant.name},`
          } is not admitted here, so whether the public agent occupies the entry desk is not checked here, and no pass is claimed for it.`,
        );
      } else if (agent.node.identity !== occupant.node.identity)
        report(
          DESK_STRUCTURE_CHECKS.entry,
          entry.source.path,
          occupant.line,
          entry.identity,
          'entry-occupant',
          `${entry.name} is the entry desk of ${named}, and its occupant is ${occupant.node.name}; the entry desk's occupant is the workspace's public agent, ${agent.node.name}.`,
        );
    }
  }
}

/** Rule 3: a desk routes to a desk of its own workspace, or to the entry desk of another. */
function checkRoutes(desks: Desks, graph: Graph, report: Report): void {
  const deskAt = (identity: string | null): Node | undefined =>
    identity === null ? undefined : desks.byIdentity.get(identity);
  // A row that names another word is not a route between desks; the graph refuses it once its target is admitted.
  const namesDesk = (edge: Edge): boolean => edge.reference.kind !== 'ref' || edge.reference.discriminator === 'desk';
  const named = (edge: Edge): string => (edge.reference.kind === 'ref' ? edge.reference.name : edge.reference.identity);
  for (const edge of graph.edges) {
    if (edge.predicate !== 'route') continue;
    // The graph sets both ends by each row's direction, so a row written routed-by has its author as the target.
    const from = deskAt(edge.from);
    const to = deskAt(edge.to);
    const held = from ?? to;
    if (held === undefined) continue;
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
    if (from === undefined || to === undefined || desks.entries.has(to.identity)) continue;
    const source = desks.seats.get(from.identity);
    const target = desks.seats.get(to.identity);
    // A desk whose seat names no workspace is the schema's finding; its routes are not judged here.
    if (source === undefined || target === undefined || source.key === target.key) continue;
    const fronts = [...desks.seats.values()].filter(
      (seat) => seat.key === target.key && desks.entries.has(seat.desk.identity),
    );
    report(
      DESK_STRUCTURE_CHECKS.routes,
      at.path,
      at.line,
      row.author,
      'past-the-front-desk',
      `${from.name} of ${source.named} routes to ${to.name}, a desk of ${target.named} that is not its entry desk; work crosses between workspaces through the entry desk${
        fronts.length === 1 ? `, ${fronts[0]!.desk.name}` : ''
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
 * The desk structure checks as assessments, one per check that has something to say (an assessment with no finding is
 * not added, so a repository that declares no desk keeps its report unchanged). Every finding is a warning.
 */
export function deskStructureAssessments(nodes: readonly Node[], graph: Graph): readonly Assessment[] {
  const desks = desksOf(nodes, graph);
  if (desks.all.length === 0) return [];
  const found = new Map<CheckId, Finding[]>();
  const unavailable = new Set<CheckId>();
  const report: Report = (check, path, line, identity, trace, text) => {
    if (trace === 'not-checked-here') unavailable.add(check);
    found.set(check, [
      ...(found.get(check) ?? []),
      {
        code: WORKSPACE_STRUCTURE_CODE,
        severity: 'warning',
        path,
        line,
        identity,
        message: `${path}:${line}: ${trace}: ${text}`,
      },
    ]);
  };
  checkSeats(desks, graph, report);
  checkEntries(desks, graph, report);
  checkRoutes(desks, graph, report);
  checkNames(desks, report);
  return [...found]
    .sort(([a], [b]) => compare(a, b))
    .map(([check, findings]) => assess(check, 'graph', findings, unavailable.has(check)));
}
