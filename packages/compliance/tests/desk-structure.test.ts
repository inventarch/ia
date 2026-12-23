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
} from '../src/index.js';

// Rules 1 to 4 of docs/specs/desks, section 3: each case adds its own workspaces, agents and desks to this repository's
// own records and runs the built-in desk checks. Every finding is a warning.
const root = resolve(import.meta.dirname, '../../..');
const SKIP = new Set(['node_modules', 'dist', '.git']);
const FLOOR: Location = { placement: { kind: 'floor', band: 10, reach: '' }, provenance: 'bootstrap' };
const AUTHORED: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };

/**
 * This repository's own `.ia/src`, read as tests/canon-corpus.test.ts reads it: the conformance fixture the other
 * suites share has no `@desk`. It is parsed and compiled once for the file; a case compiles only its own sources.
 */
const corpus = (() => {
  const inputs: { path: string; text: string; location: Location }[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(resolve(root, path), { withFileTypes: true })) {
      if (SKIP.has(entry.name.toLowerCase())) continue;
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name.endsWith('.ia'))
        inputs.push({
          path: child,
          text: readFileSync(resolve(root, child), 'utf8'),
          location: child.startsWith('.ia/src/floor/') ? FLOOR : AUTHORED,
        });
    }
  };
  walk('.ia/src');
  inputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sources = inputs.map((input) => ({ ...parse(input.text, input.path), location: input.location }));
  const { registry } = buildRegistry(sources);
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
})();

type Source = readonly [path: string, text: string];
/** The repository's records with a case's own files beside them, authored. A file that does not compile fails the case. */
function graphOf(...files: readonly Source[]) {
  const parsed = files.map(([path, text]) => parse(text, path));
  const pass = (pool: readonly CompiledRecord[]) =>
    parsed.map((file) =>
      compile(
        file.ast,
        corpus.registry,
        AUTHORED,
        pool.filter((r) => r.source.path !== file.ast.path),
      ),
    );
  const compiled = pass([...corpus.records, ...pass(corpus.records).flatMap((result) => result.records)]);
  const graph = load([...corpus.records, ...compiled.flatMap((result) => result.records)], corpus.registry, {
    sources: [...corpus.inputs, ...files.map(([path, text]) => ({ path, text, location: AUTHORED }))],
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
type TestGraph = ReturnType<typeof graphOf>;
const nodesOf = (graph: TestGraph) => [...graph.nodes.values()];

const file = (...records: readonly string[]): string => `#! ia 1.0\n\n${records.join('\n')}`;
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

describe('the desks this repository ships and declares', () => {
  it('desk-example-ok: the desks example gives no desk assessment', () => {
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
    expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual([]);
    expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual([]);
  });
  it('desk-none: this repository declares no desk, and its report holds no desk verdict', () => {
    const graph = graphOf();
    expect(nodesOf(graph).filter((node) => node.discriminator === 'desk')).toEqual([]);
    expect(deskStructureAssessments(nodesOf(graph), graph)).toEqual([]);
    expect(evaluate(graph).verdicts.filter((v) => v.check.startsWith('DESK-'))).toEqual([]);
  });
  it('desk-local-word: a record of a local word named desk is not a declared desk', () => {
    // A local word and schema that are both named desk replace the public pair, and their records are the local
    // system's (apps/cli/tests/init.test.ts records it). The registry of this file holds the public word only, so the
    // case gives a desk that breaks rules 2 and 4 the system and the identity such a record has.
    const graph = graphOf([PATH, file(ws({ name: 'newsroom' }), agent('editor'), desk({ name: 'Delivery' }))]);
    expect(traces(graph)).toEqual(['no-entry-desk', 'desk-name', 'reserved-name']);
    const local = nodesOf(graph).map((node) =>
      node.discriminator === 'desk' ? { ...node, system: 'demo', identity: `demo/definition/desk/${node.name}` } : node,
    );
    expect(local.filter((node) => node.discriminator === 'desk').map((node) => node.identity)).toEqual([
      'demo/definition/desk/delivery',
    ]);
    expect(deskStructureAssessments(local, graph)).toEqual([]);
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
  it('desk-seat-not-checked-here: a workspace that is not admitted here is reported once for the desk, never as a pass', () => {
    const text = file(
      agent('editor'),
      desk({ name: 'editor', workspace: 'elsewhere', entry: 'true', takes: ['gizmo'] }),
    );
    const graph = graphOf([PATH, text]);
    const seat = found(graph, SEAT);
    expect(traces(graph, SEAT)).toEqual(['not-checked-here']);
    expect(seat[0]).toMatchObject({ severity: 'warning', line: lineOf(text, 'workspace @workspace elsewhere') });
    expect(seat[0]!.message).toMatch(/not-checked-here: editor sits in elsewhere, .*no pass is claimed/);
    expect(outcome(graph, SEAT)).toBe('not-evaluated');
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
      /not-checked-here: front is the entry desk of newsroom, whose public agent is absent; that agent is not admitted here, .*no pass is claimed/,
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
      if (publicAgent === 'editor')
        expect(found(other, ENTRY)[0]).toMatchObject({
          line: lineOf(unseen, 'occupant @agent ghost'),
          identity: id('front'),
        });
    }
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
    expect(open[0]!.message).toMatch(/not-checked-here: front and back sit in elsewhere, .*no pass is claimed/);
    expect(outcome(graph, ENTRY)).toBe('not-evaluated');
  });
  it('desk-entry-second-elsewhere: two entry desks are still reported for a workspace that is not admitted here', () => {
    const graph = graphOf([
      PATH,
      file(
        agent('editor'),
        desk({ name: 'front', workspace: 'elsewhere', entry: 'true' }),
        desk({ name: 'back', workspace: 'elsewhere', entry: 'true' }),
      ),
    ]);
    expect(traces(graph, ENTRY)).toEqual(['second-entry-desk']);
    expect(found(graph, ENTRY)[0]!.identity).toBe(id('back'));
    expect(outcome(graph, ENTRY)).toBe('pass');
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
    const findings = own.flatMap((v) => v.findings);
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(findings.every((f) => f.code === WORKSPACE_STRUCTURE_CODE && f.severity === 'warning')).toBe(true);
    expect(findings.every((f) => f.message.startsWith(`${f.path}:${f.line}: `))).toBe(true);
    expect(deskStructureAssessments(nodesOf(graph), graph).every((a) => a.scope === 'graph')).toBe(true);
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
