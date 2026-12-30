import { ANALYSIS_LIMITS } from '@inventarch/runtime';
import type { Door } from '@inventarch/runtime';
import {
  captureKnowledge,
  openKnowledgeView,
  KnowledgeError,
  LIMITS,
  readKnowledgeSelection,
  selectableKnowledgeRecord,
} from '@inventarch/kb';
import { executeKnowledge, knowledgeFailure, parseKnowledgeRequest } from '@inventarch/kb/protocol';
import type { KnowledgeOperation } from '@inventarch/kb/protocol';
/** Selectable authored records a Door scope may carry into one knowledge capture. */
export const MEMBERSHIP = Object.freeze({ records: LIMITS.captureRecords, bytes: 20 * 1024 * 1024 });
/** Tokens are interpreted only by their issuing Door. Transfer membership and graph revision, never the token. */
export function knowledgeTool(
  root: string,
  door: Door,
  operation: KnowledgeOperation,
  input: unknown,
  budget: { readonly records: number; readonly bytes: number } = MEMBERSHIP,
) {
  try {
    const args = parseKnowledgeRequest(operation, input);
    const membership = door.request({
      operation: 'records',
      params: args.within === undefined ? {} : { within: args.within },
    });
    if (!membership.ok)
      throw new KnowledgeError(
        'IA-KB-SCOPE-UNAVAILABLE',
        membership.code === 'IA-DB-STALE'
          ? 'Knowledge scope token expired: call ia_scope for a new one'
          : 'Knowledge scope unavailable',
      );
    const snapshot = membership.result as {
      revision: string;
      records: readonly { identity: string; placement: { kind: string }; source: { path: string } }[];
    };
    const selection = readKnowledgeSelection(root);
    const scopeComplete = door.isCompleteScope(args.within);
    // When both an explicit `.ia/knowledge.json` selection and `workKind` are supplied, validate `workKind` against
    // the caller's full authorized Door scope BEFORE intersecting membership with `.ia/knowledge.json` (which may
    // omit the `@work-kind` record itself).
    if (selection !== undefined && args.workKind !== undefined) {
      const checkWk = door.request({
        operation: 'position',
        params: {
          ...(args.within === undefined ? {} : { within: args.within }),
          workKind: args.workKind,
        },
      });
      if (!checkWk.ok) {
        const cleanMessage = checkWk.message.replace(/^IA-[A-Z0-9-]+:\s*/, '');
        const isMalformed = cleanMessage.includes('Invalid work kind') || cleanMessage.includes('Work kind must be');
        throw new KnowledgeError(isMalformed ? 'IA-KB-INVALID' : 'IA-KB-UNAVAILABLE', cleanMessage);
      }
    }
    // Count the same selected authored records capture can read, within the original Door membership.
    // When `workKind` narrows an unconfigured workspace, defer the record-count check to `captureKnowledge` so a
    // large workspace whose work kind selects only a small subset is not refused before narrowing.
    const authored = snapshot.records.filter((record) => selectableKnowledgeRecord(record, selection));
    const deferToWorkKind = args.workKind !== undefined && selection === undefined;
    if (
      !deferToWorkKind &&
      (authored.length > budget.records || Buffer.byteLength(JSON.stringify(authored)) > budget.bytes)
    )
      throw new KnowledgeError('IA-KB-SCOPE-LIMIT', 'Knowledge scope exceeds membership budget');
    // The capture reads the workspace again, with the analysis budget the door read it with.
    let captured;
    try {
      captured = captureKnowledge(root, {
        ...(deferToWorkKind && scopeComplete ? {} : { identities: authored.map((r) => r.identity) }),
        expectedRevision: snapshot.revision,
        selection: selection ?? null,
        ...(args.workKind === undefined
          ? {}
          : selection !== undefined
            ? { workKindRequested: true, scopeComplete }
            : { workKind: args.workKind, scopeComplete }),
        input: { limits: ANALYSIS_LIMITS },
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'IA-DB-SOURCE-UNAVAILABLE')
        throw new KnowledgeError('IA-KB-UNAVAILABLE', error.message);
      throw error;
    }
    const view = openKnowledgeView(captured);
    try {
      return executeKnowledge(view, operation, args);
    } finally {
      view.close();
    }
  } catch (error) {
    return knowledgeFailure(error);
  }
}
