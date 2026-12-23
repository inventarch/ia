import { describe, expect, it } from 'vitest';
import { KERNEL_DIGEST, LANGUAGE_VERSION, compile, parse } from '@inventarch/language';
import type { CompiledRecord, FrozenRegistry, Location, Placement } from '@inventarch/language';
import { load, resolve, serialize, stableSerialize } from '../src/index.js';
import type { Graph, LoadOptions, RevisionSource } from '../src/index.js';
import { inputs, instance, loop, records, registry } from './native.js';

const options: LoadOptions = {
  sources: inputs,
  languageVersion: LANGUAGE_VERSION,
  kernelDigest: KERNEL_DIGEST,
  location: '',
};
const native = load(records, registry, options);
const location: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
function probe(source: string, path = 'probe.ia') {
  const text = `#! ia 1.0\n${source}\n`;
  const parsed = parse(text, path);
  expect(parsed.diagnostics).toEqual([]);
  const compiled = compile(parsed.ast, registry, location, []);
  expect(compiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  return { records: compiled.records, source: { path, text, location } };
}
function graphOf(extra: ReturnType<typeof probe>, vocabulary: FrozenRegistry = registry) {
  return load([...records, ...extra.records], vocabulary, { ...options, sources: [...inputs, extra.source] });
}
function placed(original: CompiledRecord, path: string, placement: Placement) {
  const record = { ...original, source: { ...original.source, path }, placement };
  const source: RevisionSource = {
    path,
    text: `#! ia 1.0\n# supplied compiled overlay ${path}\n`,
    location: { placement, provenance: record.provenance },
  };
  return { record, source };
}
describe('native graph load and ownership', () => {
  it('loads every native node with structural ground edges and typed postings', () => {
    expect(native.diagnostics).toEqual([]);
    expect([...native.nodes.keys()].sort()).toEqual(records.map((record) => record.identity).sort());
    expect(native.dangling).toEqual([]);
    expect(native.shadows).toEqual([]);
    expect(native.ties).toEqual([]);
    const method = records.find((r) => r.name === 'sample-procedure')!;
    expect(native.cells.get('act/Decision')!.map((c) => c.identity)).toContain(method.identity);
    expect(native.byLane.get('definitions')).toContain(method.identity);
    expect(native.byCategory.get('process')).toContain(method.identity);
    expect(native.selectors.get('category')?.get('process')).toContain(method.identity);
    expect(native.conditions.get('primitive=Memory')).toContain(
      records.find((r) => r.name === 'sample-rule')!.identity,
    );
    // Includes the authoring-guide registration introduced with the shipped guide library, the two made work-system
    // decisions (work-validation-host, work-date-representation) that ground author-work-system-records, and the two
    // design vocabulary registrations (design-token, design-specimen) that ground author-design-system-records, and the
    // structural ground edge from work-system to its @spec schema and the public export scope/dependency-policy decisions plus the complete task-capture bound decision and the three reviewed task-declaration groundings.
    expect(native.edges.filter((e) => e.predicate === 'ground')).toHaveLength(42);
  });
  it('is deterministic under source and record permutation and snapshots all exposed state', () => {
    expect(serialize(load([...records].reverse(), registry, { ...options, sources: [...inputs].reverse() }))).toBe(
      serialize(native),
    );
    expect(() => (native.nodes as Map<string, unknown>).clear()).toThrow();
    expect(() => (native.edges as unknown[]).pop()).toThrow();
    expect(() => (native.registry.systems as Map<string, unknown>).delete('taxonomy')).toThrow();
    const node = native.nodes.values().next().value!;
    expect(() => (node.head as unknown[]).pop()).toThrow();
  });
  it('copies each record once, however many indexes hold it', () => {
    for (const { node, status } of native.occurrences)
      if (status === 'winner') expect(native.nodes.get(node.identity)).toBe(node);
    for (const edge of native.edges)
      if (edge.from !== null) expect(native.out.get(edge.from)!.get(edge.predicate)).toContain(edge);
  });
  it('reads classification from the explicit head and category only from registration', () => {
    const g = graphOf(probe('@playbook classified\n  artifact-set evidence\n  meaning\n    category "decision"'));
    const id = 'governance-system/definition/procedure/classified';
    expect(g.byArtifactSet.get('evidence')).toContain(id);
    expect(g.byCategory.get('process')).toContain(id);
    expect(g.byCategory.get('decision') ?? []).not.toContain(id);
  });
  it('refuses a malformed dimension record without indexing its preview', () => {
    const g = graphOf(probe('@law bad\n  governance\n    severity enormous'));
    expect(g.diagnostics.map((d) => d.code)).toEqual(['IA-GRAPH-DIMENSION-UNKNOWN']);
    expect(g.byName.has('bad')).toBe(false);
    expect(g.occurrences.find((o) => o.node.name === 'bad')!.status).toBe('refused');
  });
  it('checks caller occurrence, revision source and placement consistency', () => {
    expect(() => load([records[0]!, records[0]!], registry, options)).toThrow('Duplicate record occurrence');
    expect(() => load([records[0]!], registry, { ...options, sources: [] })).toThrow('absent');
    const changed = { ...records[0]!, provenance: 'runtime' as const };
    expect(() => load([changed], registry, options)).toThrow('disagrees');
  });
});
describe('authority before indexing', () => {
  const original = records.find((r) => r.name === 'sample-procedure')!;
  const floor = placed(original, 'overlay/floor.ia', { kind: 'floor', band: 10, reach: '' });
  const high = placed(original, 'overlay/high.ia', { kind: 'authored', band: 100, reach: 'team' });
  function view(overlays = [floor, high], extra: Partial<LoadOptions> = {}) {
    return load(
      overlays.map((o) => o.record),
      registry,
      { ...options, sources: overlays.map((o) => o.source), ...extra },
    );
  }
  it('keeps occurrences and explicit shadows while indexing only the highest reachable band', () => {
    const graph = view(undefined, { location: 'team/child' });
    expect(graph.nodes.get(original.identity)!.source.path).toBe('overlay/high.ia');
    expect(graph.occurrences.map((o) => o.status)).toEqual(['shadowed', 'winner']);
    expect(graph.shadows).toHaveLength(1);
    expect(graph.cells.get('orient/Memory')).toHaveLength(1);
    expect(view(undefined, { location: 'teammate' }).nodes.get(original.identity)!.band).toBe(10);
  });
  it('refuses equal highest bands across overlapping reaches without selecting a narrower root or lower fallback', () => {
    const rival = placed(original, 'overlay/rival.ia', { kind: 'authored', band: 100, reach: 'team/child' });
    const graph = view([floor, high, rival], { location: 'team/child' });
    expect(graph.nodes.size).toBe(0);
    expect(graph.ties).toHaveLength(1);
    expect(graph.diagnostics.filter((d) => d.code === 'IA-GRAPH-IDENTITY-TIE')).toHaveLength(2);
    expect(graph.occurrences.find((o) => o.node.band === 10)!.status).toBe('blocked');
  });
  it('does not collide disjoint reaches', () => {
    const other = placed(original, 'overlay/other.ia', { kind: 'authored', band: 100, reach: 'another' });
    expect(view([high, other], { location: 'team' }).ties).toEqual([]);
  });
  it('filters phase applicability before band selection and treats groups as alternatives', () => {
    const restricted = { ...high, record: { ...high.record, selectors: [[{ axis: 'phase' as const, value: 'act' }]] } };
    expect(view([floor, restricted], { location: 'team', phase: 'orient' }).nodes.get(original.identity)!.band).toBe(
      10,
    );
    expect(view([floor, restricted], { location: 'team', phase: 'act' }).nodes.get(original.identity)!.band).toBe(100);
    const alternative = {
      ...restricted,
      record: {
        ...restricted.record,
        selectors: [...restricted.record.selectors, [{ axis: 'kind' as const, value: 'definition' }]],
      },
    };
    expect(view([floor, alternative], { location: 'team', phase: 'orient' }).nodes.get(original.identity)!.band).toBe(
      100,
    );
  });
});
describe('active endpoints, dangling references and consent', () => {
  it('normalizes an authored inverse assertion while retaining its author as condition subject', () => {
    // The native corpus no longer authors an inverse edge; the loop fixture law keeps `enforced-by … when …`.
    const graph = load(loop.records, loop.registry, { ...options, sources: loop.inputs });
    expect(graph.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const edge = graph.edges.find((e) => e.predicate === 'enforce' && e.condition !== undefined)!;
    expect(edge.from).toBe('compliance-system/check/gate/instance-schema-check');
    expect(edge.to).toBe('governance-system/governance/law/sample-rule');
    expect(edge.conditionSubject).toBe(edge.to);
    expect(edge.author).toBe(edge.to);
  });
  it('resolves edges that compilation retained as dangling and deduplicates reciprocal assertions with both sources', () => {
    const a = probe('@playbook a\n  relationships\n    cites @playbook b', 'a.ia');
    const b = probe('@playbook b\n  relationships\n    cited-by @playbook a', 'b.ia');
    const graph = load([...a.records, ...b.records], registry, { ...options, sources: [a.source, b.source] });
    expect(graph.diagnostics).toEqual([]);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]!.assertions).toHaveLength(2);
    // Each assertion keeps the verb its author wrote; the edge's endpoints stay normalized to the active direction.
    expect(graph.edges[0]!.assertions.map((x) => [x.author, x.direction, x.spelling])).toEqual([
      [a.records[0]!.identity, 'out', 'cites'],
      [b.records[0]!.identity, 'in', 'cited-by'],
    ]);
    expect(graph.out.get(a.records[0]!.identity)?.get('cite')).toHaveLength(1);
    expect(graph.in.get(b.records[0]!.identity)?.get('cite')).toHaveLength(1);
  });
  it('retains null on the missing active endpoint for both authored directions', () => {
    const extra = probe('@playbook a\n  relationships\n    cites @playbook missing\n    cited-by @playbook missing');
    const graph = graphOf(extra);
    const edges = graph.byDanglingReference.get('@playbook missing')!;
    expect(edges).toHaveLength(2);
    expect(edges.map((e) => [e.from, e.to])).toContainEqual([null, extra.records[0]!.identity]);
    expect(edges.map((e) => [e.from, e.to])).toContainEqual([extra.records[0]!.identity, null]);
    expect(graph.diagnostics.every((d) => d.code === 'IA-GRAPH-TARGET-MISSING' && d.severity === 'warning')).toBe(true);
  });
  it('checks consent again on a newly resolved edge and reports only one refusing side', () => {
    const extra = probe('@playbook a\n  relationships\n    cites @playbook b\n@playbook b');
    const consent = new Map(registry.consent);
    consent.set('governance-system', []);
    const graph = graphOf(extra, { ...registry, consent });
    const findings = graph.diagnostics.filter((d) => d.path === 'probe.ia');
    expect(findings.map((d) => d.code)).toEqual(['IA-GRAPH-EDGE-UNCONSENTED']);
    expect(findings[0]!.message).toContain('source');
    expect(graph.edges.some((e) => e.author === extra.records[0]!.identity)).toBe(false);
  });
  it('names a target-side refusal when the source owner admits the relation', () => {
    const extra = probe('@agent a\n  relationships\n    cites @playbook b\n@playbook b');
    const consent = new Map(registry.consent);
    consent.set('governance-system', []);
    const graph = graphOf(extra, { ...registry, consent });
    const findings = graph.diagnostics.filter((d) => d.path === 'probe.ia');
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain('target');
  });
  it('does not exempt an ordinary ground edge that resolves after compilation', () => {
    const a = probe('@playbook a\n  relationships\n    grounds @schema late', 'a.ia');
    const b = probe('@schema late\n  lowers to definition\n  sections\n    open', 'b.ia');
    const graph = load([...a.records, ...b.records], registry, { ...options, sources: [a.source, b.source] });
    expect(graph.edges).toEqual([]);
    expect(graph.diagnostics.map((d) => d.code)).toEqual(['IA-GRAPH-EDGE-UNCONSENTED']);
  });
  it('keeps an inverse fragment on the referenced from endpoint', () => {
    const graph = graphOf(probe('@playbook a\n  relationships\n    cited-by @playbook b#act/Memory\n@playbook b'));
    const edge = graph.edges.find((e) => e.source.path === 'probe.ia')!;
    expect(edge.fragment).toBe('act/Memory');
    expect(edge.fragmentEndpoint).toBe('from');
    expect(edge.from).toBe('governance-system/definition/procedure/b');
  });
  it('does not conflate conditioned assertions authored on different subjects', () => {
    const graph = graphOf(
      probe(
        '@playbook a\n  relationships\n    cites @playbook b when phase is act\n@playbook b\n  relationships\n    cited-by @playbook a when phase is act',
      ),
    );
    expect(graph.edges.filter((e) => e.source.path === 'probe.ia')).toHaveLength(2);
  });
  it('delegates exact-cardinality public resolution without selecting order', () => {
    const record = instance('@playbook sample');
    const reference = { kind: 'ref' as const, discriminator: 'playbook', name: 'SAMPLE', fragment: 'act/Memory' };
    expect(resolve(reference, [record], registry)).toEqual({
      ok: true,
      identity: record.identity,
      fragment: 'act/Memory',
    });
    expect(resolve(reference, [], registry)).toEqual({ ok: false, code: 'IA-GRAPH-TARGET-MISSING' });
    expect(
      resolve(reference, [record, { ...record, source: { ...record.source, path: 'other.ia' } }], registry),
    ).toEqual({ ok: false, code: 'IA-GRAPH-TARGET-AMBIGUOUS' });
  });
});

