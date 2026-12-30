import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { stableSerialize } from '@inventarch/graph';
import { KERNEL_SOURCES, buildRegistry } from '@inventarch/language';
import type { Location, Phase } from '@inventarch/language';
import { open, readInputs } from '../src/index.js';
import type { InputOptions } from '../src/index.js';
import { viewBuilder } from '../src/view.js';

// Spied so a test can count compiles: every implementation stays the real one.
vi.mock('@inventarch/language', { spy: true });
const repository = resolve(import.meta.dirname, '../../..'),
  temporary: string[] = [];
function workspace(native = true) {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-db-view-'));
  temporary.push(root);
  if (native)
    cpSync(resolve(repository, 'examples/conformance/native'), resolve(root, '.ia/src'), {
      recursive: true,
      filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
    });
  return root;
}
function put(root: string, path: string, text: string) {
  mkdirSync(resolve(root, path, '..'), { recursive: true });
  writeFileSync(resolve(root, path), text, 'utf8');
}
const methodPath = '.ia/src/systems/governance-system/records/sample-procedure.ia';
const lawPath = '.ia/src/systems/governance-system/records/sample-rule.ia';
const contractPath = '.ia/src/systems/compliance-system/contracts/foundation-authoring-contract.ia';
const methodId = 'governance-system/definition/procedure/sample-procedure';
it('admits package-local instances under the sole root owner without changing logical identity', () => {
  const root = workspace(),
    packageRoot = 'packages/example';
  const before = open(root, { cache: false });
  const original = before.records().find((record) => record.source.path === lawPath)!;
  before.close();
  const localPath = `${packageRoot}/${lawPath}`;
  put(root, localPath, readFileSync(resolve(root, lawPath), 'utf8'));
  const duplicate = open(root, { cache: false, authoredRoots: [packageRoot] });
  try {
    expect(duplicate.report.findings.some((finding) => finding.severity === 'error')).toBe(true);
  } finally {
    duplicate.close();
  }
  rmSync(resolve(root, lawPath));
  const db = open(root, { cache: false, authoredRoots: [packageRoot] });
  try {
    expect(db.get(original.identity)?.source.path).toBe(localPath);
    expect(db.report.findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    const scope = db.resolveScope({ identities: [original.identity] });
    expect(db.records({ within: scope.token }).map((record) => record.identity)).toEqual([original.identity]);
    put(root, localPath, `${readFileSync(resolve(root, localPath), 'utf8')}\n# source changed\n`);
    db.refresh();
    expect(() => db.records({ within: scope.token })).toThrow(/STALE/);
  } finally {
    db.close();
  }
  const standalone = open(resolve(root, packageRoot), { cache: false });
  try {
    expect(standalone.records().some((record) => record.identity === original.identity)).toBe(false);
    expect(standalone.report.findings.some((finding) => finding.severity === 'error')).toBe(true);
  } finally {
    standalone.close();
  }
});
afterEach(() => {
  for (const root of temporary.splice(0)) {
    const path = relative(resolve(tmpdir()), resolve(root));
    if (isAbsolute(path) || !path.startsWith('ia-db-view-') || path.includes('..'))
      throw new Error('Unsafe temporary cleanup target');
    rmSync(root, { recursive: true, force: true });
  }
});
it('admits the native corpus and keeps absent execution/build evidence explicit', () => {
  const view = viewBuilder(readInputs(workspace()))();
  expect(view.graph.byName.has('sample-procedure')).toBe(true);
  expect(view.refused).toEqual([]);
  expect(view.blockedSystems).toEqual([]);
  expect(view.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  expect(view.report.verdicts.filter((v) => v.outcome === 'not-evaluated').map((v) => v.check)).toEqual([
    'COMP-ADOPTION',
    'COMP-FIXTURES',
    'COMP-KERNEL',
  ]);
  expect(view.report.findings.some((f) => f.code === 'IA-LANG-EDGE-TARGET-MISSING')).toBe(false);
});
it('admits only the default kernel in an empty workspace', () => {
  const view = viewBuilder(readInputs(workspace(false)))();
  expect(view.graph.nodes.size).toBe(118);
  expect(view.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  expect(view.admittedSystems).toEqual(['floor', 'taxonomy']);
});
it('refuses a foreign instance while preserving healthy records and the owning system finding', () => {
  const root = workspace(),
    path = '.ia/src/systems/agent-system/records/foreign.ia';
  const before = [...viewBuilder(readInputs(root))().graph.nodes.keys()].sort();
  put(root, path, readFileSync(resolve(root, lawPath), 'utf8').replace('@law sample-rule', '@law foreign-law'));
  const view = viewBuilder(readInputs(root))();
  expect([...view.graph.nodes.keys()].sort()).toEqual(before);
  expect(view.graph.byName.has('foreign-law')).toBe(false);
  expect(view.report.findings.filter((f) => f.code === 'IA-COMP-DISCRIMINATOR-FOREIGN')).toHaveLength(1);
  expect(view.refused.find((r) => r.path === path)?.reason).toBe('IA-COMP-DISCRIMINATOR-FOREIGN');
});
it('refuses every preview in a language-error file but preserves another healthy file', () => {
  const root = workspace(),
    source = readFileSync(resolve(root, methodPath), 'utf8');
  put(root, '.ia/src/bad.ia', source.replace('@playbook sample-procedure', '@playbook preview') + '\n@unknown bad\n');
  put(root, '.ia/src/good.ia', source.replace('@playbook sample-procedure', '@playbook healthy'));
  const view = viewBuilder(readInputs(root))();
  expect(view.graph.byName.has('preview')).toBe(false);
  expect(view.graph.byName.has('healthy')).toBe(true);
  expect(
    view.report.findings.some((f) => f.code === 'IA-LANG-DISCRIMINATOR-UNREGISTERED' && f.path === '.ia/src/bad.ia'),
  ).toBe(true);
});
it('refuses individual schema failures and their nested descendants while keeping valid sibling records', () => {
  const root = workspace(),
    source = readFileSync(resolve(root, methodPath), 'utf8').replace('@playbook sample-procedure', '@playbook healthy');
  put(
    root,
    '.ia/src/instances.ia',
    '#! ia 1.0\n@playbook incomplete\n  meaning\n    says "missing answers and cognition"\n    @agent nested\n      meaning\n        says "nested"\n        answers "nested"\n      governance\n        applies [agent]\n' +
      source.replace('#! ia 1.0', ''),
  );
  const view = viewBuilder(readInputs(root))();
  expect(view.graph.byName.has('incomplete')).toBe(false);
  expect(view.graph.byName.has('nested')).toBe(false);
  expect(view.graph.byName.has('healthy')).toBe(true);
  expect(view.refused.some((r) => r.reason === 'enclosing record refused')).toBe(true);
});
it('refuses a missing steward join and its dependents without cascaded steward findings', () => {
  const root = workspace();
  const path = '.ia/src/systems/agent-system/steward.ia';
  put(root, path, '#! ia 1.0\n');
  const view = viewBuilder(readInputs(root))();
  expect(view.blockedSystems).toEqual([
    'agent-composition-system',
    'agent-system',
    'authoring-system',
    'compliance-system',
    'governance-system',
    'hook-authoring-system',
    'learning-system',
    'session-system',
    'template-system',
    'work-system',
    'workspace-system',
  ]);
  expect(view.graph.nodes.size).toBe(118);
  expect(view.admittedSystems).toEqual(['floor', 'taxonomy']);
  expect(view.report.findings.filter((f) => f.code === 'IA-COMP-STEWARD-MISSING')).toHaveLength(1);
});
it('refuses missing schema registration and restores every agent after source restoration', () => {
  const root = workspace(),
    path = '.ia/src/systems/agent-system/system.ia',
    original = readFileSync(resolve(root, path), 'utf8');
  const before = viewBuilder(readInputs(root))().graph.byDiscriminator.get('agent');
  put(root, path, original.replace('      schema @schema agent\n', '').replace('      schema @schema agent\r\n', ''));
  const bad = viewBuilder(readInputs(root))();
  expect(bad.graph.byDiscriminator.has('agent')).toBe(false);
  expect(bad.report.findings.some((f) => f.code === 'IA-LANG-REGISTRATION-INCOMPLETE')).toBe(true);
  put(root, path, original);
  expect(viewBuilder(readInputs(root))().graph.byDiscriminator.get('agent')).toEqual(before);
});
it('selects reach and phase before authority without compiler ambiguity between shadowed occurrences', () => {
  const root = workspace(),
    overlay = '.ia/src/override.ia';
  put(
    root,
    overlay,
    readFileSync(resolve(root, methodPath), 'utf8').replace(
      / {2}activation\n(?: {4}activate when .*\n)+/,
      '  activation\n    activate when phase is act\n',
    ),
  );
  const locations: Record<string, Location> = {
    [methodPath]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
    [overlay]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' },
  };
  const build = viewBuilder(readInputs(root, { locations }));
  expect(build().graph.nodes.get(methodId)?.source.path).toBe(methodPath);
  expect(build('team', 'act').graph.nodes.get(methodId)?.source.path).toBe(overlay);
  expect(build('team', 'orient').graph.nodes.get(methodId)?.source.path).toBe(methodPath);
  expect(build('team', 'act').report.findings.some((f) => f.code === 'IA-LANG-EDGE-TARGET-AMBIGUOUS')).toBe(false);
});
it('compiles once per declared reach, however many locations a reader asks for', () => {
  const root = workspace(),
    overlay = '.ia/src/override.ia';
  put(root, overlay, readFileSync(resolve(root, methodPath), 'utf8'));
  const locations: Record<string, Location> = {
    [methodPath]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
    [overlay]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' },
  };
  vi.mocked(buildRegistry).mockClear();
  const build = viewBuilder(readInputs(root, { locations }));
  // The workspace root and `team`, the only places where the sources in view can change.
  expect(buildRegistry).toHaveBeenCalledTimes(2);
  const winner = (location: string) => build(location).graph.nodes.get(methodId)?.source.path;
  for (const location of ['one', 'two/deep', 'team-other', 'area/1', 'area/2'])
    expect(winner(location)).toBe(methodPath);
  for (const location of ['team', 'team/deep', 'team/deep/er']) expect(winner(location)).toBe(overlay);
  expect(buildRegistry).toHaveBeenCalledTimes(2);
});
it('builds the same view at every location below one reach, but for the location it names', () => {
  const root = workspace(),
    overlay = '.ia/src/override.ia';
  put(root, overlay, readFileSync(resolve(root, methodPath), 'utf8'));
  // A file refused whole and a record a reach refuses, so the report and the refusals have something to differ by.
  put(root, '.ia/src/broken.ia', '#! ia 1.0\n\n@agent broken\n  meaning\n    says "unfinished\n');
  const locations: Record<string, Location> = {
    [methodPath]: { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
    [overlay]: { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' },
  };
  const build = viewBuilder(readInputs(root, { locations }));
  const body = (location: string, phase?: Phase) => {
    const view = build(location, phase);
    expect(view.graph.location).toBe(location);
    return stableSerialize({ ...view, graph: { ...view.graph, location: 'the location' } });
  };
  for (const phase of [undefined, 'act'] as const) {
    const atRoot = body('', phase),
      atTeam = body('team', phase);
    expect(atTeam).not.toBe(atRoot);
    for (const location of ['two/deep', 'team-other']) expect(body(location, phase)).toBe(atRoot);
    expect(body('team/deep', phase)).toBe(atTeam);
  }
});
it('checks physical requirement duplicates across bands and disjoint reaches before authority', () => {
  const root = workspace(),
    overlay = '.ia/src/contract-overlay.ia';
  put(root, overlay, readFileSync(resolve(root, contractPath), 'utf8'));
  const view = viewBuilder(
    readInputs(root, {
      locations: { [overlay]: { placement: { kind: 'adopted', band: 90, reach: 'other' }, provenance: 'methodology' } },
    }),
  )();
  expect([...view.graph.nodes.values()].some((r) => r.name === 'foundation-authoring-contract')).toBe(false);
  const findings = view.report.findings.filter((f) => f.code === 'IA-LANG-REQUIREMENT-DUPLICATE');
  expect(findings).toHaveLength(6);
  expect(new Set(findings.map((f) => f.path))).toEqual(new Set([overlay, contractPath]));
});
it('resolves new vocabulary only in the locations where its system is visible', () => {
  const root = workspace(),
    prefix = '.ia/src/systems/extension';
  const before = [...viewBuilder(readInputs(root))().graph.nodes.keys()].sort();
  const files = {
    'system.ia':
      '#! ia 1.0\n@system extension\n  provider "fixture"\n  version "1.0.0"\n  steward @agent extension-steward\n  requires\n    - agent-system\n  discriminators\n    widget lowers to definition\n      category thing\n      facets [widget]\n      schema @schema widget\n  edges\n    cite * using *\n',
    'schemas/widget.ia': '#! ia 1.0\n@schema widget\n  lowers to definition\n  sections\n    open\n',
    'steward.ia':
      '#! ia 1.0\n@agent extension-steward\n  meaning\n    says "Own extension"\n    answers "Who owns widget?"\n  governance\n    applies [widget]\n',
    'records/one.ia': '#! ia 1.0\n@widget one\n',
  };
  const locations: Record<string, Location> = {};
  for (const [name, text] of Object.entries(files)) {
    const path = `${prefix}/${name}`;
    put(root, path, text);
    locations[path] = { placement: { kind: 'authored', band: 100, reach: 'team' }, provenance: 'workspace' };
  }
  const build = viewBuilder(readInputs(root, { locations })),
    outside = build(),
    inside = build('team');
  expect([...outside.graph.nodes.keys()].sort()).toEqual(before);
  expect(outside.admittedSystems).not.toContain('extension');
  expect(inside.graph.byDiscriminator.get('widget')).toHaveLength(1);
  expect(inside.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  expect(inside.graph.revision).not.toBe(outside.graph.revision);
});
it('retains a malformed empty folder in revision and admission evidence', () => {
  const root = workspace(false),
    before = viewBuilder(readInputs(root))();
  mkdirSync(resolve(root, '.ia/src/systems/empty'), { recursive: true });
  const after = viewBuilder(readInputs(root))();
  expect(after.graph.revision).not.toBe(before.graph.revision);
  expect(after.report.findings.filter((f) => f.code === 'IA-COMP-SYSTEM-MALFORMED')).toHaveLength(1);
});
/** The revisions `open` gives `root` under `options`, and the sources it reads under them. */
const revisions = (root: string, options: InputOptions) => {
  const db = open(root, { ...options, cache: false });
  try {
    return {
      sources: readInputs(root, options).sources,
      revision: db.revision,
      authoredRevision: db.authoredRevision,
    };
  } finally {
    db.close();
  }
};
it('moves both revisions with the floor origin alone, the floor bytes being the same', () => {
  const root = workspace(false),
    embedded = revisions(root, {}),
    explicit = revisions(root, { floor: KERNEL_SOURCES });
  expect(explicit.sources).toEqual(embedded.sources);
  expect(explicit.revision).not.toBe(embedded.revision);
  expect(explicit.authoredRevision).not.toBe(embedded.authoredRevision);
});
it('moves both revisions with a selected package root that adds no source', () => {
  const root = workspace(false);
  mkdirSync(resolve(root, 'packages/example/.ia/src/systems'), { recursive: true });
  const plain = revisions(root, {}),
    selected = revisions(root, { authoredRoots: ['packages/example'] });
  expect(selected.sources).toEqual(plain.sources);
  expect(selected.revision).not.toBe(plain.revision);
  expect(selected.authoredRevision).not.toBe(plain.authoredRevision);
});
it('admits a record authored outside every system folder under its word’s owner at band 100', () => {
  const root = workspace(),
    path = '.ia/src/notes.ia';
  put(
    root,
    path,
    '#! ia 1.0\n@spec loose-spec\n  meaning\n    says "A specification kept beside the systems rather than inside one."\n  work\n    title "Loose specification"\n    status draft\n',
  );
  const view = viewBuilder(readInputs(root))();
  expect(view.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  expect(view.refused).toEqual([]);
  const record = view.graph.nodes.get('work-system/contract/spec/loose-spec');
  expect(record?.source.path).toBe(path);
  expect(record?.system).toBe('work-system');
  expect(record?.band).toBe(100);
});
/** The repository's own authored tree plus a local `probe` system that requires work-system and mints `note`. */
const probe = '.ia/src/systems/probe';
function adoptingWorkspace(): string {
  const root = workspace(false);
  cpSync(resolve(repository, '.ia/src'), resolve(root, '.ia/src'), {
    recursive: true,
    filter: (path) => !/(?:^|[\\/])(node_modules|dist|\.git)(?:[\\/]|$)/.test(path),
  });
  const files = {
    'system.ia':
      '#! ia 1.0\n@system probe\n  provider "fixture"\n  version "1.0.0"\n  steward @agent probe-steward\n  requires\n    - agent-system\n    - work-system\n  discriminators\n    note lowers to definition\n      category process\n      facets [note]\n      schema @schema note\n  edges\n    require * using note\n',
    'schemas/note.schema.ia': '#! ia 1.0\n@schema note\n  lowers to definition\n  sections\n    open\n',
    'steward.ia':
      '#! ia 1.0\n@agent probe-steward\n  meaning\n    says "Owns the probe words."\n    answers "Who owns note?"\n  governance\n    applies [note]\n',
    'records/t.ia':
      '#! ia 1.0\n@task t\n  meaning\n    says "A core task the probe depends on."\n  work\n    title "Probe dependency"\n    status open\n    milestone @milestone example-milestone\n',
    'records/n.ia': '#! ia 1.0\n@note n\n  relationships\n    requires @task t\n',
  };
  for (const [name, text] of Object.entries(files)) put(root, `${probe}/${name}`, text);
  return root;
}
it('admits an adopting system’s word requiring a core task through any-adopter, and refuses it without the keyword', () => {
  const root = adoptingWorkspace();
  const view = viewBuilder(readInputs(root))();
  expect(view.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  expect(view.admittedSystems).toContain('probe');
  expect(view.graph.nodes.get('probe/definition/note/n')?.system).toBe('probe');
  expect(view.graph.nodes.get('work-system/definition/task/t')?.source.path).toBe(`${probe}/records/t.ia`);
  expect(
    view.graph.out
      .get('probe/definition/note/n')
      ?.get('require')
      ?.map((edge) => edge.to),
  ).toEqual(['work-system/definition/task/t']);
  const ledger = '.ia/src/systems/work-system/system.ia',
    text = readFileSync(resolve(root, ledger), 'utf8');
  expect(text).toContain('using task, milestone, any-adopter');
  put(root, ledger, text.replace('using task, milestone, any-adopter', 'using task, milestone'));
  // Each file compiles against an empty pool, so the cross-file edge is judged at graph load: the record stays,
  // the edge is refused, and the refusal is the one error of the view.
  const refused = viewBuilder(readInputs(root))();
  expect(refused.graph.nodes.has('probe/definition/note/n')).toBe(true);
  expect(refused.graph.nodes.has('work-system/definition/task/t')).toBe(true);
  expect(refused.graph.out.get('probe/definition/note/n')?.get('require')).toBeUndefined();
  const errors = refused.report.findings.filter((f) => f.severity === 'error');
  expect(errors.map((f) => [f.code, f.path, f.line])).toEqual([
    ['IA-GRAPH-EDGE-UNCONSENTED', `${probe}/records/n.ia`, 4],
  ]);
  expect(errors[0]!.message).toContain(
    'target system refuses require from probe/definition/note/n to work-system/definition/task/t',
  );
}, 60_000);
it('isolates pathological line-count and diagnostic-fanout sources without stack overflow or heap blowup (#198)', () => {
  const root1 = workspace(false);
  put(root1, '.ia/src/visible.ia', '#! ia 1.0\n@system clean\n  provider "acme"\n  version "1.0.0"\n');
  put(root1, '.ia/src/big.ia', '#! ia 1.0\n' + 'x\n'.repeat(110_000));
  const db1 = open(root1, { cache: false });
  try {
    expect(db1.get('floor/definition/system/clean')?.source.path).toBe('.ia/src/visible.ia');
    expect(
      db1.report.findings.some((f) => f.path === '.ia/src/big.ia' && f.code === 'IA-LANG-TOPLEVEL-UNEXPECTED'),
    ).toBe(true);
  } finally {
    db1.close();
  }

  const root2 = workspace(false);
  let visible = '#! ia 1.0\n';
  for (let i = 0; i < 32; i++) visible += `@system s${i}${'a'.repeat(2000)}\n  provider "acme"\n  version "1.0.0"\n`;
  put(root2, '.ia/src/visible.ia', visible);
  put(
    root2,
    '.ia/src/bad.ia',
    '#! ia 1.0\n@system s0\n  provider "acme"\n  version "1.0.0"\n  requires\n' + '    - x\n'.repeat(17_000),
  );
  const db2 = open(root2, { cache: false });
  try {
    expect(db2.records().filter((r) => r.source.path === '.ia/src/visible.ia')).toHaveLength(32);
    const badFindings = db2.report.findings.filter((f) => f.path === '.ia/src/bad.ia');
    expect(badFindings).toHaveLength(17_000);
    expect(badFindings[0]?.code).toBe('IA-LANG-SYSTEM-MISSING');
    expect(badFindings[0]!.message.length).toBeLessThan(1024);
  } finally {
    db2.close();
  }
}, 30_000);

it('evaluates canon-c4-kit-words against admitted system folder records through the view', () => {
  const makeKit = ({
    mintsWord,
    withMethod,
    severity = 'blocking',
  }: {
    mintsWord: boolean;
    withMethod: boolean;
    severity?: 'advisory' | 'blocking';
  }) => {
    const root = workspace();
    const kitRoot = '.ia/src/systems/demo-kit';
    put(
      root,
      '.ia/src/systems/governance-system/records/c4-law.ia',
      `#! ia 1.0\n@law demo-c4-law\n  meaning\n    says "A kit method system mints no words."\n    answers "May a kit method system mint words?"\n  governance\n    severity ${severity}\n  relationships\n    enforced-by @check demo-c4-check\n`,
    );
    put(
      root,
      '.ia/src/systems/compliance-system/checks/c4-check.ia',
      '#! ia 1.0\n@check demo-c4-check\n  meaning\n    says "Evaluates kit method words."\n    answers "Which evaluator checks kit method words?"\n  check\n    runs CANON-KIT-WORDS\n    scope "graph"\n',
    );
    const minted = mintsWord
      ? '  discriminators\n    widget lowers to definition\n      category thing\n      facets [widget]\n      schema @schema widget\n  edges\n    cite * using widget\n'
      : '';
    put(
      root,
      `${kitRoot}/system.ia`,
      `#! ia 1.0\n@system demo-kit\n  provider "local"\n  version "0.1.0"\n  steward @agent demo-kit-steward\n  requires\n    - agent-system\n    - governance-system\n    - workspace-system\n${minted}`,
    );
    put(
      root,
      `${kitRoot}/steward.ia`,
      `#! ia 1.0\n@agent demo-kit-steward\n  meaning\n    says "Stewards demo-kit."\n    answers "Who stewards demo-kit?"\n  governance\n    applies [${mintsWord ? 'widget' : ''}]\n`,
    );
    if (mintsWord) {
      put(
        root,
        `${kitRoot}/schemas/widget.ia`,
        '#! ia 1.0\n@schema widget\n  lowers to definition\n  sections\n    open\n',
      );
    }
    put(
      root,
      `${kitRoot}/records/distribution.ia`,
      '#! ia 1.0\n@distribution demo-kit-distribution\n  meaning\n    says "Ships demo-kit."\n    answers "What does demo-kit ship?"\n  distribution\n    records [@system demo-kit]\n',
    );
    if (withMethod) {
      put(
        root,
        `${kitRoot}/records/method.ia`,
        '#! ia 1.0\n@law demo-kit-rule\n  meaning\n    says "A method rule shipped by demo-kit."\n    answers "What does demo-kit require?"\n  governance\n    severity informational\n',
      );
    }
    const view = viewBuilder(readInputs(root))();
    const db = open(root, { cache: false });
    try {
      expect(db.report).toEqual(view.report);
      return {
        admittedSystems: view.admittedSystems,
        errors: db.report.findings.filter((f) => f.severity === 'error'),
        c4Findings: db.report.findings.filter((f) => f.code === 'IA-COMP-CANON-KIT-WORDS'),
        c4Verdict: db.report.verdicts.find((v) => v.check === 'CANON-KIT-WORDS'),
      };
    } finally {
      db.close();
    }
  };

  // Failure case: a kit method system that registers a word fails CANON-KIT-WORDS.
  const minting = makeKit({ mintsWord: true, withMethod: true });
  expect(minting.admittedSystems).toContain('demo-kit');
  expect(minting.c4Findings).toMatchObject([
    { code: 'IA-COMP-CANON-KIT-WORDS', severity: 'error', path: '.ia/src/systems/demo-kit/system.ia' },
  ]);
  expect(minting.c4Findings[0]!.message).toContain('widget');
  expect(minting.c4Verdict).toMatchObject({ check: 'CANON-KIT-WORDS', outcome: 'fail' });

  // Advisory severity (default canon severity): warns on the word-minting kit method system.
  const advisory = makeKit({ mintsWord: true, withMethod: true, severity: 'advisory' });
  expect(advisory.admittedSystems).toContain('demo-kit');
  expect(advisory.errors).toEqual([]);
  expect(advisory.c4Findings).toMatchObject([
    { code: 'IA-COMP-CANON-KIT-WORDS', severity: 'warning', path: '.ia/src/systems/demo-kit/system.ia' },
  ]);
  expect(advisory.c4Verdict).toMatchObject({ check: 'CANON-KIT-WORDS', outcome: 'pass' });

  // Success case: a pure method kit registering no words passes cleanly.
  const pure = makeKit({ mintsWord: false, withMethod: true });
  expect(pure.admittedSystems).toContain('demo-kit');
  expect(pure.errors).toEqual([]);
  expect(pure.c4Findings).toEqual([]);
  expect(pure.c4Verdict).toMatchObject({ check: 'CANON-KIT-WORDS', outcome: 'pass', findings: [] });

  // Vocabulary-only exception: a kit system minting a word without method records passes C4.
  const vocabOnly = makeKit({ mintsWord: true, withMethod: false });
  expect(vocabOnly.admittedSystems).toContain('demo-kit');
  expect(vocabOnly.errors).toEqual([]);
  expect(vocabOnly.c4Findings).toEqual([]);
  expect(vocabOnly.c4Verdict).toMatchObject({ check: 'CANON-KIT-WORDS', outcome: 'pass', findings: [] });
});
