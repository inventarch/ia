/**
 * The minimum `inventarch/language` base a set of `.ia` sources needs, computed statically from what its records use
 * against the compatibility index (one schema catalogue per published base of the major).
 *
 * A base fails a record where its schema would refuse it: a word the base doesn't register (but another base does), a
 * section or field its closed schema doesn't declare, a section or field it requires that the record lacks, a value
 * outside its closed set or text form, or a value of the wrong type or reference target. Words no base registers are the kit's own
 * and are ignored. So is a record of a word the sources register themselves with a schema that they also declare:
 * admission reads that registration and that schema in place of a base's (the band merge of
 * `packages/language/src/registry/merge.ts`), so no base's schema judges the record. The registration and the schema
 * must go where the record goes. Measured for a release, each source names the unit it ships in (`UsageSource.unit`),
 * and a record is left to a registration and a schema of its own unit only; a source of the sources' own floor never
 * gives either (`UsageSource.owns`). A record that is not left to the sources this way stays measured. The
 * rules mirror compliance's schema admission (`packages/compliance/src/schema.ts`, C04/C04b/W0):
 * the head is open, `cognition` and `activation` are floor grammar, `relationships`/`cognition`/`activation` fields are
 * never ordinary fields, `governance` fields are variants or the `severity` dimension, a contract's `REQ-*` clauses are
 * requirements, and the two floor dialect words (`schema`, `system`) carry no ordinary fields. Relationship edges are
 * not compared: their targets and cardinality need the resolved graph, so only `ia floor --verify` (which validates on
 * each base) proves them. A source that does not parse is a `parse` gap on every base.
 */
import { matchesForm, matchesType } from '@inventarch/compliance';
import { REQUIREMENT_KINDS, isRequirementId, parse } from '@inventarch/language';
import type { CompiledValue, FieldNode, FieldType, RecordNode, TextForm, Value } from '@inventarch/language';
import { compareVersions } from './codec.js';

export interface CatalogueWord {
  closed: boolean;
  sections: { name: string; required: boolean }[];
  /** `values` is an `id` field's closed set, `target` a `ref` field's discriminator, `form` a `text` field's form. */
  fields: { path: string; type: string; required: boolean; values?: string[]; target?: string; form?: string }[];
  /** `target` is the closed kind or discriminator the rule counts, `cardinality` one of `one`, `one-or-more`, `optional`. */
  edges: { predicate: string; direction: 'out' | 'in'; target: string; required: boolean; cardinality: string }[];
}
export interface BaseCatalogue {
  version: string;
  archive: string;
  engine: string;
  language: string[];
  /** sha256 of the base's `records/language.ia`. */
  languageRecord: string;
  words: Record<string, CatalogueWord>;
}
export interface CompatIndex {
  format: 'ia.language-compat.v1';
  id: 'inventarch/language';
  major: number;
  bases: BaseCatalogue[];
}
export interface Gap {
  base: string;
  source: string;
  record: string;
  word: string;
  /** `parse`: the source does not parse; `key` is `<diagnostic code> at line <n>`, and `record`/`word` are '' when no record owns the line. */
  kind: 'word' | 'section' | 'field' | 'value' | 'form' | 'type' | 'required-section' | 'required-field' | 'parse';
  key: string;
}

/** One field line as authored: the words before its value, whether it was `<key> is <value>`, and its value. */
interface UsedField {
  readonly key: string;
  readonly words: readonly string[];
  readonly assertive: boolean;
  readonly value: Value;
}
interface UsedRecord {
  readonly source: string;
  /** The unit of the record's source, when it names one. */
  readonly unit: string | undefined;
  readonly record: string;
  readonly word: string;
  readonly head: readonly UsedField[];
  readonly sections: readonly { readonly name: string; readonly fields: readonly UsedField[] }[];
}
/** A parse error, attributed to the record whose extent holds its line when there is one. */
interface UsedFault {
  readonly source: string;
  readonly record: string;
  readonly word: string;
  readonly key: string;
}
/**
 * One `.ia` source.
 *
 * `unit` names what the source ships in, when the sources are measured for a release: a package ships whole system
 * folders, so the folder is the unit of each source in it. A record of a source that names a unit is left to the
 * sources only when a registration of its word and the schema that registration names are declared in that same unit:
 * they ship with the record, or none of the three ships. A record of a source that names no unit is left to a
 * registration and a schema declared anywhere among the sources: every source goes where the others go, as in a
 * workspace that updates.
 *
 * `owns` is false when what the source declares is not read in a base's place: a source of the sources' own floor,
 * which an installed base is read above. Its records are measured like any other.
 */
