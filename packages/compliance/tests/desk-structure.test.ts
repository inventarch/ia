import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KERNEL_DIGEST, LANGUAGE_VERSION, buildRegistry, compile, parse } from '@inventarch/language';
import type { CompiledRecord, Location } from '@inventarch/language';
import { load } from '@inventarch/graph';
import {
  CHECK_IDS,
  DESK_STRUCTURE_CHECKS,
  WORKSPACE_STRUCTURE_CODE,
  canonSeverity,
  deskStructureAssessments,
  evaluate,
  ruleOutcome,
} from '../src/index.js';
import type { UnadmittedOccurrence } from '../src/index.js';

// Rules 1 to 4 of docs/specs/desks, section 3: each case adds its own workspaces, agents and desks to this repository's
// own records and runs the built-in desk checks. Every finding is a warning.
const root = resolve(import.meta.dirname, '../../..');
const SKIP = new Set(['node_modules', 'dist', '.git']);
const FLOOR: Location = { placement: { kind: 'floor', band: 10, reach: '' }, provenance: 'bootstrap' };
const AUTHORED: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };

/** Where the records of an installed distribution are held. */
const INSTALLED: Location = { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' };

interface Input {
  readonly path: string;
  readonly text: string;
  readonly location: Location;
}
/**
 * This repository's own `.ia/src`, read as tests/canon-corpus.test.ts reads it: the conformance fixture the other
 * suites share has no `@desk`. It is parsed and compiled once for the file; a case compiles only its own sources.
 * `change` rewrites or adds sources before the registry is built, for a case that needs another registration of `desk`.
 */
function corpusOf(change: (inputs: readonly Input[]) => readonly Input[] = (inputs) => inputs) {
  const read: Input[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(resolve(root, path), { withFileTypes: true })) {
      if (SKIP.has(entry.name.toLowerCase())) continue;
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name.endsWith('.ia'))
        read.push({
          path: child,
          text: readFileSync(resolve(root, child), 'utf8'),
          location: child.startsWith('.ia/src/floor/') ? FLOOR : AUTHORED,
        });
    }
  };
  walk('.ia/src');
  const inputs = [...change(read)].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sources = inputs.map((input) => ({ ...parse(input.text, input.path), location: input.location }));
  const built = buildRegistry(sources);
  const refused = [...sources.flatMap((source) => source.diagnostics), ...built.diagnostics].filter(
    (d) => d.severity === 'error',
  );
  if (refused.length > 0) throw new Error(`the corpus is refused: ${JSON.stringify(refused)}`);
  const { registry } = built;
  const first = sources.flatMap((s) => compile(s.ast, registry, s.location, []).records);
  const records = sources.flatMap(
    (s) =>
      compile(
        s.ast,
        registry,
        s.location,
        first.filter((r) => r.source.path !== s.ast.path),
      ).records,
  );
  return { inputs, registry, records };
}
type Corpus = ReturnType<typeof corpusOf>;
const corpus = corpusOf();

type Source = readonly [path: string, text: string, location?: Location];
/**
 * A corpus's records with a case's own files beside them, authored unless the file says where it is held. A file that
 * does not compile fails the case.
 */
function graphIn(base: Corpus, ...files: readonly Source[]) {
  const parsed = files.map(([path, text, location = AUTHORED]) => ({ ...parse(text, path), location }));
  const pass = (pool: readonly CompiledRecord[]) =>
    parsed.map((file) =>
      compile(
        file.ast,
        base.registry,
        file.location,
        pool.filter((r) => r.source.path !== file.ast.path),
      ),
    );
  const compiled = pass([...base.records, ...pass(base.records).flatMap((result) => result.records)]);
  const graph = load([...base.records, ...compiled.flatMap((result) => result.records)], base.registry, {
    sources: [...base.inputs, ...files.map(([path, text, location = AUTHORED]) => ({ path, text, location }))],
    languageVersion: LANGUAGE_VERSION,
    kernelDigest: KERNEL_DIGEST,
    location: '',
  });
  const refused = [
    ...parsed.flatMap((file) => file.diagnostics),
    ...compiled.flatMap((result) => result.diagnostics),
    ...graph.diagnostics,
  ].filter((d) => d.severity === 'error');
  if (refused.length > 0) throw new Error(`the fixture is refused: ${JSON.stringify(refused)}`);
  return graph;
}
/** This repository's records with a case's own files beside them. */
const graphOf = (...files: readonly Source[]) => graphIn(corpus, ...files);
type TestGraph = ReturnType<typeof graphIn>;
const nodesOf = (graph: TestGraph) => [...graph.nodes.values()];

const file = (...records: readonly string[]): string => `#! ia 1.0\n\n${records.join('\n')}`;
/** `text` with its one occurrence of `old` replaced; a source that lost the text fails the case. */
const swap = (text: string, old: string, next: string): string => {
  if (text.split(old).length !== 2) throw new Error(`the source does not hold exactly one ${JSON.stringify(old)}`);
  return text.replace(old, () => next);
};
/** `text` with an item line nested under its one field line `line`, a field written directly in a section. */
const nest = (text: string, line: string, item: string): string =>
  swap(text, `    ${line}\n`, `    ${line}\n      - ${item}\n`);
/** The 1-based line of the first line holding `needle`; a fixture that lost the line fails the case. */
const lineOf = (text: string, needle: string): number => {
  const index = text.split('\n').findIndex((line) => line.includes(needle));
  if (index < 0) throw new Error(`the fixture has no line holding ${needle}`);
  return index + 1;
};

const SYSTEMS = ['agent-system', 'workspace-system', 'learning-system', 'work-system'];
interface Ws {
  readonly name: string;
  readonly systems?: readonly string[];
  readonly publicAgent?: string;
}
const ws = ({ name, systems = SYSTEMS, publicAgent }: Ws): string =>
  `@workspace ${name}\n  meaning\n    says "Workspace ${name}."\n    answers "What does ${name} hold?"\n  composition\n    systems [${systems
    .map((system) => `@system ${system}`)
    .join(', ')}]\n${publicAgent === undefined ? '' : `    public-agent @agent ${publicAgent}\n`}`;
const agent = (name: string): string =>
  `@agent ${name}\n  meaning\n    says "Agent ${name}."\n    answers "Who is ${name}?"\n  governance\n    applies []\n`;
interface Desk {
  readonly name: string;
  readonly workspace?: string;
  /** The value written after `entry`: `true`, `false`, or the empty string for the bare flag. Absent: no line. */
  readonly entry?: string;
  readonly occupant?: string;
  readonly takes?: readonly string[];
  readonly gives?: readonly string[];
  readonly activities?: readonly string[];
  /** Further lines of the `work` section, written after the three lists: a list field may be written more than once. */
  readonly work?: readonly string[];
  readonly relationships?: readonly string[];
}
const desk = ({
  name,
  workspace = 'newsroom',
  entry,
  occupant = 'editor',
  takes = ['observation'],
  gives = ['task'],
  activities = ['draft execution act'],
  work = [],
  relationships = [],
}: Desk): string =>
  `@desk ${name}\n  meaning\n    says "Desk ${name}."\n    answers "What is done at ${name}?"\n  seat\n    workspace @workspace ${workspace}\n${
    entry === undefined ? '' : `    entry${entry === '' ? '' : ` ${entry}`}\n`
  }    occupant @agent ${occupant}\n  work\n    takes [${takes.join(', ')}]\n    gives [${gives.join(', ')}]\n    activities [${activities
    .map((activity) => JSON.stringify(activity))
    .join(', ')}]\n${work.map((row) => `    ${row}\n`).join('')}${
    relationships.length === 0 ? '' : `  relationships\n${relationships.map((row) => `    ${row}\n`).join('')}`
  }`;

const PATH = '.ia/src/desks/newsroom.ia';
const { seat: SEAT, entry: ENTRY, routes: ROUTES, names: NAMES } = DESK_STRUCTURE_CHECKS;
const id = (name: string): string => `workspace-system/binding/desk/${name}`;
const found = (graph: TestGraph, check?: string) =>
  deskStructureAssessments(nodesOf(graph), graph)
    .filter((a) => check === undefined || a.check === check)
    .flatMap((a) => a.findings);
const traces = (graph: TestGraph, check?: string) =>
  found(graph, check).map((f) => /: ([a-z-]+): /.exec(f.message)?.[1]);
