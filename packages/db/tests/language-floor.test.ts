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

describe('a word the sources have their own version of', () => {
  const document = (path: string, lines: readonly string[]): UsageSource => ({
    path,
    text: ['#! ia 1.0', '', ...lines, ''].join('\n'),
  });
  /** A system that registers `word`, with one `schema` line for each of `schemas`. */
  const system = (word: string, schemas: readonly string[] = [word], path = 'kit/system.ia'): UsageSource =>
    document(path, [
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
  const schema = (name: string, path = `kit/schemas/${name}.schema.ia`): UsageSource =>
    document(path, [`@schema ${name}`, '  lowers to definition', '  sections', '    must have meaning']);
  /** A record that every base's `observation` refuses: it has no `evidence`. */
  const bare = document('kit/records/sample.ia', ['@observation sample', '  meaning', '    says "x"']);
  const refused = { floor: null, gaps: [{ record: 'sample', kind: 'required-section' }] };
  const accepted = { floor: '3.0.0', newest: '3.2.0', gaps: [] };

  it('has its records read by the schema they declare, whoever registers the word', () => {
    expect(languageFloor(usageOf([bare]), index)).toMatchObject(refused);
    expect(languageFloor(usageOf([schema('observation'), bare]), index)).toEqual(accepted);
    expect(languageFloor(usageOf([system('observation'), schema('observation'), bare]), index)).toEqual(accepted);
    // Their registration says which schema that is, in any case of its letters.
    expect(languageFloor(usageOf([system('observation', ['Contract']), schema('conTract'), bare]), index)).toEqual(
      accepted,
    );
    // The records of other words are still compared with the base.
    const terms = document('kit/records/terms.ia', ['@contract terms', '  meaning', '    says "x"']);
    expect(languageFloor(usageOf([schema('observation'), bare, terms]), index)).toMatchObject({
      floor: null,
      gaps: [{ record: 'terms', kind: 'required-field', key: 'contract.head.version' }],
    });
  });

  it("has its records read by the base's schema when they declare none for it", () => {
    const cases: Record<string, readonly UsageSource[]> = {
      'a registration alone': [system('observation')],
      'a schema with another name': [system('observation'), schema('note')],
      // An installed base is read above a floor of the sources' own.
      'a schema in their floor': [system('observation'), schema('observation', '.ia/src/floor/note.ia')],
      // The language refuses these entries, so they register nothing.
      'a registration that names two schemas': [system('observation', ['note', 'other']), schema('note')],
      'a registration that names a part of one': [system('observation', ['note#part']), schema('note')],
    };
    for (const [name, sources] of Object.entries(cases))
      expect(languageFloor(usageOf([...sources, bare]), index), name).toMatchObject(refused);
  });

  it("has its records read by the schema that their registration names, also a base's schema of another word", () => {
    /** Two words with each other's schemas, so each schema is still named once. */
    const swapped = [system('observation', ['contract']), system('contract', ['Observation'], 'kit/terms.ia')];
    const measured = (...records: UsageSource[]) => languageFloor(usageOf([...swapped, ...records]), index);
    const versioned = document('kit/records/sample.ia', [
      '@observation sample',
      '  version "1"',
      '  meaning',
      '    says "x"',
    ]);
    const observed = (word: string, ...evidence: string[]): UsageSource =>
      document('kit/records/terms.ia', [
        `@${word} terms`,
        '  meaning',
        '    says "x"',
        '  evidence',
        '    origin check',
        ...evidence,
      ]);
    expect(measured(versioned, observed('contract'))).toEqual(accepted);
    expect(measured(observed('contract', '    label "a label"'))).toMatchObject({
      floor: '3.1.0',
      gaps: [{ base: '3.0.0', word: 'contract', kind: 'field', key: 'observation.evidence.label' }],
    });
    // A record that fits the schema of its own word alone is not read.
    expect(measured(observed('observation'))).toMatchObject({
      floor: null,
      gaps: [
        { word: 'observation', kind: 'section', key: 'contract.evidence' },
        { word: 'observation', kind: 'required-field', key: 'contract.head.version' },
      ],
    });
    // A word that no base has is measured too, once a base's schema reads it.
    const recipe = system('recipe', ['observation'], 'kit/recipes.ia');
    expect(languageFloor(usageOf([recipe, observed('recipe', '    label "a label"')]), index)).toMatchObject({
      floor: '3.1.0',
      gaps: [{ word: 'recipe', kind: 'field', key: 'observation.evidence.label' }],
    });
    // A schema that no base has asks nothing of one: another package can give it, and `ia validate` names a missing one.
    expect(languageFloor(usageOf([system('observation', ['note']), bare]), index)).toEqual(accepted);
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
    const measured = (...sources: UsageSource[]) => languageFloor(usageOf(sources), built);
    const dusk = document('kit/records/dusk.ia', ['@phase dusk', '  meaning', '    says "x"']);
    const lacksData = { floor: null, gaps: [{ word: 'phase', kind: 'required-section', key: 'phase.data' }] };
    expect(measured(dusk)).toMatchObject(lacksData);
    expect(measured(schema('phase'), dusk)).toMatchObject(lacksData);
    expect(measured(schema('kernel-phase'), dusk)).toMatchObject({ floor: '3.0.0', gaps: [] });
    // A registration can name the public one, for this word or another.
    expect(measured(system('phase', ['kernel-phase']), dusk)).toMatchObject({
      floor: null,
      gaps: [{ word: 'phase', kind: 'required-section', key: 'kernel-phase.data' }],
    });
    // The public one is not named after the word. Another package can give a schema with that name.
    const moon = document('kit/records/oak.ia', ['@moon oak', '  meaning', '    says "x"']);
    expect(measured(system('moon', ['phase']), moon)).toMatchObject({ floor: '3.0.0', gaps: [] });
  });

  it('needs a base that registers it, unless they register it themselves', () => {
    const later: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { contract }), base('3.1.0', { contract, observation: observation() })],
    };
    expect(languageFloor(usageOf([schema('observation'), bare]), later)).toEqual({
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
    expect(languageFloor(usageOf([system('observation'), schema('observation'), bare]), later)).toMatchObject({
      floor: '3.0.0',
      gaps: [],
    });
    // Their registration alone is not enough on a base that lacks the schema it names.
    const recipe = document('kit/records/dish.ia', [
      '@recipe dish',
      '  meaning',
      '    says "x"',
      '  evidence',
      '    origin check',
    ]);
    expect(languageFloor(usageOf([system('recipe', ['observation']), recipe]), later)).toMatchObject({
      floor: '3.1.0',
      gaps: [{ base: '3.0.0', word: 'recipe', kind: 'word', key: 'observation' }],
    });
  });

  it('reads the records of a release only when it ships with them', () => {
    const ships = (source: UsageSource): UsageSource => ({ ...source, unit: 'local/kit' });
    const [registration, own] = [system('observation'), schema('observation')];
    const measured = (...sources: UsageSource[]) => languageFloor(usageOf(sources), index);
    expect(measured(ships(registration), ships(own), ships(bare))).toEqual(accepted);
    expect(measured(ships(registration), own, ships(bare))).toMatchObject(refused);
    expect(measured(registration, own, ships(bare))).toMatchObject(refused);
    // A record that stays behind is read as the workspace reads it.
    expect(measured(ships(registration), ships(own), bare)).toEqual(accepted);
  });

  it('is listed with the file that registers it, or else the one that declares its schema', () => {
    const words = declaredWords([
      schema('observation'),
      system('observation'),
      schema('Contract'),
      bare,
      system('recipe', ['dish'], 'kit/recipes.ia'),
      schema('kernel-phase'),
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
});

describe('rangeFloor', () => {
  it('is the lowest version a range admits', () => {
    expect(rangeFloor('^3.2.0')).toBe('3.2.0');
    expect(rangeFloor('>=3.1.0 <4.0.0')).toBe('3.1.0');
    expect(rangeFloor('3.x')).toBe('3.0.0');
    expect(() => rangeFloor('not a range')).toThrow();
  });
});