export interface UsageSource {
  readonly path: string;
  readonly text: string;
  readonly unit?: string;
  readonly owns?: boolean;
}
declare const opaque: unique symbol;
/** What a set of sources uses, read once and compared with any number of bases. Opaque to callers. */
export type Usage = { readonly [opaque]: true };
interface UsageData {
  readonly records: readonly UsedRecord[];
  readonly faults: readonly UsedFault[];
  /** The words the sources register themselves with a schema that they also declare, in sources that own both. */
  readonly own: ReadonlySet<string>;
  /** For each unit, the words it registers with a schema that the same unit declares, in sources that own both. */
  readonly ownIn: ReadonlyMap<string, ReadonlySet<string>>;
}

const usedField = (field: FieldNode): UsedField => ({
  key: field.key,
  words: field.words,
  assertive: field.assertive === true,
  value: field.value,
});
const fieldsOf = (children: readonly { readonly kind: string }[]): UsedField[] =>
  children.filter((child): child is FieldNode => child.kind === 'field').map(usedField);

/**
 * The words a `@system` registers, each with the schema it names. An entry is a `discriminators` line whose words are
 * `<word> lowers to <kind>`. It gives a registration when exactly one line under it has `schema` as its only word,
 * and that line's value is `@schema <name>` with no fragment. A line with more words, such as `schema other`, is not
 * one of those lines. Any other entry is left out, and nothing else of an entry is read.
 */
function registrationsOf(system: RecordNode): { readonly word: string; readonly schema: string }[] {
  const registrations: { word: string; schema: string }[] = [];
  for (const section of system.sections) {
    if (section.name !== 'discriminators') continue;
    for (const entry of section.children) {
      if (entry.kind !== 'field' || entry.words.length !== 4 || entry.words[1] !== 'lowers' || entry.words[2] !== 'to')
        continue;
      const rows = entry.children.filter(
        (row): row is FieldNode => row.kind === 'field' && row.words.length === 1 && row.words[0] === 'schema',
      );
      const named = rows.length === 1 ? rows[0]!.value : undefined;
      if (named?.kind === 'ref' && named.discriminator === 'schema' && named.fragment === undefined)
        registrations.push({ word: entry.words[0]!, schema: named.name.toLowerCase() });
    }
  }
  return registrations;
}

/** Reads every record (nested ones included) of every source; CRLF and LF read alike. */
export function usageOf(sources: readonly UsageSource[]): Usage {
  const records: UsedRecord[] = [],
    faults: UsedFault[] = [];
  const registered: { readonly word: string; readonly schema: string; readonly unit: string | undefined }[] = [],
    declared: { readonly schema: string; readonly unit: string | undefined }[] = [];
  const ordered = [...sources].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { path, text, unit, owns = true } of ordered) {
    const { ast, diagnostics } = parse(text.replace(/\r\n/g, '\n'), path);
    const visit = (record: RecordNode): void => {
      if (owns && record.discriminator === 'system')
        for (const registration of registrationsOf(record)) registered.push({ ...registration, unit });
      if (owns && record.discriminator === 'schema') declared.push({ schema: record.name.toLowerCase(), unit });
      records.push({
        source: path,
        unit,
        record: record.name,
        word: record.discriminator,
        head: record.head.map(usedField),
        sections: record.sections.map((section) => ({ name: section.name, fields: fieldsOf(section.children) })),
      });
      record.nested.forEach(visit);
    };
    ast.records.forEach(visit);
    for (const diagnostic of diagnostics) {
      if (diagnostic.severity !== 'error') continue;
      // An omitted line lies past its record's parsed span, but inside the attempted record's extent.
      const within = (span: { line: number; endLine: number }): boolean =>
        span.line <= diagnostic.line && diagnostic.line <= span.endLine;
      const extent = ast.syntaxRecordSpans?.find(within);
      const owner = ast.records.find((record) =>
        extent === undefined ? within(record.span) : record.span.line === extent.line,
      );
      faults.push({
        source: path,
        record: owner?.name ?? '',
        word: owner?.discriminator ?? '',
        key: `${diagnostic.code} at line ${diagnostic.line}`,
      });
    }
  }
  const own = new Set<string>(),
    ownIn = new Map<string, Set<string>>();
  for (const { word, schema, unit } of registered) {
    if (declared.some((row) => row.schema === schema)) own.add(word);
    if (unit === undefined || !declared.some((row) => row.schema === schema && row.unit === unit)) continue;
    const words = ownIn.get(unit);
    if (words === undefined) ownIn.set(unit, new Set([word]));
    else words.add(word);
  }
  return { records, faults, own, ownIn } satisfies UsageData as unknown as Usage;
}