// G06a: typed ref values held in record fields form a derived index beside the edges, never inside them.
const inbound = (graph: Graph, identity: string): number =>
  [...(graph.in.get(identity)?.values() ?? [])].reduce((n, list) => n + list.length, 0);

describe('typed field references (G06a)', () => {
  const identityOf = (discriminator: string, name: string): string =>
    records.find((r) => r.discriminator === discriminator && r.name === name)!.identity;
  const mandate = identityOf('mandate', 'agent-system-stewardship');
  const capability = identityOf('capability', 'agent-system-stewardship');
  const profile = identityOf('agent-profile', 'agent-steward-profile');
  const steward = identityOf('agent', 'agent-steward');

  it('indexes a composition mandate ref in referencedBy and not in edges', () => {
    const graph = graphOf(
      probe(
        '@agent-profile probe-profile\n  composition\n    mandate @mandate agent-system-stewardship\n    capabilities [@capability agent-system-stewardship, @capability absent-capability]',
      ),
    );
    const author = [...graph.nodes.values()].find((n) => n.name === 'probe-profile')!.identity;
    expect(graph.referencedBy.get(mandate)).toContainEqual({
      from: author,
      to: mandate,
      field: 'composition.mandate',
      reference: { kind: 'ref', discriminator: 'mandate', name: 'agent-system-stewardship' },
      source: { path: 'probe.ia', line: 4, endLine: 4 },
    });
    expect(
      graph.referencedBy
        .get(capability)
        ?.filter((r) => r.from === author)
        .map((r) => r.field),
    ).toEqual(['composition.capabilities']);
    // No edge, no adjacency, no diagnostic: the unresolved ref is compliance's to report, not the graph's.
    expect(graph.edges.filter((e) => e.from === author || e.to === author)).toEqual([]);
    expect(graph.in.get(author)).toBeUndefined();
    expect(inbound(graph, mandate)).toBe(inbound(native, mandate));
    expect(graph.edges).toHaveLength(native.edges.length);
    expect(graph.diagnostics).toEqual(native.diagnostics);
    expect(graph.references.filter((r) => r.from === author)).toHaveLength(2);
  });

  it('labels head, nested and section-item refs by their compiler field path', () => {
    const graph = graphOf(
      probe(
        '@agent-profile probe-profile\n  composition\n    voice @voice steward-voice\n    systems\n      inner @system agent-system\n    - @agent agent-steward',
      ),
    );
    const author = [...graph.nodes.values()].find((n) => n.name === 'probe-profile')!.identity;
    expect(graph.references.filter((r) => r.from === author).map((r) => [r.field, r.to])).toEqual([
      ['composition', steward],
      ['composition.systems.inner', identityOf('system', 'agent-system')],
      ['composition.voice', identityOf('voice', 'steward-voice')],
    ]);
  });

  it('never re-reads a relationships ref, so a consent-refused relationship does not reappear', () => {
    const consent = new Map(registry.consent);
    consent.set('governance-system', []);
    const graph = graphOf(probe('@playbook a\n  relationships\n    cites @playbook b\n@playbook b'), {
      ...registry,
      consent,
    });
    expect(graph.diagnostics.map((d) => d.code)).toContain('IA-GRAPH-EDGE-UNCONSENTED');
    expect(graph.references.filter((r) => r.from.endsWith('/a') || r.to.endsWith('/b'))).toEqual([]);
  });

  it('shares no authored line with an edge over the native corpus', () => {
    const edgeLines = new Set(
      native.edges.flatMap((e) => e.assertions.map((a) => `${a.author}|${a.source.path}|${a.source.line}`)),
    );
    expect(native.references.filter((r) => edgeLines.has(`${r.from}|${r.source.path}|${r.source.line}`))).toEqual([]);
    expect(
      native.references.some((r) => r.field.startsWith('discriminators.') || r.field.startsWith('relationships')),
    ).toBe(false);
  });

  it('connects stewardship records the edges leave without inbound references', () => {
    expect(native.referencedBy.get(mandate)?.map((r) => [r.from, r.field])).toEqual([[profile, 'composition.mandate']]);
    expect(native.referencedBy.get(steward)?.map((r) => [r.from, r.field])).toEqual(
      expect.arrayContaining([
        [identityOf('system', 'agent-system'), 'head.steward'],
        [profile, 'composition.agent'],
      ]),
    );
    expect(inbound(native, mandate)).toBe(0);
    expect([...native.referencedBy.values()].reduce((n, list) => n + list.length, 0)).toBe(native.references.length);
  });

  it('keys the same references by holder in referencesFrom, each list in references order', () => {
    expect(native.referencesFrom.size).toBeGreaterThan(0);
    for (const identity of native.nodes.keys())
      expect(native.referencesFrom.get(identity) ?? []).toEqual(native.references.filter((r) => r.from === identity));
    expect([...native.referencesFrom.values()].every((list) => list.length > 0)).toBe(true);
    expect([...native.referencesFrom.values()].reduce((n, list) => n + list.length, 0)).toBe(native.references.length);
  });

  it('is deterministic, snapshotted and leaves the revision to its sources', () => {
    const reversed = load([...records].reverse(), registry, { ...options, sources: [...inputs].reverse() });
    expect(stableSerialize(reversed.references)).toBe(stableSerialize(native.references));
    expect(stableSerialize(reversed.referencedBy)).toBe(stableSerialize(native.referencedBy));
    expect(stableSerialize(reversed.referencesFrom)).toBe(stableSerialize(native.referencesFrom));
    expect(reversed.revision).toBe(native.revision);
    expect(() => (native.references as unknown[]).pop()).toThrow();
    expect(() => (native.referencedBy as Map<string, unknown>).clear()).toThrow();
    expect(() => (native.referencesFrom as Map<string, unknown>).clear()).toThrow();
  });
});

