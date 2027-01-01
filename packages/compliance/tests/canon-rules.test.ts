import { describe, expect, it } from 'vitest';
import { KERNEL_DIGEST, LANGUAGE_VERSION, compile, parse } from '@inventarch/language';
import { load } from '@inventarch/graph';
import { canonAssessments, canonKitMethodWords, canonKitWorkspace, evaluate, isKitWorkspace } from '../src/index.js';
import { assess } from '../src/types.js';
import { inputs, records, registry } from './native.js';

const location = {
  placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
  provenance: 'workspace' as const,
};
const CODE = 'IA-COMP-CANON-WORK-PLACEMENT';
const law = (severity: string) =>
  `@law work-placement-law\n  meaning\n    says "Work records stay out of system payloads."\n    answers "Where may work records not live?"\n  governance\n    severity ${severity}\n  relationships\n    enforced-by @check work-placement-check\n`;
const check = `@check work-placement-check\n  meaning\n    says "Evaluates work placement."\n    answers "What does the work placement check evaluate?"\n  check\n    runs CANON-WORK-PLACEMENT\n    scope "fixture"\n`;
const spec = `@spec offending-spec\n  meaning\n    says "A specification inside a system folder."\n    answers "Which specification sits in a system folder?"\n  work\n    title "Offending"\n    status draft\n`;

function graphOf(...texts: readonly (readonly [string, string])[]) {
  const sources = texts.map(([path, text]) => ({ path, text: `#! ia 1.0\n${text}`, location }));
  const pass = (pool: typeof records) =>
    sources.flatMap(
      (s) =>
        compile(
          parse(s.text, s.path).ast,
          registry,
          s.location,
          pool.filter((r) => r.source.path !== s.path),
        ).records,
    );
  const compiled = pass([...records, ...pass(records)]);
  return load([...records, ...compiled], registry, {
    sources: [...inputs, ...sources],
    languageVersion: LANGUAGE_VERSION,
    kernelDigest: KERNEL_DIGEST,
    location: '',
  });
}
const canonFindings = (graph: ReturnType<typeof graphOf>) =>
  evaluate(graph).findings.filter((f) => f.code.startsWith('IA-COMP-CANON-'));
const system = '.ia/src/systems/work-system/records/offending-spec.ia';

describe('A14 work placement', () => {
  it('A14 reports a spec inside a system folder as error when its law is blocking', () => {
    const found = canonFindings(graphOf(['law.ia', law('blocking')], ['check.ia', check], [system, spec]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ code: CODE, severity: 'error', path: system });
  });
  it('A14 reports as warning when its law is advisory', () => {
    const found = canonFindings(graphOf(['law.ia', law('advisory')], ['check.ia', check], [system, spec]));
    expect(found).toMatchObject([{ code: CODE, severity: 'warning' }]);
  });
  it('no canon law in closure means no CANON findings', () => {
    expect(canonFindings(graphOf([system, spec]))).toEqual([]);
    expect(canonFindings(graphOf(['law.ia', law('informational')], ['check.ia', check], [system, spec]))).toEqual([]);
  });
  it('a spec outside system folders is not reported', () => {
    const elsewhere = '.ia/src/records/ok-spec.ia';
    expect(canonFindings(graphOf(['law.ia', law('blocking')], ['check.ia', check], [elsewhere, spec]))).toEqual([]);
  });
});

const KIT = '.ia/src/systems/kit-a';
const lawFor = (name: string, severity: string) =>
  `@law ${name}-law\n  meaning\n    says "Kit rule ${name}."\n    answers "What does the ${name} law require?"\n  governance\n    severity ${severity}\n  relationships\n    enforced-by @check ${name}-check\n`;
const checkFor = (name: string, id: string) =>
  `@check ${name}-check\n  meaning\n    says "Evaluates ${name}."\n    answers "What does the ${name} check evaluate?"\n  check\n    runs ${id}\n    scope "fixture"\n`;
const kitSystem = (extra: string, requires: readonly string[] = ['workspace-system'], name = 'kit-a') =>
  `@system ${name}\n  provider "local"\n  version "0.1.0"\n  describes "A kit."\n  requires\n${requires.map((r) => `    - ${r}\n`).join('')}${extra}`;
const plainDistribution = (name: string, systems: string) =>
  `@distribution ${name}\n  meaning\n    says "The ${name} distribution."\n    answers "What does ${name} ship?"\n  distribution\n    records [${systems}]\n`;
const productDistribution = (system: string, listed = `@system ${system}`) =>
  `${plainDistribution(`${system}-plugin`, listed)}  product\n    name ${system}\n    hosts [claude]\n`;
