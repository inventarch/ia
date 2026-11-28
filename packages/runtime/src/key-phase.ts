import type { Phase } from '@inventarch/language';
import type { ReadHandle, Snapshot } from '@inventarch/db';

/**
 * R14, R15, R19: the token a key at `phase` and its body read through for the scope token `within`: `within` itself
 * when it binds no phase or binds `phase`, else its child bound to `phase` (db D07), the same boundary read at the
 * key's phase. A key's phase is a coordinate axis, as a request's is for `ia context`, so a token bound to another
 * phase is read throughout as if it were bound to the key's: the seat, a location's claimants and the walk read the
 * occurrences delivery reads (R15), and a record only the key's phase admits is reached as one only the token's phase
 * admits is not. A token bound to no phase, or to the key's, is read as it is, issuing nothing. The child of a scope
 * that is no whole-workspace one is none either (db PT5), so it reads no admission finding `within` may not.
 *
 * A whole-workspace token binds no phase, so it is known without a read (db `isCompleteScope`); any other is read once
 * to learn its phase, and that snapshot is returned when the token is kept, for a caller that reads it next. A missing
 * token is returned as it is, for the caller's own IA-RUNTIME-REQUEST-INVALID; any other keeps its database code.
 */
export function keyPhaseRead(
  handle: ReadHandle,
  within: string,
  phase: Phase,
): { readonly within: string; readonly snapshot?: Snapshot } {
  if (typeof within !== 'string' || within.length === 0 || handle.isCompleteScope(within)) return { within };
  const snapshot = handle.snapshot({ within });
  return snapshot.phase === undefined || snapshot.phase === phase
    ? { within, snapshot }
    : { within: handle.resolveScope({ within, phase }).token };
}

/** The token alone of keyPhaseRead. */
export function atKeyPhase(handle: ReadHandle, within: string, phase: Phase): string {
  return keyPhaseRead(handle, within, phase).within;
}
