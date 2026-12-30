/**
 * The minimum `inventarch/language` base a set of `.ia` sources needs, computed statically from what its records use
 * against the compatibility index (one schema catalogue per published base of the major).
 *
 * A base fails a record where its schema would refuse it: a word the base doesn't register (but another base does), a
 * section or field its closed schema doesn't declare, a section or field it requires that the record lacks, a value
 * outside its closed set or text form, or a value of the wrong type or reference target. The sources can give a word's
 * registration, its schema or both themselves, and what they give reads their records in place of what the base gives:
 * authored records rank above installed ones (the band merge of `packages/language/src/registry/merge.ts`). Only what
 * they leave to the base is compared with it (`UsageSource` says whose records that covers): by the schema that the
 * registration names, which can be the one that the base gives another word. For workspace-wide sources (`unit`
 * absent, as `ia floor` and `ia update` read `.ia/src`), registrations are also checked once against each base's
 * schema enrollment: replacing a public word with another schema leaves that base's schema unreferenced
 * (`IA-COMP-SCHEMA-UNREFERENCED`, kind `schema-unreferenced`), and registering another word with a base's schema
 * enrolls it twice (`IA-COMP-SCHEMA-MULTIPLE`, kind `schema-multiple`). Release units (`unit` set, as `ia pack`
 * measures shipped files) skip that workspace-merge enrollment check and report collisions via `declaredWords` instead.
 * A record whose schema no base has, such as one of the kit's own words, is ignored.
 *
 * The rules mirror compliance's schema admission (`packages/compliance/src/schema.ts`, C04/C04b/W0):
 * the head is open, `cognition` and `activation` are floor grammar, `relationships`/`cognition`/`activation` fields are
 * never ordinary fields, `governance` fields are variants or the `severity` dimension, a contract's `REQ-*` clauses are
 * requirements, and the two floor dialect words (`schema`, `system`) carry no ordinary fields. Relationship edges are
 * not compared: their targets and cardinality need the resolved graph, so only `ia floor --verify` (which validates on
 * each base) proves them. A source that does not parse is a `parse` gap on every base.
 */
import { matchesForm, matchesType } from '@inventarch/compliance';
import { KERNEL_SOURCES, REQUIREMENT_KINDS, isRequirementId, parse } from '@inventarch/language';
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
  /**
   * `parse`: the source does not parse; `key` is `<diagnostic code> at line <n>`, and `record`/`word` are '' when no record owns the line.
   * `schema-unreferenced` / `schema-multiple`: workspace registration leaves a base schema unreferenced or enrolls it twice; `key` is `<registered-word>:<base-schema>`.
   */
  kind:
    | 'word'
    | 'section'
    | 'field'
    | 'value'
    | 'form'
    | 'type'
    | 'required-section'
    | 'required-field'
    | 'schema-unreferenced'
    | 'schema-multiple'
    | 'parse';
  key: string;
}