const outcome = (graph: TestGraph, check: string) => evaluate(graph).verdicts.find((v) => v.check === check)?.outcome;
/** Whether the rule of `check` is kept (C34): what a check, a law or an obligation reads. */
const rule = (graph: TestGraph, check: string) => ruleOutcome(evaluate(graph).verdicts.find((v) => v.check === check)!);

describe('the desks this repository ships and declares', () => {
  it('desk-example-ok: the desks example keeps every rule, so each desk check passes with nothing to report', () => {
    const graph = graphOf([
      '.ia/src/records/desks.ia',
      readFileSync(resolve(root, 'examples/public-language/records/desks.ia'), 'utf8'),
    ]);
    expect(
      nodesOf(graph)
        .filter((node) => node.discriminator === 'desk')
        .map((node) => node.name)
        .sort(),
    ).toEqual(['art', 'editor', 'writing']);
    const kept = [ENTRY, NAMES, ROUTES, SEAT].map((check) => ({
      check,
      scope: 'graph',
      outcome: 'pass',
      findings: [],
    }));
    expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual(kept);
    expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual(
      kept.map((assessment) => expect.objectContaining(assessment)),
    );
  });
  it('desk-none: this repository declares no desk, and its report holds no desk verdict', () => {
    const graph = graphOf();
    expect(nodesOf(graph).filter((node) => node.discriminator === 'desk')).toEqual([]);
    expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual([]);
    expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual([]);
  });
  it('desk-installed: a desk held at the installed band is read, and an authored desk of its name replaces it', () => {
    const STORE = '.ia/store/newsroom/desks.ia';
    const installed = file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'Work', entry: 'true' }));
    const alone = graphOf([STORE, installed, INSTALLED]);
    expect(traces(alone)).toEqual(['desk-name', 'reserved-name']);
    expect(found(alone, NAMES).map((f) => [f.path, f.line])).toEqual([
      [STORE, lineOf(installed, '@desk Work')],
      [STORE, lineOf(installed, '@desk Work')],
    ]);
    // The authored desk wins the identity, so the installed one is not read beside it.
    const authored = file(desk({ name: 'work', entry: 'true' }));
    const shadowed = graphOf([STORE, installed, INSTALLED], [PATH, authored]);
    expect(traces(shadowed)).toEqual(['reserved-name']);
    expect(found(shadowed, NAMES)[0]).toMatchObject({
      path: PATH,
      line: lineOf(authored, '@desk work'),
      identity: id('work'),
    });
  });
});

describe('a record of another registration of the desk word is not a declared desk', () => {
  // docs/specs/desks, section 2: a declared desk is workspace-system/binding/desk/<name>. Each case builds the registry
  // again from this repository's sources with the registration of `desk` changed, so the record is a real one.
  const SYSTEM = '.ia/src/systems/workspace-system/system.ia';
  const SCHEMA = '.ia/src/systems/workspace-system/schemas/desk.schema.ia';
  const registration = (kind: 'binding' | 'definition', facet: string): string =>
    [
      `    desk lowers to ${kind}`,
      `      category ${kind === 'binding' ? 'process' : 'representation'}`,
      `      facets [${facet}]`,
      '      schema @schema desk',
      `      artifact-set ${kind === 'binding' ? 'execution' : 'product-definition'}`,
      '      primitive Attention',
      `      move ${kind === 'binding' ? 'Delegation' : 'Observation'}`,
      '',
    ].join('\n');
  const REGISTRATION = registration('binding', 'desk');
  const CONSENT = '    route desk using desk\n';
  const desksIn = (graph: TestGraph) =>
    nodesOf(graph)
      .filter((node) => node.discriminator === 'desk')
      .map((node) => node.identity);
  // The same desk breaks rules 2 and 4 under the public registration.
  const BROKEN = file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'Delivery' }));
  // A `@desk` header that a view left out and could not read: it has the word, and no identity.
  const UNREAD: UnadmittedOccurrence = { word: 'desk', band: 100, path: '.ia/src/desks/left.ia', line: 3 };
  it('desk-public-registration: the desk of these cases is reported under the public registration', () => {
    expect(traces(graphOf([PATH, BROKEN]))).toEqual(['no-entry-desk', 'desk-name', 'reserved-name']);
  });
  // A registration that replaces the public one: another kind and facet, then each of the two alone.
  it.each([
    ['definition', 'furniture'],
    ['definition', 'desk'],
    ['binding', 'furniture'],
  ] as const)(
    'desk-replaced-registration: workspace-system registers desk as a %s with the facet %s',
    (kind, facet) => {
      const replaced = corpusOf((inputs) =>
        inputs.map((input) =>
          input.path === SYSTEM
            ? {
                ...input,
                text: swap(
                  swap(input.text, REGISTRATION, registration(kind, facet)),
                  CONSENT,
                  kind === 'binding' ? CONSENT : '',
                ),
              }
            : input.path === SCHEMA && kind === 'definition'
              ? {
                  ...input,
                  text: file(
                    '@schema desk\n  lowers to definition\n  sections\n    must have meaning\n    closed\n  fields\n    must have meaning.says as text\n    must have meaning.answers as text\n',
                  ),
                }
              : input,
        ),
      );
      const graph = graphIn(replaced, [
        PATH,
        kind === 'binding'
          ? BROKEN
          : file('@desk Delivery\n  meaning\n    says "Furniture."\n    answers "Which desk?"\n'),
      ]);
      expect(desksIn(graph)).toEqual([`workspace-system/${kind}/${facet}/delivery`]);
      expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual([]);
      // Nor can a header left out without an identity declare a desk under this registration.
      expect(deskStructureAssessments(nodesOf(graph), graph, [UNREAD])).toEqual([]);
      expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual([]);
    },
  );
  it('desk-local-system: another system registers desk as a binding with the facet desk', () => {
    const local = corpusOf((inputs) => [
      ...inputs.map((input) =>
        input.path === SYSTEM ? { ...input, text: swap(swap(input.text, REGISTRATION, ''), CONSENT, '') } : input,
      ),
      {
        path: '.ia/src/systems/demo/system.ia',
        text: file(
          [
            '@system demo',
            '  provider "example.local"',
            '  version "1.0.0"',
            '  describes "A local system that registers its own desk word."',
            '  steward @agent public-workspace-system-steward',
            '  requires',
            '    - agent-system',
            '    - workspace-system',
            '  discriminators',
            REGISTRATION.trimEnd(),
            '  edges',
            CONSENT,
          ].join('\n'),
        ),
        location: AUTHORED,
      },
    ]);
    const graph = graphIn(local, [PATH, BROKEN]);
    expect(desksIn(graph)).toEqual(['demo/binding/desk/delivery']);
    expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual([]);
    expect(deskStructureAssessments(nodesOf(graph), graph, [UNREAD])).toEqual([]);
    expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual([]);
  });
  it('desk-mixed-facets: a @desk reference names the first facet of the registration, which is not a declared desk here', () => {
    const mixed = corpusOf((inputs) =>
      inputs.map((input) =>
        input.path === SYSTEM
          ? { ...input, text: swap(input.text, REGISTRATION, registration('binding', 'furniture, desk')) }
          : input,
      ),
    );
    // The desk is a declared one by its head field, and the route it writes names a record of the furniture facet.
    const declared = (row: string): string =>
      file(
        ws({ name: 'newsroom' }),
        agent('editor'),
        swap(
          desk({ name: 'editor', entry: 'true', relationships: [row] }),
          '@desk editor\n',
          '@desk editor\n  facet desk\n',
        ),
      );
    const verbs = ['routes to', 'routed-by'];
    const seen = verbs.map((verb) => {
      const graph = graphIn(mixed, [PATH, declared(`${verb} @desk absent`)]);
      // The identity of a declared desk names one under any registration.
      const qualified = graphIn(mixed, [PATH, declared(`${verb} ${id('absent')}`)]);
      return [
        verb,
        desksIn(graph),
        traces(graph),
        outcome(graph, ROUTES),
        traces(qualified),
        outcome(qualified, ROUTES),
      ];
    });
    // A row that names no desk is no route between desks, so rule 3 is kept; one that names a desk is not checked.
    expect(seen).toEqual(
      verbs.map((verb) => [verb, [id('editor')], [], 'pass', ['not-checked-here'], 'not-evaluated']),
    );
    // A header may name the desk facet here, so one left out without an identity may declare a desk.
    const none = graphIn(mixed, [PATH, file(ws({ name: 'newsroom' }), agent('editor'))]);
    expect(deskStructureAssessments(nodesOf(none), none, [UNREAD]).map((a) => a.outcome)).toEqual(
      [SEAT, ENTRY, ROUTES, NAMES].map(() => 'not-evaluated'),
    );
  });
});

