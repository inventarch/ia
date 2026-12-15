import { describe, expect, it, vi } from 'vitest';
import { diag, isError, LANG_CODES } from '../src/diagnostics.js';
import { parse } from '../src/parser/index.js';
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
  it('builds no diagnostic it does not keep, however many errors one line holds', () => {
    vi.mocked(diag).mockClear();
    const { diagnostics } = parse(items(1048576), 'big.ia');
    expect(diagnostics).toHaveLength(32);
    // 1,048,576 errors on one line: the first 32 are built, and nothing past them, the line's own first among them.
    expect(vi.mocked(diag).mock.calls.length).toBe(32);
  });
  it('keeps every line with an error and the first error of each line no record spans, unchanged, past the 32', () => {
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
    const item = diag('IA-LANG-LIST-MALFORMED', 'f.ia', 38, 'f.ia:38: an item needs a field or a section above it');
    // Reported: the first 32, then the record's own first error, which carries the note.
    expect(diagnostics).toEqual([
      ...Array.from({ length: 32 }, (_, index) => stray(index + 2)),
      { ...item, message: `${item.message} ... (2 more)` },
    ]);
    // For attribution: every line with an error, and unchanged the first error of each stray line and the noted one.
    expect(ast.syntaxFaults).toEqual({
      lines: [
        { line: 2, endLine: 34 },
        { line: 38, endLine: 39 },
      ],
      errors: [...Array.from({ length: 33 }, (_, index) => stray(index + 2)), item],
    });
    // Within the bound nothing more is kept.
    expect(parse('#! ia 1.0\nx\n', 'g.ia').ast.syntaxFaults).toBeUndefined();
  });
});