/** One field line as authored: the words before its value, whether it was `<key> is <value>`, and its value. */
interface UsedField {
  readonly key: string;
  readonly words: readonly string[];
  readonly assertive: boolean;
  readonly value: Value;
}
/** What of a record's word the sources give themselves, in place of a base. */
interface Own {
  readonly registration: boolean;
  readonly schema: boolean;
  /** The name of the schema that reads the record: the one that their registration names, or else the base's. */
  readonly named: string;
}
/** One `@system` discriminator registration as authored in a source that can replace a base. */
interface UsedRegistration {
  readonly source: string;
  readonly record: string;
  readonly word: string;
  readonly schema: string;
  readonly unit: string | undefined;
}
interface UsedRecord {
  readonly source: string;
  readonly record: string;
  readonly word: string;
  readonly own: Own;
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
 * One `.ia` source. `unit` names the release that ships it, when the sources are measured for one. Its records are then
 * read by a registration and a schema of that unit only: what the release leaves behind cannot read them where it is
 * installed. Those of a source without a unit are read by the registrations and schemas of every source.
 */
export interface UsageSource {
  readonly path: string;
  readonly text: string;
  readonly unit?: string;
}
declare const opaque: unique symbol;
/** What a set of sources uses, read once and compared with any number of bases. Opaque to callers. */
export type Usage = { readonly [opaque]: true };
interface UsageData {
  readonly records: readonly UsedRecord[];
  readonly registrations: readonly UsedRegistration[];
  readonly faults: readonly UsedFault[];
}

const usedField = (field: FieldNode): UsedField => ({
  key: field.key,
  words: field.words,
  assertive: field.assertive === true,
  value: field.value,
});
const fieldsOf = (children: readonly { readonly kind: string }[]): UsedField[] =>
  children.filter((child): child is FieldNode => child.kind === 'field').map(usedField);

/** Whether what `path` gives of a word can replace a base's: an installed base is read above the sources' own floor. */
const replaces = (path: string): boolean => !path.startsWith('.ia/src/floor/');

/**
 * The words a `@system` registers, each with the schema it names: the entries `<word> lowers to <kind>` of its
 * `discriminators` with one `schema @schema <name>` line. The language refuses any other entry, so none is read here.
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

/** The words that the language's own floor registers, each with its schema: `phase` has `kernel-phase`. */
const BUILT_IN: ReadonlyMap<string, string> = new Map(
  KERNEL_SOURCES.filter(({ path }) => path.endsWith('.system.ia'))
    .flatMap(({ path, text }) => parse(text, path).ast.records)
    .flatMap(registrationsOf)
    .map(({ word, schema }) => [word, schema]),
);
/** The name of the schema that a base gives `word`: the word itself, unless the language's own floor registers it. */
const schemaOf = (word: string): string => BUILT_IN.get(word) ?? word;
/** The word that a base gives the schema with the name `schema`. */
const wordOf = (schema: string): string => [...BUILT_IN].find(([, name]) => name === schema)?.[0] ?? schema;

/** Reads every record (nested ones included) of every source; CRLF and LF read alike. */
export function usageOf(sources: readonly UsageSource[]): Usage {
  const read: (Omit<UsedRecord, 'own'> & { readonly unit: string | undefined })[] = [],
    faults: UsedFault[] = [],
    registered: UsedRegistration[] = [],
    declared: { readonly schema: string; readonly unit: string | undefined }[] = [];
  const ordered = [...sources].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { path, text, unit } of ordered) {
    const { ast, diagnostics } = parse(text.replace(/\r\n/g, '\n'), path);
    const visit = (record: RecordNode): void => {
      if (replaces(path) && record.discriminator === 'system')
        for (const registration of registrationsOf(record))
          registered.push({ source: path, record: record.name, ...registration, unit });
      if (replaces(path) && record.discriminator === 'schema')
        declared.push({ schema: record.name.toLowerCase(), unit });
      read.push({
        unit,
        source: path,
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
  const ownOf = (word: string, unit: string | undefined): Own => {
    const here = (row: { readonly unit: string | undefined }): boolean => unit === undefined || row.unit === unit;
    const registration = registered.find((row) => row.word === word && here(row));
    const named = registration?.schema ?? schemaOf(word);
    return {
      registration: registration !== undefined,
      schema: declared.some((row) => row.schema === named && here(row)),
      named,
    };
  };
  const records = read.map(({ unit, ...record }): UsedRecord => ({ ...record, own: ownOf(record.word, unit) }));
  return { records, registrations: registered, faults } satisfies UsageData as unknown as Usage;
}

/**
 * The words that `sources` have a version of their own of, each with the file that gives it: a word one of their
 * systems registers, or else the word that one of their schemas is for. Installed packages rank alike, so a word
 * that two of them give this way is read by neither, and an installation of both is refused.
 */
export function declaredWords(sources: readonly UsageSource[]): ReadonlyMap<string, string> {
  const registered = new Map<string, string>(),
    schemas = new Map<string, string>();
  for (const { path, text } of sources) {
    if (!replaces(path)) continue;
    const visit = (record: RecordNode): void => {
      if (record.discriminator === 'schema') schemas.set(wordOf(record.name.toLowerCase()), path);
      if (record.discriminator === 'system') for (const { word } of registrationsOf(record)) registered.set(word, path);
      record.nested.forEach(visit);
    };
    parse(text.replace(/\r\n/g, '\n'), path).ast.records.forEach(visit);
  }
  return new Map([...schemas, ...registered]);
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

/** The gaps of `record` on `schema`. Their keys start with `word`: its own, or the schema its registration names. */
function recordGaps(
  record: UsedRecord,
  word: string,
  schema: CatalogueWord,
  gap: (kind: Gap['kind'], key: string) => void,
): void {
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
      if (DIALECT_WORDS.includes(record.word) || GRAMMAR_SECTIONS.includes(section.name)) continue;
      const spelled = spellings(section.name);
      for (const field of section.fields) {
        const { key } = resolved(field, spelled);
        if (schema.fields.some((rule) => rule.path === `${section.name}.${key}`)) continue;
        if (!consumed(record.word, section.name, field, key)) gap('field', `${word}.${section.name}.${key}`);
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
  const { records, registrations, faults } = usage as unknown as UsageData;
  // The index has each schema under its word. Here they go by their own names.
  const known = new Set(index.bases.flatMap((entry) => Object.keys(entry.words).map(schemaOf))),
    schemas = new Map(Object.entries(base.words).map(([word, schema]) => [schemaOf(word), schema]));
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
  // For workspace-wide sources (`ia floor` / `ia update`, `unit === undefined`), compare registrations with the
  // base's schema enrollment once outside the record loop so unreferenced (`IA-COMP-SCHEMA-UNREFERENCED`) and
  // doubly-enrolled (`IA-COMP-SCHEMA-MULTIPLE`) base schemas are caught even when no record uses the word yet.
  // Release units (`ia pack`, `unit !== undefined`) skip this check and emit `redeclared` warnings instead.
  const workspaceRegs = registrations.filter((reg) => reg.unit === undefined);
  if (workspaceRegs.length > 0) {
    const merged = new Map<string, string>(Object.keys(base.words).map((word) => [word, schemaOf(word)]));
    const authoredByWord = new Map<string, UsedRegistration>();
    for (const reg of workspaceRegs) {
      if (!authoredByWord.has(reg.word)) {
        authoredByWord.set(reg.word, reg);
        merged.set(reg.word, reg.schema);
      }
    }
    const usersBySchema = new Map<string, string[]>();
    for (const [word, schema] of merged) {
      const list = usersBySchema.get(schema) ?? [];
      list.push(word);
      usersBySchema.set(schema, list);
    }
    for (const baseWord of Object.keys(base.words)) {
      const baseSchema = schemaOf(baseWord);
      const users = usersBySchema.get(baseSchema) ?? [];
      if (users.length === 0) {
        const reg = authoredByWord.get(baseWord)!;
        gaps.push({
          base: base.version,
          source: reg.source,
          record: reg.record,
          word: 'system',
          kind: 'schema-unreferenced',
          key: `${reg.word}:${baseSchema}`,
        });
      } else if (users.length > 1) {
        for (const reg of authoredByWord.values()) {
          if (reg.schema === baseSchema && reg.word !== baseWord) {
            gaps.push({
              base: base.version,
              source: reg.source,
              record: reg.record,
              word: 'system',
              kind: 'schema-multiple',
              key: `${reg.word}:${baseSchema}`,
            });
          }
        }
      }
    }
  }
  for (const record of records) {
    const { registration, schema: own, named } = record.own;
    if ((registration && own) || !known.has(named)) continue;
    const gap = (kind: Gap['kind'], key: string): void => {
      gaps.push({ base: base.version, source: record.source, record: record.record, word: record.word, kind, key });
    };
    const word = registration ? named : record.word,
      schema = schemas.get(named);
    if (schema === undefined) gap('word', word);
    else if (!own) recordGaps(record, word, schema, gap);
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
