import { describe, expect, it } from 'vitest';
import { declaredWords, gapsOn, languageFloor, rangeFloor, usageOf } from '../src/distribution/index.js';
import type { BaseCatalogue, CatalogueWord, CompatIndex, UsageSource } from '../src/distribution/index.js';

const observation = (extra: CatalogueWord['fields'] = [], origin: string[] = ['check', 'manual']): CatalogueWord => ({
  closed: true,
  sections: [
    { name: 'meaning', required: true },
    { name: 'evidence', required: true },
    { name: 'relationships', required: false },
  ],
  fields: [
    { path: 'meaning.says', type: 'text', required: true },
    { path: 'evidence.origin', type: 'id', required: true, values: origin },
    { path: 'evidence.subject', type: 'ref', required: false, target: 'contract' },
    ...extra,
  ],
  edges: [],
});
const contract: CatalogueWord = {
  closed: true,
  sections: [{ name: 'meaning', required: true }],
  fields: [
    { path: 'head.version', type: 'text', required: true },
    { path: 'meaning.says', type: 'text', required: true },
  ],
  edges: [],
};
const base = (version: string, words: Record<string, CatalogueWord>): BaseCatalogue => ({
  version,
  archive: version.replaceAll('.', '').padStart(64, '0'),
  engine: '^0.1.1',
  language: ['1.0'],
  languageRecord: '0'.repeat(64),
  words,
});
const label = { path: 'evidence.label', type: 'text', required: false };
/** 3.0.0; 3.1.0 adds the optional `evidence.label`; 3.2.0 changes only labels, so its words equal 3.1.0's. */
const index: CompatIndex = {
  format: 'ia.language-compat.v1',
  id: 'inventarch/language',
  major: 3,
  bases: [
    base('3.0.0', { observation: observation(), contract }),
    base('3.1.0', { observation: observation([label]), contract }),
    base('3.2.0', { observation: observation([label]), contract }),
  ],
};
const record = (evidence: string[], name = 'sample'): string =>
  ['#! ia 1.0', '', `@observation ${name}`, '  meaning', '    says "x"', '  evidence', ...evidence, ''].join('\n');
const source = (text: string, path = 'kit/records/sample.ia') => [{ path, text }];