/**
 * Index postings are built in time linear in the records they hold. Each posting list used to scan itself before every
 * insert, so a bucket of n identities (every record of one discriminator, kind, system, category or lane) took n²/2
 * comparisons: 9 s for 20,000 records of one word, against 0.2 s for 2,000. The test bounds the array scanning that
 * each load does through the instrumented methods and the array iterator, comparing 4,000 records with 1,000, not their
 * time, so runner speed and garbage collection cannot move it: four times the records cost about four times the
 * scanning when posting is linear, and about sixteen times when a posting list scans itself. It bounds those scans
 * only; work outside them, such as an index loop, is not counted, so it does not prove the whole load is linear.
 */
describe('index postings are built in linear time', () => {
  const many = (n: number) => {
    const path = 'many.ia';
    const text = `#! ia 1.0\n${Array.from({ length: n }, (_, i) => `@playbook p${String(i).padStart(6, '0')}\n`).join('\n')}`;
    const parsed = parse(text, path);
    expect(parsed.diagnostics).toEqual([]);
    const compiled = compile(parsed.ast, registry, location, []);
    expect(compiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    return { records: compiled.records, source: { path, text, location } };
  };

  /**
   * What scans an array: the methods that answer by scanning it, and its iterator, which a `for…of` loop, a spread or
   * `new Set(list)` starts.
   */
  const SCANS: readonly PropertyKey[] = [
    'includes',
    'indexOf',
    'lastIndexOf',
    'some',
    'every',
    'find',
    'findIndex',
    'findLast',
    'findLastIndex',
    Symbol.iterator,
  ];
  /**
   * The graph `corpus` loads into, with the sum of the lengths of the arrays scanned meanwhile: each call counts its
   * whole array, the most it can scan.
   */
  const scanned = (corpus: ReturnType<typeof many>): { graph: Graph; elements: number } => {
    const prototype = Array.prototype as unknown as Record<PropertyKey, (...args: unknown[]) => unknown>;
    const saved = SCANS.map((key) => [key, prototype[key]!] as const);
    let elements = 0;
    for (const [key, original] of saved)
      prototype[key] = function (this: unknown[], ...args: unknown[]) {
        elements += this.length;
        return original.apply(this, args);
      };
    try {
      const graph = load(corpus.records, registry, { ...options, sources: [corpus.source] });
      return { graph, elements };
    } finally {
      for (const [key, original] of saved) prototype[key] = original;
    }
  };

  it('loads four times the records of one word with under eight times the scanning, posting each identity once in order', () => {
    const small = scanned(many(1_000));
    const large = scanned(many(4_000));
    const identities = [...large.graph.nodes.keys()];
    expect(identities).toHaveLength(4_000);
    expect(large.graph.byDiscriminator.get('playbook')).toEqual(identities);
    expect(new Set(large.graph.byKind.get(large.graph.nodes.get(identities[0]!)!.kind)).size).toBe(4_000);
    // Zero counts would mean the instrumentation saw nothing, not that the load is linear.
    expect(small.elements).toBeGreaterThan(0);
    expect(large.elements).toBeGreaterThan(0);
    expect(large.elements / small.elements).toBeLessThan(8);
  });
});
