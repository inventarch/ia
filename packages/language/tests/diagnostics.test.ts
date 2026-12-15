import { describe, expect, it, vi } from 'vitest';
import { diag, isError, LANG_CODES } from '../src/diagnostics.js';
import { cursorContext, projectSource } from '../src/editor/index.js';
import { parse } from '../src/parser/index.js';
import { scan, scanInto } from '../src/scanner/index.js';
import { extractSystems } from '../src/registry/extract.js';
import { recordsIn } from '../src/registry/records.js';

// Spied, unchanged, so a test can count the diagnostics a parse builds.
vi.mock('../src/diagnostics.js', { spy: true });

describe('diagnostics', () => {
  it('builds a diagnostic with path and line', () => {
    const d = diag('IA-LANG-PRAGMA-MISSING', 'a.ia', 1, 'file a.ia has no pragma');
    expect(d).toEqual({
      code: 'IA-LANG-PRAGMA-MISSING',
      severity: 'error',
      path: 'a.ia',
      line: 1,
      message: 'file a.ia has no pragma',
    });
    expect(isError(d)).toBe(true);
  });

  it('accepts an explicit warning severity and an end line', () => {
    const d = diag('IA-LANG-EDGE-TARGET-MISSING', 'a.ia', 4, 'no such target', { severity: 'warning', endLine: 4 });
    expect(d.severity).toBe('warning');
    expect(d.endLine).toBe(4);
    expect(isError(d)).toBe(false);
  });

  it('carries an identity only when one is given', () => {
    const with_ = diag('IA-LANG-IDENTITY-COLLISION', 'a.ia', 2, 'collides', { identity: 'floor/definition/system/x' });
    expect(with_.identity).toBe('floor/definition/system/x');
    const without = diag('IA-LANG-IDENTITY-COLLISION', 'a.ia', 2, 'collides');
    expect('identity' in without).toBe(false);
    expect('endLine' in without).toBe(false);
  });

  it('knows every parser code plan 1 emits', () => {
    for (const code of [
      'IA-LANG-PRAGMA-MISSING',
      'IA-LANG-VERSION-UNSUPPORTED',
      'IA-LANG-INDENT-TAB',
      'IA-LANG-INDENT-STEP',
      'IA-LANG-STRING-UNTERMINATED',
      'IA-LANG-PROSE-TRAILING',
      'IA-LANG-PROSE-UNTERMINATED',
      'IA-LANG-LIST-UNTERMINATED',
      'IA-LANG-HEADER-MALFORMED',
      'IA-LANG-HEAD-FIELD-AFTER-SECTION',
      'IA-LANG-TOPLEVEL-UNEXPECTED',
    ]) {
      expect(LANG_CODES).toContain(code);
    }
  });

  it('is a closed, well-formed, duplicate-free set of fifty-two codes', () => {
    expect(LANG_CODES).toHaveLength(52);
    expect(new Set(LANG_CODES).size).toBe(LANG_CODES.length);
    for (const code of LANG_CODES) expect(code).toMatch(/^IA-LANG-[A-Z]+(-[A-Z]+)*$/);
  });
});