describe('rule 1: a desk sits in one workspace, which composes the systems that register its words', () => {
  it('desk-seat-ok: words of the composed systems and of the built-in systems give no finding', () => {
    expect(corpus.registry.registrations.get('schema')?.system).toBe('floor');
    expect(corpus.registry.registrations.get('phase')?.system).toBe('taxonomy');
    const graph = graphOf([
      PATH,
      file(
        ws({ name: 'newsroom', systems: ['agent-system', 'workspace-system', 'learning-system'] }),
        agent('editor'),
        desk({ name: 'editor', entry: 'true', takes: ['observation', 'schema'], gives: ['observation', 'phase'] }),
      ),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-seat-system-spelling: a system the workspace lists with a capital is the system that registers the word', () => {
    expect(corpus.registry.registrations.get('task')?.system).toBe('work-system');
    const graph = graphOf([
      PATH,
      file(
        ws({ name: 'newsroom', systems: ['agent-system', 'workspace-system', 'Learning-System', 'Work-System'] }),
        agent('editor'),
        desk({ name: 'editor', entry: 'true', takes: ['observation'], gives: ['task'] }),
      ),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-seat-unregistered-word: a word no system registers is reported at its field, once for each field', () => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      desk({ name: 'editor', entry: 'true', takes: ['observation', 'gizmo', 'gizmo'], gives: ['gizmo'] }),
    );
    const graph = graphOf([PATH, text]);
    const seat = found(graph, SEAT);
    expect(traces(graph)).toEqual(['unregistered-word', 'unregistered-word']);
    expect(seat.map((f) => f.line)).toEqual([lineOf(text, 'takes ['), lineOf(text, 'gives [')]);
    expect(seat[0]).toMatchObject({
      code: WORKSPACE_STRUCTURE_CODE,
      severity: 'warning',
      path: PATH,
      identity: id('editor'),
    });
    expect(seat[0]!.message).toBe(
      `${PATH}:${lineOf(text, 'takes [')}: unregistered-word: editor lists gizmo in work.takes, and no system registers that word here; a desk takes and gives words of the systems its workspace composes.`,
    );
    expect(seat[1]!.message).toContain('editor lists gizmo in work.gives');
  });
  it('desk-seat-quoted-word: a word written in quotes is read like a bare one', () => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      desk({ name: 'editor', entry: 'true', takes: ['"gizmo"'], gives: ['"task"'] }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph)).toEqual(['unregistered-word']);
    expect(found(graph, SEAT)[0]).toMatchObject({ line: lineOf(text, 'takes ["gizmo"]'), identity: id('editor') });
    expect(found(graph, SEAT)[0]!.message).toContain('editor lists gizmo in work.takes');
  });
  it('desk-seat-repeated-field: every occurrence of a list field is read, and a word is reported once for its field', () => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      desk({
        name: 'editor',
        entry: 'true',
        work: ['takes [task]', 'gives [observation]', 'takes [gizmo]', 'takes [gizmo, task]'],
      }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph)).toEqual(['unregistered-word']);
    expect(found(graph, SEAT)[0]!.line).toBe(lineOf(text, 'takes [gizmo]'));
  });
  it('desk-seat-empty-lists: a desk that takes, gives and answers nothing gets no desk finding', () => {
    const graph = graphOf([
      PATH,
      file(
        ws({ name: 'newsroom' }),
        agent('editor'),
        desk({ name: 'editor', entry: 'true', takes: [], gives: [], activities: [] }),
      ),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-seat-word-outside-workspace: a word of a system the workspace does not compose names that system', () => {
    const text = file(
      ws({ name: 'newsroom', systems: ['agent-system', 'workspace-system'] }),
      agent('editor'),
      desk({ name: 'editor', entry: 'true', takes: ['observation'], gives: ['task', 'agent'] }),
    );
    const graph = graphOf([PATH, text]);
    const seat = found(graph, SEAT);
    expect(traces(graph)).toEqual(['word-outside-workspace', 'word-outside-workspace']);
    expect(seat[0]!.line).toBe(lineOf(text, 'takes ['));
    expect(seat[0]!.message).toMatch(
      /word-outside-workspace: editor lists observation in work\.takes; learning-system registers that word, and newsroom does not compose learning-system\./,
    );
    expect(seat[1]!.line).toBe(lineOf(text, 'gives ['));
    expect(seat[1]!.message).toMatch(/editor lists task in work\.gives; work-system registers that word/);
  });
  it('desk-seat-not-checked-here: a workspace that is not admitted here is reported once for the desk, and a word no system registers still is', () => {
    const text = file(
      agent('editor'),
      desk({ name: 'editor', workspace: 'elsewhere', entry: 'true', takes: ['gizmo'] }),
    );
    const graph = graphOf([PATH, text]);
    const seat = found(graph, SEAT);
    // The registry needs no workspace: only the comparison with the systems the workspace composes is skipped.
    expect(traces(graph, SEAT)).toEqual(['not-checked-here', 'unregistered-word']);
    expect(seat[0]).toMatchObject({ severity: 'warning', line: lineOf(text, 'workspace @workspace elsewhere') });
    expect(seat[0]!.message).toMatch(/not-checked-here: editor sits in elsewhere, .*no pass is claimed/);
    expect(seat[1]).toMatchObject({ line: lineOf(text, 'takes [gizmo]'), identity: id('editor') });
    expect(outcome(graph, SEAT)).toBe('not-evaluated');
  });
  it('desk-seat-breach-and-not-checked-here: a breach on one desk is kept beside what is not checked on another', () => {
    const text = file(
      ws({ name: 'newsroom', systems: ['agent-system', 'workspace-system'] }),
      agent('editor'),
      desk({ name: 'front', entry: 'true' }),
      desk({ name: 'abroad', workspace: 'elsewhere' }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph, SEAT)).toEqual(['word-outside-workspace', 'word-outside-workspace', 'not-checked-here']);
    expect(found(graph, SEAT).map((f) => f.identity)).toEqual([id('front'), id('front'), id('abroad')]);
    // What the check could not see leaves the verdict not evaluated, and the rule is broken all the same.
    expect([outcome(graph, SEAT), rule(graph, SEAT)]).toEqual(['not-evaluated', 'fail']);
  });
  it('desk-seat-nested-workspace: a workspace on a line nested under seat.workspace is not the one the desk sits in', () => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      nest(
        desk({ name: 'abroad', workspace: 'elsewhere', entry: 'true' }),
        'workspace @workspace elsewhere',
        '@workspace newsroom',
      ),
    );
    const graph = graphOf([PATH, text]);
    // The desk names elsewhere, which is not admitted here: the admitted workspace on the nested line decides nothing.
    for (const check of [SEAT, ENTRY]) {
      expect(traces(graph, check), check).toEqual(['not-checked-here']);
      expect(found(graph, check)[0], check).toMatchObject({
        line: lineOf(text, 'workspace @workspace elsewhere'),
        identity: id('abroad'),
      });
      expect(found(graph, check)[0]!.message, check).toMatch(/not-checked-here: abroad sits in elsewhere, /);
      expect(outcome(graph, check), check).toBe('not-evaluated');
    }
    expect(traces(graph)).toEqual(['not-checked-here', 'not-checked-here']);
  });
});