// A method record in the kit system: a law is a method word owned by governance-system.
const methodLaw = [`${KIT}/records/method.ia`, lawFor('kit', 'informational')] as const;
const lowered = (system: string): readonly (readonly [string, string])[] => [
  [`${KIT}/system.ia`, system],
  [`${KIT}/records/plugin.ia`, productDistribution('kit-a')],
];
const native = (system: string): readonly (readonly [string, string])[] => [
  [`${KIT}/system.ia`, system],
  [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@system kit-a, @system kit-b')],
  ['.ia/src/systems/kit-b/system.ia', kitSystem('', ['workspace-system'], 'kit-b')],
];
const workspaceWith = (composition: string, name = 'kit-workspace') =>
  `@workspace ${name}\n  meaning\n    says "The shipped kit workspace."\n    answers "What does the kit workspace compose?"\n  composition\n    systems [@system kit-a]\n${composition}`;
const ruleFindings = (graph: ReturnType<typeof graphOf>, code: string) =>
  canonFindings(graph).filter((f) => f.code === code);
const nodesOf = (graph: ReturnType<typeof graphOf>) => [...graph.nodes.values()];
const wordsLaw = [
  ['law.ia', lawFor('words', 'blocking')],
  ['check.ia', checkFor('words', 'CANON-KIT-WORDS')],
] as const;

describe('kit detection and C4/C5a', () => {
  it('isKitWorkspace recognises one system with a product distribution', () => {
    expect(isKitWorkspace(nodesOf(graphOf(...lowered(kitSystem('')))))).toBe(true);
    const plain = graphOf(
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/plugin.ia`, plainDistribution('kit-a-plugin', '@agent kit-steward')],
    );
    expect(isKitWorkspace(nodesOf(plain))).toBe(false);
    expect(isKitWorkspace(nodesOf(graphOf(['elsewhere/plugin.ia', productDistribution('kit-a')])))).toBe(false);
  });
  it('isKitWorkspace is false for form (a) when two systems author a product distribution', () => {
    const graph = graphOf(
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/plugin.ia`, productDistribution('kit-a', '@agent kit-steward')],
      ['.ia/src/systems/kit-b/system.ia', kitSystem('', ['workspace-system'], 'kit-b')],
      ['.ia/src/systems/kit-b/records/plugin.ia', productDistribution('kit-b', '@agent kit-steward')],
    );
    expect(isKitWorkspace(nodesOf(graph))).toBe(false);
  });
  it('isKitWorkspace recognises a native multi-system kit and not a release root outside systems', () => {
    expect(isKitWorkspace(nodesOf(graphOf(...native(kitSystem('')))))).toBe(true);
    const release = graphOf(
      [`${KIT}/system.ia`, kitSystem('')],
      ['.ia/src/releases/distribution.ia', plainDistribution('kit-a-distribution', '@system kit-a')],
    );
    expect(isKitWorkspace(nodesOf(release))).toBe(false);
  });
  it('C4 reports a kit method system that mints a word', () => {
    const system = kitSystem('  discriminators\n    widget lowers to definition\n      category state\n', [
      'workspace-system',
      'governance-system',
    ]);
    const graph = graphOf(...wordsLaw, ...lowered(system), methodLaw);
    const found = ruleFindings(graph, 'IA-COMP-CANON-KIT-WORDS');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'error', path: `${KIT}/system.ia` });
  });
  it('C4 reports a used word whose owner is not required', () => {
    const graph = graphOf(...wordsLaw, ...native(kitSystem('')), methodLaw);
    const found = ruleFindings(graph, 'IA-COMP-CANON-KIT-WORDS');
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('governance-system');
  });
  it('C4 does not flag a vocabulary-only kit system that mints words', () => {
    const system = kitSystem('  discriminators\n    widget lowers to definition\n      category state\n');
    const graph = graphOf(...wordsLaw, ...lowered(system));
    expect(ruleFindings(graph, 'IA-COMP-CANON-KIT-WORDS')).toEqual([]);
  });
  it('C4 reads the records of a SystemFolder when one is passed', () => {
    const graph = graphOf(...wordsLaw, ...native(kitSystem('')), methodLaw);
    const nodes = nodesOf(graph);
    const folder = {
      name: 'kit-a',
      path: KIT,
      sources: [],
      records: nodes.filter((n) => n.source.path.startsWith(`${KIT}/`)),
    };
    expect(canonKitMethodWords(nodes, [folder])).toHaveLength(1);
    expect(canonKitMethodWords(nodes, [{ ...folder, records: [] }])).toEqual([]);
  });
  it('evaluate populates SystemFolder records from graph winners before running C4', () => {
    const mintingSystem = kitSystem('  discriminators\n    widget lowers to definition\n      category state\n', [
      'workspace-system',
      'governance-system',
    ]);
    const minting = graphOf(...wordsLaw, ...lowered(mintingSystem), methodLaw);
    const emptyFolder = [{ name: 'kit-a', path: KIT, roots: [KIT], sources: [], records: [] }];
    const mintingReport = evaluate(minting, { folders: emptyFolder });
    expect(mintingReport.findings.filter((f) => f.code === 'IA-COMP-CANON-KIT-WORDS')).toMatchObject([
      { severity: 'error', path: `${KIT}/system.ia` },
    ]);
    expect(mintingReport.verdicts.find((v) => v.check === 'CANON-KIT-WORDS')?.outcome).toBe('fail');

    const pureSystem = kitSystem('', ['workspace-system', 'governance-system']);
    const pure = graphOf(...wordsLaw, ...lowered(pureSystem), methodLaw);
    const pureReport = evaluate(pure, { folders: emptyFolder });
    expect(pureReport.findings.filter((f) => f.code === 'IA-COMP-CANON-KIT-WORDS')).toEqual([]);
    expect(pureReport.verdicts.find((v) => v.check === 'CANON-KIT-WORDS')).toMatchObject({
      outcome: 'pass',
      findings: [],
    });

    // Stale pre-winner records on options.folders must not trigger C4 once absent from graph winners.
    const vocabOnly = graphOf(...wordsLaw, ...lowered(mintingSystem));
    const staleFolder = [
      {
        name: 'kit-a',
        path: KIT,
        roots: [KIT],
        sources: [],
        records: nodesOf(minting).filter((n) => n.source.path.startsWith(`${KIT}/`)),
      },
    ];
    expect(
      evaluate(vocabOnly, { folders: staleFolder }).findings.filter((f) => f.code === 'IA-COMP-CANON-KIT-WORDS'),
    ).toEqual([]);
  });
  it("the conformance corpus's foundation-distribution, a vocabulary system's @workspace-only list, is not a kit", () => {
    const corpus = nodesOf(graphOf());
    const foundation = corpus.find((n) => n.discriminator === 'distribution' && n.name === 'foundation-distribution');
    expect(foundation?.source.path).toBe('.ia/src/systems/workspace-system/records/foundation-distribution.ia');
    expect(isKitWorkspace(corpus)).toBe(false);
    // The same shape in a system that mints words is not a kit either.
    const vocabulary = graphOf(
      [`${KIT}/system.ia`, kitSystem('  discriminators\n    widget lowers to definition\n      category state\n')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@workspace kit-workspace')],
      [`${KIT}/records/workspace.ia`, workspaceWith('')],
    );
    expect(isKitWorkspace(nodesOf(vocabulary))).toBe(false);
  });
  it('isKitWorkspace recognises a wordless system whose distribution lists a @workspace (ia-brand shape)', () => {
    const brand = graphOf(
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@workspace kit-workspace')],
      [`${KIT}/records/workspace.ia`, workspaceWith('')],
    );
    expect(isKitWorkspace(nodesOf(brand))).toBe(true);
  });
  it('isKitWorkspace recognises a native distribution listing a @workspace, as ia-brand ships', () => {
    const brand = [
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@workspace kit-workspace')],
      [`${KIT}/records/workspace.ia`, workspaceWith('')],
    ] as const;
    expect(isKitWorkspace(nodesOf(graphOf(...brand)))).toBe(true);
    // The kit system is the folder holding the distribution: its method law must require governance-system (C4).
    const words = ruleFindings(graphOf(...wordsLaw, ...brand, methodLaw), 'IA-COMP-CANON-KIT-WORDS');
    expect(words).toHaveLength(1);
    expect(words[0]!.message).toContain('Kit system kit-a');
    const release = graphOf(
      [`${KIT}/system.ia`, kitSystem('')],
      ['.ia/src/releases/distribution.ia', plainDistribution('kit-a-distribution', '@workspace kit-workspace')],
      ['.ia/src/workspace.ia', workspaceWith('')],
    );
    expect(isKitWorkspace(nodesOf(release))).toBe(false);
  });
  const wsLaw = [
    ['law.ia', lawFor('ws', 'blocking')],
    ['check.ia', checkFor('ws', 'CANON-KIT-WORKSPACE')],
  ] as const;
  const stewardAndSources = '    steward @agent kit-steward\n    sources [".ia/src @authored"]\n';
  it("C5a does not flag the kit's own seat .ia/src/workspace.ia, which the kit does not ship", () => {
    const graph = graphOf(...wsLaw, ...native(kitSystem('')), [
      '.ia/src/workspace.ia',
      workspaceWith(stewardAndSources),
    ]);
    expect(isKitWorkspace(nodesOf(graph))).toBe(true);
    expect(ruleFindings(graph, 'IA-COMP-CANON-KIT-WORKSPACE')).toEqual([]);
    const listed = graphOf(
      ...wsLaw,
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@system kit-a, @workspace seat')],
      ['.ia/src/workspace.ia', workspaceWith(stewardAndSources, 'seat')],
    );
    expect(ruleFindings(listed, 'IA-COMP-CANON-KIT-WORKSPACE')).toEqual([]);
  });
  it('C5a reports a shipped workspace in a kit system folder with a steward or sources', () => {
    const graph = graphOf(
      ...wsLaw,
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@workspace kit-workspace')],
      [`${KIT}/records/workspace.ia`, workspaceWith('    steward @agent kit-steward\n')],
      ['.ia/src/workspace.ia', workspaceWith(stewardAndSources, 'seat')],
    );
    expect(ruleFindings(graph, 'IA-COMP-CANON-KIT-WORKSPACE')).toMatchObject([
      { severity: 'error', path: `${KIT}/records/workspace.ia` },
    ]);
  });
  it('C5a reports a workspace a kit distribution lists, outside the kit system folder', () => {
    const graph = graphOf(
      ...wsLaw,
      [`${KIT}/system.ia`, kitSystem('')],
      [`${KIT}/records/distribution.ia`, plainDistribution('kit-a-distribution', '@system kit-a, @workspace shipped')],
      ['.ia/src/shipped/workspace.ia', workspaceWith(stewardAndSources, 'shipped')],
      ['.ia/src/other/workspace.ia', workspaceWith(stewardAndSources, 'unshipped')],
    );
    const found = ruleFindings(graph, 'IA-COMP-CANON-KIT-WORKSPACE');
    expect(found).toHaveLength(2);
    expect(new Set(found.map((f) => f.path))).toEqual(new Set(['.ia/src/shipped/workspace.ia']));
  });
  it('C5a reports nothing for a clean kit', () => {
    const clean = graphOf(
      ['law.ia', lawFor('ws', 'blocking')],
      ['check.ia', checkFor('ws', 'CANON-KIT-WORKSPACE')],
      ...lowered(kitSystem('')),
      ['.ia/src/workspace.ia', workspaceWith('')],
    );
    expect(ruleFindings(clean, 'IA-COMP-CANON-KIT-WORKSPACE')).toEqual([]);
  });
  it('non-kit workspaces get no C4/C5a findings', () => {
    const nodes = nodesOf(graphOf(['.ia/src/workspace.ia', workspaceWith('    steward @agent kit-steward\n')]));
    expect(canonKitMethodWords(nodes, undefined)).toEqual([]);
    expect(canonKitWorkspace(nodes)).toEqual([]);
    expect(canonAssessments(nodes, undefined)).toEqual([]);
  });
});

