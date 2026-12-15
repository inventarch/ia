import { diag } from '../diagnostics.js';
import type { Diagnostic, LangCode } from '../diagnostics.js';

/**
 * Where the scanner's and the parser's stages put the errors they find, as they find them. `message` builds an error's
 * message only when the error is kept, so an error left out costs no message and no diagnostic.
 */
export interface Faults {
  error(code: LangCode, line: number, message: () => string): void;
}

/**
 * Every error in a list of its own, as `logicalLines`, `tokenizeLine`, `scan`, `splitField` and `itemValue` have always
 * returned them.
 */
export class FaultList implements Faults {
  readonly diagnostics: Diagnostic[] = [];
  constructor(readonly path: string) {}
  error(code: LangCode, line: number, message: () => string): void {
    this.diagnostics.push(diag(code, this.path, line, message()));
  }
}