describe('rule 2: a workspace that declares desks has exactly one entry desk, occupied by its public agent', () => {
  it('desk-entry-ok: one entry desk, written true or as the bare flag, whose occupant is the public agent', () => {
    for (const entry of ['true', ''])
      expect(
        found(
          graphOf([
            PATH,
            file(
              ws({ name: 'newsroom', publicAgent: 'editor' }),
              agent('editor'),
              agent('writer'),
              desk({ name: 'editor', entry }),
              desk({ name: 'writing', occupant: 'writer' }),
            ),
          ]),
        ),
        entry,
      ).toEqual([]);
  });
  it('desk-entry-none: a workspace whose desks name no entry desk is reported at the workspace, listing them', () => {
    const text = file(
      ws({ name: 'newsroom', publicAgent: 'editor' }),
      agent('editor'),
      desk({ name: 'writing' }),
      desk({ name: 'art', entry: 'false' }),
    );
    const graph = graphOf([PATH, text]);
    const none = found(graph, ENTRY);
    expect(traces(graph)).toEqual(['no-entry-desk']);
    expect(none[0]).toMatchObject({
      severity: 'warning',
      path: PATH,
      line: lineOf(text, '@workspace newsroom'),
      identity: 'workspace-system/definition/workspace/newsroom',
    });
    expect(none[0]!.message).toMatch(/no-entry-desk: newsroom declares 2 desks \(writing, art\) and no entry desk/);
  });
  it('desk-entry-unread-seat: a workspace is not said to have no entry desk while an entry desk has a seat that cannot be read', () => {
    const seat = '    workspace @workspace newsroom\n';
    const unread = (entry?: string): string =>
      swap(desk({ name: 'front', ...(entry === undefined ? {} : { entry }) }), seat, '    workspace @agent editor\n');
    const text = file(ws({ name: 'newsroom' }), agent('editor'), unread('true'), desk({ name: 'back' }));
    const graph = graphOf([PATH, text]);
    const open = found(graph, ENTRY);
    expect(traces(graph, ENTRY)).toEqual(['not-checked-here']);
    expect(open[0]).toMatchObject({
      severity: 'warning',
      path: PATH,
      line: lineOf(text, '@workspace newsroom'),
      identity: 'workspace-system/definition/workspace/newsroom',
    });
    expect(open[0]!.message).toBe(
      `${PATH}:${lineOf(text, '@workspace newsroom')}: not-checked-here: back sits in newsroom, and none of the desks read here is its entry desk; front sets seat.entry on a seat whose workspace cannot be read, so whether newsroom has exactly one entry desk is not checked here, and no pass is claimed for it.`,
    );
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
    // Without the entry flag on that desk, no desk says it is an entry desk, wherever it sits.
    const none = graphOf([PATH, file(ws({ name: 'newsroom' }), agent('editor'), unread(), desk({ name: 'back' }))]);
    expect(traces(none, ENTRY)).toEqual(['no-entry-desk']);
    // Beside an entry desk that is read, the unread one gets no finding; the check still claims no pass over it.
    const beside = graphOf([
      PATH,
      file(ws({ name: 'newsroom' }), agent('editor'), unread('true'), desk({ name: 'back', entry: 'true' })),
    ]);
    expect(traces(beside, ENTRY)).toEqual([]);
    expect(outcome(beside, ENTRY)).toBe('not-evaluated');
  });
  it('desk-left-out: no rule reads a desk declaration that the view left out, and no check claims anything over one', () => {
    // A view lists the occurrences that its sources declare and that it does not admit, and hands the list to the
    // checks: a record that admission refused, the occurrences of a tie, the records of a file refused whole. None is a
    // node of the graph that is checked, and the checks read nothing that such an occurrence wrote.
    const LEFT = '.ia/src/desks/left.ia';
    const kept = file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'back' }));
    const graph = graphOf([PATH, kept]);
    const out = (name: string | undefined, rest: Partial<UnadmittedOccurrence> = {}): UnadmittedOccurrence => ({
      word: 'desk',
      ...(name === undefined ? {} : { name, identity: id(name) }),
      band: 100,
      path: LEFT,
      line: 3,
      ...rest,
    });
    const CHECKS = [SEAT, ENTRY, ROUTES, NAMES];
    const read = (unadmitted: readonly UnadmittedOccurrence[], checked: TestGraph = graph) => {
      const assessments = deskStructureAssessments(nodesOf(checked), checked, unadmitted);
      return {
        traces: assessments.flatMap((a) => a.findings).map((f) => /: ([a-z-]+): /.exec(f.message)?.[1]),
        messages: assessments.flatMap((a) => a.findings).map((f) => f.message.split(': not-checked-here: ')[1]),
        outcomes: CHECKS.map((check) => assessments.find((a) => a.check === check)?.outcome),
      };
    };
    const all = (value: string) => CHECKS.map(() => value);
    const unchecked = (left: string): string =>
      `back sits in newsroom, and none of the desks read here is its entry desk; ${left}, so whether newsroom has exactly one entry desk is not checked here, and no pass is claimed for it.`;
    const breach = { traces: ['no-entry-desk'], messages: [undefined], outcomes: all('pass') };
    // Nothing left out: the workspace has no entry desk, and each check has read every desk.
    expect(read([])).toEqual(breach);
    // A desk declaration is left out: it may be the entry desk, so the workspace is not told that it has none.
    expect(read([out('front')])).toEqual({
      traces: ['not-checked-here'],
      messages: [unchecked(`front (${LEFT}:3) is declared and not admitted here`)],
      outcomes: all('not-evaluated'),
    });
    // One that only the text of its file shows has no identity: a header that could not be read, or a line that only
    // mentions the word. It may declare a desk, and the message says no more than that.
    expect(read([out(undefined, { line: 9 })])).toEqual({
      traces: ['not-checked-here'],
      messages: [unchecked(`1 line that may declare a desk is not read here (${LEFT}:9)`)],
      outcomes: all('not-evaluated'),
    });
    // Several are named by path, then line, a line once; past three, the rest are counted.
    expect(read([out('side', { line: 20 }), out('front'), out('front')]).messages).toEqual([
      unchecked(`front (${LEFT}:3) and side (${LEFT}:20) are declared and not admitted here`),
    ]);
    expect(read([3, 20, 40, 60, 80].map((line, index) => out(`desk-${'abcde'[index]}`, { line }))).messages).toEqual([
      unchecked(
        `desk-a (${LEFT}:3), desk-b (${LEFT}:20), desk-c (${LEFT}:40) and 2 more are declared and not admitted here`,
      ),
    ]);
    // A line that the view puts under no word may declare a record of any word, a desk among them.
    const line = (at: number): UnadmittedOccurrence => ({ band: 100, path: LEFT, line: at });
    expect(read([line(9)])).toEqual({
      traces: ['not-checked-here'],
      messages: [unchecked(`1 line that may declare a desk is not read here (${LEFT}:9)`)],
      outcomes: all('not-evaluated'),
    });
    expect(read([line(40), out('front'), line(9), line(9)]).messages).toEqual([
      unchecked(
        `front (${LEFT}:3) is declared and not admitted here, and 2 lines that may declare a desk are not read here (the first at ${LEFT}:9)`,
      ),
    ]);
    // A line that the view lists under the word and under no word is one line.
    expect(read([line(9), out(undefined, { line: 9 }), out(undefined, { line: 20 })]).messages).toEqual([
      unchecked(`2 lines that may declare a desk are not read here (the first at ${LEFT}:9)`),
    ]);
    // No desk declaration: another word, a `desk` word of another system, and a facet that only starts like `desk`.
    for (const other of [
      out('front', { word: 'agent', identity: 'agent-system/binding/agent/front' }),
      out('front', { word: 'agent' }),
      out('front', { identity: 'local-system/definition/desk/front' }),
      out('front', { identity: 'workspace-system/binding/desk/other/front' }),
    ])
      expect(read([other])).toEqual(breach);
    // An admitted desk of the same identity outranks the occurrence left out, so it keeps its place whatever is
    // repaired: the breach stands. At its own band the two would tie, and from a higher band the other takes its place.
    expect(read([out('back', { band: 90 })])).toEqual(breach);
    expect(read([out('back')]).traces).toEqual(['not-checked-here']);
    expect(read([out('back')], graphOf([PATH, kept, INSTALLED])).traces).toEqual(['not-checked-here']);
    // Beside an entry desk that is read, nothing is reported, and still no check claims a pass.
    const fronted = graphOf([
      PATH,
      file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'back', entry: 'true' })),
    ]);
    expect(read([out('front')], fronted)).toEqual({ traces: [], messages: [], outcomes: all('not-evaluated') });
    // A desk whose seat cannot be read, in a graph that was not admitted, is named beside the one left out.
    const seat = '    workspace @workspace newsroom\n';
    const unseated = graphOf([
      PATH,
      file(
        ws({ name: 'newsroom' }),
        agent('editor'),
        desk({ name: 'back' }),
        swap(desk({ name: 'side', entry: 'true' }), seat, '    workspace @agent editor\n'),
      ),
    ]);
    expect(read([out('front')], unseated).messages).toEqual([
      unchecked(
        `front (${LEFT}:3) is declared and not admitted here, and side sets seat.entry on a seat whose workspace cannot be read`,
      ),
    ]);
    // A repository whose only desk declaration is left out declares a desk: a verdict for each check, and no pass.
    const none = graphOf([PATH, file(ws({ name: 'newsroom' }), agent('editor'))]);
    expect(read([out('front')], none)).toEqual({ traces: [], messages: [], outcomes: all('not-evaluated') });
    expect(read([out(undefined)], none)).toEqual({ traces: [], messages: [], outcomes: all('not-evaluated') });
    // One that declares no desk gets no desk verdict, whatever else its view left out.
    const agentLeftOut: UnadmittedOccurrence = { word: 'agent', name: 'front', band: 100, path: LEFT, line: 3 };
    expect(deskStructureAssessments(nodesOf(none), none, [agentLeftOut, line(9)])).toEqual([]);
    // The report hands the list to the checks.
    const verdicts = evaluate(graph, { unadmitted: [out('front')] }).verdicts;
    expect(CHECKS.map((check) => verdicts.find((v) => v.check === check)?.outcome)).toEqual(all('not-evaluated'));
    expect(verdicts.flatMap((v) => v.findings).map((f) => f.message.split(': not-checked-here: ')[1])).toContain(
      unchecked(`front (${LEFT}:3) is declared and not admitted here`),
    );
  });
  it('desk-entry-second: each entry desk after the first, by path then line, is reported and names the first', () => {
    const first = file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'writing', entry: 'true' }));
    const later = file(desk({ name: 'art', entry: 'true' }), desk({ name: 'editor', entry: 'true' }));
    const graph = graphOf(['.ia/src/desks/b.ia', later], ['.ia/src/desks/a.ia', first]);
    const second = found(graph, ENTRY);
    expect(traces(graph)).toEqual(['second-entry-desk', 'second-entry-desk']);
    expect(second.map((f) => [f.path, f.identity])).toEqual([
      ['.ia/src/desks/b.ia', id('art')],
      ['.ia/src/desks/b.ia', id('editor')],
    ]);
    expect(second[0]!.line).toBe(lineOf(later, 'entry true'));
    expect(second[0]!.message).toMatch(
      /second-entry-desk: art is a second entry desk of newsroom; writing is its entry desk already \(\.ia\/src\/desks\/a\.ia:\d+\)/,
    );
  });
  it('desk-entry-occupant: an entry desk that the workspace public agent does not occupy is reported at its occupant', () => {
    const text = file(
      ws({ name: 'newsroom', publicAgent: 'editor' }),
      agent('editor'),
      agent('writer'),
      desk({ name: 'front', entry: 'true', occupant: 'writer' }),
    );
    const graph = graphOf([PATH, text]);
    const occupant = found(graph, ENTRY);
    expect(traces(graph)).toEqual(['entry-occupant']);
    expect(occupant[0]).toMatchObject({
      severity: 'warning',
      line: lineOf(text, 'occupant @agent writer'),
      identity: id('front'),
    });
    expect(occupant[0]!.message).toMatch(/entry-occupant: front is the entry desk of newsroom.*writer.*editor/);
  });
  it('desk-entry-occupant-not-checked-here: an agent that is not admitted here is not compared by its name, never a pass', () => {
    const absent = file(
      ws({ name: 'newsroom', publicAgent: 'absent' }),
      agent('editor'),
      desk({ name: 'front', entry: 'true' }),
    );
    const graph = graphOf([PATH, absent]);
    const open = found(graph, ENTRY);
    expect(traces(graph)).toEqual(['not-checked-here']);
    expect(open[0]).toMatchObject({
      severity: 'warning',
      line: lineOf(absent, 'public-agent @agent absent'),
      identity: 'workspace-system/definition/workspace/newsroom',
    });
    expect(open[0]!.message).toMatch(
      /not-checked-here: newsroom names the public agent absent, which is not admitted here; .*no pass is claimed/,
    );
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
    // The same holds for the desk's occupant, and for two unseen agents of one name: a name is not an identity.
    for (const publicAgent of ['editor', 'ghost']) {
      const unseen = file(
        ws({ name: 'newsroom', publicAgent }),
        agent('editor'),
        desk({ name: 'front', entry: 'true', occupant: 'ghost' }),
      );
      const other = graphOf([PATH, unseen]);
      expect(traces(other), publicAgent).toEqual(['not-checked-here']);
      expect(found(other, ENTRY)[0], publicAgent).toMatchObject(
        publicAgent === 'editor'
          ? { line: lineOf(unseen, 'occupant @agent ghost'), identity: id('front') }
          : {
              line: lineOf(unseen, 'public-agent @agent ghost'),
              identity: 'workspace-system/definition/workspace/newsroom',
            },
      );
    }
  });
  it('desk-entry-occupants: the occupant of every entry desk is compared, however many there are', () => {
    const desks = [
      ws({ name: 'newsroom', publicAgent: 'editor' }),
      agent('editor'),
      agent('writer'),
      desk({ name: 'front', entry: 'true', occupant: 'writer' }),
      desk({ name: 'side', entry: 'true', occupant: 'writer' }),
    ];
    const wrong = graphOf([PATH, file(...desks)]);
    expect(traces(wrong, ENTRY)).toEqual(['entry-occupant', 'second-entry-desk', 'entry-occupant']);
    expect(found(wrong, ENTRY).map((f) => f.identity)).toEqual([id('front'), id('side'), id('side')]);
    expect(outcome(wrong, ENTRY)).toBe('pass');
    // An occupant that is not admitted is reported for its own entry desk, beside the others.
    const text = file(...desks, desk({ name: 'back', entry: 'true', occupant: 'ghost' }));
    const unseen = graphOf([PATH, text]);
    expect(traces(unseen, ENTRY)).toEqual([
      'entry-occupant',
      'second-entry-desk',
      'entry-occupant',
      'second-entry-desk',
      'not-checked-here',
    ]);
    expect(found(unseen, ENTRY).at(-1)).toMatchObject({
      line: lineOf(text, 'occupant @agent ghost'),
      identity: id('back'),
    });
    expect(outcome(unseen, ENTRY)).toBe('not-evaluated');
  });
  it('desk-entry-public-agent-once: a public agent that is not admitted here is reported once, at the workspace, however many entry desks there are', () => {
    const text = file(
      ws({ name: 'newsroom', publicAgent: 'absent' }),
      agent('editor'),
      desk({ name: 'front', entry: 'true' }),
      desk({ name: 'side', entry: 'true' }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph, ENTRY)).toEqual(['not-checked-here', 'second-entry-desk']);
    expect(found(graph, ENTRY).map((f) => [f.line, f.identity])).toEqual([
      [lineOf(text, 'public-agent @agent absent'), 'workspace-system/definition/workspace/newsroom'],
      [text.split('\n').lastIndexOf('    entry true') + 1, id('side')],
    ]);
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
  });
  it('desk-entry-nested-occupant: an agent on a line nested under seat.occupant is not the occupant compared', () => {
    const agents = [ws({ name: 'newsroom', publicAgent: 'editor' }), agent('author'), agent('editor'), agent('writer')];
    // The nested agent sorts before the occupant, and the occupant is the public agent.
    const same = file(
      ...agents,
      nest(desk({ name: 'front', entry: 'true' }), 'occupant @agent editor', '@agent author'),
    );
    expect(found(graphOf([PATH, same]))).toEqual([]);
    // Nor does a nested public agent excuse an occupant that is another agent.
    const other = file(
      ...agents,
      nest(desk({ name: 'front', entry: 'true', occupant: 'writer' }), 'occupant @agent writer', '@agent editor'),
    );
    const graph = graphOf([PATH, other]);
    expect(traces(graph)).toEqual(['entry-occupant']);
    expect(found(graph, ENTRY)[0]).toMatchObject({
      line: lineOf(other, 'occupant @agent writer'),
      identity: id('front'),
    });
    expect(found(graph, ENTRY)[0]!.message).toMatch(/its occupant is writer; .*public agent, editor\.$/);
  });
  it('desk-entry-nested-public-agent: an agent on a line nested under composition.public-agent is not the public agent compared', () => {
    const text = file(
      nest(ws({ name: 'newsroom', publicAgent: 'editor' }), 'public-agent @agent editor', '@agent author'),
      agent('author'),
      agent('editor'),
      desk({ name: 'front', entry: 'true' }),
    );
    expect(found(graphOf([PATH, text]))).toEqual([]);
  });
  it('desk-entry-occupant-spelling: the public agent and the occupant are one record, however each is spelled', () => {
    const graph = graphOf([
      PATH,
      file(ws({ name: 'newsroom', publicAgent: 'Editor' }), agent('editor'), desk({ name: 'front', entry: 'true' })),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-entry-no-public-agent: a workspace that names no public agent has no occupant to compare', () => {
    const graph = graphOf([
      PATH,
      file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'front', entry: 'true' })),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-entry-not-checked-here: the desks of a workspace that is not admitted here are reported once for it', () => {
    const text = file(
      agent('editor'),
      desk({ name: 'front', workspace: 'elsewhere', entry: 'true' }),
      desk({ name: 'back', workspace: 'Elsewhere' }),
    );
    const graph = graphOf([PATH, text]);
    const open = found(graph, ENTRY);
    expect(traces(graph, ENTRY)).toEqual(['not-checked-here']);
    expect(open[0]).toMatchObject({ line: lineOf(text, 'workspace @workspace elsewhere'), identity: id('front') });
    expect(open[0]!.message).toBe(
      `${PATH}:${lineOf(text, 'workspace @workspace elsewhere')}: not-checked-here: front and back sit in elsewhere, a workspace that is not admitted here; whether it has exactly one entry desk, occupied by its public agent, is not checked here, and no pass is claimed for it.`,
    );
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
    // With no entry desk among them, the count is as open as with one.
    const none = graphOf([PATH, file(agent('editor'), desk({ name: 'back', workspace: 'elsewhere' }))]);
    expect(traces(none, ENTRY)).toEqual(['not-checked-here']);
    expect(found(none, ENTRY)[0]!.message).toMatch(
      /not-checked-here: back sits in elsewhere, a workspace that is not admitted here; whether it has exactly one entry desk, occupied by its public agent, is not checked here, and no pass is claimed for it\.$/,
    );
  });
  it('desk-entry-second-elsewhere: a workspace that is not admitted here is never a pass, and its second entry desk is still reported', () => {
    const text = file(
      agent('editor'),
      desk({ name: 'front', workspace: 'elsewhere', entry: 'true' }),
      desk({ name: 'back', workspace: 'elsewhere', entry: 'true' }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph, ENTRY)).toEqual(['not-checked-here', 'second-entry-desk']);
    expect(found(graph, ENTRY).map((f) => f.identity)).toEqual([id('front'), id('back')]);
    // The second entry desk settles the count, so only the occupants are left open.
    expect(found(graph, ENTRY)[0]!.message).toBe(
      `${PATH}:${lineOf(text, 'workspace @workspace elsewhere')}: not-checked-here: front and back sit in elsewhere, a workspace that is not admitted here; whether the occupant of each entry desk is its public agent is not checked here, and no pass is claimed for it.`,
    );
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
  });
});