const mandateOf = (name: string, moves: string, covers: string, cites?: string) =>
  `@mandate ${name}\n  meaning\n    says "Mandate ${name}."\n    answers "What may ${name} do?"\n  governance\n    requires "Stay in bounds."\n  authority\n    moves [${moves}]\n    covers [${covers}]\n${cites === undefined ? '' : `  relationships\n    cites @mandate ${cites}\n`}`;
const narrowLaw = [
  ['law.ia', lawFor('narrow', 'blocking')],
  ['check.ia', checkFor('narrow', 'CANON-MANDATE-NARROW')],
] as const;
const WIDEN = 'IA-COMP-CANON-MANDATE-WIDEN';

describe('E5 mandate narrowing', () => {
  const parent = ['parent.ia', mandateOf('parent-mandate', 'Observation, Verification', '".ia/src/"')] as const;
  it('E5 reports a citing mandate with a wider move', () => {
    const graph = graphOf(...narrowLaw, parent, [
      'child.ia',
      mandateOf('child-mandate', 'Observation, Execution', '".ia/src/records/"', 'parent-mandate'),
    ]);
    const found = ruleFindings(graph, WIDEN);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'error', path: 'child.ia' });
    expect(found[0]!.message).toContain('Execution');
  });
  it('E5 reports a citing mandate covering outside its parent', () => {
    const graph = graphOf(...narrowLaw, parent, [
      'child.ia',
      mandateOf('child-mandate', 'Observation', '".ia/src/records/", "docs/"', 'parent-mandate'),
    ]);
    const found = ruleFindings(graph, WIDEN);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('docs/');
  });
  it('E5 does not report a child covers ./docs/ under a parent docs/ as a widening', () => {
    const graph = graphOf(
      ...narrowLaw,
      ['parent.ia', mandateOf('parent-mandate', 'Observation', '"docs/"')],
      ['child.ia', mandateOf('child-mandate', 'Observation', '"./docs/"', 'parent-mandate')],
    );
    expect(ruleFindings(graph, WIDEN)).toEqual([]);
  });
  it('E5 accepts a narrower citing mandate and ignores a mandate citing none', () => {
    const narrower = graphOf(...narrowLaw, parent, [
      'child.ia',
      mandateOf('child-mandate', 'Observation', '".ia/src/records/"', 'parent-mandate'),
    ]);
    expect(ruleFindings(narrower, WIDEN)).toEqual([]);
    const alone = graphOf(...narrowLaw, ['wide.ia', mandateOf('wide-mandate', 'Execution', '"/"')]);
    expect(ruleFindings(alone, WIDEN)).toEqual([]);
  });
  it("E5 reads covers in the graph's selection dialect: docs/readme.md is within docs/*.md", () => {
    const globParent = ['parent.ia', mandateOf('parent-mandate', 'Observation', '"docs/*.md"')] as const;
    const within = graphOf(...narrowLaw, globParent, [
      'child.ia',
      mandateOf('child-mandate', 'Observation', '"docs/readme.md", "docs/a*.md"', 'parent-mandate'),
    ]);
    expect(ruleFindings(within, WIDEN)).toEqual([]);
    const wider = graphOf(...narrowLaw, globParent, [
      'child.ia',
      mandateOf('child-mandate', 'Observation', '"docs/guide/readme.md", "docs/**"', 'parent-mandate'),
    ]);
    const found = ruleFindings(wider, WIDEN);
    expect(found).toHaveLength(2);
    expect(found.map((f) => f.message).join(' ')).toContain('docs/guide/readme.md');
  });
  it('E5 is inactive without an enforcing law', () => {
    const graph = graphOf(parent, ['child.ia', mandateOf('child-mandate', 'Execution', '"docs/"', 'parent-mandate')]);
    expect(ruleFindings(graph, WIDEN)).toEqual([]);
  });
  it('E5 enforces authority.words narrowing on a citing mandate (#286)', () => {
    const wordParent = [
      'parent.ia',
      '@mandate parent-mandate\n  meaning\n    says "Parent."\n    answers "What?"\n  governance\n    requires "Stay in bounds."\n  authority\n    moves [Synthesis]\n    words [decision, task]\n    covers [".ia/src/"]\n',
    ] as const;
    const narrower = graphOf(...narrowLaw, wordParent, [
      'child.ia',
      '@mandate child-mandate\n  meaning\n    says "Child."\n    answers "What?"\n  governance\n    requires "Stay in bounds."\n  authority\n    moves [Synthesis]\n    words [decision]\n    covers [".ia/src/"]\n  relationships\n    cites @mandate parent-mandate\n',
    ]);
    expect(ruleFindings(narrower, WIDEN)).toEqual([]);
    const wider = graphOf(...narrowLaw, wordParent, [
      'child.ia',
      '@mandate child-mandate\n  meaning\n    says "Child."\n    answers "What?"\n  governance\n    requires "Stay in bounds."\n  authority\n    moves [Synthesis]\n    words [decision, plan]\n    covers [".ia/src/"]\n  relationships\n    cites @mandate parent-mandate\n',
    ]);
    const found = ruleFindings(wider, WIDEN);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('plan');
  });
});

