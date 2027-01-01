import type { Phase } from '@inventarch/language';
import type { ReadHandle } from '@inventarch/db';

/**
 * R14, R15, R19: the token a key at `phase` and its body read through for the scope token `within`: `within` itself
 * when it binds no phase or binds `phase`, else its child bound to `phase` (db D07), the same boundary read at the
 * key's phase. A key's phase is a coordinate axis, as a request's is for `ia context`, so a token bound to another
 * phase is read throughout as if it were bound to the key's: the seat, a location's claimants and the walk read the
 * occurrences delivery reads (R15), and a record only the key's phase admits is reached as one only the token's phase
 * admits is not. A token bound to no phase, or to the key's, is read as it is, issuing nothing. The child of a scope
 * that is no whole-workspace one is none either (db PT5), so it reads no admission finding `within` may not.
 *
 * The token names its own phase (db D08d `scopePhase`), so learning it lists no record. A missing token is returned as it
 * is, for the caller's own IA-RUNTIME-REQUEST-INVALID; any other keeps its database code.
 */
export function atKeyPhase(handle: ReadHandle, within: string, phase: Phase): string {
  if (typeof within !== 'string' || within.length === 0) return within;
  const bound = handle.scopePhase(within);
  return bound === undefined || bound === phase ? within : handle.resolveScope({ within, phase }).token;
}