describe('rule 3: a desk routes inside its workspace, or to the entry desk of another', () => {
  const newsroom = [ws({ name: 'newsroom' }), agent('editor')];
  const library = (...entries: readonly string[]) => [
    ws({ name: 'library' }),
    ...['catalogue', 'archive', 'loans'].map((name) =>
      desk({ name, workspace: 'library', ...(entries.includes(name) ? { entry: 'true' } : {}) }),
    ),
  ];
  it('desk-routes-ok: a route inside the workspace, to itself or to the entry desk of another gives no finding', () => {
    const graph = graphOf([
      PATH,
      file(
        ...newsroom,
        desk({
          name: 'editor',
          entry: 'true',
          relationships: ['routes to @desk writing', 'routes to @desk editor', 'routes to @desk catalogue'],
        }),
        desk({ name: 'writing', relationships: ['routes to @desk editor'] }),
        ...library('catalogue'),
      ),
    ]);
    expect(found(graph)).toEqual([]);
  });
  it('desk-routes-past-the-front-desk: a route to a desk of another workspace that is not its entry desk names that entry desk', () => {
    const text = file(
      ...newsroom,
      desk({ name: 'editor', entry: 'true', relationships: ['routes to @desk catalogue', 'routes to @desk archive'] }),
      ...library('catalogue'),
    );
    const graph = graphOf([PATH, text]);
    const past = found(graph, ROUTES);
    expect(traces(graph)).toEqual(['past-the-front-desk']);
    expect(past[0]).toMatchObject({
      code: WORKSPACE_STRUCTURE_CODE,
      severity: 'warning',
      path: PATH,
      line: lineOf(text, 'routes to @desk archive'),
      identity: id('editor'),
    });
    expect(past[0]!.message).toMatch(
      /past-the-front-desk: editor of newsroom routes to archive, a desk of library that is not its entry desk; work crosses between workspaces through the entry desk, catalogue\.$/,
    );
    expect(outcome(graph, ROUTES)).toBe('pass');
  });
  it('desk-routes-past-the-front-desk: no entry desk is named when the other workspace has none, or more than one', () => {
    for (const entries of [[], ['catalogue', 'loans']]) {
      const graph = graphOf([
        PATH,
        file(
          ...newsroom,
          desk({ name: 'editor', entry: 'true', relationships: ['routes to @desk archive'] }),
          ...library(...entries),
        ),
      ]);
      expect(traces(graph, ROUTES)).toEqual(['past-the-front-desk']);
      expect(found(graph, ROUTES)[0]!.message).toMatch(/through the entry desk\.$/);
    }
  });
  it('desk-routes-inverse: a route the receiving desk writes as routed-by is read like the route itself', () => {
    const text = file(
      ...newsroom,
      desk({ name: 'editor', entry: 'true' }),
      ws({ name: 'library' }),
      desk({ name: 'catalogue', workspace: 'library', entry: 'true', relationships: ['routed-by @desk editor'] }),
      desk({ name: 'archive', workspace: 'library', relationships: ['routed-by @desk editor'] }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph)).toEqual(['past-the-front-desk']);
    // The finding is reported where the row is written, under the desk that wrote it.
    expect(found(graph, ROUTES)[0]).toMatchObject({
      line: text.split('\n').lastIndexOf('    routed-by @desk editor') + 1,
      identity: id('archive'),
    });
    expect(found(graph, ROUTES)[0]!.message).toMatch(/editor of newsroom routes to archive, a desk of library/);
  });
  it('desk-routes-not-checked-here: a route to a desk that is not admitted here is not checked, never a pass', () => {
    const text = file(...newsroom, desk({ name: 'editor', entry: 'true', relationships: ['routes to @desk abroad'] }));
    const graph = graphOf([PATH, text]);
    const open = found(graph, ROUTES);
    expect(traces(graph)).toEqual(['not-checked-here']);
    expect(open[0]).toMatchObject({ line: lineOf(text, 'routes to @desk abroad'), identity: id('editor') });
    expect(open[0]!.message).toMatch(/not-checked-here: editor routes to abroad, .*no pass is claimed/);
    expect(outcome(graph, ROUTES)).toBe('not-evaluated');
  });
  it('desk-routes-entry-elsewhere: a route to an entry desk of a workspace that is not admitted here is not checked, never a pass', () => {
    const front = { name: 'front', workspace: 'elsewhere', entry: 'true' };
    const text = file(
      ...newsroom,
      desk({ name: 'editor', entry: 'true', relationships: ['routes to @desk front'] }),
      desk(front),
    );
    const graph = graphOf([PATH, text]);
    const open = found(graph, ROUTES);
    expect(traces(graph, ROUTES)).toEqual(['not-checked-here']);
    expect(open[0]).toMatchObject({
      severity: 'warning',
      line: lineOf(text, 'routes to @desk front'),
      identity: id('editor'),
    });
    expect(open[0]!.message).toBe(
      `${PATH}:${lineOf(text, 'routes to @desk front')}: not-checked-here: editor of newsroom routes to front, an entry desk of elsewhere, a workspace that is not admitted here; a route may reach the entry desk of a workspace whose records are admitted with it, so this route is not checked here, and no pass is claimed for it.`,
    );
    expect(outcome(graph, ROUTES)).toBe('not-evaluated');
    // With a second entry desk seated there, rule 2 settles the count, and the route is still not checked: the message
    // says why, and says nothing about the count.
    const two = graphOf([PATH, `${text}\n${desk({ name: 'side', workspace: 'elsewhere', entry: 'true' })}`]);
    expect(traces(two, ENTRY)).toContain('second-entry-desk');
    expect(found(two, ROUTES).map((f) => f.message)).toEqual([open[0]!.message]);
    // Written from the receiving side, the route is reported at that row.
    const inverse = file(
      ...newsroom,
      desk({ name: 'editor', entry: 'true' }),
      desk({ ...front, relationships: ['routed-by @desk editor'] }),
    );
    const received = graphOf([PATH, inverse]);
    expect(traces(received, ROUTES)).toEqual(['not-checked-here']);
    expect(found(received, ROUTES)[0]).toMatchObject({
      line: lineOf(inverse, 'routed-by @desk editor'),
      identity: id('front'),
    });
    // A route between two desks of that workspace stays inside it, whether or not the workspace is admitted.
    const inside = graphOf([
      PATH,
      file(
        agent('editor'),
        desk({ ...front, relationships: ['routes to @desk back'] }),
        desk({ name: 'back', workspace: 'elsewhere', relationships: ['routes to @desk front'] }),
      ),
    ]);
    expect(traces(inside, ROUTES)).toEqual([]);
    expect(outcome(inside, ROUTES)).toBe('pass');
  });
  it('desk-routes-not-checked-here: a route written from the receiving side by a desk that is not admitted here is not checked either', () => {
    const text = file(
      ...newsroom,
      desk({ name: 'editor', entry: 'true', relationships: ['routed-by @desk abroad'] }),
      desk({ name: 'writing', relationships: ['routed-by @desk overseas'] }),
    );
    const graph = graphOf([PATH, text]);
    const open = found(graph, ROUTES);
    expect(traces(graph)).toEqual(['not-checked-here', 'not-checked-here']);
    expect(open.map((f) => [f.line, f.identity])).toEqual([
      [lineOf(text, 'routed-by @desk abroad'), id('editor')],
      [lineOf(text, 'routed-by @desk overseas'), id('writing')],
    ]);
    expect(open[1]!.message).toMatch(/not-checked-here: writing is routed-by overseas, .*no pass is claimed/);
    expect(outcome(graph, ROUTES)).toBe('not-evaluated');
  });
});

