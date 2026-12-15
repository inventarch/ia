import type { FileNode, RecordNode, Span, SyntaxFaults } from '../ast.js';
import { diag } from '../diagnostics.js';
import type { Diagnostic, LangCode } from '../diagnostics.js';
import { systemSpans } from '../registry/extract.js';
import { recordsIn } from '../registry/records.js';

/** L31: past this many, a file reports only the syntax diagnostics its records' refusals need. */
export const MAX_SYNTAX_DIAGNOSTICS = 32;

/**
 * Where the parser's stages put the errors they find. `message` builds an error's message only when the error is kept,
 * so an error left out costs no message and no diagnostic.
 */
export interface Faults {
  error(code: LangCode, line: number, message: () => string): void;
}

/** Every error in a list of its own, as `splitField` and `itemValue` have always returned them. */
export class FaultList implements Faults {
  readonly diagnostics: Diagnostic[] = [];
  constructor(readonly path: string) {}
  error(code: LangCode, line: number, message: () => string): void {
    this.diagnostics.push(diag(code, this.path, line, message()));
  }
}

/** A diagnostic kept, with its place among all the file's errors as they were found. */
interface Kept {
  readonly diagnostic: Diagnostic;
  readonly seq: number;
}
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Line, then code, then the order found: the order L31 keeps a file's first 32 in. */
const before = (line: number, code: string, seq: number, kept: Kept): boolean =>
  line !== kept.diagnostic.line
    ? line < kept.diagnostic.line
    : code !== kept.diagnostic.code
      ? byCode(code, kept.diagnostic.code) < 0
      : seq < kept.seq;
/** Line, then the order found: the order a file's syntax diagnostics are reported in. */
const reported = (a: Kept, b: Kept): number => a.diagnostic.line - b.diagnostic.line || a.seq - b.seq;
/** The index of the first of `errors`, in line order, at or after `line`. */
function firstAt(errors: readonly Diagnostic[], line: number): number {
  let low = 0,
    high = errors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (errors[mid]!.line >= line) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * One file's syntax errors as the scanner and parser find them, holding no more than L31 reports and attribution
 * needs: the first 32 in line, code and found order, and the first in code order of each line (the first found among
 * equals). Any other error is counted, and its diagnostic, message included, is never built. Every scanner and parser
 * diagnostic is an error.
 */
export class FileFaults implements Faults {
  /** Every error found. */
  count = 0;
  readonly #firsts = new Map<number, Kept>();
  /** The first 32, sorted. */
  readonly #top: Kept[] = [];
  constructor(readonly path: string) {}
  error(code: LangCode, line: number, message: () => string): void {
    this.#add(code, line, () => diag(code, this.path, line, message()));
  }
  /** A diagnostic the scanner built, in the order it found them. */
  push(diagnostic: Diagnostic): void {
    this.#add(diagnostic.code, diagnostic.line, () => diagnostic);
  }
  #add(code: LangCode, line: number, build: () => Diagnostic): void {
    const seq = this.count++,
      first = this.#firsts.get(line),
      top = this.#top,
      isFirst = first === undefined || byCode(code, first.diagnostic.code) < 0,
      inTop = top.length < MAX_SYNTAX_DIAGNOSTICS || before(line, code, seq, top[top.length - 1]!);
    if (!isFirst && !inTop) return;
    const kept: Kept = { diagnostic: build(), seq };
    if (isFirst) this.#firsts.set(line, kept);
    if (inTop) {
      let at = top.length;
      while (at > 0 && before(line, code, seq, top[at - 1]!)) at--;
      top.splice(at, 0, kept);
      if (top.length > MAX_SYNTAX_DIAGNOSTICS) top.pop();
    }
  }
  /**
   * The diagnostics the file reports (L31), and what attribution needs of the rest. Up to 32 are reported as they are.
   * Past that: the first 32 in line and code order, so the file's first error; for each record the first error it owns
   * in that order (`recordsIn`), so every record the whole list refuses is refused and each record's lines are
   * attributed to the same error; and for a `@system`, the first error, in code order, of the first line holding one at
   * or after each span its extraction judges alone (`systemSpans`), so its declaration is the same. Ownership is by
   * line, so the first error of each line decides it as the whole list would. The last reported, in line order, ends
   * with ` ... (N more)`, and `faults` (`FileNode.syntaxFaults`) keeps every line with an error and, unchanged, the
   * first error of each line no record the parse read spans and the error whose copy carries the note.
   */
  select(ast: FileNode): { readonly diagnostics: Diagnostic[]; readonly faults?: SyntaxFaults } {
    if (this.count <= MAX_SYNTAX_DIAGNOSTICS)
      return { diagnostics: [...this.#top].sort(reported).map((k) => k.diagnostic) };
    const firsts = [...this.#firsts.values()].sort(reported),
      kept = new Map(firsts.map((k) => [k.diagnostic, k])),
      keep = new Set<Kept>(this.#top);
    for (const { record, endLine, errors } of recordsIn(
      ast,
      firsts.map((k) => k.diagnostic),
    )) {
      if (errors.length === 0) continue;
      keep.add(kept.get(errors[0]!)!);
      if (record.discriminator === 'system')
        for (const span of systemSpans(record, endLine)) {
          const error = errors[firstAt(errors, span.line)];
          if (error !== undefined) keep.add(kept.get(error)!);
        }
    }
    const diagnostics = [...keep].sort(reported).map((k) => k.diagnostic),
      noted = diagnostics[diagnostics.length - 1]!;
    diagnostics[diagnostics.length - 1] = {
      ...noted,
      message: `${noted.message} ... (${this.count - diagnostics.length} more)`,
    };
    const spanned = spansOf(ast),
      lines: Span[] = [];
    for (const { diagnostic } of firsts) {
      const last = lines[lines.length - 1];
      if (last !== undefined && last.endLine + 1 === diagnostic.line)
        lines[lines.length - 1] = { ...last, endLine: diagnostic.line };
      else lines.push({ line: diagnostic.line, endLine: diagnostic.line });
    }
    const errors = [...new Set([...firsts.map((k) => k.diagnostic).filter((d) => !spanned(d.line)), noted])].sort(
      (a, b) => a.line - b.line || byCode(a.code, b.code),
    );
    return { diagnostics, faults: { lines, errors } };
  }
}

/**
 * Whether a line lies within a record the parse read: from its header through the end of its syntax span (its accepted
 * span, if longer). A nested record lies within its parent's, so the top-level records decide.
 */
function spansOf(ast: FileNode): (line: number) => boolean {
  const ends = new Map((ast.syntaxRecordSpans ?? []).map((span) => [span.line, span.endLine]));
  const spans = ast.records
    .map((record: RecordNode) => ({
      line: record.span.line,
      endLine: Math.max(record.span.endLine, ends.get(record.span.line) ?? record.span.endLine),
    }))
    .sort((a, b) => a.line - b.line);
  return (line) => {
    let low = 0,
      high = spans.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (spans[mid]!.endLine >= line) high = mid;
      else low = mid + 1;
    }
    return low < spans.length && spans[low]!.line <= line;
  };
}
