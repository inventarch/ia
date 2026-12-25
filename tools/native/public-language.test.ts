import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateAdoption } from '../../packages/compliance/src/index.js';
import type { ClauseEvaluator } from '../../packages/compliance/src/adoption.js';
import { compileHarness } from '../../.ia/src/systems/agent-composition-system/src/compile.js';
import { distributionSnapshot, packSnapshot } from '../../apps/distribution/src/snapshot.js';
import {
  checkPublicLanguage,
  compilePublicLanguage,
  exampleCatalog,
  languagePackageInputs,
  publicCapture,
  publicLanguageInputs,
} from './public-language.js';
import { vocabularyOutputs } from './public-vocabulary.js';
import { compileNative } from './compile.js';
import { checkNative, readNative } from './check.js';
import { publicFixtureInputs } from './public-fixture.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const baseline = checkPublicLanguage(root);

it('bounds disk manifest reads before eager decoding across public entry points', () => {
  const scratch = mkdtempSync(resolve(realpathSync(tmpdir()), 'ia-manifest-read-test-'));
  const manifest = resolve(scratch, 'examples/public-language/manifest.json');
  mkdirSync(resolve(scratch, 'examples/public-language'), { recursive: true });
  writeFileSync(manifest, ' '.repeat(3 * 1024 * 1024));
  try {
    const code = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
import {readPublicManifest} from ${JSON.stringify(pathToFileURL(resolve(root, 'tools/native/public-manifest.mjs')).href)};
import {publicLanguageInputs} from ${JSON.stringify(pathToFileURL(resolve(root, 'tools/native/public-language.ts')).href)};
import {vocabularyOutputs} from ${JSON.stringify(pathToFileURL(resolve(root, 'tools/native/public-vocabulary.ts')).href)};
const original=fs.readFileSync; fs.readFileSync=(path,...args)=>{if(String(path)===${JSON.stringify(manifest)})throw Error('eager manifest read');return original(path,...args)};syncBuiltinESMExports();
for(const read of [readPublicManifest,publicLanguageInputs,vocabularyOutputs]){try{read(${JSON.stringify(scratch)});throw Error('unexpected acceptance')}catch(error){console.log(error.message)}}`;
    const result = spawnSync(
      process.execPath,
      ['--conditions=development', '--import', 'tsx', '--input-type=module', '--eval', code],
      {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(
      Array(3).fill('Unbounded file: examples/public-language/manifest.json'),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it.each([
  'floor-traversal',
  'declaration-traversal',
  'schema-owner',
  'duplicate-system',
  'unknown-example-owner',
  'duplicate-example',
])('validates the complete public manifest before reading selected inputs: %s', (kind) => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'examples/public-language/manifest.json'), 'utf8'));
  if (kind === 'floor-traversal') manifest.floor[0] = '../outside.ia';
  else if (kind === 'declaration-traversal') manifest.systems[0].declaration = '../../outside.ia';
  else if (kind === 'schema-owner') manifest.systems[0].schemas[0] = '.ia/src/systems/foreign-system/schema.ia';
  else if (kind === 'duplicate-system') manifest.systems.push(manifest.systems[0]);
  else if (kind === 'unknown-example-owner') manifest.examples[0].system = 'foreign-system';
  else manifest.examples.push(manifest.examples[0]);
  const reads: string[] = [];
  expect(() =>
    publicLanguageInputs(root, undefined, (path) => {
      reads.push(path);
      return reads.length === 1 ? JSON.stringify(manifest) : '#! ia 1.0\n';
    }),
  ).toThrow();
  expect(reads).toHaveLength(1);
});
function changed(file: string, before: string, after: string) {
  let count = 0;
  const inputs = baseline.inputs.map((input) => {
    if (!input.path.endsWith(file)) return input;
    expect(input.text).toContain(before);
    count++;
    return { ...input, text: input.text.replace(before, after) };
  });
  expect(count).toBe(1);
  return compilePublicLanguage(inputs, baseline.folders);
}
function evaluate(name: string, requirement: string, evaluator?: ClauseEvaluator, graph = baseline.graph) {
  const contract = [...graph.nodes.values()].find((n) => n.name === name)!;
  const evaluators = evaluator ? new Map([[contract.identity, new Map([[requirement, evaluator]])]]) : undefined;
  return validateAdoption(graph, evaluators).find((a) => a.scope.endsWith(`->${contract.identity}`))!;
}
describe('public language conformance', () => {
  it('keeps public vocabulary declarations identical to their canonical owners', () => {
    for (const name of baseline.folders) {
      const canonical = readFileSync(resolve(root, `.ia/src/systems/${name}/system.ia`), 'utf8');
      const publicContract = readFileSync(resolve(root, `examples/public-language/contracts/${name}.ia`), 'utf8');
      expect(publicContract.replace(/\r\n/g, '\n'), name).toBe(canonical.replace(/\r\n/g, '\n'));
    }
  });
  it('builds admitted test examples independently of repository maintenance work', () => {
    const fixture = publicFixtureInputs(root);
    const checked = checkNative(fixture.inputs, fixture.folders);
    expect(checked.ok).toBe(true);
    expect(checked.records.some((record) => record.identity === 'work-system/definition/task/example-task')).toBe(true);
    expect(fixture.inputs.some((input) => input.path === '.ia/src/systems/work-system/records/work.ia')).toBe(true);
    expect(fixture.inputs.some((input) => input.text.includes('@plan npm-release-hygiene'))).toBe(false);
    expect(fixture.inputs.some((input) => input.path.startsWith('.ia/src/work/'))).toBe(false);
  });
  it('admits a closed public corpus and compiles an original method without private authored inputs', () => {
    expect(baseline.ok).toBe(true);
    expect(baseline.graph.dangling).toEqual([]);
    expect(baseline.native.registry.registrations.size).toBe(45);
    expect(baseline.folders).toHaveLength(11);
    expect(
      baseline.inputs.some((i) =>
        /\/(inventarch|code-quality|architecture|agent-authoring|delivery)-system\//.test(i.path),
      ),
    ).toBe(false);
    expect(JSON.stringify(baseline.harness)).toContain('Read the supplied label and return it unchanged.');
  });
  it('indexes the typed evidence.subject of the example observation in the graph field index', () => {
    const node = (discriminator: string, name: string) =>
      [...baseline.graph.nodes.values()].find((n) => n.discriminator === discriminator && n.name === name)!;
    const observation = node('observation', 'example-check-evidence'),
      contract = node('contract', 'example-quality');
    expect(observation).toBeDefined();
    expect(contract).toBeDefined();
    // The ref field is a derived field reference, resolved through the reverse index and never an edge.
    expect(
      baseline.graph.referencedBy
        .get(contract.identity)
        ?.filter((r) => r.from === observation.identity)
        .map((r) => [r.field, r.reference]),
    ).toEqual([['evidence.subject', { kind: 'ref', discriminator: 'contract', name: 'example-quality' }]]);
    expect(baseline.graph.references.filter((r) => r.from === observation.identity).map((r) => r.to)).toEqual([
      contract.identity,
    ]);
    expect(baseline.graph.edges.filter((e) => e.from === observation.identity).map((e) => e.predicate)).toEqual([
      'cite',
    ]);
  });
  it('indexes the typed owner-agent of the example task and grounds the partial spec', () => {
    const node = (discriminator: string, name: string) =>
      [...baseline.graph.nodes.values()].find((n) => n.discriminator === discriminator && n.name === name)!;
    const task = node('task', 'example-task'),
      steward = node('agent', 'public-work-system-steward'),
      milestone = node('milestone', 'example-milestone'),
      spec = node('spec', 'example-reference-spec'),
      replaced = node('spec', 'example-spec'),
      decision = node('decision', 'example-split-decision');
    for (const found of [task, steward, milestone, spec, replaced, decision]) expect(found).toBeDefined();
    // The ref fields resolve through the reverse field index; none of them is an edge, so no consent row is needed.
    // The example carries no exit-evidence: its observation would live in another example, and work.ia is copied
    // alone into fresh workspaces, where that reference could not resolve.
    expect(
      baseline.graph.referencedBy
        .get(steward.identity)
        ?.filter((r) => r.from === task.identity)
        .map((r) => [r.field, r.reference]),
    ).toEqual([['work.owner-agent', { kind: 'ref', discriminator: 'agent', name: 'public-work-system-steward' }]]);
    expect(
      baseline.graph.references
        .filter((r) => r.from === task.identity)
        .map((r) => r.to)
        .sort(),
    ).toEqual([milestone.identity, steward.identity].sort());
    expect(baseline.graph.edges.filter((e) => e.from === task.identity).map((e) => e.predicate)).toEqual(['require']);
    // The partially superseding spec is grounded by the decision through the consented ground row, authored inversely.
    expect(
      baseline.graph.edges
        .filter((e) => e.author === spec.identity)
        .map((e) => [e.predicate, e.from, e.to])
        .sort(),
    ).toEqual(
      [
        ['supersede', spec.identity, replaced.identity],
        ['ground', decision.identity, spec.identity],
      ].sort(),
    );
    expect(spec.edges.map((e) => [e.spelling, e.direction])).toEqual([
      ['supersedes', 'out'],
      ['grounded-by', 'in'],
    ]);
  });
  it('refuses missing required fields', () => {
    const result = changed('composition.ia', '    agent @agent example-reader\n', '');
    expect(result.ok).toBe(false);
    expect(result.native.ok).toBe(false);
  });
  it('admits the desks example and refuses a desk outside its schema', () => {
    const refused = (file: string, before: string, after: string) => {
      const result = changed(file, before, after);
      expect(result.ok).toBe(false);
      return [...result.native.diagnostics, ...result.native.assessments.flatMap((a) => a.findings)].map(
        (finding) => `${finding.code} ${finding.message}`,
      );
    };
    const identities = [...baseline.graph.nodes.values()].map((node) => node.identity);
    for (const desk of ['editor', 'writing', 'art'])
      expect(identities).toContain(`workspace-system/binding/desk/${desk}`);
    const seat = '    entry true\n    occupant @agent example-editor\n';
    expect(refused('desks.ia', seat, seat + '    tools [pencil]\n')).toContainEqual(
      expect.stringMatching(/^IA-COMP-FIELD-UNKNOWN .*seat\.tools/),
    );
    expect(refused('desks.ia', '  relationships\n', '  tools\n    kit pencil\n  relationships\n')).toContainEqual(
      expect.stringMatching(/^IA-COMP-SECTION-UNKNOWN .*tools/),
    );
    expect(refused('desks.ia', seat, '    entry true\n')).toContainEqual(
      expect.stringMatching(/^IA-COMP-FIELD-MISSING .*seat\.occupant/),
    );
    // The schema requires four more fields of `seat` and `work`, and a desk that leaves one of them out is refused in
    // the same way.
    const required: readonly (readonly [field: RegExp, before: string, after: string])[] = [
      [/seat\.workspace/, '    workspace @workspace example-newsroom\n    entry true\n', '    entry true\n'],
      [/work\.takes/, '    takes [observation]\n', ''],
      [/work\.gives/, '    gives [task]\n', ''],
      [/work\.activities/, '    activities ["select governance plan", "assign execution act"]\n', ''],
    ];
    for (const [field, before, after] of required)
      expect(refused('desks.ia', before, after)).toContainEqual(
        expect.stringMatching(new RegExp(`^IA-COMP-FIELD-MISSING .*${field.source}`)),
      );
    expect(
      refused('desks.ia', seat, '    entry true\n    occupant @playbook example-story-selection\n'),
    ).toContainEqual(expect.stringMatching(/^IA-COMP-FIELD-REF-TARGET .*seat\.occupant.* requires ref to agent/));
    expect(
      refused(
        'desks.ia',
        '    workspace @workspace example-newsroom\n    entry true\n',
        '    workspace @agent example-editor\n    entry true\n',
      ),
    ).toContainEqual(expect.stringMatching(/^IA-COMP-FIELD-REF-TARGET .*seat\.workspace.* requires ref to workspace/));
    expect(
      refused('desks.ia', '    method @playbook example-story-selection\n', '    method @agent example-editor\n'),
    ).toContainEqual(expect.stringMatching(/^IA-COMP-FIELD-REF-TARGET .*work\.method.* requires ref to playbook/));
    // Both ends of this route belong to workspace-system, so its own consent row alone decides: a row that let a desk
    // route to any word would admit it. A target of another system, such as an agent, is refused by that system too.
    expect(
      refused('desks.ia', '    routes to @desk art\n', '    routes to @workspace example-newsroom\n'),
    ).toContainEqual(
      'IA-LANG-EDGE-UNCONSENTED The source system workspace-system does not consent to route desk -> workspace.',
    );
    expect(refused('desks.ia', '    routes to @desk art\n', '    routes to @agent example-artist\n')).toContainEqual(
      expect.stringMatching(/^IA-LANG-EDGE-UNCONSENTED .*route desk -> agent/),
    );
    const { registry } = baseline.native;
    expect(registry.consent.get('workspace-system')!.filter((row) => row.predicate === 'route')).toMatchObject([
      { targets: ['desk'], sources: ['desk'] },
    ]);
    expect(registry.schemas.get('desk')!.edges).toMatchObject([
      { predicate: 'route', direction: 'out', target: 'desk', must: false, cardinality: 'one-or-more' },
    ]);
  });
  it('preserves canonical public word ownership, lowering, facets and schema enrollment', () => {
    const original = compileNative(readNative(root).inputs);
    for (const [word, registration] of baseline.native.registry.registrations) {
      const source = original.registry.registrations.get(word)!;
      expect(source).toBeDefined();
      for (const key of ['system', 'kind', 'category', 'facets', 'schema'] as const)
        expect(registration[key]).toEqual(source[key]);
    }
  });
  it('flags any public system that lags its native source without an acknowledged divergence', () => {
    // Every public contract mirrors its native system's version and words unless the divergence is listed here.
    // Existing spec is explicitly selected; public work-system matches its native declaration.
    const acknowledged: Record<string, { version: [string, string]; nativeOnly: string[] }> = {};
    const nativeInputs = readNative(root).inputs,
      original = compileNative(nativeInputs);
    const version = (inputs: readonly { path: string; text: string }[], system: string) =>
      /^ {2}version "([^"]+)"$/m.exec(inputs.find((i) => i.path === `.ia/src/systems/${system}/system.ia`)!.text)![1]!;
    const words = (registrations: typeof original.registry.registrations, system: string) =>
      [...registrations]
        .filter(([, r]) => r.system === system)
        .map(([word]) => word)
        .sort();
    const observed = Object.fromEntries(
      baseline.folders.flatMap((system) => {
        const pair: [string, string] = [version(baseline.inputs, system), version(nativeInputs, system)];
        const publicWords = words(baseline.native.registry.registrations, system);
        const nativeOnly = words(original.registry.registrations, system).filter((w) => !publicWords.includes(w));
        return pair[0] === pair[1] && nativeOnly.length === 0 ? [] : [[system, { version: pair, nativeOnly }]];
      }),
    );
    expect(observed).toEqual(acknowledged);
  });
  it('refuses dangling boundary relationships', () => {
    const result = changed('architecture.ia', 'uses @workspace example-storage', 'uses @workspace missing-storage');
    expect(result.ok).toBe(false);
    expect(result.graph.dangling.length).toBeGreaterThan(0);
  });
  it('refuses a missing profile and recursive capability', () => {
    expect(
      changed(
        'composition.ia',
        'profiles [@agent-profile example-profile]',
        'profiles [@agent-profile missing-profile]',
      ).ok,
    ).toBe(false);
    expect(
      changed('composition.ia', '    operations []', '    operations []\n    includes [@capability example-label]')
        .harness.ok,
    ).toBe(false);
  });
  it('refuses unavailable host implementations', () => {
    const catalog = { ...exampleCatalog(), models: {} };
    expect(
      compileHarness(publicCapture(baseline.inputs, baseline.folders), {
        harness: 'example-harness',
        entry: 'example-entry',
        catalog,
      }).ok,
    ).toBe(false);
  });
  it('does not turn declared cases or unavailable evaluators into a pass', () => {
    expect(evaluate('example-quality', 'REQ-EXAMPLE-NEWLINE').outcome).toBe('not-evaluated');
    expect(
      evaluate('example-quality', 'REQ-EXAMPLE-NEWLINE', () => {
        throw new Error('unavailable');
      }).outcome,
    ).toBe('not-evaluated');
  });
  it.each([
    ['module\n', 'pass'],
    ['module', 'fail'],
  ] as const)('evaluates actual source bytes %j as %s', (source, outcome) => {
    const bytes = Buffer.from(source);
    expect(
      evaluate('example-quality', 'REQ-EXAMPLE-NEWLINE', () => ({
        outcome: bytes.at(-1) === 10 ? 'pass' : 'fail',
        message: 'Observed the final source byte',
      })).outcome,
    ).toBe(outcome);
  });
  it('evaluates the actual architectural dependency and refuses a missing edge', () => {
    const evaluator: ClauseEvaluator = ({ graph, adopter }) => ({
      outcome: (graph.out.get(adopter.identity)?.get('use') ?? []).some(
        (edge) => edge.to !== null && graph.nodes.get(edge.to)?.name === 'example-storage',
      )
        ? 'pass'
        : 'fail',
      message: 'Observed interface dependency edges',
    });
    expect(evaluate('example-boundary', 'REQ-EXAMPLE-BOUNDARY', evaluator).outcome).toBe('pass');
    const result = changed('architecture.ia', '    uses @workspace example-storage\n', '');
    expect(result.ok).toBe(true);
    expect(evaluate('example-boundary', 'REQ-EXAMPLE-BOUNDARY', evaluator, result.graph).outcome).toBe('fail');
  });
  it('keeps every generated word reference synchronized with its schema', () => {
    for (const [name, text] of Object.entries(vocabularyOutputs(root)))
      expect(readFileSync(resolve(root, 'docs/reference/language', name), 'utf8').replace(/\r\n/g, '\n')).toBe(text);
  });
  it('packs the language base from the vocabulary and its root record alone, without examples', () => {
    const { inputs, folders } = languagePackageInputs(root);
    const descriptor = {
      formatVersion: 1,
      id: 'inventarch/language',
      version: '1.0.0',
      distribution: 'workspace-system/definition/distribution/language-distribution',
      engine: '^0.1.0',
      language: ['1.0'],
      dependencies: [],
      assets: [],
      source: { repository: null, commit: null, recipe: 'ustar-v1', epoch: 0 },
      license: 'UNLICENSED',
      description: 'Public IA language vocabulary',
    };
    const packed = packSnapshot(
      distributionSnapshot({ sources: inputs, folders, floorOrigin: 'local' }),
      descriptor,
      new Map(),
    );
    expect(packed.manifest.roots).toEqual(['workspace-system/definition/workspace/language-workspace']);
    expect(packed.manifest.systems.map((s) => s.name)).toEqual([...folders].sort());
    expect(packed.manifest.systems).toHaveLength(11);
    expect(
      packed.manifest.files.map((f) => f.path).filter((p) => !p.endsWith('/system.ia') && !p.includes('/schemas/')),
    ).toEqual(['.ia/src/systems/workspace-system/records/language.ia']);
  });
});