describe('rule 3: which rows are routes between desks, and which row is reported', () => {
  const newsroom = [ws({ name: 'newsroom' }), agent('editor')];
  it('desk-routes-qualified: a qualified reference names a desk only by the identity of a declared desk', () => {
    for (const verb of ['routes to', 'routed-by']) {
      const agentRow = `${verb} agent-system/binding/agent/absent`;
      const other = graphOf([
        PATH,
        file(...newsroom, desk({ name: 'editor', entry: 'true', relationships: [agentRow] })),
      ]);
      expect(found(other, ROUTES), agentRow).toEqual([]);
      const deskRow = `${verb} workspace-system/binding/desk/absent`;
      const text = file(...newsroom, desk({ name: 'editor', entry: 'true', relationships: [deskRow] }));
      const graph = graphOf([PATH, text]);
      expect(traces(graph, ROUTES), deskRow).toEqual(['not-checked-here']);
      expect(found(graph, ROUTES)[0], deskRow).toMatchObject({ line: lineOf(text, deskRow), identity: id('editor') });
      expect(outcome(graph, ROUTES), deskRow).toBe('not-evaluated');
    }
  });
  it('desk-routes-no-seat: a desk whose seat.workspace cannot be read is left to its schema by rules 1 to 3, its routes included, and rule 4 still reads it', () => {
    const seat = '    workspace @workspace newsroom\n';
    const forms = [
      ['absent', ''],
      ['written twice', seat + seat],
      ['not a workspace', '    workspace @agent editor\n'],
    ] as const;
    const rows = ['routes to @desk absent', 'routed-by @desk absent'];
    // An unregistered word, the entry flag and a route to a desk that is not admitted here: no finding for any of them,
    // and no pass either, since rules 1 to 3 did not read the desk. Its schema reports the seat as an error.
    const seen = forms.flatMap(([form, written]) =>
      rows.map((row) => {
        const text = file(
          ...newsroom,
          swap(desk({ name: 'work', entry: 'true', takes: ['gizmo'], relationships: [row] }), seat, written),
        );
        const graph = graphOf([PATH, text]);
        const refused = evaluate(graph).findings.some(
          (f) => f.severity === 'error' && f.identity === id('work') && /seat\.workspace/.test(f.message),
        );
        return [form, row, traces(graph), [SEAT, ENTRY, ROUTES, NAMES].map((check) => outcome(graph, check)), refused];
      }),
    );
    expect(seen).toEqual(
      forms.flatMap(([form]) =>
        rows.map((row) => [
          form,
          row,
          ['reserved-name'],
          ['not-evaluated', 'not-evaluated', 'not-evaluated', 'pass'],
          true,
        ]),
      ),
    );
  });
  it('desk-routes-both-ends: a route both desks write is reported once, at the row of the routing desk', () => {
    // The receiving desk is written first and sorts first, and its row is not the one reported.
    const text = file(
      ws({ name: 'library' }),
      desk({ name: 'archive', workspace: 'library', relationships: ['routed-by @desk editor'] }),
      desk({ name: 'catalogue', workspace: 'library', entry: 'true' }),
      ...newsroom,
      desk({ name: 'editor', entry: 'true', relationships: ['routes to @desk archive'] }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph, ROUTES)).toEqual(['past-the-front-desk']);
    expect(found(graph, ROUTES)[0]).toMatchObject({
      line: lineOf(text, 'routes to @desk archive'),
      identity: id('editor'),
    });
  });
});

