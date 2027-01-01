/** Executable boundary fixtures over the actual native corpus. These mutate
 * typed products to exercise refusal APIs; they are not substitute providers. */
import { KERNEL_DIGEST, LANGUAGE_VERSION } from '@inventarch/language';
import type { CompiledRecord, FrozenRegistry, SchemaField } from '@inventarch/language';
import {
  GraphUsageError,
  canonicalRoot,
  load,
  resolve,
  traverse,
  validateCoordinate,
  variants,
} from '@inventarch/graph';
import type { Graph, Node, RevisionSource } from '@inventarch/graph';
import { canonAssessment, canonAssessments } from '../canon/rules.js';
import { validateAdoption } from '../adoption.js';
import type { AdoptionEvaluators } from '../adoption.js';
import { runLanguageFixture } from '../fixtures.js';
import type { FixtureResult } from '../fixtures.js';
import {
  validateCheck,
  validateCoverage,
  validateFragments,
  validateParse,
  validateSelectors,
} from '../graph-checks.js';
import { validateMandateWords } from '../mandate-words.js';
import { validateSchema } from '../schema.js';
import { validateSystems } from '../systems.js';
import type { SystemFolder } from '../systems.js';
import { assess } from '../types.js';
import type { Finding } from '../types.js';
import { validateVariants } from '../variants.js';
import { workspaceStructureAssessments } from '../workspace-structure.js';
import { validateWorkKinds, workspacePurposeAssessments } from '../workspace-purpose.js';
import {
  validateCapabilityServes,
  validateKitRulePrecedence,
  validateWorkBindings,
  validateWorkCompatibility,
} from '../work-binding.js';