/** Floor grammar sections: the language reads their children itself, so they never hold ordinary fields. */
const GRAMMAR_SECTIONS: readonly string[] = ['relationships', 'cognition', 'activation'];
/** Sections every closed schema admits without declaring them. */
const FLOOR_SECTIONS: readonly string[] = ['cognition', 'activation'];
/** The floor dialect words: their bodies are read by the language, not as fields. */
const DIALECT_WORDS: readonly string[] = ['schema', 'system'];
/** Head keys the language spells (spec 2.2; `packages/language/src/compile/spellings.ts` HEAD_SPELLINGS). */
const HEAD_SPELLINGS: readonly (readonly string[])[] = [
  ['facet'],
  ['version'],
  ['provider'],
  ['describes'],
  ['steward'],
  ['lowers', 'to'],
];

/** The key rule against spelled keys (`resolveKey` in `packages/language/src/compile/values.ts`). */
function resolved(field: UsedField, spellings: readonly (readonly string[])[]): { key: string; value: CompiledValue } {
  if (field.assertive || field.value.kind !== 'scalar') return { key: field.key, value: field.value };
  let best: readonly string[] | undefined;
  for (const spelling of spellings) {
    if (spelling.length === 0 || spelling.length > field.words.length) continue;
    if (!spelling.every((word, index) => field.words[index] === word)) continue;
    if (best === undefined || spelling.length > best.length) best = spelling;
  }
  if (best === undefined) return { key: field.key, value: field.value };
  const rest = field.words.slice(best.length);
  return {
    key: best.join(' '),
    value: rest.length === 0 ? { kind: 'none' } : { kind: 'scalar', text: rest.join(' ') },
  };
}
const split = (path: string): [string, string] => {
  const dot = path.indexOf('.');
  return [path.slice(0, dot), path.slice(dot + 1)];
};
/** Whether a field is a semantic product the compiler consumes rather than an ordinary field (compliance C04b). */
function consumed(word: string, section: string, field: UsedField, key: string): boolean {
  if (section === 'governance') return true; // a variant clause, or the `governance.severity` dimension
  return (
    word === 'contract' &&
    (REQUIREMENT_KINDS as readonly string[]).includes(section) &&
    field.words.length === 1 &&
    isRequirementId(key) &&
    (field.value.kind === 'string' || field.value.kind === 'prose')
  );
}

