import { describe, expect, it } from 'vitest';
import {
  AXES,
  BAND_OF,
  BANDS,
  CARDINALITIES,
  CATEGORIES,
  INVERSE_OF,
  KINDS,
  MOVES,
  PHASES,
  PLACEMENT_KINDS,
  PREDICATE_PAIRS,
  PREDICATES,
  PRIMITIVES,
  PROVENANCES,
  SEVERITIES,
  TEXT_FORMS,
  VALUE_TYPES,
  classifyEvidenceAttribution,
  fieldTypeOf,
  isTextForm,
  isBand,
  isCardinality,
  isCategory,
  isKind,
  isPredicate,
  isProvenance,
  isValueType,
} from '../src/taxonomy.js';

describe('taxonomy embed', () => {
  it('holds the closed axes at their known sizes, each without duplicates', () => {
    const sizes: [readonly unknown[], number][] = [
      [KINDS, 7],
      [CATEGORIES, 15],
      [PREDICATE_PAIRS, 18],
      [PREDICATES, 18],
      [PHASES, 4],
      [PRIMITIVES, 6],
      [MOVES, 5],
      [AXES, 9],
      [SEVERITIES, 3],
      [PROVENANCES, 4],
      [BANDS, 5],
      [PLACEMENT_KINDS, 5],
      [VALUE_TYPES, 6],
      [CARDINALITIES, 3],
    ];
    for (const [set, size] of sizes) {
      expect(set).toHaveLength(size);
      expect(new Set(set.map((x) => JSON.stringify(x))).size).toBe(size);
    }
    const inverses = PREDICATE_PAIRS.map((p) => p[1]);
    expect(new Set(inverses).size).toBe(18);
    expect(inverses.some((i) => (PREDICATES as readonly string[]).includes(i))).toBe(false);
  });

  it('spells the kinds, phases, primitives and moves the specs name', () => {
    expect(KINDS).toEqual(['governance', 'contract', 'definition', 'template', 'check', 'policy', 'binding']);
    expect(PHASES).toEqual(['orient', 'plan', 'act', 'learn']);
    expect(PRIMITIVES).toEqual(['Memory', 'Attention', 'Inference', 'Decision', 'Escalation', 'Learning']);
    expect(MOVES).toEqual(['Observation', 'Execution', 'Delegation', 'Synthesis', 'Verification']);
    expect(INVERSE_OF.get('govern')).toBe('governed-by');
    expect(INVERSE_OF.get('record-lineage-from')).toBe('lineage-recorded-by');
  });

  it('maps every placement kind to a band and answers membership exactly', () => {
    expect(PLACEMENT_KINDS.map((k) => BAND_OF[k])).toEqual([100, 90, 50, 10, 0]);
    // BANDS is the literal tuple the Band type is derived from; it must never drift from the placement mapping.
    expect([...BANDS]).toEqual(PLACEMENT_KINDS.map((k) => BAND_OF[k]));
    expect(isKind('binding')).toBe(true);
    expect(isKind('Binding')).toBe(false);
    expect(isCategory('capability')).toBe(true);
    expect(isCategory('capabilities')).toBe(false);
    expect(isPredicate('cite')).toBe(true);
    expect(isPredicate('cites')).toBe(false);
    expect(isProvenance('workspace')).toBe(true);
    expect(isBand(90)).toBe(true);
    expect(isBand(75)).toBe(false);
    expect(isValueType('ref')).toBe(true);
    expect(isCardinality('one-or-more')).toBe(true);
  });

  it('keeps the text forms a closed language-owned table', () => {
    expect(TEXT_FORMS).toEqual(['iso-date']);
    expect(isTextForm('iso-date')).toBe(true);
    expect(isTextForm('rfc3339')).toBe(false);
  });

  it('reads a field type from words: a value type or list of one', () => {
    expect(fieldTypeOf(['text'])).toBe('text');
    expect(fieldTypeOf(['list', 'of', 'id'])).toBe('list of id');
    expect(fieldTypeOf(['list', 'of', 'lists'])).toBeUndefined();
    expect(fieldTypeOf(['string'])).toBeUndefined();
    expect(fieldTypeOf([])).toBeUndefined();
  });

  it('classifies evidence attribution across spelling variants without collapsing distinct qualified namespaces', () => {
    // Self-attribution spellings (short name, @agent prefix, extra whitespace, case, canonical identity, actor fallback)
    const selfCases: readonly [string, Parameters<typeof classifyEvidenceAttribution>[0]][] = [
      [
        'short owner vs full canonical evaluator',
        { owners: ['author-agent'], ownerAgents: [], evaluator: 'agent-system/binding/agent/author-agent' },
      ],
      [
        '@agent owner vs full canonical evaluator',
        { owners: ['@agent author-agent'], ownerAgents: [], evaluator: 'agent-system/binding/agent/author-agent' },
      ],
      [
        '@agent owner vs short evaluator',
        { owners: ['@agent author-agent'], ownerAgents: [], evaluator: 'author-agent' },
      ],
      [
        'full canonical owner vs short evaluator',
        { owners: ['agent-system/binding/agent/author-agent'], ownerAgents: [], evaluator: 'author-agent' },
      ],
      [
        'owner-agent vs @agent with double space',
        { owners: [], ownerAgents: ['agent-system/binding/agent/author-agent'], evaluator: '@agent  author-agent' },
      ],
      [
        'owner-agent vs @agent with canonical identity',
        {
          owners: [],
          ownerAgents: ['agent-system/binding/agent/author-agent'],
          evaluator: '@agent AGENT-SYSTEM/BINDING/AGENT/AUTHOR-AGENT',
        },
      ],
      [
        'blank evaluator falling back to matching actor',
        { owners: ['Leo'], ownerAgents: [], evaluator: '   ', actor: 'leo' },
      ],
    ];
    for (const [label, input] of selfCases) {
      expect(classifyEvidenceAttribution(input), label).toBe('self');
    }

    // Distinct qualified agents/teams sharing only the trailing segment must stay independent ('other')
    const crossNamespaceCases: readonly [string, Parameters<typeof classifyEvidenceAttribution>[0]][] = [
      [
        'agent-system vs sales-system reviewer',
        {
          owners: [],
          ownerAgents: ['agent-system/binding/agent/reviewer'],
          evaluator: 'sales-system/binding/agent/reviewer',
        },
      ],
      [
        'acme/platform vs globex/platform',
        { owners: ['acme/platform'], ownerAgents: [], evaluator: 'globex/platform' },
      ],
      ['payments/ana vs sales/ana', { owners: ['payments/ana'], ownerAgents: [], evaluator: 'sales/ana' }],
      [
        'distinct independent evaluator',
        { owners: ['Leo'], ownerAgents: ['agent-system/binding/agent/author-agent'], evaluator: 'ia-compliance@1.1.0' },
      ],
    ];
    for (const [label, input] of crossNamespaceCases) {
      expect(classifyEvidenceAttribution(input), label).toBe('other');
    }

    // Unknown cases: blank evaluator with non-matching actor, unresolved owner-agent, or unowned record
    expect(classifyEvidenceAttribution({ owners: ['Leo'], ownerAgents: [], evaluator: '  ', actor: 'bob' })).toBe(
      'unknown',
    );
    expect(
      classifyEvidenceAttribution({
        owners: ['Leo'],
        ownerAgents: [],
        hasUnresolvedOwnerAgent: true,
        evaluator: 'ia-compliance@1.1.0',
      }),
    ).toBe('unknown');
    expect(classifyEvidenceAttribution({ owners: [], ownerAgents: [], evaluator: 'ia-compliance@1.1.0' })).toBe(
      'unknown',
    );
  });
});
