import { describe, expect, it } from 'vitest';
import { gapsOn, languageFloor, rangeFloor, usageOf } from '../src/distribution/index.js';
import type { BaseCatalogue, CatalogueWord, CompatIndex } from '../src/distribution/index.js';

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
  type Source = { path: string; text: string; unit?: string; owns?: boolean };
  const own = (word: string, schema: string, declares: string | null): Source[] => [
    {
      path: 'kit/system.ia',
      text: [
        '#! ia 1.0',
        '',
        '@system notes',
        '  provider "local"',
        '  version "0.1.0"',
        '  describes "The notes of one workspace."',
        '  discriminators',
        `    ${word} lowers to definition`,
        '      category representation',
        `      facets [${word}]`,
        `      schema @schema ${schema}`,
        '',
      ].join('\n'),
    },
    ...(declares === null
      ? []
      : [
          {
            path: `kit/schemas/${declares}.schema.ia`,
            text: [
              '#! ia 1.0',
              '',
              `@schema ${declares}`,
              '  lowers to definition',
              '  sections',
              '    must have meaning',
              '    closed',
              '  fields',
              '    must have meaning.says as text',
              '',
            ].join('\n'),
          },
        ]),
  ];
  /** A record the sources' own schema admits and every base's `observation` refuses: it has no `evidence`. */
  const bare = {
    path: 'kit/records/sample.ia',
    text: ['#! ia 1.0', '', '@observation sample', '  meaning', '    says "x"', ''].join('\n'),
  };

  it('a word the sources register with a schema they declare is theirs, whatever a base registers', () => {
    // Admission reads that word and schema in place of a base's, so no base's schema judges the record.
    const pair = usageOf([...own('observation', 'observation', 'observation'), bare]);
    expect(languageFloor(pair, index)).toEqual({ floor: '3.0.0', newest: '3.2.0', gaps: [] });
    // A base that adds the word later changes nothing either: the record is read on the bases before it too.
    const late: CompatIndex = {
      ...index,
      bases: [base('3.0.0', { contract }), base('3.1.0', { observation: observation(), contract })],
    };
    expect(languageFloor(pair, late)).toEqual({ floor: '3.0.0', newest: '3.1.0', gaps: [] });
    // The sources' other records are still measured.
    const mixed = usageOf([
      ...own('observation', 'observation', 'observation'),
      bare,
      {
        path: 'kit/records/terms.ia',
        text: ['#! ia 1.0', '', '@contract terms', '  meaning', '    says "x"', ''].join('\n'),
      },
    ]);
    expect(languageFloor(mixed, index)).toEqual({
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
    // The schema need not be named like the word: the registration names it, and the sources declare it.
    expect(languageFloor(usageOf([...own('observation', 'note', 'note'), bare]), index)).toEqual({
      floor: '3.0.0',
      newest: '3.2.0',
      gaps: [],
    });
  });

  /** What `bare` gives when a base's schema judges it. */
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

  it('a word is still measured where its registration or its schema is not the sources to give', () => {
    // The word with no schema of the sources' own: the registration reads a base's schema.
    expect(languageFloor(usageOf([...own('observation', 'observation', null), bare]), index)).toEqual(measured);
    // A schema of that name under another word, and one that no registration names: the sources do not register the
    // word, so a base's registration reads the record.
    expect(languageFloor(usageOf([...own('note', 'observation', 'observation'), bare]), index)).toEqual(measured);
    expect(languageFloor(usageOf([...own('note', 'note', 'observation'), bare]), index)).toEqual(measured);
    // The registration, the schema or both, in a source that does not own what it declares: a floor of the sources'
    // own, which a base is read above.
    const [system, schema] = own('observation', 'observation', 'observation') as [Source, Source];
    for (const held of [
      [{ ...system, owns: false }, schema],
      [system, { ...schema, owns: false }],
      [
        { ...system, owns: false },
        { ...schema, owns: false },
      ],
    ])
      expect(languageFloor(usageOf([...held, bare]), index), JSON.stringify(held.map((s) => s.owns ?? true))).toEqual(
        measured,
      );
    // Such a source's records are read like any other: one of the sources' own word is left to them, and one of a
    // base's word is measured.
    expect(
      languageFloor(usageOf([...own('observation', 'observation', 'observation'), { ...bare, owns: false }]), index),
    ).toEqual({ floor: '3.0.0', newest: '3.2.0', gaps: [] });
    expect(
      languageFloor(
        usageOf([
          {
            path: 'kit/floor/terms.ia',
            text: ['#! ia 1.0', '', '@contract terms', '  meaning', '    says "x"', ''].join('\n'),
            owns: false,
          },
        ]),
        index,
      ).gaps,
    ).toEqual([
      expect.objectContaining({ source: 'kit/floor/terms.ia', kind: 'required-field', key: 'contract.head.version' }),
    ]);
  });

  it('measured for a release, a record is left to a registration and a schema of its own unit only', () => {
    // A package ships whole units. The three in one unit ship together or not at all; a record whose unit holds only
    // one of the two, or neither, can ship without them, and then a base's schema judges it.
    const [system, schema] = own('observation', 'observation', 'observation') as [Source, Source];
    const left = { floor: '3.0.0', newest: '3.2.0', gaps: [] };
    const [A, B] = ['kit/systems/a', 'kit/systems/b'];
    const at = (source: Source, unit: string | undefined): Source =>
      unit === undefined ? source : { ...source, unit };
    const read = (registers: string | undefined, declares: string | undefined, holds: string | undefined) =>
      languageFloor(usageOf([at(system, registers), at(schema, declares), at(bare, holds)]), index);
    expect(read(A, A, A)).toEqual(left);
    for (const [registers, declares] of [
      [B, B],
      [A, B],
      [B, A],
      [undefined, undefined],
      [A, undefined],
      [undefined, A],
    ])
      expect(read(registers, declares, A), `${registers} ${declares}`).toEqual(measured);
    // A record whose source names no unit goes where every source goes, so it is left to a registration and a schema
    // declared anywhere among the sources, in one unit, in two or in none.
    for (const [registers, declares] of [
      [A, A],
      [A, B],
      [A, undefined],
      [undefined, undefined],
    ])
      expect(read(registers, declares, undefined), `${registers} ${declares}`).toEqual(left);
    // A source that does not own what it declares gives nothing inside a unit either.
    expect(languageFloor(usageOf([{ ...at(system, A), owns: false }, at(schema, A), at(bare, A)]), index)).toEqual(
      measured,
    );
    // The other records of the unit are still measured.
    const terms = {
      path: 'kit/systems/a/records/terms.ia',
      text: ['#! ia 1.0', '', '@contract terms', '  meaning', '    says "x"', ''].join('\n'),
      unit: A,
    };
    expect(languageFloor(usageOf([at(system, A), at(schema, A), at(bare, A), terms]), index).gaps).toEqual([
      expect.objectContaining({ source: terms.path, kind: 'required-field', key: 'contract.head.version' }),
    ]);
  });

  it('a word is still measured where the sources declare a schema other than the one its registration names', () => {
    // The registration names `@schema observation` and the sources declare `@schema note` alone. A schema of their own
    // that the registration does not name gives nothing: the registration still reads a base's schema.
    const other = own('observation', 'observation', 'note');
    expect(languageFloor(usageOf([...other, bare]), index)).toEqual(measured);
    // Measured for a release it is the same, with the registration, that schema and the record in one unit.
    const unit = 'kit/systems/a';
    expect(languageFloor(usageOf([...other, bare].map((source) => ({ ...source, unit }))), index)).toEqual(measured);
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