describe('syntax diagnostics of one file (L31)', () => {
  const items = (count: number) => `#! ia 1.0\n@law x\n  meaning\n    says [${','.repeat(count)}]\n`;
  it('keeps 32 of the diagnostics of a 1 MiB list of empty items, the last naming how many more there are', () => {
    const [one] = parse(items(1), 'big.ia').diagnostics;
    const { ast, diagnostics } = parse(items(1048576), 'big.ia');
    expect(diagnostics).toHaveLength(32);
    expect(diagnostics.slice(0, 31)).toEqual(Array.from({ length: 31 }, () => one));
    expect(diagnostics[31]).toEqual({ ...one, message: `${one!.message} ... (${1048576 - 32} more)` });
    expect(ast.syntaxDiagnostics).toEqual(diagnostics);
  });
  it('reports a file of at most 32 diagnostics as it is', () => {
    const { ast, diagnostics } = parse('#! ia 1.0\n' + 'x\n'.repeat(32), 'a.ia');
    expect(diagnostics.map((d) => [d.code, d.line, d.message])).toEqual(
      Array.from({ length: 32 }, (_, index) => [
        'IA-LANG-TOPLEVEL-UNEXPECTED',
        index + 2,
        `a.ia:${index + 2}: expected a header '@<discriminator> <name>' at depth 0; found 'x'`,
      ]),
    );
    expect(ast.syntaxDiagnostics).toBe(diagnostics);
  });
  it('keeps the first error of each record past the 32, so the same records are refused', () => {
    let text = '#! ia 1.0\n';
    for (let index = 0; index < 50; index++)
      text += `@law broken${index}\n  - x\n  - y\n@law healthy${index}\n  meaning\n    says "fine"\n`;
    const parsed = parse(text, 'many.ia');
    // 100 errors: the first 32 (sixteen records' two each), then the first of each of the other 34 records.
    expect(parsed.diagnostics).toHaveLength(66);
    expect(parsed.diagnostics.at(-1)!.message).toMatch(/ \.\.\. \(34 more\)$/);
    expect(
      recordsIn(parsed.ast, parsed.ast.syntaxDiagnostics ?? [])
        .filter((source) => source.errors.length > 0)
        .map((source) => source.record.name),
    ).toEqual(Array.from({ length: 50 }, (_, index) => `broken${index}`));
  });
  it('keeps the first errors in line and code order, a record its own first, whatever order they were found in', () => {
    // Line 35 finds REF-MALFORMED, then LIST-MALFORMED, then VALUE-TRAILING: LIST-MALFORMED is its first in code order,
    // the 32nd of the file and record r's own first, which db attributes the record's lines to.
    const text = `#! ia 1.0\n${'x\n'.repeat(31)}@law r\n  meaning\n    says [@law, ,] x\nx\nx\n`;
    const { diagnostics } = parse(text, 'mixed.ia');
    expect(diagnostics.map((d) => [d.line, d.code])).toEqual([
      ...Array.from({ length: 31 }, (_, index) => [index + 2, 'IA-LANG-TOPLEVEL-UNEXPECTED']),
      [35, 'IA-LANG-LIST-MALFORMED'],
    ]);
    expect(diagnostics.at(-1)!.message).toMatch(/ \.\.\. \(4 more\)$/);
  });
  it('keeps an error in each member of a system section past the 32, so its registration does not change', () => {
    // Forty edge rows of three errors each: every row stays refused, so none of them becomes a consent row.
    const text =
      '#! ia 1.0\n@system s\n  provider "p"\n  version "1.0.0"\n  requires\n    - taxonomy\n  edges\n' +
      '    cite [,,] using agent\n'.repeat(40);
    const parsed = parse(text, 'sys.ia');
    expect(parsed.diagnostics.length).toBeLessThan(120);
    const extracted = extractSystems(parsed.ast, 100, parsed.diagnostics);
    expect(extracted.diagnostics).toEqual([]);
    expect(extracted.systems.map((s) => [s.name, s.requires.map((r) => r.name), s.consent])).toEqual([
      ['s', ['taxonomy'], []],
    ]);
  });
  it('refuses a file at its pragma from its first line alone, building no diagnostic of what follows', () => {
    const body = '\tx\n'.repeat(1000);
    for (const [first, refusal, version] of [
      ['#! ia 9.9', 'f.ia:1: version 9.9 is not supported; supported: 1.0', '9.9'],
      ['x', "f.ia: line 1 must be the pragma '#! ia <major>.<minor>'", ''],
    ] as const) {
      vi.mocked(diag).mockClear();
      const { ast, diagnostics } = parse(`${first}\n${body}`, 'f.ia');
      expect(diagnostics.map((d) => [d.line, d.message])).toEqual([[1, refusal]]);
      expect(ast).toMatchObject({ version, records: [], trivia: [], syntaxDiagnostics: diagnostics });
      // Its refusal is the one diagnostic built: the thousand tab-indented lines after line 1 are never scanned.
      expect(vi.mocked(diag).mock.calls.length, first).toBe(1);
    }
    // The pragma is read as the scanner reads line 1: after a byte order mark, up to the line break, CRLF or LF.
    for (const text of ['\uFEFF#! ia 1.0\r\n@law x\r\n', '#! ia 1.0', '#! ia 1.0 \n@law x\n'])
      expect(
        parse(text, 'f.ia').ast.records.map((record) => record.name),
        JSON.stringify(text),
      ).toEqual(text.includes('@law') ? ['x'] : []);
    for (const text of ['', '\n#! ia 1.0\n', ' #! ia 1.0\n', '#! ia 1.0\rx\n', '#!  ia 1.0\n'])
      expect(
        parse(text, 'f.ia').diagnostics.map((d) => d.code),
        JSON.stringify(text),
      ).toEqual(['IA-LANG-PRAGMA-MISSING']);
  });
  it('gives each error the scanner finds to the sink it scans into, building none itself', () => {
    const found: [string, number, string][] = [];
    vi.mocked(diag).mockClear();
    const scanned = scanInto(`#! ia 1.0\n${'\tx\n'.repeat(3)}says "open\n`, 'f.ia', {
      error: (code, line, message) => found.push([code, line, message()]),
    });
    expect(found).toEqual([
      ...[2, 3, 4].map((line) => [
        'IA-LANG-INDENT-TAB',
        line,
        `f.ia:${line}: tab in indentation; use two spaces per depth`,
      ]),
      ['IA-LANG-STRING-UNTERMINATED', 5, 'f.ia:5: string has no closing quote'],
    ]);
    expect(vi.mocked(diag)).not.toHaveBeenCalled();
    expect(scanned.diagnostics).toEqual([]);
    // Without a sink, scan builds and returns them as it always has.
    expect(
      scan(`#! ia 1.0\n${'\tx\n'.repeat(3)}says "open\n`, 'f.ia').diagnostics.map((d) => [d.code, d.line]),
    ).toEqual(found.map(([code, line]) => [code, line]));
  });
  it('scans for tokens and trivia alone, building no diagnostic, when no diagnostics are asked for', () => {
    const text = `#! ia 1.0\n# kept\n${'\tx\n'.repeat(1000)}says "open\n`,
      whole = scan(text, 'f.ia');
    expect(whole.diagnostics).toHaveLength(1001);
    vi.mocked(diag).mockClear();
    const quiet = scan(text, 'f.ia', { diagnostics: false });
    expect(vi.mocked(diag)).not.toHaveBeenCalled();
    expect(quiet).toEqual({ ...whole, diagnostics: [] });
  });
  it('projects a file, and reads a cursor in it, building no diagnostic but those its parse keeps', () => {
    // A file refused at its pragma, and a supported one whose thousand lines each hold an error the parse keeps.
    for (const text of [`#! ia 9.9\n${'\tx\n'.repeat(1000)}`, `#! ia 1.0\n@law a\n${'\tx\n'.repeat(1000)}`]) {
      const first = text.slice(0, 9);
      vi.mocked(diag).mockClear();
      parse(text, 'f.ia');
      const parsed = vi.mocked(diag).mock.calls.length;
      expect(parsed, first).toBe(first === '#! ia 9.9' ? 1 : 1000);
      vi.mocked(diag).mockClear();
      const projection = projectSource(text, 'f.ia');
      expect(vi.mocked(diag).mock.calls.length, first).toBe(parsed);
      // Its tokens are still every token the scanner reads, the lines after a refused pragma included.
      expect(
        projection.tokens.map((t) => t.token),
        first,
      ).toEqual(scan(text, 'f.ia').tokens.filter((token) => 'column' in token));
      vi.mocked(diag).mockClear();
      const cursor = cursorContext(text, 'f.ia', { line: 1002, character: 0 }, projection);
      expect(vi.mocked(diag), first).not.toHaveBeenCalled();
      expect(cursor.slot, first).toBe(first === '#! ia 9.9' ? 'none' : 'header');
    }
    // Nor at the end of a line the tokenizer refuses, a word after its closed prose.
    const trailing = `#! ia 1.0\n@law a\n  meaning\n    says """a"""b\n`,
      projected = projectSource(trailing, 'f.ia');
    vi.mocked(diag).mockClear();
    cursorContext(trailing, 'f.ia', { line: 3, character: 17 }, projected);
    expect(vi.mocked(diag)).not.toHaveBeenCalled();
    // A cursor after an unterminated prose value still reads none.
    const open = `#! ia 1.0\n@law a\n  meaning\n    says """\n    x\n`;
    expect(cursorContext(open, 'f.ia', { line: 4, character: 5 }).slot).toBe('none');
  });
  it('builds no diagnostic it does not keep, however many errors one line holds', () => {
    vi.mocked(diag).mockClear();
    const { diagnostics } = parse(items(1048576), 'big.ia');
    expect(diagnostics).toHaveLength(32);
    // 1,048,576 errors on one line: the first 32 are built, and nothing past them, the line's own first among them.
    expect(vi.mocked(diag).mock.calls.length).toBe(32);
  });
  it('keeps the first error of each line holding one, unchanged, past the 32, inside a record too', () => {
    // Thirty-three stray lines, a record whose last item is refused, a tab-indented comment the scanner refuses inside
    // its lines, and a line the scanner drops past them, which holds no error.
    const text = `#! ia 1.0\n${'x\n'.repeat(33)}@law r\n  meaning\n    says "a"\n  - x\n\t# tabbed\n\t\ty\n`;
    const { ast, diagnostics } = parse(text, 'f.ia');
    const stray = (line: number) =>
      diag(
        'IA-LANG-TOPLEVEL-UNEXPECTED',
        'f.ia',
        line,
        `f.ia:${line}: expected a header '@<discriminator> <name>' at depth 0; found 'x'`,
      );
    const item = diag('IA-LANG-LIST-MALFORMED', 'f.ia', 38, 'f.ia:38: an item needs a field or a section above it'),
      tab = diag('IA-LANG-INDENT-TAB', 'f.ia', 39, 'f.ia:39: tab in indentation; use two spaces per depth');
    // Reported: the first 32, then the record's own first error, which carries the note.
    expect(diagnostics).toEqual([
      ...Array.from({ length: 32 }, (_, index) => stray(index + 2)),
      { ...item, message: `${item.message} ... (2 more)` },
    ]);
    // For attribution: unchanged, the first error of every line holding one, the stray lines' and the record's alike.
    expect(ast.syntaxFaults).toEqual({
      errors: [...Array.from({ length: 33 }, (_, index) => stray(index + 2)), item, tab],
    });
    // Within the bound nothing more is kept.
    expect(parse('#! ia 1.0\nx\n', 'g.ia').ast.syntaxFaults).toBeUndefined();
  });
  it('reports every error as it is when the records it refuses need them all, though they are more than 32', () => {
    // Thirty-three records of one error each: each record's own first is kept, so none is left out and none is noted.
    const text = `#! ia 1.0\n${Array.from({ length: 33 }, (_, index) => `@law broken${index}\n  - x\n`).join('')}`;
    const { ast, diagnostics } = parse(text, 'all.ia');
    expect(diagnostics.map((d) => [d.line, d.message])).toEqual(
      Array.from({ length: 33 }, (_, index) => [
        2 * index + 3,
        `all.ia:${2 * index + 3}: an item needs a field or a section above it`,
      ]),
    );
    expect(ast.syntaxFaults).toBeUndefined();
  });
});