const CANON_DIR = '.ia/src/systems/governance-system/records/canon';
const subjectRule = (kind: 'law' | 'convention', name: string, severity: string, cites?: string, word = 'widget') =>
  `@${kind} ${name}\n  meaning\n    says "Rule ${name}."\n    answers "What does ${name} require?"\n  governance\n    severity ${severity}\n  subject\n    subject-word ${word}\n${cites === undefined ? '' : `  relationships\n    cites @law ${cites}\n`}`;
const tightenRules = [
  ['law.ia', lawFor('tighten', 'blocking')],
  ['check.ia', checkFor('tighten', 'CANON-LOCAL-TIGHTEN')],
] as const;
const TIGHTEN = 'IA-COMP-CANON-LOCAL-TIGHTEN';

describe('E4 local tightening', () => {
  const canon = [`${CANON_DIR}/widget.ia`, subjectRule('law', 'widget-canon', 'advisory')] as const;
  it('E4 does not ask an uncited local rule on a canon word to cite the canon law', () => {
    // Subject-word equality is not evidence that a rule tightens a canon law; whether it should cite one is review's.
    const graph = graphOf(...tightenRules, canon, ['local.ia', subjectRule('convention', 'widget-local', 'blocking')]);
    expect(ruleFindings(graph, TIGHTEN)).toEqual([]);
    const weaker = graphOf(...tightenRules, canon, ['local.ia', subjectRule('law', 'widget-local', 'informational')]);
    expect(ruleFindings(weaker, TIGHTEN)).toEqual([]);
  });
  it('E4 reports a citing local rule weaker than the canon law', () => {
    const graph = graphOf(...tightenRules, canon, [
      'local.ia',
      subjectRule('law', 'widget-local', 'informational', 'widget-canon'),
    ]);
    const found = ruleFindings(graph, TIGHTEN);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'error', path: 'local.ia' });
    expect(found[0]!.message).toContain('informational');
    expect(found[0]!.message).toContain('widget-canon');
  });
  it('E4 reports a citing local rule on a different subject word, or on none', () => {
    const other = graphOf(...tightenRules, canon, [
      'local.ia',
      subjectRule('convention', 'gadget-local', 'blocking', 'widget-canon', 'gadget'),
    ]);
    const found = ruleFindings(other, TIGHTEN);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'error', path: 'local.ia' });
    expect(found[0]!.message).toContain('widget-canon');
    expect(found[0]!.message).toContain('gadget');
    const wordless = graphOf(...tightenRules, canon, [
      'local.ia',
      `@law wordless-local
  meaning
    says "Rule wordless-local."
    answers "What does wordless-local require?"
  governance
    severity blocking
  relationships
    cites @law widget-canon
`,
    ]);
    const none = ruleFindings(wordless, TIGHTEN);
    expect(none).toHaveLength(1);
    expect(none[0]!.message).toContain('no subject word');
  });
  it('E4 judges only severity when the cited canon law has no subject word', () => {
    const wordlessCanon = [
      `${CANON_DIR}/wordless.ia`,
      `@law wordless-canon
  meaning
    says "Rule wordless-canon."
    answers "What does wordless-canon require?"
  governance
    severity advisory
`,
    ] as const;
    const worded = graphOf(...tightenRules, wordlessCanon, [
      'local.ia',
      subjectRule('law', 'widget-local', 'advisory', 'wordless-canon'),
    ]);
    expect(ruleFindings(worded, TIGHTEN)).toEqual([]);
    const weaker = graphOf(...tightenRules, wordlessCanon, [
      'local.ia',
      `@law wordless-local
  meaning
    says "Rule wordless-local."
    answers "What does wordless-local require?"
  governance
    severity informational
  relationships
    cites @law wordless-canon
`,
    ]);
    const found = ruleFindings(weaker, TIGHTEN);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('informational');
    expect(found[0]!.message).not.toContain('(none)');
  });
  it('E4 accepts a citing local rule at least as strong and never checks canon against itself', () => {
    const graph = graphOf(...tightenRules, canon, [
      'local.ia',
      subjectRule('law', 'widget-local', 'advisory', 'widget-canon'),
    ]);
    expect(ruleFindings(graph, TIGHTEN)).toEqual([]);
    expect(ruleFindings(graphOf(...tightenRules, canon), TIGHTEN)).toEqual([]);
  });
  it('E4 recognises an installed canon law under a store prefix', () => {
    const installed = [
      `.ia/distributions/store/${'a'.repeat(64)}/.ia/src/systems/governance-system/records/canon/widget.ia`,
      subjectRule('law', 'widget-canon', 'advisory'),
    ] as const;
    const uncited = graphOf(...tightenRules, installed, [
      'local.ia',
      subjectRule('convention', 'widget-local', 'informational'),
    ]);
    expect(ruleFindings(uncited, TIGHTEN)).toEqual([]);
    const weaker = graphOf(...tightenRules, installed, [
      'local.ia',
      subjectRule('convention', 'widget-local', 'informational', 'widget-canon'),
    ]);
    const found = ruleFindings(weaker, TIGHTEN);
    expect(found).toMatchObject([{ path: 'local.ia' }]);
    expect(found[0]!.message).toContain('widget-canon');
    const cited = graphOf(...tightenRules, installed, [
      'local.ia',
      subjectRule('convention', 'widget-local', 'advisory', 'widget-canon'),
    ]);
    expect(ruleFindings(cited, TIGHTEN)).toEqual([]);
  });
  it('E4 holds a local rule only to the canon law it cites, of two on its word', () => {
    const two = [canon, [`${CANON_DIR}/widget-two.ia`, subjectRule('law', 'widget-canon-two', 'blocking')]] as const;
    const citesOne = graphOf(...tightenRules, ...two, [
      'local.ia',
      subjectRule('law', 'widget-local', 'advisory', 'widget-canon'),
    ]);
    expect(ruleFindings(citesOne, TIGHTEN)).toEqual([]);
    const weaker = graphOf(...tightenRules, ...two, [
      'local.ia',
      subjectRule('law', 'widget-local', 'advisory', 'widget-canon-two'),
    ]);
    const found = ruleFindings(weaker, TIGHTEN);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain('widget-canon-two');
    const none = graphOf(...tightenRules, ...two, ['local.ia', subjectRule('law', 'widget-local', 'informational')]);
    expect(ruleFindings(none, TIGHTEN)).toEqual([]);
  });
  it('E4 treats a law under any system records/canon folder as canon, and a law elsewhere as not', () => {
    const work = [
      '.ia/src/systems/work-system/records/canon/laws.ia',
      subjectRule('law', 'spec-canon', 'advisory', undefined, 'spec'),
    ] as const;
    const weaker = graphOf(...tightenRules, work, [
      'local.ia',
      subjectRule('convention', 'spec-local', 'informational', 'spec-canon', 'spec'),
    ]);
    const found = ruleFindings(weaker, TIGHTEN);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: 'local.ia' });
    expect(found[0]!.message).toContain('spec-canon');
    const cited = graphOf(...tightenRules, work, [
      'local.ia',
      subjectRule('convention', 'spec-local', 'advisory', 'spec-canon', 'spec'),
    ]);
    expect(ruleFindings(cited, TIGHTEN)).toEqual([]);
    const elsewhere = graphOf(
      ...tightenRules,
      ['.ia/src/records/laws.ia', subjectRule('law', 'spec-plain', 'blocking', undefined, 'spec')],
      ['local.ia', subjectRule('convention', 'spec-local', 'informational', 'spec-plain', 'gadget')],
    );
    expect(ruleFindings(elsewhere, TIGHTEN)).toEqual([]);
  });
});