describe('rule 4: the names of a desk and of its activities fit a binding key', () => {
  const named = (name: string, activities?: readonly string[]) => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      desk({ name, entry: 'true', ...(activities === undefined ? {} : { activities }) }),
    );
    return { text, graph: graphOf([PATH, text]) };
  };
  it('desk-names-ok: lowercase letters with single hyphens, and activities of a name, a shape and a phase', () => {
    for (const name of ['editor', 'front-desk', 'a-b-c'])
      expect(
        found(named(name, ['select governance plan', 'assign-2 execution act', 'x context orient']).graph),
      ).toEqual([]);
    // The binding key grammar takes a trailing hyphen and two in a row (packages/runtime/src/method/bindings.ts).
    expect(found(named('editor', ['draft- execution act', 'a--b context orient']).graph)).toEqual([]);
  });
  it('desk-names-activity-spaces: an activity is read as its three words, whatever the spaces around and between them', () => {
    const { graph } = named('editor', ['select  governance   plan', ' assign execution act ']);
    expect(found(graph)).toEqual([]);
    // The spaces change no name, so the same name written both ways is still used twice.
    expect(traces(named('editor', ['select governance plan', '  select   execution act']).graph)).toEqual([
      'duplicate-activity',
    ]);
  });
  it('desk-names-desk-name: a name with a capital, a digit, a doubled or a trailing hyphen is reported at the desk', () => {
    for (const name of ['Editor', 'desk2', 'front--desk', 'front-']) {
      const { text, graph } = named(name);
      const reported = found(graph, NAMES);
      expect(traces(graph), name).toEqual(['desk-name']);
      expect(reported[0], name).toMatchObject({
        severity: 'warning',
        path: PATH,
        line: lineOf(text, `@desk ${name}`),
        identity: id(name.toLowerCase()),
      });
      expect(reported[0]!.message).toContain(`desk-name: the desk name ${name} does not fit a binding key`);
    }
  });
  it('desk-names-reserved-name: a desk named like a built-in entry point, or the retired one, is reported', () => {
    for (const name of ['work', 'delivery', 'knowledge', 'development']) {
      const { text, graph } = named(name);
      expect(traces(graph), name).toEqual(['reserved-name']);
      expect(found(graph, NAMES)[0]).toMatchObject({ line: lineOf(text, `@desk ${name}`), identity: id(name) });
    }
    expect(traces(named('Delivery').graph)).toEqual(['desk-name', 'reserved-name']);
    expect(traces(named('workshop').graph)).toEqual([]);
  });
  it('desk-names-activity-form: an activity that is not a name, a known shape and a known phase is reported', () => {
    const { text, graph } = named('editor', [
      'select',
      'assign governance',
      'draft execution act now',
      'review strategy plan',
      'publish execution later',
      'file context orient',
    ]);
    const forms = found(graph, NAMES);
    expect(traces(graph)).toEqual(Array(5).fill('activity-form'));
    expect(forms.every((f) => f.line === lineOf(text, 'activities ['))).toBe(true);
    expect(forms.map((f) => /lists the activity "([^"]*)"/.exec(f.message)?.[1]).sort()).toEqual([
      'assign governance',
      'draft execution act now',
      'publish execution later',
      'review strategy plan',
      'select',
    ]);
    expect(forms[0]!.message).toMatch(
      /an activity is <name> <shape> <phase>, the shape one of context, governance, execution, sequence, learning and the phase one of orient, plan, act, learn\./,
    );
  });
  it('desk-names-activity-name: an activity name outside the key grammar is reported, the wildcard included', () => {
    const { graph } = named('editor', ['Select governance plan', '2nd execution act', '* context orient']);
    expect(traces(graph)).toEqual(['activity-name', 'activity-name', 'activity-name']);
    expect(
      found(graph, NAMES)
        .map((f) => /whose name (\S+) does not fit/.exec(f.message)?.[1])
        .sort(),
    ).toEqual(['*', '2nd', 'Select']);
    // An activity of three words has a name, which is read even when its shape or its phase is unknown.
    expect(traces(named('editor', ['Draft nowhere act']).graph)).toEqual(['activity-form', 'activity-name']);
  });
  it('desk-names-duplicate-activity: an activity name used more than once is reported once', () => {
    const { text, graph } = named('editor', [
      'select governance plan',
      'select execution act',
      'select context orient',
      'assign execution act',
    ]);
    const twice = found(graph, NAMES);
    expect(traces(graph)).toEqual(['duplicate-activity']);
    expect(twice[0]).toMatchObject({ line: lineOf(text, 'activities ['), identity: id('editor') });
    expect(twice[0]!.message).toMatch(/duplicate-activity: editor names the activity select 3 times/);
  });
  it('desk-names-duplicate-activity: the same activity written twice uses its name twice', () => {
    const { text, graph } = named('editor', ['draft execution act', 'draft execution act']);
    expect(traces(graph)).toEqual(['duplicate-activity']);
    expect(found(graph, NAMES)[0]).toMatchObject({ line: lineOf(text, 'activities ['), identity: id('editor') });
  });
  it('desk-names-duplicate-activity: a name is compared across every occurrence of work.activities', () => {
    const text = file(
      ws({ name: 'newsroom' }),
      agent('editor'),
      desk({
        name: 'editor',
        entry: 'true',
        activities: ['select governance plan'],
        work: ['activities ["assign execution act"]', 'activities ["file context orient", "select execution act"]'],
      }),
    );
    const graph = graphOf([PATH, text]);
    expect(traces(graph)).toEqual(['duplicate-activity']);
    expect(found(graph, NAMES)[0]).toMatchObject({ line: lineOf(text, 'activities ["file context orient"') });
    expect(found(graph, NAMES)[0]!.message).toMatch(/names the activity select 2 times/);
  });
});