describe('languageFloor', () => {
  it('floor uses the highest base introducing a used field', () => {
    const result = languageFloor(usageOf(source(record(['    origin check', '    label "a label"']))), index);
    expect(result.floor).toBe('3.1.0');
    expect(result.newest).toBe('3.2.0');
    expect(result.gaps).toEqual([
      {
        base: '3.0.0',
        source: 'kit/records/sample.ia',
        record: 'sample',
        word: 'observation',
        kind: 'field',
        key: 'observation.evidence.label',
      },
    ]);
  });

  it('a record using nothing new gets the lowest base', () => {
    const result = languageFloor(usageOf(source(record(['    origin check']))), index);
    expect(result).toEqual({ floor: '3.0.0', newest: '3.2.0', gaps: [] });
  });

  it("an id value outside a base's values is a gap", () => {
    const widened: CompatIndex = {
      ...index,
      bases: [
        base('3.0.0', { observation: observation([], ['check']) }),
        base('3.1.0', { observation: observation([], ['check', 'manual']) }),
      ],
    };
    const usage = usageOf(source(record(['    origin manual'])));
    const result = languageFloor(usage, widened);
    expect(result.floor).toBe('3.1.0');
    expect(result.gaps).toEqual([
      expect.objectContaining({ base: '3.0.0', kind: 'value', key: 'observation.evidence.origin=manual' }),
    ]);
    expect(gapsOn(usage, widened.bases[1]!, widened)).toEqual([]);
  });

  it("a text value outside a base's form is a form gap", () => {
    const when = (form?: string): CatalogueWord['fields'] => [
      { path: 'evidence.when', type: 'text', required: false, ...(form ? { form } : {}) },
    ];
    // 3.0.0 requires an ISO date; 3.1.0 drops the form.
    const relaxed: CompatIndex = {
      ...index,
      bases: [
        base('3.0.0', { observation: observation(when('iso-date')) }),
        base('3.1.0', { observation: observation(when()) }),
      ],
    };
    const loose = usageOf(source(record(['    origin check', '    when "next week"'])));
    const result = languageFloor(loose, relaxed);
    expect(result.floor).toBe('3.1.0');
    expect(result.gaps).toEqual([
      expect.objectContaining({ base: '3.0.0', kind: 'form', key: 'observation.evidence.when=next week' }),
    ]);
    const dated = usageOf(source(record(['    origin check', '    when "2026-11-10"'])));
    expect(languageFloor(dated, relaxed)).toEqual({ floor: '3.0.0', newest: '3.1.0', gaps: [] });
  });

  it('a value of the wrong type or reference target is a type gap', () => {
    const usage = usageOf(source(record(['    origin check', '    subject @observation other'])));
    expect(gapsOn(usage, index.bases[0]!, index)).toEqual([
      expect.objectContaining({ kind: 'type', key: 'observation.evidence.subject' }),
    ]);
    const quoted = usageOf(source(record(['    origin check', '    subject "not a reference"'])));
    expect(gapsOn(quoted, index.bases[0]!, index)).toEqual([
      expect.objectContaining({ kind: 'type', key: 'observation.evidence.subject' }),
    ]);
  });

  it('a field newly required in a base is a gap for records that lack it', () => {
    const required: CompatIndex = {
      ...index,
      bases: [
        base('3.0.0', { observation: observation() }),
        base('3.1.0', { observation: observation([{ ...label, required: true }]) }),
      ],
    };
    const result = languageFloor(usageOf(source(record(['    origin check']))), required);
    expect(result.floor).toBeNull();
    expect(result.newest).toBe('3.1.0');
    expect(result.gaps).toEqual([
      expect.objectContaining({ base: '3.1.0', kind: 'required-field', key: 'observation.evidence.label' }),
    ]);
  });

  it('a section unknown to a closed schema, and a missing required section, are gaps', () => {
    const sectioned: CompatIndex = {
      ...index,
      bases: [
        base('3.0.0', { observation: observation() }),
        base('3.1.0', {
          observation: {
            ...observation(),
            sections: [...observation().sections, { name: 'retention', required: false }],
          },
        }),
      ],
    };
    const usage = usageOf(source(record(['    origin check', '  retention'])));
    expect(languageFloor(usage, sectioned)).toEqual({
      floor: '3.1.0',
      newest: '3.1.0',
      gaps: [expect.objectContaining({ base: '3.0.0', kind: 'section', key: 'observation.retention' })],
    });
    const bare = usageOf(source(['#! ia 1.0', '', '@observation bare', '  meaning', '    says "x"', ''].join('\n')));
    expect(gapsOn(bare, index.bases[0]!, index)).toEqual([
      expect.objectContaining({ kind: 'required-section', key: 'observation.evidence' }),
    ]);
  });

  it('head fields are read under head.<key>; the head stays open', () => {
    const text = [
      '#! ia 1.0',
      '',
      '@contract sample',
      '  version "1.0"',
      '  owner "someone"',
      '  meaning',
      '    says "x"',
      '',
    ];
    expect(gapsOn(usageOf(source(text.join('\n'))), index.bases[0]!, index)).toEqual([]);
    const missing = text.filter((line) => !line.includes('version'));
    expect(gapsOn(usageOf(source(missing.join('\n'))), index.bases[0]!, index)).toEqual([
      expect.objectContaining({ kind: 'required-field', key: 'contract.head.version' }),
    ]);
  });

  it('a word missing from a base that another base has is a word gap', () => {
    const late: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { observation: observation() }), base('3.1.0', { observation: observation(), contract })],
    };
    const text = ['#! ia 1.0', '', '@contract sample', '  version "1.0"', '  meaning', '    says "x"', ''].join('\n');
    expect(languageFloor(usageOf(source(text)), late)).toEqual({
      floor: '3.1.0',
      newest: '3.1.0',
      gaps: [
        {
          base: '3.0.0',
          source: 'kit/records/sample.ia',
          record: 'sample',
          word: 'contract',
          kind: 'word',
          key: 'contract',
        },
      ],
    });
  });

  it("words in no base are the kit's own and ignored", () => {
    const text = ['#! ia 1.0', '', '@recipe soup', '  ingredients', '    salt "a pinch"', ''].join('\n');
    expect(languageFloor(usageOf(source(text)), index)).toEqual({ floor: '3.0.0', newest: '3.2.0', gaps: [] });
  });

  /** A system of the sources' own that registers `word` with `@schema <schema>`, and their own `@schema <declares>`. */
  const doc = (path: string, lines: readonly string[]): UsageSource => ({
    path,
    text: ['#! ia 1.0', '', ...lines, ''].join('\n'),
  });
  const system = (word: string, schemas: readonly string[] = [word], path = 'kit/system.ia'): UsageSource =>
    doc(path, [
      '@system notes',
      '  provider "local"',
      '  version "0.1.0"',
      '  describes "The notes of one workspace."',
      '  discriminators',
      `    ${word} lowers to definition`,
      '      category representation',
      `      facets [${word}]`,
      ...schemas.map((name) => `      schema @schema ${name}`),
    ]);
  const schemaDoc = (name: string, path = `kit/schemas/${name}.schema.ia`): UsageSource =>
    doc(path, [
      `@schema ${name}`,
      '  lowers to definition',
      '  sections',
      '    must have meaning',
      '    closed',
      '  fields',
      '    must have meaning.says as text',
    ]);
  /** A record the sources' own schema admits and every base's `observation` refuses: it has no `evidence`. */
  const bare = doc('kit/records/sample.ia', ['@observation sample', '  meaning', '    says "x"']);
  const accepted = { floor: '3.0.0', newest: '3.2.0', gaps: [] };
  const measured = {
    floor: null,
    newest: '3.2.0',
    gaps: [
      {
        base: '3.2.0',
        source: 'kit/records/sample.ia',
        record: 'sample',
        word: 'observation',
        kind: 'required-section',
        key: 'observation.evidence',
      },
    ],
  };

  it('has its records read by the schema they declare, whoever registers the word', () => {
    expect(languageFloor(usageOf([bare]), index)).toEqual(measured);
    // Declaring only `@schema observation` replaces the base's schema in `ia validate` too.
    expect(languageFloor(usageOf([schemaDoc('observation'), bare]), index)).toEqual(accepted);
    expect(languageFloor(usageOf([system('observation'), schemaDoc('observation'), bare]), index)).toEqual(accepted);
    // A base that adds the word later changes nothing for a matching local pair.
    const late: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { contract }), base('3.1.0', { observation: observation(), contract })],
    };
    expect(languageFloor(usageOf([system('observation'), schemaDoc('observation'), bare]), late)).toEqual({
      floor: '3.0.0',
      newest: '3.1.0',
      gaps: [],
    });
    // The sources' other records are still measured.
    const terms = doc('kit/records/terms.ia', ['@contract terms', '  meaning', '    says "x"']);
    expect(languageFloor(usageOf([schemaDoc('observation'), bare, terms]), index)).toEqual({
      floor: null,
      newest: '3.2.0',
      gaps: [
        expect.objectContaining({
          source: 'kit/records/terms.ia',
          kind: 'required-field',
          key: 'contract.head.version',
        }),
      ],
    });
  });

  it('checks workspace registration enrollment once against each base (unreferenced and multiple) while letting release units pack', () => {
    // Registering `observation` with `@schema note` leaves a base's `@schema observation` unreferenced
    // (`IA-COMP-SCHEMA-UNREFERENCED`), even when no `@observation` record exists yet.
    expect(languageFloor(usageOf([system('observation', ['note']), schemaDoc('note'), bare]), index)).toEqual({
      floor: null,
      newest: '3.2.0',
      gaps: [
        {
          base: '3.2.0',
          source: 'kit/system.ia',
          record: 'notes',
          word: 'system',
          kind: 'schema-unreferenced',
          key: 'observation:observation',
        },
      ],
    });
    // On a base that does NOT register `work-kind` (3.0.0), a local `work-kind` -> `local-kind` pair passes;
    // once a later base (3.1.0) registers `work-kind`, that base's `@schema work-kind` is left unreferenced —
    // both with and without any `@work-kind` record.
    const workKind: CatalogueWord = {
      closed: true,
      sections: [
        { name: 'meaning', required: true },
        { name: 'owner', required: true },
      ],
      fields: [{ path: 'meaning.says', type: 'text', required: true }],
      edges: [],
    };
    const late: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { contract }), base('3.1.0', { contract, 'work-kind': workKind })],
    };
    const localKind = doc('kit/records/intake.ia', ['@work-kind intake', '  meaning', '    says "x"']);
    for (const sources of [
      [system('work-kind', ['local-kind']), schemaDoc('local-kind')],
      [system('work-kind', ['local-kind']), schemaDoc('local-kind'), localKind],
    ]) {
      const pair = usageOf(sources);
      expect(gapsOn(pair, late.bases[0]!, late)).toEqual([]);
      expect(languageFloor(pair, late)).toEqual({
        floor: null,
        newest: '3.1.0',
        gaps: [
          {
            base: '3.1.0',
            source: 'kit/system.ia',
            record: 'notes',
            word: 'system',
            kind: 'schema-unreferenced',
            key: 'work-kind:work-kind',
          },
        ],
      });
    }
    // Release units (`unit` set, as `ia pack` measures shipped files) skip the workspace-merge enrollment check
    // and report collisions via `declaredWords` instead.
    const unitSources = [system('work-kind', ['local-kind']), schemaDoc('local-kind'), localKind].map((source) => ({
      ...source,
      unit: 'local/kit',
    }));
    expect(languageFloor(usageOf(unitSources), late)).toEqual({
      floor: '3.0.0',
      newest: '3.1.0',
      gaps: [],
    });
    // Reverse case: registering another word `job-kind` with `@schema work-kind` enrolls the base's `@schema work-kind`
    // twice on 3.1.0 (`IA-COMP-SCHEMA-MULTIPLE`), even with no `@job-kind` record yet, while passing on 3.0.0.
    const reverse = usageOf([system('job-kind', ['work-kind']), schemaDoc('work-kind')]);
    expect(gapsOn(reverse, late.bases[0]!, late)).toEqual([]);
    expect(languageFloor(reverse, late)).toEqual({
      floor: null,
      newest: '3.1.0',
      gaps: [
        {
          base: '3.1.0',
          source: 'kit/system.ia',
          record: 'notes',
          word: 'system',
          kind: 'schema-multiple',
          key: 'job-kind:work-kind',
        },
      ],
    });
  });

  it("has its records read by the base's schema when they declare none for it", () => {
    const cases: Record<string, readonly UsageSource[]> = {
      'a registration alone': [system('observation')],
      'a schema with another name': [system('observation'), schemaDoc('note')],
      // An installed base is read above a floor of the sources' own.
      'a schema in their floor': [system('observation'), schemaDoc('observation', '.ia/src/floor/note.ia')],
      // The language refuses these entries, so they register nothing.
      'a registration that names two schemas': [system('observation', ['note', 'other']), schemaDoc('note')],
      'a registration that names a part of one': [system('observation', ['note#part']), schemaDoc('note')],
    };
    for (const [name, sources] of Object.entries(cases))
      expect(languageFloor(usageOf([...sources, bare]), index), name).toEqual(measured);
  });

  it("has its records read by the schema that their registration names, also a base's schema of another word", () => {
    /** Two words with each other's schemas, so each schema is still named once and neither base schema is orphaned. */
    const swapped = [system('observation', ['contract']), system('contract', ['Observation'], 'kit/terms.ia')];
    const evaluate = (...records: UsageSource[]) => languageFloor(usageOf([...swapped, ...records]), index);
    const versioned = doc('kit/records/sample.ia', [
      '@observation sample',
      '  version "1"',
      '  meaning',
      '    says "x"',
    ]);
    const observed = (word: string, ...evidence: string[]): UsageSource =>
      doc('kit/records/terms.ia', [
        `@${word} terms`,
        '  meaning',
        '    says "x"',
        '  evidence',
        '    origin check',
        ...evidence,
      ]);
    expect(evaluate(versioned, observed('contract'))).toEqual(accepted);
    expect(evaluate(observed('contract', '    label "a label"'))).toMatchObject({
      floor: '3.1.0',
      gaps: [{ base: '3.0.0', word: 'contract', kind: 'field', key: 'observation.evidence.label' }],
    });
    expect(evaluate(observed('observation'))).toMatchObject({
      floor: null,
      gaps: [
        { word: 'observation', kind: 'section', key: 'contract.evidence' },
        { word: 'observation', kind: 'required-field', key: 'contract.head.version' },
      ],
    });
    // A word that no base has is measured too, once a base's schema reads it (with `observation` reassigned so
    // `@schema observation` stays enrolled once rather than twice).
    const recipe = system('recipe', ['observation'], 'kit/recipes.ia');
    expect(
      languageFloor(
        usageOf([
          system('observation', ['note']),
          schemaDoc('note'),
          recipe,
          observed('recipe', '    label "a label"'),
        ]),
        index,
      ),
    ).toMatchObject({
      floor: '3.1.0',
      gaps: [{ word: 'recipe', kind: 'field', key: 'observation.evidence.label' }],
    });
  });

  it("has its records read by the public schema's real name when it is built into the language", () => {
    const phase: CatalogueWord = {
      closed: true,
      sections: [
        { name: 'meaning', required: true },
        { name: 'data', required: true },
      ],
      fields: [{ path: 'meaning.says', type: 'text', required: true }],
      edges: [],
    };
    const built = { ...index, bases: [base('3.0.0', { phase }), base('3.1.0', { phase })] };
    const evaluate = (...sources: UsageSource[]) => languageFloor(usageOf(sources), built);
    const dusk = doc('kit/records/dusk.ia', ['@phase dusk', '  meaning', '    says "x"']);
    const lacksData = { floor: null, gaps: [{ word: 'phase', kind: 'required-section', key: 'phase.data' }] };
    expect(evaluate(dusk)).toMatchObject(lacksData);
    expect(evaluate(schemaDoc('phase'), dusk)).toMatchObject(lacksData);
    expect(evaluate(schemaDoc('kernel-phase'), dusk)).toEqual({ floor: '3.0.0', newest: '3.1.0', gaps: [] });
    expect(evaluate(system('phase', ['kernel-phase']), dusk)).toMatchObject({
      floor: null,
      gaps: [{ word: 'phase', kind: 'required-section', key: 'kernel-phase.data' }],
    });
    const moon = doc('kit/records/oak.ia', ['@moon oak', '  meaning', '    says "x"']);
    expect(evaluate(system('moon', ['phase']), moon)).toEqual({ floor: '3.0.0', newest: '3.1.0', gaps: [] });
  });

  it('needs a base that registers it, unless they register it themselves', () => {
    const later: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { contract }), base('3.1.0', { contract, observation: observation() })],
    };
    expect(languageFloor(usageOf([schemaDoc('observation'), bare]), later)).toEqual({
      floor: '3.1.0',
      newest: '3.1.0',
      gaps: [
        {
          base: '3.0.0',
          source: 'kit/records/sample.ia',
          record: 'sample',
          word: 'observation',
          kind: 'word',
          key: 'observation',
        },
      ],
    });
    expect(languageFloor(usageOf([system('observation'), schemaDoc('observation'), bare]), later)).toMatchObject({
      floor: '3.0.0',
      gaps: [],
    });
  });

  it('reads the records of a release only when it ships with them', () => {
    const ships = (entry: UsageSource): UsageSource => ({ ...entry, unit: 'local/kit' });
    const [registration, ownSchema] = [system('observation'), schemaDoc('observation')];
    const evaluate = (...sources: UsageSource[]) => languageFloor(usageOf(sources), index);
    expect(evaluate(ships(registration), ships(ownSchema), ships(bare))).toEqual(accepted);
    expect(evaluate(ships(registration), ownSchema, ships(bare))).toEqual(measured);
    expect(evaluate(registration, ownSchema, ships(bare))).toEqual(measured);
    // A record that stays behind is read as the workspace reads it.
    expect(evaluate(ships(registration), ships(ownSchema), bare)).toEqual(accepted);
  });

  it('lists declaredWords with the file that registers each word, or else its schema', () => {
    const words = declaredWords([
      schemaDoc('observation'),
      system('observation'),
      schemaDoc('Contract'),
      bare,
      system('recipe', ['dish'], 'kit/recipes.ia'),
      schemaDoc('kernel-phase'),
      system('skill', ['skill'], '.ia/src/floor/skill.ia'),
      { path: 'kit/windows.ia', text: system('task').text.replaceAll('\n', '\r\n') },
    ]);
    expect([...words].sort()).toEqual([
      ['contract', 'kit/schemas/Contract.schema.ia'],
      ['observation', 'kit/system.ia'],
      ['phase', 'kit/schemas/kernel-phase.schema.ia'],
      ['recipe', 'kit/recipes.ia'],
      ['task', 'kit/windows.ia'],
    ]);
  });

  it('requires a required field inside an optional section only when that section is present', () => {
    const wsBefore: CatalogueWord = {
      closed: true,
      sections: [{ name: 'meaning', required: true }],
      fields: [{ path: 'meaning.says', type: 'text', required: true }],
      edges: [],
    };
    const wsWithPurpose: CatalogueWord = {
      closed: true,
      sections: [
        { name: 'meaning', required: true },
        { name: 'purpose', required: false },
      ],
      fields: [
        { path: 'meaning.says', type: 'text', required: true },
        { path: 'purpose.says', type: 'text', required: true },
        { path: 'purpose.select-when', type: 'text', required: false },
      ],
      edges: [],
    };
    const purposeIndex: CompatIndex = {
      format: 'ia.language-compat.v1',
      id: 'inventarch/language',
      major: 3,
      bases: [base('3.4.0', { workspace: wsBefore }), base('3.5.0', { workspace: wsWithPurpose })],
    };
    const withoutPurpose = ['#! ia 1.0', '', '@workspace w', '  meaning', '    says "A workspace."', ''].join('\n');
    expect(languageFloor(usageOf(source(withoutPurpose)), purposeIndex)).toEqual({
      floor: '3.4.0',
      newest: '3.5.0',
      gaps: [],
    });
    const withPurpose = [
      '#! ia 1.0',
      '',
      '@workspace w',
      '  meaning',
      '    says "A workspace."',
      '  purpose',
      '    says "Own schemas."',
      '',
    ].join('\n');
    expect(languageFloor(usageOf(source(withPurpose)), purposeIndex)).toEqual({
      floor: '3.5.0',
      newest: '3.5.0',
      gaps: [
        {
          base: '3.4.0',
          source: 'kit/records/sample.ia',
          record: 'w',
          word: 'workspace',
          kind: 'section',
          key: 'workspace.purpose',
        },
      ],
    });
    const missingSays = [
      '#! ia 1.0',
      '',
      '@workspace w',
      '  meaning',
      '    says "A workspace."',
      '  purpose',
      '    select-when "Schema edits."',
      '',
    ].join('\n');
    expect(languageFloor(usageOf(source(missingSays)), purposeIndex)).toEqual({
      floor: null,
      newest: '3.5.0',
      gaps: [
        {
          base: '3.5.0',
          source: 'kit/records/sample.ia',
          record: 'w',
          word: 'workspace',
          kind: 'required-field',
          key: 'workspace.purpose.says',
        },
      ],
    });
  });

  it('CRLF sources give the same result as LF', () => {
    const lf = record(['    origin check', '    label "a label"']);
    const crlf = lf.replaceAll('\n', '\r\n');
    expect(languageFloor(usageOf(source(crlf)), index)).toEqual(languageFloor(usageOf(source(lf)), index));
    expect(languageFloor(usageOf(source(crlf)), index).floor).toBe('3.1.0');
  });

  it('a record with a parse error is a gap, never silently skipped', () => {
    const broken = record(['    origin check', '    label "unterminated']);
    const result = languageFloor(usageOf(source(broken)), index);
    expect(result.floor).toBeNull();
    expect(result.gaps.length).toBeGreaterThan(0);
    expect(result.gaps[0]).toEqual(
      expect.objectContaining({
        base: '3.2.0',
        source: 'kit/records/sample.ia',
        record: 'sample',
        word: 'observation',
        kind: 'parse',
      }),
    );
    expect(result.gaps[0]!.key).toMatch(/^IA-LANG-[A-Z-]+ at line \d+$/);
    const unowned = languageFloor(usageOf(source('@observation sample\n')), index);
    expect(unowned).toEqual({
      floor: null,
      newest: '3.2.0',
      gaps: [
        {
          base: '3.2.0',
          source: 'kit/records/sample.ia',
          record: '',
          word: '',
          kind: 'parse',
          key: 'IA-LANG-PRAGMA-MISSING at line 1',
        },
      ],
    });
  });

  it('usage is independent of source order', () => {
    const a = { path: 'kit/a.ia', text: record(['    origin check', '    label "a"'], 'a') };
    const b = { path: 'kit/b.ia', text: record(['    origin check'], 'b') };
    expect(languageFloor(usageOf([a, b]), index)).toEqual(languageFloor(usageOf([b, a]), index));
  });
});

describe('rangeFloor', () => {
  it('is the lowest version a range admits', () => {
    expect(rangeFloor('^3.2.0')).toBe('3.2.0');
    expect(rangeFloor('>=3.1.0 <4.0.0')).toBe('3.1.0');
    expect(rangeFloor('3.x')).toBe('3.0.0');
    expect(() => rangeFloor('not a range')).toThrow();
  });
});
