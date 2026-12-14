export { EditorWorkspace, EditorError } from './workspace.js';
// The source budgets an editor host reads its workspace with, and the signal that stops one capture or update.
export { ANALYSIS_LIMITS, SOURCE_LIMITS } from '@inventarch/db/editor';
export type { AnalysisSignal, SourceLimits } from '@inventarch/db/editor';
export type * from './types.js';
export { PHASES, PRIMITIVES, VERB_PHRASES } from '@inventarch/language';
export { cursorContext, projectSource, lineRange } from '@inventarch/language/editor';
// Language's schema-aware source edits, for hosts that may not import the language package (the CLI's `ia preview`).
export {
  addRelationship,
  annotateRecord,
  appendRecord,
  draftSource,
  draftValue,
  encodeValue,
  relationshipConsent,
  setField,
  SourceEditError,
} from '@inventarch/language/editor';
export type { DraftField, DraftSchema, RelationshipConsent, SourceEditReason } from '@inventarch/language/editor';