describe('canon file assessments through canonFiles', () => {
  const warning = assess('CANON-TEACHING-LINKS', 'graph', [
    {
      code: 'IA-COMP-CANON-TEACHING-LINKS',
      path: '.ia/src/doc.md',
      line: 3,
      severity: 'warning',
      message: '.ia/src/doc.md:3: target outside .ia/src: ../README.md',
    },
  ]);
  const clean = assess('CANON-SOURCE-ROOTS', 'graph', []);
  it('keeps a warning-only file assessment and its passing verdict', () => {
    const report = evaluate(graphOf(['plain.ia', spec]), { canonFiles: [warning, clean] });
    expect(report.findings.filter((f) => f.code === 'IA-COMP-CANON-TEACHING-LINKS')).toMatchObject([
      { severity: 'warning', path: '.ia/src/doc.md', line: 3 },
    ]);
    expect(report.verdicts.find((v) => v.check === 'CANON-TEACHING-LINKS')).toMatchObject({ outcome: 'pass' });
    expect(report.verdicts.find((v) => v.check === 'CANON-SOURCE-ROOTS')).toMatchObject({
      outcome: 'pass',
      findings: [],
    });
  });
  it('leaves the admission filter unchanged: passing admission assessments are still dropped', () => {
    const report = evaluate(graphOf(['plain.ia', spec]), { admission: [warning, clean] });
    expect(report.findings.filter((f) => f.code === 'IA-COMP-CANON-TEACHING-LINKS')).toEqual([]);
    expect(report.verdicts.some((v) => v.check === 'CANON-TEACHING-LINKS' || v.check === 'CANON-SOURCE-ROOTS')).toBe(
      false,
    );
  });
});

