import { pushAll } from '../diagnostics.js';
import type { Diagnostic } from '../diagnostics.js';
import { DISCARD, FaultList } from './faults.js';
import type { Faults } from './faults.js';
import { logicalLines } from './lines.js';
import type { Trivia } from './lines.js';
import { tokenizeLine } from './tokenize.js';
import type { StreamToken } from './tokens.js';

export type { LogicalLine, Trivia } from './lines.js';
export type { StreamToken, Token } from './tokens.js';
export { tokenizeLine } from './tokenize.js';
export { logicalLines, pragmaMissing, pragmaVersion, trailingCommentIndex } from './lines.js';

export interface ScanResult {
  readonly version?: string;
  readonly tokens: readonly StreamToken[];
  readonly trivia: readonly Trivia[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface ScanOptions {
  /**
   * `false` builds no diagnostic and returns none, for a reader that needs only the tokens and trivia, which are the same
   * as a whole scan's (L31).
   */
  readonly diagnostics?: boolean;
}

/** One token stream per file, with its diagnostics in line order. The parser consumes this and nothing else. */
export function scan(source: string, path: string, options: ScanOptions = {}): ScanResult {
  if (options.diagnostics === false) return scanInto(source, path, DISCARD);
  const list = new FaultList(path),
    scanned = scanInto(source, path, list);
  // Line and tokenizer diagnostics interleave by source line, as parse() promises for the whole set.
  return { ...scanned, diagnostics: list.diagnostics.sort((a, b) => a.line - b.line) };
}

/**
 * `scan`, giving each error it finds to `faults` as it is found: the line scanner's, then the tokenizer's, each in line
 * order. It builds no diagnostic itself, and its result holds none: the parser scans into its own collector (L31).
 */
export function scanInto(source: string, path: string, faults: Faults): ScanResult {
  const lines = logicalLines(source, path, faults);
  const tokens: StreamToken[] = [];
  if (lines.version !== undefined) tokens.push({ kind: 'pragma', version: lines.version, line: 1 });

  const comments = lines.trivia.filter((t): t is Extract<Trivia, { kind: 'comment' }> => t.kind === 'comment');
  // Whether the tokenizer refused the line it last read: it reports at most one error a line, and stops there.
  let refused = false;
  const tokenizer: Faults = {
    error: (code, line, message) => {
      refused = true;
      faults.error(code, line, message);
    },
  };
  let commentIndex = 0;
  let depth = 0;
  // The block beneath a line the tokenizer refused produces nothing and is not judged; the comments
  // on its lines are trivia, collected here because no accepted line carries them.
  let dropDeeperThan: number | undefined;
  const dropped: Trivia[] = [];

  const flushCommentsBefore = (line: number): void => {
    while (commentIndex < comments.length && (comments[commentIndex]?.line ?? Infinity) < line) {
      const c = comments[commentIndex]!;
      tokens.push({ kind: 'comment', line: c.line, text: c.text, trailing: false });
      commentIndex++;
    }
  };

  for (const logical of lines.lines) {
    flushCommentsBefore(logical.line);
    if (dropDeeperThan !== undefined) {
      if (logical.depth > dropDeeperThan) {
        // A comment inside a dropped block is trivia at its own line, as it is for a block the line scanner drops.
        if (logical.trailingComment !== undefined) {
          tokens.push({ kind: 'comment', line: logical.endLine, text: logical.trailingComment, trailing: false });
          dropped.push({ kind: 'comment', line: logical.endLine, text: logical.trailingComment });
        }
        continue;
      }
      dropDeeperThan = undefined;
    }
    while (depth < logical.depth) {
      tokens.push({ kind: 'indent', line: logical.line });
      depth++;
    }
    while (depth > logical.depth) {
      tokens.push({ kind: 'dedent', line: logical.line });
      depth--;
    }
    refused = false;
    const result = tokenizeLine(logical.text, path, logical.line, tokenizer);
    if (refused) {
      // A refused line produces nothing: no tokens and no newline, so the parser never sees
      // a partial line and one mistake yields one diagnostic. Its comment is still trivia,
      // and the block beneath it is dropped unjudged.
      if (logical.trailingComment !== undefined)
        tokens.push({ kind: 'comment', line: logical.endLine, text: logical.trailingComment, trailing: true });
      dropDeeperThan = logical.depth;
      continue;
    }
    pushAll(tokens, result.tokens);
    if (logical.trailingComment !== undefined)
      tokens.push({ kind: 'comment', line: logical.endLine, text: logical.trailingComment, trailing: true });
    tokens.push({ kind: 'newline', line: logical.line, endLine: logical.endLine, depth: logical.depth });
  }
  flushCommentsBefore(Infinity);
  const last = lines.lines[lines.lines.length - 1];
  while (depth > 0) {
    tokens.push({ kind: 'dedent', line: last?.endLine ?? 1 });
    depth--;
  }

  // Trivia interleaves by source line.
  const trivia = dropped.length === 0 ? lines.trivia : [...lines.trivia, ...dropped].sort((a, b) => a.line - b.line);
  const diagnostics: readonly Diagnostic[] = [];
  return { ...(lines.version === undefined ? {} : { version: lines.version }), tokens, trivia, diagnostics };
}