export function runRefusalFixtures(
  graph: Graph,
  inputs: readonly RevisionSource[],
  folders: readonly SystemFolder[],
): readonly FixtureResult[] {
  const records = [...graph.nodes.values()],
    registry = graph.registry;
  const agent = records.find((r) => r.discriminator === 'agent')!,
    method = records.find((r) => r.name === 'sample-procedure')!;
  const law = records.find((r) => r.discriminator === 'law')!,
    contract = records.find((r) => r.name === 'foundation-authoring-contract')!,
    check = records.find((r) => r.discriminator === 'check')!,
    mandate = records.find((r) => r.discriminator === 'mandate' && r.name === 'sample-mandate')!;
  /** A blocking `@law` enforced by a `@check` that runs `checkId`, so the canon rule is active; returns its findings over `offenders`. */
  const canonFixture = (checkId: string, offenders: readonly Node[], find?: () => readonly Finding[]) => {
    const canonCheck: Node = {
      ...check,
      identity: `fixture/check/${checkId.toLowerCase()}`,
      name: checkId.toLowerCase(),
      sections: check.sections.map((s) =>
        s.name !== 'check'
          ? s
          : {
              ...s,
              fields: s.fields.map((f) =>
                'key' in f && f.key === 'runs' ? { ...f, value: { kind: 'scalar' as const, text: checkId } } : f,
              ),
            },
      ),
    };
    const canonLaw: Node = {
      ...law,
      identity: `fixture/law/${checkId.toLowerCase()}`,
      name: checkId.toLowerCase(),
      edges: law.edges.map((e) =>
        e.predicate === 'enforce' ? { ...e, direction: 'in' as const, target: canonCheck.identity } : e,
      ),
    };
    const nodes = [canonLaw, canonCheck, ...offenders];
    // A file-based rule reads the checkout, which these record fixtures do not have: its db test reads real files, and
    // this fixture observes only that the enforcing law activates it and sets the severity of what it finds.
    return find === undefined
      ? canonAssessments(nodes, undefined).flatMap((a) => a.findings)
      : (canonAssessment(nodes, checkId, find)?.findings ?? []);
  };
  const kitRecords: readonly Node[] = [
    {
      ...method,
      discriminator: 'distribution',
      identity: 'fixture/distribution/kit-a-distribution',
      name: 'kit-a-distribution',
      source: { ...method.source, path: '.ia/src/systems/kit-a/records/distribution.ia' },
      sections: [
        {
          name: 'distribution',
          span: { line: 1, endLine: 1 },
          fields: [
            {
              key: 'records',
              value: {
                kind: 'list' as const,
                items: [{ kind: 'ref' as const, discriminator: 'system', name: 'kit-a' }],
              },
              span: { line: 1, endLine: 1 },
            },
          ],
        },
      ],
    },
  ];
  const ambiguous: Node = {
    ...law,
    variants: [
      {
        key: 'requires',
        value: { kind: 'string', text: 'one' },
        condition: [{ axis: 'phase', value: 'act' }],
        span: { line: 10, endLine: 10 },
      },
      {
        key: 'requires',
        value: { kind: 'string', text: 'two' },
        condition: [{ axis: 'primitive', value: 'Memory' }],
        span: { line: 11, endLine: 11 },
      },
    ],
  };
  const rebuild = (changed: readonly CompiledRecord[] = records, vocabulary: FrozenRegistry = registry) =>
    load(changed, vocabulary, {
      sources: inputs,
      languageVersion: LANGUAGE_VERSION,
      kernelDigest: KERNEL_DIGEST,
      location: '',
    });
  const schemaFindings = (changed: CompiledRecord = agent, vocabulary = registry) =>
    validateSchema(changed, vocabulary, records).findings;
  const systemFindings = (changed = folders, vocabulary = registry, pool: readonly CompiledRecord[] = records) =>
    validateSystems(changed, vocabulary, pool).flatMap((a) => a.findings);
  const rule = {
    predicate: 'cite' as const,
    direction: 'out' as const,
    spelling: 'cite',
    target: 'playbook',
    must: true,
    cardinality: 'one' as const,
    span: { line: 1, endLine: 1 },
  };
  const schemas = new Map(registry.schemas);
  schemas.set('agent', { ...schemas.get('agent')!, edges: [rule] });
  // W0 narrowing rows: the agent's `meaning.says` value re-typed, and its schema re-declared to narrow that one field.
  const saying = (value: CompiledRecord['head'][number]['value']): CompiledRecord => ({
    ...agent,
    sections: agent.sections.map((s) =>
      s.name !== 'meaning'
        ? s
        : { ...s, fields: s.fields.map((f) => ('key' in f && f.key === 'says' ? { ...f, value } : f)) },
    ),
  });
  const narrowed = (field: Partial<SchemaField>): FrozenRegistry => {
    const declared = new Map(registry.schemas),
      original = declared.get('agent')!;
    declared.set('agent', {
      ...original,
      fields: [{ section: 'meaning', key: 'says', type: 'text', must: true, span: original.span, ...field }],
    });
    return { ...registry, schemas: declared };
  };
  const edge = {
    predicate: 'cite' as const,
    direction: 'out' as const,
    spelling: 'cite',
    reference: { kind: 'ref' as const, discriminator: 'playbook', name: 'missing' },
    target: null,
    span: agent.source,
  };
  /** The sample mandate with its stated move list emptied, which admission refuses (compliance C05). */
  const unmoved: CompiledRecord = {
    ...mandate,
    sections: mandate.sections.map((s) =>
      s.name !== 'authority'
        ? s
        : {
            ...s,
            fields: s.fields.map((f) =>
              'key' in f && f.key === 'moves' ? { ...f, value: { kind: 'list' as const, items: [] } } : f,
            ),
          },
    ),
  };
  /** One boundary per code, and a labelled second one where a code has a second refusal to show. */
  const examples: readonly (readonly [Finding['code'], () => readonly Finding[], string?])[] = [
    [
      'IA-GRAPH-IDENTITY-TIE',
      () => rebuild([...records, { ...method, source: { ...method.source, line: 1000 } }]).diagnostics,
    ],
    ['IA-GRAPH-TARGET-MISSING', () => rebuild(records.filter((r) => r.identity !== contract.identity)).diagnostics],
    [
      'IA-GRAPH-TARGET-AMBIGUOUS',
      () => {
        const result = resolve(
          { kind: 'ref', discriminator: method.discriminator, name: method.name },
          [method, { ...method, source: { ...method.source, line: 1000 } }],
          registry,
        );
        return result.ok
          ? []
          : [
              {
                code: result.code,
                path: method.source.path,
                line: 1,
                severity: 'error',
                message: 'Ambiguous boundary reference',
              },
            ];
      },
    ],
    ['IA-GRAPH-EDGE-UNCONSENTED', () => rebuild(records, { ...registry, consent: new Map() }).diagnostics],
    [
      'IA-GRAPH-DIMENSION-UNKNOWN',
      () =>
        rebuild(
          records.map((r) =>
            r !== method
              ? r
              : { ...r, head: [{ key: 'artifact-set', value: { kind: 'scalar', text: 'unknown' }, span: r.source }] },
          ),
        ).diagnostics,
    ],
    [
      'IA-GRAPH-COORDINATE-VALUE-UNKNOWN',
      () => {
        validateCoordinate({ phase: 'unknown' });
        return [];
      },
    ],
    [
      'IA-GRAPH-VERB-UNKNOWN',
      () => {
        traverse(graph, { start: [], follow: ['imagines'] });
        return [];
      },
    ],
    [
      'IA-GRAPH-TRAVERSAL-INVALID',
      () => {
        traverse(graph, { start: [], depth: 9 });
        return [];
      },
    ],
    ['IA-GRAPH-VARIANT-AMBIGUOUS', () => variants(ambiguous, { phase: 'act', primitive: 'Memory' }).diagnostics],
    [
      'IA-GRAPH-SCOPE-INVALID',
      () => {
        canonicalRoot('../escape');
        return [];
      },
    ],
    ['IA-COMP-SCHEMA-MISSING', () => schemaFindings(agent, { ...registry, schemas: new Map() })],
    ['IA-COMP-SCHEMA-KIND-MISMATCH', () => schemaFindings({ ...agent, kind: 'definition' })],
    [
      'IA-COMP-SECTION-MISSING',
      () => schemaFindings({ ...agent, sections: agent.sections.filter((s) => s.name !== 'meaning') }),
    ],
    [
      'IA-COMP-SECTION-UNKNOWN',
      () =>
        schemaFindings({
          ...agent,
          sections: [...agent.sections, { name: 'unknown', span: agent.source, fields: [] }],
        }),
    ],
    [
      'IA-COMP-FIELD-MISSING',
      () =>
        schemaFindings({
          ...agent,
          sections: agent.sections.map((s) => (s.name !== 'meaning' ? s : { ...s, fields: [] })),
        }),
    ],
    [
      'IA-COMP-FIELD-DUPLICATE',
      () =>
        schemaFindings({
          ...agent,
          sections: agent.sections.map((s) =>
            s.name !== 'meaning'
              ? s
              : { ...s, fields: [...s.fields, ...s.fields.filter((f) => 'key' in f && f.key === 'says')] },
          ),
        }),
    ],
    [
      'IA-COMP-FIELD-UNKNOWN',
      () =>
        schemaFindings({
          ...agent,
          sections: agent.sections.map((s) =>
            s.name !== 'meaning'
              ? s
              : {
                  ...s,
                  fields: [...s.fields, { key: 'ready', value: { kind: 'scalar', text: 'true' }, span: agent.source }],
                },
          ),
        }),
    ],
    [
      'IA-COMP-FIELD-TYPE',
      () =>
        schemaFindings({
          ...agent,
          sections: agent.sections.map((s) =>
            s.name !== 'meaning'
              ? s
              : {
                  ...s,
                  fields: s.fields.map((f) =>
                    'key' in f && f.key === 'says' ? { ...f, value: { kind: 'list', items: [] } } : f,
                  ),
                },
          ),
        }),
    ],
    [
      'IA-COMP-FIELD-VALUE',
      () => schemaFindings(saying({ kind: 'scalar', text: 'nope' }), narrowed({ type: 'id', values: ['yes'] })),
    ],
    [
      'IA-COMP-FIELD-REF-TARGET',
      () =>
        schemaFindings(
          saying({ kind: 'ref', discriminator: 'playbook', name: 'sample-procedure' }),
          narrowed({ type: 'ref', target: 'agent' }),
        ),
    ],
    [
      'IA-COMP-FIELD-REF-MISSING',
      () =>
        schemaFindings(
          saying({ kind: 'ref', discriminator: 'playbook', name: 'missing' }),
          narrowed({ type: 'ref', target: 'playbook' }),
        ),
    ],
    ['IA-COMP-FIELD-VALUE', () => schemaFindings(unmoved), 'mandate-moves-empty'],
    ['IA-COMP-FIELD-FORM', () => schemaFindings(agent, narrowed({ type: 'text', form: 'iso-date' }))],
    ['IA-COMP-EDGE-CARDINALITY', () => schemaFindings(agent, { ...registry, schemas })],
    ['IA-COMP-EDGE-UNRESOLVED', () => schemaFindings({ ...agent, edges: [edge] }, { ...registry, schemas })],
    ['IA-COMP-SYSTEM-MALFORMED', () => systemFindings([{ name: 'empty', path: 'empty', sources: [], records: [] }])],
    [
      'IA-COMP-DISCRIMINATOR-FOREIGN',
      () =>
        systemFindings(folders.map((f) => (f.name !== 'agent-system' ? f : { ...f, records: [...f.records, method] }))),
    ],
    ['IA-COMP-BOOTSTRAP-ORDER', () => systemFindings(folders, { ...registry, order: [...registry.order].reverse() })],
    [
      'IA-COMP-STEWARD-MISSING',
      () =>
        systemFindings(
          folders,
          registry,
          records.filter((r) => r.discriminator !== 'agent'),
        ),
    ],
    [
      'IA-COMP-CONSENT-EMPTY',
      () =>
        systemFindings(folders, {
          ...registry,
          systems: new Map([...registry.systems].map(([key, value]) => [key, { ...value, consent: [] }])),
        }),
    ],
    [
      'IA-COMP-SCHEMA-UNREFERENCED',
      () =>
        systemFindings(folders, {
          ...registry,
          registrations: new Map([...registry.registrations].filter(([key]) => key !== 'agent')),
        }),
    ],
    [
      'IA-COMP-SCHEMA-MULTIPLE',
      () =>
        systemFindings(folders, {
          ...registry,
          registrations: new Map([
            ...registry.registrations,
            ['duplicate', { ...registry.registrations.get('agent')!, keyword: 'duplicate' }],
          ]),
        }),
    ],
    [
      'IA-COMP-FRAGMENT-MISSING',
      () =>
        validateFragments(
          rebuild(
            records.map((r) =>
              r.discriminator !== 'case'
                ? r
                : {
                    ...r,
                    edges: r.edges.map((e) => ({
                      ...e,
                      fragment: 'REQ-MISSING',
                      reference: { ...e.reference, fragment: 'REQ-MISSING' },
                    })),
                  },
            ),
          ),
        ).findings,
    ],
    [
      'IA-COMP-COVERAGE-MISSING',
      () => {
        const g = rebuild(records.filter((r) => r.name !== 'valid-native-record'));
        return validateCoverage(g.nodes.get(contract.identity)!, g).findings;
      },
    ],
    [
      'IA-COMP-COVERAGE-KIND',
      () => {
        const g = rebuild(
          records.map((r) =>
            r.discriminator !== 'case'
              ? r
              : {
                  ...r,
                  sections: r.sections.map((s) =>
                    s.name !== 'scenario'
                      ? s
                      : {
                          ...s,
                          fields: s.fields.map((f) =>
                            'key' in f && f.key === 'kind' ? { ...f, value: { kind: 'scalar', text: 'success' } } : f,
                          ),
                        },
                  ),
                },
          ),
        );
        return validateCoverage(g.nodes.get(contract.identity)!, g).findings;
      },
    ],
    [
      'IA-COMP-SELECTOR-INVALID',
      () => validateSelectors({ ...method, selectors: [[{ axis: 'phase', value: 'unknown' }]] }).findings,
    ],
    ['IA-COMP-CHECK-UNKNOWN', () => validateCheck({ ...check, sections: [] }).findings],
    [
      'IA-COMP-CHECK-CONFLICT',
      () =>
        validateCheck({
          ...check,
          sections: check.sections.map((s) =>
            s.name !== 'check'
              ? s
              : {
                  ...s,
                  fields: [
                    ...s.fields,
                    { key: 'implementation', value: { kind: 'string', text: 'fixture-other-evaluator' }, span: s.span },
                  ],
                },
          ),
        }).findings,
    ],
    ['IA-COMP-VARIANT-AMBIGUOUS', () => validateVariants(ambiguous).findings],
    [
      'IA-COMP-ADOPTION-FAILED',
      () => {
        const evaluators: AdoptionEvaluators = new Map([
          [
            contract.identity,
            new Map(
              contract.requirements.map((r) => [
                r.id,
                () => ({ outcome: 'fail' as const, message: 'Fixture rejects the structural claim' }),
              ]),
            ),
          ],
        ]);
        return validateAdoption(graph, evaluators).flatMap((a) => a.findings);
      },
    ],
    ['IA-COMP-NOT-EVALUATED', () => validateParse(undefined).findings],
    [
      'IA-COMP-CANON-WORK-PLACEMENT',
      () =>
        canonFixture('CANON-WORK-PLACEMENT', [
          // A14 applies in a vocabulary system's folder: its @system declares discriminators.
          {
            ...method,
            discriminator: 'system',
            identity: 'fixture/system/work-system',
            name: 'work-system',
            source: { ...method.source, path: '.ia/src/systems/work-system/system.ia' },
            sections: [
              {
                name: 'discriminators',
                span: { line: 1, endLine: 1 },
                fields: [
                  {
                    key: 'spec',
                    value: { kind: 'scalar' as const, text: 'lowers to definition' },
                    span: { line: 1, endLine: 1 },
                  },
                ],
              },
            ],
          },
          {
            ...method,
            discriminator: 'spec',
            identity: 'fixture/spec/offending-spec',
            name: 'offending-spec',
            source: { ...method.source, path: '.ia/src/systems/work-system/records/offending-spec.ia' },
          },
        ]),
    ],
    [
      'IA-COMP-CANON-KIT-WORDS',
      () =>
        canonFixture('CANON-KIT-WORDS', [
          ...kitRecords,
          {
            ...law,
            identity: 'fixture/law/kit-method',
            name: 'kit-method',
            source: { ...law.source, path: '.ia/src/systems/kit-a/records/method.ia' },
          },
          {
            ...method,
            discriminator: 'system',
            identity: 'fixture/system/kit-a',
            name: 'kit-a',
            source: { ...method.source, path: '.ia/src/systems/kit-a/system.ia' },
            sections: [
              {
                name: 'discriminators',
                span: { line: 1, endLine: 1 },
                fields: [
                  {
                    key: 'widget',
                    value: { kind: 'scalar' as const, text: 'lowers to definition' },
                    span: { line: 1, endLine: 1 },
                  },
                ],
              },
            ],
          },
        ]),
    ],
    [
      'IA-COMP-CANON-KIT-WORKSPACE',
      () =>
        canonFixture('CANON-KIT-WORKSPACE', [
          ...kitRecords,
          {
            ...method,
            discriminator: 'workspace',
            identity: 'fixture/workspace/kit-workspace',
            name: 'kit-workspace',
            // The shipped workspace, in the kit system's folder; the seat `.ia/src/workspace.ia` is never checked.
            source: { ...method.source, path: '.ia/src/systems/kit-a/records/workspace.ia' },
            sections: [
              {
                name: 'composition',
                span: { line: 1, endLine: 1 },
                fields: [
                  {
                    key: 'sources',
                    value: { kind: 'string' as const, text: '.ia/src @authored' },
                    span: { line: 1, endLine: 1 },
                  },
                ],
              },
            ],
          },
        ]),
    ],
    [
      'IA-COMP-CANON-TEACHING-LINKS',
      () =>
        canonFixture('CANON-TEACHING-LINKS', [], () => [
          {
            code: 'IA-COMP-CANON-TEACHING-LINKS',
            path: '.ia/src/doc.md',
            line: 1,
            severity: 'warning',
            message: '.ia/src/doc.md: target outside installed teaching closure: ../../README.md',
          },
        ]),
    ],
    [
      'IA-COMP-CANON-SOURCE-ROOTS',
      () =>
        canonFixture('CANON-SOURCE-ROOTS', [], () => [
          {
            code: 'IA-COMP-CANON-SOURCE-ROOTS',
            path: 'nested/.ia/src',
            line: 1,
            severity: 'warning',
            message: 'nested/.ia/src: A kit authors one .ia/src; this nested root is neither released nor adopted.',
          },
        ]),
    ],
    [
      'IA-COMP-CANON-KIT-SCRIPTS',
      () =>
        canonFixture('CANON-KIT-SCRIPTS', [], () => [
          {
            code: 'IA-COMP-CANON-KIT-SCRIPTS',
            path: 'tools/run.mjs',
            line: 1,
            severity: 'warning',
            message: 'tools/run.mjs: A kit holds no scripts; move this file into an executing system or remove it.',
          },
        ]),
    ],
    [
      'IA-COMP-CANON-MANDATE-WIDEN',
      () => {
        const authority = (moves: string, covers: string) => ({
          name: 'authority',
          span: { line: 1, endLine: 1 },
          fields: [
            ['moves', moves],
            ['covers', covers],
          ].map(([key, text]) => ({
            key: key!,
            value: { kind: 'list' as const, items: [{ kind: 'scalar' as const, text: text! }] },
            span: { line: 1, endLine: 1 },
          })),
        });
        const parent: Node = {
          ...mandate,
          identity: 'fixture/mandate/parent-mandate',
          name: 'parent-mandate',
          edges: [],
          sections: [authority('Observation', '.ia/src/')],
        };
        return canonFixture('CANON-MANDATE-NARROW', [
          parent,
          {
            ...mandate,
            identity: 'fixture/mandate/child-mandate',
            name: 'child-mandate',
            edges: [
              { ...law.edges[0]!, predicate: 'cite', direction: 'out' as const, target: parent.identity },
            ] as Node['edges'],
            sections: [authority('Execution', 'docs/')],
          },
        ]);
      },
    ],
    [
      'IA-COMP-CANON-LOCAL-TIGHTEN',
      () => {
        const subject = (word: string) => ({
          name: 'subject',
          span: { line: 1, endLine: 1 },
          fields: [
            { key: 'subject-word', value: { kind: 'scalar' as const, text: word }, span: { line: 1, endLine: 1 } },
          ],
        });
        // The local law cites the canon law but governs another word: E4 judges only a rule that cites canon.
        return canonFixture('CANON-LOCAL-TIGHTEN', [
          {
            ...law,
            identity: 'fixture/law/widget-canon',
            name: 'widget-canon',
            edges: [],
            source: { ...law.source, path: '.ia/src/systems/governance-system/records/canon/widget.ia' },
            sections: [subject('widget')],
          },
          {
            ...law,
            identity: 'fixture/law/gadget-local',
            name: 'gadget-local',
            edges: [
              { ...law.edges[0]!, predicate: 'cite', direction: 'out' as const, target: 'fixture/law/widget-canon' },
            ] as Node['edges'],
            source: { ...law.source, path: '.ia/src/records/gadget-local.ia' },
            sections: [subject('gadget')],
          },
        ]);
      },
    ],
    [
      'IA-COMP-MANDATE-WORD',
      () => {
        const wsPath = '.ia/src/workspace.ia';
        const recPath = '.ia/src/forbidden.ia';
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const wsRecord: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/workspace/fixture-ws',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'workspace',
          name: 'fixture-ws',
          displayName: 'fixture-ws',
          discriminator: 'workspace',
          source: { path: wsPath, line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'composition',
              span: { line: 4, endLine: 6 },
              fields: [
                {
                  key: 'sources',
                  value: { kind: 'list', items: [{ kind: 'string', text: '.ia/src @authored' }] },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
          ],
        };
        const strictMandate: CompiledRecord = {
          ...mandate,
          identity: 'agent-system/policy/mandate/fixture-strict',
          name: 'fixture-strict',
          displayName: 'fixture-strict',
          source: { path: wsPath, line: 8, endLine: 15 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'authority',
              span: { line: 10, endLine: 15 },
              fields: [
                {
                  key: 'moves',
                  value: { kind: 'list', items: [{ kind: 'scalar', text: 'Synthesis' }] },
                  span: { line: 11, endLine: 11 },
                },
                {
                  key: 'scope',
                  value: {
                    kind: 'list',
                    items: [{ kind: 'ref', discriminator: 'workspace', name: 'fixture-ws' }],
                  },
                  span: { line: 12, endLine: 12 },
                },
                {
                  key: 'words',
                  value: { kind: 'list', items: [{ kind: 'scalar', text: 'playbook' }] },
                  span: { line: 13, endLine: 13 },
                },
              ],
            },
          ],
        };
        const forbiddenLaw: CompiledRecord = {
          ...law,
          identity: 'governance-system/governance/law/forbidden-law',
          name: 'forbidden-law',
          displayName: 'forbidden-law',
          source: { path: recPath, line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
        };
        const candidateGraph = load([...records, wsRecord, strictMandate, forbiddenLaw], registry, {
          sources: [
            ...inputs,
            { path: wsPath, text: '#! ia 1.0\n', location: authoredLoc },
            { path: recPath, text: '#! ia 1.0\n', location: authoredLoc },
          ],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateMandateWords(candidateGraph).findings;
      },
    ],
    [
      'IA-COMP-WORKSPACE-STRUCTURE',
      () => {
        // The repository's own workspace, and a department with no governed-by row: a dangling-parent (REQ-WSSYS-01).
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const workspace = (name: string, path: string): CompiledRecord => ({
          ...agent,
          identity: `workspace-system/definition/workspace/${name}`,
          system: 'workspace-system',
          kind: 'definition',
          facet: 'workspace',
          name,
          displayName: name,
          discriminator: 'workspace',
          source: { path, line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        });
        const candidateGraph = load(
          [
            ...records,
            workspace('fixture-organisation', '.ia/src/workspace.ia'),
            workspace('fixture-department', '.ia/src/scopes/department/workspace.ia'),
          ],
          registry,
          {
            sources: [
              ...inputs,
              { path: '.ia/src/workspace.ia', text: '#! ia 1.0\n', location: authoredLoc },
              { path: '.ia/src/scopes/department/workspace.ia', text: '#! ia 1.0\n', location: authoredLoc },
            ],
            languageVersion: LANGUAGE_VERSION,
            kernelDigest: KERNEL_DIGEST,
            location: '',
          },
        );
        return workspaceStructureAssessments([...candidateGraph.nodes.values()], candidateGraph).flatMap(
          (a) => a.findings,
        );
      },
    ],
    ...(() => {
      const authoredLoc = {
        placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
        provenance: 'workspace' as const,
      };
      const adoptedLoc = {
        placement: { kind: 'adopted' as const, band: 90 as const, reach: '' },
        provenance: 'workspace' as const,
      };
      const wsSchema = registry.schemas.get('workspace')!;
      const purposeSchemas = new Map(registry.schemas);
      purposeSchemas.set('workspace', {
        ...wsSchema,
        sections: [
          ...wsSchema.sections,
          ...(wsSchema.sections.some((s) => s.name === 'purpose')
            ? []
            : [{ name: 'purpose', must: false, span: wsSchema.span }]),
        ],
      });
      const wkRegistrations = new Map(registry.registrations);
      if (!wkRegistrations.has('work-kind')) {
        wkRegistrations.set('work-kind', {
          keyword: 'work-kind',
          system: 'workspace-system',
          kind: 'definition',
          category: 'thing',
          facets: ['work-kind'],
          schema: 'work-kind',
          artifactSet: 'product-definition',
          primitive: 'Attention',
          move: 'Observation',
          band: 100,
        });
      }
      const wkRegistry: FrozenRegistry = { ...registry, schemas: purposeSchemas, registrations: wkRegistrations };
      const wsFixture = (
        name: string,
        path: string,
        sources: readonly string[],
        purposeSays?: string,
      ): CompiledRecord => ({
        ...agent,
        identity: `workspace-system/definition/workspace/${name}`,
        system: 'workspace-system',
        kind: 'definition',
        facet: 'workspace',
        name,
        displayName: name,
        discriminator: 'workspace',
        source: { path, line: 2, endLine: 12 },
        placement: authoredLoc.placement,
        provenance: authoredLoc.provenance,
        edges: [],
        sections: [
          {
            name: 'composition',
            span: { line: 3, endLine: 6 },
            fields: [
              {
                key: 'systems',
                value: {
                  kind: 'list' as const,
                  items: [
                    { kind: 'ref' as const, discriminator: 'system', name: 'workspace-system' },
                    { kind: 'ref' as const, discriminator: 'system', name: 'work-system' },
                  ],
                },
                span: { line: 4, endLine: 4 },
              },
              ...(sources.length === 0
                ? []
                : [
                    {
                      key: 'sources',
                      value: {
                        kind: 'list' as const,
                        items: sources.map((text) => ({ kind: 'string' as const, text })),
                      },
                      span: { line: 5, endLine: 5 },
                    },
                  ]),
            ],
          },
          ...(purposeSays === undefined
            ? []
            : [
                {
                  name: 'purpose',
                  span: { line: 7, endLine: 9 },
                  fields: [
                    {
                      key: 'says',
                      value: { kind: 'string' as const, text: purposeSays },
                      span: { line: 8, endLine: 8 },
                    },
                  ],
                },
              ]),
        ],
      });
      const wkFixture = (
        name: string,
        opts: {
          owner?: string;
          localId?: string;
          path?: string;
          reads?: readonly string[];
          keeps?: readonly string[];
          readRefs?: readonly { discriminator: string; name: string }[];
          readSources?: readonly string[];
          omitReads?: boolean;
          words?: readonly string[];
          artifactType?: string;
          artifactSet?: string;
          supersedes?: string;
        } = {},
      ): CompiledRecord => {
        const owner = opts.owner ?? 'fixture-owner';
        const localId = opts.localId ?? name;
        const path = opts.path ?? '.ia/src/work-kinds.ia';
        const knowledgeFields: CompiledRecord['sections'][number]['fields'][number][] = [];
        if (!opts.omitReads) {
          knowledgeFields.push({
            key: 'reads',
            value: {
              kind: 'list' as const,
              items: (opts.reads ?? ['spec']).map((text) => ({ kind: 'scalar' as const, text })),
            },
            span: { line: 7, endLine: 7 },
          });
        }
        if (opts.readRefs !== undefined) {
          knowledgeFields.push({
            key: 'read-refs',
            value: {
              kind: 'list' as const,
              items: opts.readRefs.map((r) => ({ kind: 'ref' as const, discriminator: r.discriminator, name: r.name })),
            },
            span: { line: 8, endLine: 8 },
          });
        }
        if (opts.readSources !== undefined) {
          knowledgeFields.push({
            key: 'read-sources',
            value: {
              kind: 'list' as const,
              items: opts.readSources.map((text) => ({ kind: 'string' as const, text })),
            },
            span: { line: 9, endLine: 9 },
          });
        }
        knowledgeFields.push({
          key: 'keeps',
          value: {
            kind: 'list' as const,
            items: (opts.keeps ?? ['task']).map((text) => ({ kind: 'scalar' as const, text })),
          },
          span: { line: 10, endLine: 10 },
        });
        const deliveryFields: CompiledRecord['sections'][number]['fields'][number][] = [];
        if (opts.words !== undefined) {
          deliveryFields.push({
            key: 'words',
            value: { kind: 'list' as const, items: opts.words.map((text) => ({ kind: 'scalar' as const, text })) },
            span: { line: 12, endLine: 12 },
          });
        }
        if (opts.artifactType !== undefined) {
          deliveryFields.push({
            key: 'artifact-type',
            value: { kind: 'string' as const, text: opts.artifactType },
            span: { line: 13, endLine: 13 },
          });
        }
        if (opts.artifactSet !== undefined) {
          deliveryFields.push({
            key: 'artifact-set',
            value: { kind: 'ref' as const, discriminator: 'artifact-set', name: opts.artifactSet },
            span: { line: 14, endLine: 14 },
          });
        }
        deliveryFields.push(
          {
            key: 'destination',
            value: { kind: 'string' as const, text: 'fixture output' },
            span: { line: 15, endLine: 15 },
          },
          {
            key: 'acceptance',
            value: { kind: 'string' as const, text: 'Passes checks.' },
            span: { line: 16, endLine: 16 },
          },
        );
        return {
          ...agent,
          identity: `workspace-system/definition/work-kind/${name}`,
          system: 'workspace-system',
          kind: 'definition',
          facet: 'work-kind',
          name,
          displayName: name,
          discriminator: 'work-kind',
          source: { path, line: 2, endLine: 18 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges:
            opts.supersedes === undefined
              ? []
              : [
                  {
                    predicate: 'supersede' as const,
                    direction: 'out' as const,
                    spelling: 'supersedes',
                    reference: { kind: 'ref' as const, discriminator: 'work-kind', name: opts.supersedes },
                    target: null,
                    span: { line: 17, endLine: 17 },
                  },
                ],
          sections: [
            {
              name: 'meaning',
              span: { line: 3, endLine: 4 },
              fields: [
                {
                  key: 'says',
                  value: { kind: 'string' as const, text: `Transform ${name}.` },
                  span: { line: 3, endLine: 3 },
                },
                {
                  key: 'answers',
                  value: { kind: 'string' as const, text: `What does ${name} deliver?` },
                  span: { line: 4, endLine: 4 },
                },
              ],
            },
            {
              name: 'owner',
              span: { line: 5, endLine: 6 },
              fields: [
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: owner },
                  span: { line: 5, endLine: 5 },
                },
                { key: 'local-id', value: { kind: 'scalar' as const, text: localId }, span: { line: 6, endLine: 6 } },
              ],
            },
            { name: 'knowledge', span: { line: 7, endLine: 10 }, fields: knowledgeFields },
            { name: 'delivery', span: { line: 11, endLine: 16 }, fields: deliveryFields },
          ],
        };
      };
      const baseWs = wsFixture('fixture-owner', '.ia/src/workspace.ia', ['.ia/src @authored'], 'Own fixture work.');
      const runGraph = (
        extraRecords: readonly CompiledRecord[],
        extraPaths: readonly { path: string; location: typeof authoredLoc | typeof adoptedLoc }[],
      ) =>
        load([...records, ...extraRecords], wkRegistry, {
          sources: [...inputs, ...extraPaths.map((p) => ({ path: p.path, text: '#! ia 1.0\n', location: p.location }))],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
      // Positive-control check: valid record-delivery and artifact-delivery work-kinds emit zero findings.
      const validOk = (): boolean => {
        const g = runGraph(
          [
            baseWs,
            wkFixture('valid-words', { words: ['spec'], readSources: ['.ia/src/workspace.ia'] }),
            wkFixture('valid-artifact', { artifactType: 'bundle', artifactSet: 'projection' }),
          ],
          [
            { path: '.ia/src/workspace.ia', location: authoredLoc },
            { path: '.ia/src/work-kinds.ia', location: authoredLoc },
          ],
        );
        return validateWorkKinds(g).length === 0 && workspacePurposeAssessments(g).length === 0;
      };
      const expectTrace = (
        code: 'IA-COMP-WORKSPACE-PURPOSE' | 'IA-COMP-WORK-KIND',
        trace: string,
        run: () => readonly Finding[],
        expectedCount = 1,
      ): readonly Finding[] => {
        if (!validOk()) return [];
        const matched = run().filter((f) => f.code === code && f.message.includes(trace));
        return matched.length >= expectedCount ? matched : [];
      };
      const rows: readonly (readonly [
        'IA-COMP-WORKSPACE-PURPOSE' | 'IA-COMP-WORK-KIND',
        () => readonly Finding[],
        string,
      ])[] = [
        [
          'IA-COMP-WORKSPACE-PURPOSE',
          () =>
            expectTrace('IA-COMP-WORKSPACE-PURPOSE', 'purpose-placeholder', () =>
              workspacePurposeAssessments(
                runGraph(
                  [
                    wsFixture(
                      'fixture-purpose-unset',
                      '.ia/src/workspace.ia',
                      ['.ia/src @authored'],
                      '__IA_PURPOSE_UNSET__',
                    ),
                  ],
                  [{ path: '.ia/src/workspace.ia', location: authoredLoc }],
                ),
              ).flatMap((a) => a.findings),
            ),
          'placeholder',
        ],
        [
          'IA-COMP-WORKSPACE-PURPOSE',
          () =>
            expectTrace('IA-COMP-WORKSPACE-PURPOSE', 'purpose-blank', () =>
              workspacePurposeAssessments(
                runGraph(
                  [wsFixture('fixture-purpose-blank', '.ia/src/workspace.ia', ['.ia/src @authored'], '   ')],
                  [{ path: '.ia/src/workspace.ia', location: authoredLoc }],
                ),
              ).flatMap((a) => a.findings),
            ),
          'blank-says',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'invalid-local-id', () =>
              validateWorkKinds(
                runGraph(
                  [baseWs, wkFixture('bad-slug', { localId: 'Bad_Slug', words: ['spec'] })],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'invalid-local-id',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'foreign-owner-closure', () =>
              validateWorkKinds(
                runGraph(
                  [
                    baseWs,
                    wsFixture('peer-owner', '.ia/src/peer/workspace.ia', ['.ia/src/peer @authored'], 'Own peer work.'),
                    wkFixture('foreign-kind', {
                      owner: 'fixture-owner',
                      path: '.ia/src/peer/work-kinds.ia',
                      words: ['spec'],
                    }),
                  ],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/peer/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/peer/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'foreign-owner-closure',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'missing-knowledge-reads', () =>
              validateWorkKinds(
                runGraph(
                  [baseWs, wkFixture('no-reads', { omitReads: true, words: ['spec'] })],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'missing-knowledge-reads',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'uncomposed-word', () =>
              validateWorkKinds(
                runGraph(
                  [baseWs, wkFixture('uncomposed', { reads: ['observation'], words: ['spec'] })],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'uncomposed-word',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'broken-ref', () =>
              validateWorkKinds(
                runGraph(
                  [
                    baseWs,
                    {
                      ...agent,
                      identity: 'work-system/definition/decision/secret-adopted',
                      system: 'work-system',
                      kind: 'definition',
                      facet: 'decision',
                      name: 'secret-adopted',
                      displayName: 'secret-adopted',
                      discriminator: 'decision',
                      source: { path: '.ia/adopted/other/secret.ia', line: 2, endLine: 4 },
                      placement: adoptedLoc.placement,
                      provenance: adoptedLoc.provenance,
                      edges: [],
                      sections: [],
                    },
                    wkFixture('adopted-escape', {
                      readRefs: [{ discriminator: 'decision', name: 'secret-adopted' }],
                      words: ['spec'],
                    }),
                  ],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/adopted/other/secret.ia', location: adoptedLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'broken-ref-adopted-undeclared',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'undeclared-source', () =>
              validateWorkKinds(
                runGraph(
                  [baseWs, wkFixture('bad-source', { readSources: ['../escape.md'], words: ['spec'] })],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'undeclared-source',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'delivery-missing', () =>
              validateWorkKinds(
                runGraph(
                  [baseWs, wkFixture('no-delivery', {})],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'delivery-missing',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'delivery-mixed', () =>
              validateWorkKinds(
                runGraph(
                  [
                    baseWs,
                    wkFixture('mixed-delivery', { words: ['spec'], artifactType: 'bundle', artifactSet: 'projection' }),
                  ],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'delivery-mixed',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace('IA-COMP-WORK-KIND', 'delivery-invalid-artifact-set', () =>
              validateWorkKinds(
                runGraph(
                  [
                    baseWs,
                    {
                      ...agent,
                      identity: 'taxonomy/definition/artifact-set/projection',
                      system: 'taxonomy',
                      kind: 'definition',
                      facet: 'artifact-set',
                      name: 'projection',
                      displayName: 'projection',
                      discriminator: 'artifact-set',
                      source: { path: '.ia/src/shadow-set.ia', line: 2, endLine: 4 },
                      placement: authoredLoc.placement,
                      provenance: authoredLoc.provenance,
                      edges: [],
                      sections: [],
                    },
                    wkFixture('non-floor-set', { artifactType: 'bundle', artifactSet: 'projection' }),
                  ],
                  [
                    { path: '.ia/src/workspace.ia', location: authoredLoc },
                    { path: '.ia/src/shadow-set.ia', location: authoredLoc },
                    { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                  ],
                ),
              ).flatMap((a) => a.findings),
            ),
          'delivery-non-floor-artifact-set',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace(
              'IA-COMP-WORK-KIND',
              'duplicate-local-id',
              () =>
                validateWorkKinds(
                  runGraph(
                    [
                      baseWs,
                      wkFixture('dup-a', { localId: 'same-id', words: ['spec'] }),
                      wkFixture('dup-b', { localId: 'same-id', words: ['spec'] }),
                    ],
                    [
                      { path: '.ia/src/workspace.ia', location: authoredLoc },
                      { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                    ],
                  ),
                ).flatMap((a) => a.findings),
              2,
            ),
          'duplicate-local-id',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace(
              'IA-COMP-WORK-KIND',
              'invalid-supersedes-branch',
              () =>
                validateWorkKinds(
                  runGraph(
                    [
                      baseWs,
                      wkFixture('base-v1', { localId: 'base-v1', words: ['spec'] }),
                      wkFixture('fork-a', { localId: 'fork-a', words: ['spec'], supersedes: 'base-v1' }),
                      wkFixture('fork-b', { localId: 'fork-b', words: ['spec'], supersedes: 'base-v1' }),
                    ],
                    [
                      { path: '.ia/src/workspace.ia', location: authoredLoc },
                      { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                    ],
                  ),
                ).flatMap((a) => a.findings),
              2,
            ),
          'supersedes-fork',
        ],
        [
          'IA-COMP-WORK-KIND',
          () =>
            expectTrace(
              'IA-COMP-WORK-KIND',
              'invalid-supersedes-cycle',
              () =>
                validateWorkKinds(
                  runGraph(
                    [
                      baseWs,
                      wkFixture('cyc-a', { localId: 'cyc-a', words: ['spec'], supersedes: 'cyc-b' }),
                      wkFixture('cyc-b', { localId: 'cyc-b', words: ['spec'], supersedes: 'cyc-a' }),
                    ],
                    [
                      { path: '.ia/src/workspace.ia', location: authoredLoc },
                      { path: '.ia/src/work-kinds.ia', location: authoredLoc },
                    ],
                  ),
                ).flatMap((a) => a.findings),
              2,
            ),
          'supersedes-cycle',
        ],
      ];
      return rows;
    })(),
    [
      'IA-COMP-CAPABILITY-SERVES',
      () => {
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const badCap: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/definition/capability/fixture-bad-serves',
          system: 'agent-composition-system',
          kind: 'definition',
          facet: 'capability',
          name: 'fixture-bad-serves',
          displayName: 'fixture-bad-serves',
          discriminator: 'capability',
          source: { path: '.ia/src/capabilities.ia', line: 2, endLine: 10 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'serves',
              span: { line: 3, endLine: 7 },
              fields: [
                { key: 'transforms', value: { kind: 'string' as const, text: '   ' }, span: { line: 4, endLine: 4 } },
                {
                  key: 'requires',
                  value: {
                    kind: 'list' as const,
                    items: [
                      { kind: 'scalar' as const, text: 'git-tree' },
                      { kind: 'scalar' as const, text: 'no-git-tree' },
                    ],
                  },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, badCap], registry, {
          sources: [...inputs, { path: '.ia/src/capabilities.ia', text: '#! ia 1.0\n', location: authoredLoc }],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateCapabilityServes(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-WORK-BINDING',
      () => {
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const ebReg = registry.registrations.get('execution-binding');
        const ebSchema = ebReg === undefined ? undefined : registry.schemas.get(ebReg.schema);
        const wbSchemas = new Map(registry.schemas);
        if (
          ebReg !== undefined &&
          ebSchema !== undefined &&
          !ebSchema.fields.some((f) => f.section === 'binding' && f.key === 'work')
        ) {
          wbSchemas.set(ebReg.schema, {
            ...ebSchema,
            fields: [
              ...ebSchema.fields,
              {
                section: 'binding',
                key: 'workspace',
                must: false,
                type: 'ref' as const,
                target: 'workspace',
                span: ebSchema.span,
              },
              {
                section: 'binding',
                key: 'work',
                must: false,
                type: 'ref' as const,
                target: 'work-kind',
                span: ebSchema.span,
              },
            ],
          });
        }
        const wbRegistry: FrozenRegistry = { ...registry, schemas: wbSchemas };
        const badBind: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/binding/execution-binding/fixture-bad-work-bind',
          system: 'agent-composition-system',
          kind: 'binding',
          facet: 'execution-binding',
          name: 'fixture-bad-work-bind',
          displayName: 'fixture-bad-work-bind',
          discriminator: 'execution-binding',
          source: { path: '.ia/src/bindings.ia', line: 2, endLine: 8 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'binding',
              span: { line: 3, endLine: 6 },
              fields: [
                { key: 'kind', value: { kind: 'scalar' as const, text: 'work' }, span: { line: 4, endLine: 4 } },
                {
                  key: 'implementation',
                  value: { kind: 'scalar' as const, text: 'capability-v1' },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, badBind], wbRegistry, {
          sources: [...inputs, { path: '.ia/src/bindings.ia', text: '#! ia 1.0\n', location: authoredLoc }],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateWorkBindings(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-WORK-BINDING-SUPERSEDED',
      () => {
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const wkRegs = new Map(registry.registrations);
        if (!wkRegs.has('work-kind')) {
          wkRegs.set('work-kind', {
            keyword: 'work-kind',
            system: 'workspace-system',
            kind: 'definition',
            category: 'thing',
            facets: ['work-kind'],
            schema: 'work-kind',
            artifactSet: 'product-definition',
            primitive: 'Attention',
            move: 'Observation',
            band: 100,
          });
        }
        const ebReg = registry.registrations.get('execution-binding');
        const ebSchema = ebReg === undefined ? undefined : registry.schemas.get(ebReg.schema);
        const wbSchemas = new Map(registry.schemas);
        if (
          ebReg !== undefined &&
          ebSchema !== undefined &&
          !ebSchema.fields.some((f) => f.section === 'binding' && f.key === 'work')
        ) {
          wbSchemas.set(ebReg.schema, {
            ...ebSchema,
            fields: [
              ...ebSchema.fields,
              {
                section: 'binding',
                key: 'workspace',
                must: false,
                type: 'ref' as const,
                target: 'workspace',
                span: ebSchema.span,
              },
              {
                section: 'binding',
                key: 'work',
                must: false,
                type: 'ref' as const,
                target: 'work-kind',
                span: ebSchema.span,
              },
            ],
          });
        }
        const wkRegistry: FrozenRegistry = { ...registry, registrations: wkRegs, schemas: wbSchemas };
        const ws: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/workspace/fixture-owner',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'workspace',
          name: 'fixture-owner',
          displayName: 'fixture-owner',
          discriminator: 'workspace',
          source: { path: '.ia/src/workspace.ia', line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        };
        const wkOld: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/work-kind/fixture-wk-v1',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'work-kind',
          name: 'fixture-wk-v1',
          displayName: 'fixture-wk-v1',
          discriminator: 'work-kind',
          source: { path: '.ia/src/work-kinds.ia', line: 2, endLine: 8 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'owner',
              span: { line: 3, endLine: 5 },
              fields: [
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 4, endLine: 4 },
                },
                { key: 'local-id', value: { kind: 'scalar' as const, text: 'wk-v1' }, span: { line: 5, endLine: 5 } },
              ],
            },
          ],
        };
        const wkNew: CompiledRecord = {
          ...wkOld,
          identity: 'workspace-system/definition/work-kind/fixture-wk-v2',
          name: 'fixture-wk-v2',
          displayName: 'fixture-wk-v2',
          source: { path: '.ia/src/work-kinds.ia', line: 10, endLine: 18 },
          edges: [
            {
              predicate: 'supersede',
              direction: 'out',
              spelling: 'supersedes',
              reference: { kind: 'ref', discriminator: 'work-kind', name: 'fixture-wk-v1' },
              target: wkOld.identity,
              span: { line: 17, endLine: 17 },
            },
          ],
        };
        const cap: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/definition/capability/fixture-cap',
          system: 'agent-composition-system',
          kind: 'definition',
          facet: 'capability',
          name: 'fixture-cap',
          displayName: 'fixture-cap',
          discriminator: 'capability',
          source: { path: '.ia/src/bindings.ia', line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        };
        const staleBind: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/binding/execution-binding/fixture-retired-bind',
          system: 'agent-composition-system',
          kind: 'binding',
          facet: 'execution-binding',
          name: 'fixture-retired-bind',
          displayName: 'fixture-retired-bind',
          discriminator: 'execution-binding',
          source: { path: '.ia/src/bindings.ia', line: 8, endLine: 16 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'binding',
              span: { line: 9, endLine: 14 },
              fields: [
                { key: 'kind', value: { kind: 'scalar' as const, text: 'work' }, span: { line: 10, endLine: 10 } },
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 11, endLine: 11 },
                },
                {
                  key: 'work',
                  value: { kind: 'ref' as const, discriminator: 'work-kind', name: 'fixture-wk-v1' },
                  span: { line: 12, endLine: 12 },
                },
                {
                  key: 'target',
                  value: { kind: 'ref' as const, discriminator: 'capability', name: 'fixture-cap' },
                  span: { line: 13, endLine: 13 },
                },
                {
                  key: 'implementation',
                  value: { kind: 'scalar' as const, text: 'capability-v1' },
                  span: { line: 14, endLine: 14 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, ws, wkOld, wkNew, cap, staleBind], wkRegistry, {
          sources: [
            ...inputs,
            { path: '.ia/src/workspace.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/work-kinds.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/bindings.ia', text: '#! ia 1.0\n', location: authoredLoc },
          ],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateWorkBindings(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-WORK-COMPAT',
      () => {
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const wkRegs = new Map(registry.registrations);
        if (!wkRegs.has('work-kind')) {
          wkRegs.set('work-kind', {
            keyword: 'work-kind',
            system: 'workspace-system',
            kind: 'definition',
            category: 'thing',
            facets: ['work-kind'],
            schema: 'work-kind',
            artifactSet: 'product-definition',
            primitive: 'Attention',
            move: 'Observation',
            band: 100,
          });
        }
        const ebReg = registry.registrations.get('execution-binding');
        const ebSchema = ebReg === undefined ? undefined : registry.schemas.get(ebReg.schema);
        const wbSchemas = new Map(registry.schemas);
        if (
          ebReg !== undefined &&
          ebSchema !== undefined &&
          !ebSchema.fields.some((f) => f.section === 'binding' && f.key === 'work')
        ) {
          wbSchemas.set(ebReg.schema, {
            ...ebSchema,
            fields: [
              ...ebSchema.fields,
              {
                section: 'binding',
                key: 'workspace',
                must: false,
                type: 'ref' as const,
                target: 'workspace',
                span: ebSchema.span,
              },
              {
                section: 'binding',
                key: 'work',
                must: false,
                type: 'ref' as const,
                target: 'work-kind',
                span: ebSchema.span,
              },
            ],
          });
        }
        const wkRegistry: FrozenRegistry = { ...registry, registrations: wkRegs, schemas: wbSchemas };
        const ws: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/workspace/fixture-owner',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'workspace',
          name: 'fixture-owner',
          displayName: 'fixture-owner',
          discriminator: 'workspace',
          source: { path: '.ia/src/workspace.ia', line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        };
        const wk: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/work-kind/fixture-wk',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'work-kind',
          name: 'fixture-wk',
          displayName: 'fixture-wk',
          discriminator: 'work-kind',
          source: { path: '.ia/src/work-kinds.ia', line: 2, endLine: 12 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'owner',
              span: { line: 3, endLine: 5 },
              fields: [
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 4, endLine: 4 },
                },
                {
                  key: 'local-id',
                  value: { kind: 'scalar' as const, text: 'schema-edit' },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
            {
              name: 'knowledge',
              span: { line: 6, endLine: 8 },
              fields: [
                {
                  key: 'reads',
                  value: { kind: 'list' as const, items: [{ kind: 'scalar' as const, text: 'schema' }] },
                  span: { line: 7, endLine: 7 },
                },
                {
                  key: 'keeps',
                  value: { kind: 'list' as const, items: [{ kind: 'scalar' as const, text: 'schema' }] },
                  span: { line: 8, endLine: 8 },
                },
              ],
            },
            {
              name: 'delivery',
              span: { line: 9, endLine: 11 },
              fields: [
                {
                  key: 'words',
                  value: { kind: 'list' as const, items: [{ kind: 'scalar' as const, text: 'schema' }] },
                  span: { line: 10, endLine: 10 },
                },
              ],
            },
          ],
        };
        const cap: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/definition/capability/fixture-cap-mismatch',
          system: 'agent-composition-system',
          kind: 'definition',
          facet: 'capability',
          name: 'fixture-cap-mismatch',
          displayName: 'fixture-cap-mismatch',
          discriminator: 'capability',
          source: { path: '.ia/src/bindings.ia', line: 2, endLine: 8 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'serves',
              span: { line: 3, endLine: 6 },
              fields: [
                {
                  key: 'transforms',
                  value: { kind: 'string' as const, text: 'Produce different word.' },
                  span: { line: 4, endLine: 4 },
                },
                {
                  key: 'produces-words',
                  value: { kind: 'list' as const, items: [{ kind: 'scalar' as const, text: 'system' }] },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
          ],
        };
        const bind: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/binding/execution-binding/fixture-compat-bind',
          system: 'agent-composition-system',
          kind: 'binding',
          facet: 'execution-binding',
          name: 'fixture-compat-bind',
          displayName: 'fixture-compat-bind',
          discriminator: 'execution-binding',
          source: { path: '.ia/src/bindings.ia', line: 10, endLine: 18 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'binding',
              span: { line: 11, endLine: 16 },
              fields: [
                { key: 'kind', value: { kind: 'scalar' as const, text: 'work' }, span: { line: 12, endLine: 12 } },
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 13, endLine: 13 },
                },
                {
                  key: 'work',
                  value: { kind: 'ref' as const, discriminator: 'work-kind', name: 'fixture-wk' },
                  span: { line: 14, endLine: 14 },
                },
                {
                  key: 'target',
                  value: { kind: 'ref' as const, discriminator: 'capability', name: 'fixture-cap-mismatch' },
                  span: { line: 15, endLine: 15 },
                },
                {
                  key: 'implementation',
                  value: { kind: 'scalar' as const, text: 'capability-v1' },
                  span: { line: 16, endLine: 16 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, ws, wk, cap, bind], wkRegistry, {
          sources: [
            ...inputs,
            { path: '.ia/src/workspace.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/work-kinds.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/bindings.ia', text: '#! ia 1.0\n', location: authoredLoc },
          ],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateWorkCompatibility(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-WORK-COMPAT-UNCHECKED',
      () => {
        const authoredLoc = {
          placement: { kind: 'authored' as const, band: 100 as const, reach: '' },
          provenance: 'workspace' as const,
        };
        const wkRegs = new Map(registry.registrations);
        if (!wkRegs.has('work-kind')) {
          wkRegs.set('work-kind', {
            keyword: 'work-kind',
            system: 'workspace-system',
            kind: 'definition',
            category: 'thing',
            facets: ['work-kind'],
            schema: 'work-kind',
            artifactSet: 'product-definition',
            primitive: 'Attention',
            move: 'Observation',
            band: 100,
          });
        }
        const ebReg = registry.registrations.get('execution-binding');
        const ebSchema = ebReg === undefined ? undefined : registry.schemas.get(ebReg.schema);
        const wbSchemas = new Map(registry.schemas);
        if (
          ebReg !== undefined &&
          ebSchema !== undefined &&
          !ebSchema.fields.some((f) => f.section === 'binding' && f.key === 'work')
        ) {
          wbSchemas.set(ebReg.schema, {
            ...ebSchema,
            fields: [
              ...ebSchema.fields,
              {
                section: 'binding',
                key: 'workspace',
                must: false,
                type: 'ref' as const,
                target: 'workspace',
                span: ebSchema.span,
              },
              {
                section: 'binding',
                key: 'work',
                must: false,
                type: 'ref' as const,
                target: 'work-kind',
                span: ebSchema.span,
              },
            ],
          });
        }
        const wkRegistry: FrozenRegistry = { ...registry, registrations: wkRegs, schemas: wbSchemas };
        const ws: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/workspace/fixture-owner',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'workspace',
          name: 'fixture-owner',
          displayName: 'fixture-owner',
          discriminator: 'workspace',
          source: { path: '.ia/src/workspace.ia', line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        };
        const wk: CompiledRecord = {
          ...agent,
          identity: 'workspace-system/definition/work-kind/fixture-wk',
          system: 'workspace-system',
          kind: 'definition',
          facet: 'work-kind',
          name: 'fixture-wk',
          displayName: 'fixture-wk',
          discriminator: 'work-kind',
          source: { path: '.ia/src/work-kinds.ia', line: 2, endLine: 8 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'owner',
              span: { line: 3, endLine: 5 },
              fields: [
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 4, endLine: 4 },
                },
                {
                  key: 'local-id',
                  value: { kind: 'scalar' as const, text: 'schema-edit' },
                  span: { line: 5, endLine: 5 },
                },
              ],
            },
          ],
        };
        const capNoServes: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/definition/capability/fixture-cap-legacy',
          system: 'agent-composition-system',
          kind: 'definition',
          facet: 'capability',
          name: 'fixture-cap-legacy',
          displayName: 'fixture-cap-legacy',
          discriminator: 'capability',
          source: { path: '.ia/src/bindings.ia', line: 2, endLine: 6 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [],
        };
        const bind: CompiledRecord = {
          ...agent,
          identity: 'agent-composition-system/binding/execution-binding/fixture-unchecked-bind',
          system: 'agent-composition-system',
          kind: 'binding',
          facet: 'execution-binding',
          name: 'fixture-unchecked-bind',
          displayName: 'fixture-unchecked-bind',
          discriminator: 'execution-binding',
          source: { path: '.ia/src/bindings.ia', line: 8, endLine: 16 },
          placement: authoredLoc.placement,
          provenance: authoredLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'binding',
              span: { line: 9, endLine: 14 },
              fields: [
                { key: 'kind', value: { kind: 'scalar' as const, text: 'work' }, span: { line: 10, endLine: 10 } },
                {
                  key: 'workspace',
                  value: { kind: 'ref' as const, discriminator: 'workspace', name: 'fixture-owner' },
                  span: { line: 11, endLine: 11 },
                },
                {
                  key: 'work',
                  value: { kind: 'ref' as const, discriminator: 'work-kind', name: 'fixture-wk' },
                  span: { line: 12, endLine: 12 },
                },
                {
                  key: 'target',
                  value: { kind: 'ref' as const, discriminator: 'capability', name: 'fixture-cap-legacy' },
                  span: { line: 13, endLine: 13 },
                },
                {
                  key: 'implementation',
                  value: { kind: 'scalar' as const, text: 'capability-v1' },
                  span: { line: 14, endLine: 14 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, ws, wk, capNoServes, bind], wkRegistry, {
          sources: [
            ...inputs,
            { path: '.ia/src/workspace.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/work-kinds.ia', text: '#! ia 1.0\n', location: authoredLoc },
            { path: '.ia/src/bindings.ia', text: '#! ia 1.0\n', location: authoredLoc },
          ],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateWorkCompatibility(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-KIT-RULE-CONFLICT',
      () => {
        const installedLoc = {
          placement: { kind: 'adopted' as const, band: 90 as const, reach: '' },
          provenance: 'methodology' as const,
        };
        const sysLaw: CompiledRecord = {
          ...law,
          identity: 'governance-system/governance/law/fixture-sys-blocking',
          name: 'fixture-sys-blocking',
          displayName: 'fixture-sys-blocking',
          source: { path: '.ia/src/systems/governance-system/records/sys.ia', line: 2, endLine: 10 },
          placement: installedLoc.placement,
          provenance: installedLoc.provenance,
          edges: [],
          sections: [
            {
              name: 'governance',
              span: { line: 3, endLine: 5 },
              fields: [
                {
                  key: 'severity',
                  value: { kind: 'scalar' as const, text: 'blocking' },
                  span: { line: 4, endLine: 4 },
                },
              ],
            },
          ],
        };
        const kitWeak: CompiledRecord = {
          ...law,
          identity: 'governance-system/governance/law/fixture-kit-weaken',
          name: 'fixture-kit-weaken',
          displayName: 'fixture-kit-weaken',
          source: {
            path: `.ia/distributions/store/${'a'.repeat(64)}/.ia/src/systems/demo-kit/records/rules.ia`,
            line: 2,
            endLine: 12,
          },
          placement: installedLoc.placement,
          provenance: installedLoc.provenance,
          edges: [
            {
              predicate: 'cite',
              direction: 'out',
              spelling: 'cites',
              reference: { kind: 'ref', discriminator: 'law', name: 'fixture-sys-blocking' },
              target: sysLaw.identity,
              span: { line: 10, endLine: 10 },
            },
          ],
          sections: [
            {
              name: 'governance',
              span: { line: 3, endLine: 5 },
              fields: [
                {
                  key: 'severity',
                  value: { kind: 'scalar' as const, text: 'advisory' },
                  span: { line: 4, endLine: 4 },
                },
              ],
            },
          ],
        };
        const candidateGraph = load([...records, sysLaw, kitWeak], registry, {
          sources: [
            ...inputs,
            { path: sysLaw.source.path, text: '#! ia 1.0\n', location: installedLoc },
            { path: kitWeak.source.path, text: '#! ia 1.0\n', location: installedLoc },
          ],
          languageVersion: LANGUAGE_VERSION,
          kernelDigest: KERNEL_DIGEST,
          location: '',
        });
        return validateKitRulePrecedence(candidateGraph).flatMap((a) => a.findings);
      },
    ],
    [
      'IA-COMP-FIXTURE-MISMATCH',
      () =>
        runLanguageFixture({
          path: 'fixture.ia',
          clause: 'parser',
          mode: 'fail',
          source: '#! ia 1.0\n',
          diagnostics: [],
        }).assessment.findings,
    ],
  ];
  return Object.freeze(
    examples.map(([code, run, label]): FixtureResult => {
      let observed: readonly Finding[];
      let unexpected = false;
      try {
        observed = run();
      } catch (error) {
        if (error instanceof GraphUsageError)
          observed = [{ code: error.code, path: '', line: 1, severity: 'error', message: error.message }];
        else {
          unexpected = true;
          observed = [
            {
              code: 'IA-COMP-FIXTURE-MISMATCH',
              path: '',
              line: 1,
              severity: 'error',
              message: `Boundary fixture threw: ${error instanceof Error ? error.message : String(error)}`,
            },
          ];
        }
      }
      const findings: Finding[] =
        !unexpected && observed.some((d) => d.code === code)
          ? []
          : [
              {
                code: 'IA-COMP-FIXTURE-MISMATCH',
                path: '',
                line: 1,
                severity: 'error',
                message: `${code} boundary fixture produced ${observed.map((d) => `${d.code}: ${d.message}`).join(', ')}`,
              },
            ];
      return Object.freeze({
        assessment: assess('COMP-FIXTURES', `boundary/${code}${label === undefined ? '' : `/${label}`}`, findings),
        observedCodes: Object.freeze([...new Set(observed.map((d) => d.code))].sort()),
      });
    }),
  );
}