function recordGaps(record: UsedRecord, schema: CatalogueWord, gap: (kind: Gap['kind'], key: string) => void): void {
  const { word } = record;
  const spellings = (section: string): (readonly string[])[] => {
    const declared = schema.fields
      .map((field) => split(field.path))
      .filter(([name]) => name === section)
      .map(([, key]) => key.split(' '));
    return section === 'head' ? [...HEAD_SPELLINGS, ...declared] : declared;
  };
  const missing = new Set<string>();
  for (const rule of schema.sections)
    if (rule.required && rule.name !== 'head' && !record.sections.some((section) => section.name === rule.name)) {
      missing.add(rule.name);
      gap('required-section', `${word}.${rule.name}`);
    }
  if (schema.closed)
    for (const section of record.sections) {
      if (FLOOR_SECTIONS.includes(section.name)) continue;
      if (!schema.sections.some((rule) => rule.name === section.name)) {
        gap('section', `${word}.${section.name}`);
        continue;
      }
      if (DIALECT_WORDS.includes(word) || GRAMMAR_SECTIONS.includes(section.name)) continue;
      const spelled = spellings(section.name);
      for (const field of section.fields) {
        const { key } = resolved(field, spelled);
        if (schema.fields.some((rule) => rule.path === `${section.name}.${key}`)) continue;
        if (!consumed(word, section.name, field, key)) gap('field', `${word}.${section.name}.${key}`);
      }
    }
  for (const rule of schema.fields) {
    const [name, key] = split(rule.path);
    if (missing.has(name)) continue;
    const sections = record.sections.filter((section) => section.name === name);
    if (
      name !== 'head' &&
      sections.length === 0 &&
      schema.sections.some((section) => section.name === name && !section.required)
    )
      continue;
    const spelled = spellings(name);
    const matches = (name === 'head' ? record.head : sections.flatMap((section) => section.fields))
      .map((field) => resolved(field, spelled))
      .filter((field) => field.key === key);
    const type = rule.type as FieldType;
    if (matches.length === 0) {
      if (rule.required) gap('required-field', `${word}.${rule.path}`);
      continue;
    }
    if (matches.length > 1 && !type.startsWith('list of ')) gap('type', `${word}.${rule.path}`);
    for (const { value } of matches) {
      if (!matchesType(value, type)) {
        gap('type', `${word}.${rule.path}`);
        continue;
      }
      const items = value.kind === 'list' ? value.items : [value];
      if (rule.values !== undefined)
        for (const item of items)
          if ('text' in item && !rule.values.includes(item.text)) gap('value', `${word}.${rule.path}=${item.text}`);
      if (rule.target !== undefined && items.some((item) => item.kind === 'ref' && item.discriminator !== rule.target))
        gap('type', `${word}.${rule.path}`);
      if (rule.form !== undefined)
        for (const item of items)
          if ('text' in item && !matchesForm(item.text, rule.form as TextForm))
            gap('form', `${word}.${rule.path}=${item.text}`);
    }
  }
}

/** Why `base` cannot read what `usage` uses, one gap per finding, in source order; empty when it can. */
export function gapsOn(usage: Usage, base: BaseCatalogue, index: CompatIndex): Gap[] {
  const { records, faults, own, ownIn } = usage as unknown as UsageData;
  const known = new Set(index.bases.flatMap((entry) => Object.keys(entry.words)));
  const gaps: Gap[] = [];
  for (const fault of faults)
    gaps.push({
      base: base.version,
      source: fault.source,
      record: fault.record,
      word: fault.word,
      kind: 'parse',
      key: fault.key,
    });
  for (const record of records) {
    // A record that ships in a unit is left to that unit's own words, and any other record to the sources' own.
    const theirs = record.unit === undefined ? own : ownIn.get(record.unit);
    if (!known.has(record.word) || theirs?.has(record.word) === true) continue;
    const gap = (kind: Gap['kind'], key: string): void => {
      gaps.push({ base: base.version, source: record.source, record: record.record, word: record.word, kind, key });
    };
    const schema = Object.hasOwn(base.words, record.word) ? base.words[record.word] : undefined;
    if (schema === undefined) gap('word', record.word);
    else recordGaps(record, schema, gap);
  }
  return gaps;
}

/**
 * The lowest base from which every newer base reads `usage`: bases are scanned from the newest down and the scan stops
 * at the first one with gaps, which `gaps` then explains. `floor` is null when the newest base already has gaps.
 */
export function languageFloor(usage: Usage, index: CompatIndex): { floor: string | null; newest: string; gaps: Gap[] } {
  const bases = [...index.bases].sort((a, b) => compareVersions(a.version, b.version));
  const newest = bases[0];
  if (newest === undefined) throw new Error('The compatibility index lists no base');
  let floor: string | null = null;
  for (const base of bases) {
    const gaps = gapsOn(usage, base, index);
    if (gaps.length > 0) return { floor, newest: newest.version, gaps };
    floor = base.version;
  }
  return { floor, newest: newest.version, gaps: [] };
}