describe('the desk checks warn first', () => {
  // One workspace that breaks every rule: words of systems it does not compose, an entry desk the public agent does not
  // occupy, a route past the front desk of another workspace, and a desk name that is capitalised and reserved.
  const BROKEN = file(
    ws({ name: 'newsroom', systems: ['agent-system', 'workspace-system'], publicAgent: 'editor' }),
    agent('editor'),
    agent('writer'),
    desk({ name: 'Work', entry: 'true', occupant: 'writer', relationships: ['routes to @desk archive'] }),
    ws({ name: 'library' }),
    desk({ name: 'catalogue', workspace: 'library', entry: 'true' }),
    desk({ name: 'archive', workspace: 'library' }),
  );
  it('desk-warns: every rule reports with the structure code as a warning, and the report does not fail on them', () => {
    const graph = graphOf([PATH, BROKEN]);
    const report = evaluate(graph);
    const own = report.verdicts.filter((v) => v.check.startsWith('DESK-'));
    expect(own.map((v) => v.check)).toEqual([ENTRY, NAMES, ROUTES, SEAT]);
    expect(own.every((v) => v.outcome === 'pass')).toBe(true);
    expect(own.map(ruleOutcome)).toEqual(['fail', 'fail', 'fail', 'fail']);
    const findings = own.flatMap((v) => v.findings);
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(findings.every((f) => f.code === WORKSPACE_STRUCTURE_CODE && f.severity === 'warning')).toBe(true);
    expect(findings.every((f) => f.message.startsWith(`${f.path}:${f.line}: `))).toBe(true);
    expect(deskStructureAssessments(nodesOf(graph), graph).every((a) => a.scope === 'graph')).toBe(true);
  });
  it('desk-verdicts: a repository that declares a desk gets a verdict for each desk check, and a broken rule never reads as kept', () => {
    // One desk that keeps rules 1 to 3 and breaks rule 4 with a reserved name.
    const graph = graphOf([
      PATH,
      file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'work', entry: 'true' })),
    ]);
    expect(traces(graph)).toEqual(['reserved-name']);
    // The breach is a warning, so no outcome refuses anything; `ruleOutcome` tells the broken rule from the kept ones.
    expect(
      [ENTRY, NAMES, ROUTES, SEAT].map((check) => [
        check,
        outcome(graph, check),
        found(graph, check).length,
        rule(graph, check),
      ]),
    ).toEqual([
      [ENTRY, 'pass', 0, 'pass'],
      [NAMES, 'pass', 1, 'fail'],
      [ROUTES, 'pass', 0, 'pass'],
      [SEAT, 'pass', 0, 'pass'],
    ]);
  });
  it('desk-broken: a verdict says that its rule is broken exactly where a finding other than not-checked-here is reported', () => {
    const kept = file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'front', entry: 'true' }));
    const abroad = file(agent('editor'), desk({ name: 'front', workspace: 'elsewhere', entry: 'true' }));
    for (const graph of [graphOf([PATH, BROKEN]), graphOf([PATH, kept]), graphOf([PATH, abroad])])
      for (const assessment of deskStructureAssessments(nodesOf(graph), graph))
        expect(assessment.breached, assessment.check).toBe(
          assessment.findings.some((f) => !f.message.includes(': not-checked-here: ')) ? true : undefined,
        );
    expect([ENTRY, SEAT].map((check) => rule(graphOf([PATH, abroad]), check))).toEqual([
      'not-evaluated',
      'not-evaluated',
    ]);
  });
  it('desk-warns: each desk check is a built-in, and a blocking law that enforces one does not raise it', () => {
    for (const check of Object.values(DESK_STRUCTURE_CHECKS)) {
      expect(CHECK_IDS).toContain(check);
      const graph = graphOf(
        [
          '.ia/src/desks/law.ia',
          file(
            '@law desk-law\n  meaning\n    says "Desks."\n    answers "What?"\n  governance\n    severity blocking\n  relationships\n    enforced-by @check desk-check\n',
            `@check desk-check\n  meaning\n    says "Runs."\n    answers "What?"\n  check\n    runs ${check}\n    scope "fixture"\n`,
          ),
        ],
        [PATH, BROKEN],
      );
      const report = evaluate(graph);
      const own = report.verdicts.filter((v) => v.check === check).flatMap((v) => v.findings);
      expect(own.length, check).toBeGreaterThan(0);
      expect(
        own.map((f) => f.severity),
        check,
      ).toEqual(own.map(() => 'warning'));
      expect(
        report.findings.filter((f) => f.code === 'IA-COMP-CHECK-UNKNOWN'),
        check,
      ).toEqual([]);
      expect(canonSeverity(nodesOf(graph), check, graph), check).toBe('warning');
    }
  });
});