describe('A14 only in vocabulary system folders', () => {
  const a14 = [
    ['law.ia', law('blocking')],
    ['check.ia', check],
  ] as const;
  const words = '  discriminators\n    widget lowers to definition\n      category state\n';
  it('A14 does not flag a spec in a wordless method system folder', () => {
    const graph = graphOf(...a14, [`${KIT}/system.ia`, kitSystem('')], [`${KIT}/records/offending-spec.ia`, spec]);
    expect(canonFindings(graph)).toEqual([]);
  });
  it("A14 flags a spec in a vocabulary system's folder, whose system declares discriminators", () => {
    const graph = graphOf(...a14, [`${KIT}/system.ia`, kitSystem(words)], [`${KIT}/records/offending-spec.ia`, spec]);
    expect(canonFindings(graph)).toMatchObject([
      { code: CODE, severity: 'error', path: `${KIT}/records/offending-spec.ia` },
    ]);
  });
});

const IND_CODE = 'IA-COMP-CANON-INDEPENDENT-VERIFICATION';
const indLaw = [
  ['law.ia', lawFor('ind', 'blocking')],
  ['check.ia', checkFor('ind', 'CANON-INDEPENDENT-VERIFICATION')],
] as const;

describe('independent verification (inventarch/ia#156)', () => {
  const actorAgent = [
    'agent.ia',
    `@agent task-actor
  meaning
    says "An actor owning fixture tasks."
    answers "Who owns the fixture tasks?"
  governance
    applies [task]
`,
  ] as const;
  const planAndMilestone = [
    'plan.ia',
    `@plan p1
  meaning
    says "Fixture plan."
    answers "What is the plan?"
  work
    title "Plan"
    status open

@milestone m1
  meaning
    says "Fixture milestone."
    answers "What is the milestone?"
  work
    title "Milestone"
    status open
    plan @plan p1
    exit "Done."
`,
  ] as const;
  const taskSource = (name: string, extra = '') => `@task ${name}
  meaning
    says "Task ${name}."
    answers "What is ${name}?"
  work
    title "${name}"
    status closed
    milestone @milestone m1
${extra}`;
  const obsSource = (name: string, subject: string, revision: string, evaluator?: string, actor = 'checker') =>
    `@observation ${name}
  meaning
    says "Observation ${name}."
    answers "Did it pass?"
  evidence
    origin check
    actor "${actor}"
    observed-at "2026-10-08T00:00:00Z"
    captured-at "2026-10-08T00:00:00Z"
    workspace "fixture"
    locator "${subject}"
    revision "${revision}"
    bundle ".ia/obs/${name}.json"
    digest "${'0'.repeat(64)}"
    availability unavailable
    subject ${subject}
    subject-revision "${revision}"
${evaluator === undefined ? '' : `    evaluator "${evaluator}"\n`}    move Verification
    verdict success
  interpretation
    applies "Current revision."
    limits "Fixture."
    reason "Exit evidence."
    basis inference
  retention
    status retained
`;

  it('independent verification accepts independent task evidence and distinct decision ratification', () => {
    const taskDef = ['task.ia', taskSource('t1', '    owner "alice"\n    owner-agent @agent task-actor\n')] as const;
    const base = graphOf(...indLaw, actorAgent, planAndMilestone, taskDef);
    const taskDigest = base.nodes.get('work-system/definition/task/t1')!.digest;
    const graph = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      taskDef,
      ['obs.ia', obsSource('t1-checked', '@task t1', taskDigest, 'ia-compliance@1.1.0')],
      [
        'decision.ia',
        `@decision d1
  meaning
    says "A decision ratified by a distinct decider."
    answers "What was decided?"
  work
    title "D1"
    status made
    owner "alice"
  decision
    question "Proceed?"
    decider "bob"
    choice "yes"
`,
      ],
    );
    expect(ruleFindings(graph, IND_CODE)).toEqual([]);
  });

  it('independent verification reports self-attributed task evidence, unverified owner-agent evidence and self-ratified decisions', () => {
    const taskSelf = [
      'task-self.ia',
      taskSource('t-self', '    owner "alice"\n    owner-agent @agent task-actor\n'),
    ] as const;
    const taskMissingEval = [
      'task-missing.ia',
      taskSource('t-missing', '    owner-agent @agent task-actor\n'),
    ] as const;
    const base = graphOf(...indLaw, actorAgent, planAndMilestone, taskSelf, taskMissingEval);
    const selfDigest = base.nodes.get('work-system/definition/task/t-self')!.digest;
    const missingDigest = base.nodes.get('work-system/definition/task/t-missing')!.digest;
    const graph = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      taskSelf,
      taskMissingEval,
      ['obs-self.ia', obsSource('self-obs', '@task t-self', selfDigest, 'agent-system/binding/agent/task-actor')],
      ['obs-missing.ia', obsSource('missing-obs', '@task t-missing', missingDigest)],
      [
        'decision.ia',
        `@decision d-self
  meaning
    says "A decision ratified by its own owner."
    answers "What was decided?"
  work
    title "D-self"
    status made
    owner "Alice"
  decision
    question "Proceed?"
    decider "alice"
    choice "yes"
`,
      ],
    );
    const findings = ruleFindings(graph, IND_CODE);
    expect(findings).toHaveLength(3);
    expect(findings.map((f) => f.path).sort()).toEqual(['decision.ia', 'task-missing.ia', 'task-self.ia']);
    expect(findings.find((f) => f.path === 'task-self.ia')!.message).toContain('self-attributed');
    expect(findings.find((f) => f.path === 'task-missing.ia')!.message).toContain(
      'no verifiable independent evaluator',
    );
    expect(findings.find((f) => f.path === 'decision.ia')!.message).toContain('self-ratified');
    // Adding an independent observation at the current digest clears the task finding even while the self-attributed one remains.
    const cleared = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      taskSelf,
      ['obs-self.ia', obsSource('self-obs', '@task t-self', selfDigest, 'agent-system/binding/agent/task-actor')],
      ['obs-ind.ia', obsSource('ind-obs', '@task t-self', selfDigest, 'ia-compliance@1.1.0')],
    );
    expect(ruleFindings(cleared, IND_CODE)).toEqual([]);
  });

  it('independent verification matches runtime attribution across blank, alias, case, unowned, closed-without-evidence, milestone-bypass and large-workspace cases', () => {
    // 1. Blank/whitespace/alias/case/actor-fallback/unowned evaluators must all produce findings (never silently pass).
    const taskDef = ['task.ia', taskSource('t1', '    owner "Leo"\n    owner-agent @agent task-actor\n')] as const;
    const base = graphOf(...indLaw, actorAgent, planAndMilestone, taskDef);
    const taskDigest = base.nodes.get('work-system/definition/task/t1')!.digest;
    const makeObsWithActor = (
      name: string,
      subject: string,
      rev: string,
      evaluator: string | undefined,
      actor: string,
    ) => obsSource(name, subject, rev, evaluator, actor);

    const badVariants: readonly [string, string | undefined, string, string][] = [
      ['blank-eval', '', 'task-actor', 'self-attributed'],
      ['spaces-eval', '   ', 'someone', 'no verifiable independent evaluator'],
      ['short-name', 'task-actor', 'task-actor', 'self-attributed'],
      ['at-agent', '@agent task-actor', 'task-actor', 'self-attributed'],
      ['at-agent-double-space', '@agent  task-actor', 'someone', 'self-attributed'],
      ['at-agent-full-id', '@agent agent-system/binding/agent/task-actor', 'someone', 'self-attributed'],
      ['upper-padded', ' AGENT-SYSTEM/BINDING/AGENT/TASK-ACTOR ', 'task-actor', 'self-attributed'],
      ['owner-actor-blank', '', 'Leo', 'self-attributed'],
      ['missing-eval', undefined, 'someone', 'no verifiable independent evaluator'],
    ];
    for (const [label, evaluator, actor, expectedSnippet] of badVariants) {
      const g = graphOf(...indLaw, actorAgent, planAndMilestone, taskDef, [
        'obs.ia',
        makeObsWithActor('obs1', '@task t1', taskDigest, evaluator, actor),
      ]);
      const findings = ruleFindings(g, IND_CODE);
      expect(findings, label).toHaveLength(1);
      expect(findings[0]!.message, label).toContain(expectedSnippet);
    }

    // 2. Unowned closed task cannot pass with a named evaluator, and deleting self-evidence on a closed task still reports a finding.
    const unownedTask = ['unowned.ia', taskSource('t-unowned', '')] as const;
    const unownedBase = graphOf(...indLaw, actorAgent, planAndMilestone, unownedTask);
    const unownedDigest = unownedBase.nodes.get('work-system/definition/task/t-unowned')!.digest;
    const gUnowned = graphOf(...indLaw, actorAgent, planAndMilestone, unownedTask, [
      'obs.ia',
      obsSource('obs-u', '@task t-unowned', unownedDigest, 'ia-compliance@1.1.0'),
    ]);
    expect(ruleFindings(gUnowned, IND_CODE)).toHaveLength(1);
    expect(ruleFindings(gUnowned, IND_CODE)[0]!.message).toContain('no verifiable independent evaluator');

    const gClosedNoEvidence = graphOf(...indLaw, actorAgent, planAndMilestone, taskDef);
    expect(ruleFindings(gClosedNoEvidence, IND_CODE)).toHaveLength(1);
    expect(ruleFindings(gClosedNoEvidence, IND_CODE)[0]!.message).toContain(
      'closed without current independent exit evidence',
    );

    // 3. Milestone bypass: task owner Leo recording success on unowned milestone m1 is reported as self-attributed.
    const mDigest = base.nodes.get('work-system/definition/milestone/m1')!.digest;
    const gMilestoneSelf = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      taskDef,
      ['obs-t.ia', obsSource('obs-t', '@task t1', taskDigest, 'ia-compliance@1.1.0')],
      ['obs-m.ia', makeObsWithActor('obs-m', '@milestone m1', mDigest, 'Leo', 'Leo')],
    );
    // When t1 has independent evidence, m1 is already independently satisfied through its member tasks.
    expect(ruleFindings(gMilestoneSelf, IND_CODE)).toEqual([]);
    const gMilestoneBypass = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      ['task-open.ia', taskSource('t1', '    owner "Leo"\n').replace('status closed', 'status open')],
      ['obs-m.ia', makeObsWithActor('obs-m', '@milestone m1', mDigest, 'Leo', 'Leo')],
    );
    const bypassFindings = ruleFindings(gMilestoneBypass, IND_CODE);
    expect(bypassFindings).toHaveLength(1);
    expect(bypassFindings[0]!.message).toContain('Milestone m1 relies on self-attributed exit evidence');

    // 4. Cross-namespace evaluators sharing only the final segment remain independent (0 findings).
    const crossCases: readonly [string, string, string][] = [
      ['agent-namespace', '    owner-agent @agent task-actor\n', 'sales-system/binding/agent/task-actor'],
      ['org-team', '    owner "acme/platform"\n', 'globex/platform'],
      ['dept-person', '    owner "payments/ana"\n', 'sales/ana'],
    ];
    for (const [label, ownerBlock, evaluator] of crossCases) {
      const tCross = ['cross-task.ia', taskSource('t-cross', ownerBlock)] as const;
      const crossBase = graphOf(...indLaw, actorAgent, planAndMilestone, tCross);
      const crossDigest = crossBase.nodes.get('work-system/definition/task/t-cross')!.digest;
      const crossGraph = graphOf(...indLaw, actorAgent, planAndMilestone, tCross, [
        'cross-obs.ia',
        obsSource('cross-obs', '@task t-cross', crossDigest, evaluator, evaluator),
      ]);
      expect(ruleFindings(crossGraph, IND_CODE), label).toEqual([]);
    }

    // 5. O(N) performance guard: 400 closed tasks + 400 independent observations evaluate cleanly well under 1.5s.
    const manyTasks: string[] = [];
    for (let i = 0; i < 400; i++) {
      manyTasks.push(taskSource(`bulk-${i}`, '    owner "alice"\n'));
    }
    const bulkBase = graphOf(...indLaw, actorAgent, planAndMilestone, ['bulk-tasks.ia', manyTasks.join('\n')]);
    const manyObs: string[] = [];
    for (let i = 0; i < 400; i++) {
      const digest = bulkBase.nodes.get(`work-system/definition/task/bulk-${i}`)!.digest;
      manyObs.push(obsSource(`bulk-obs-${i}`, `@task bulk-${i}`, digest, 'ia-compliance@1.1.0'));
    }
    const bulkGraph = graphOf(
      ...indLaw,
      actorAgent,
      planAndMilestone,
      ['bulk-tasks.ia', manyTasks.join('\n')],
      ['bulk-obs.ia', manyObs.join('\n')],
    );
    const started = performance.now();
    expect(ruleFindings(bulkGraph, IND_CODE)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
