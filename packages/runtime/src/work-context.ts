import { PHASES, SHAPE_ROWS, isWorkKindLocalId } from '@inventarch/language';
import type { CompiledField, CompiledRecord, CompiledValue, Phase } from '@inventarch/language';
import { reaches, selects } from '@inventarch/graph';
import type { DirectedRow, Node } from '@inventarch/graph';
import { DbError } from '@inventarch/db';
import type { ReadHandle, Readiness } from '@inventarch/db';
import { RuntimeError } from './errors.js';
import { SOURCE_LOCATORS, fragmentText, parseLocator } from './locator.js';
import { MOVES, mandateAuthorityOf, refusedDependencies, refusedMandates } from './mandate-modes.js';
import type { MandateAuthority, Move } from './mandate-modes.js';
import type { PositionCell } from './position.js';
import { statedText } from './render.js';
import type { ScopeKey } from './scope-key.js';
import { freeze } from './types.js';
import { projectWorkKind, projectWorkspacePurpose, projectWorkspacesPurpose } from './workspace-purpose.js';
import type { WorkKindDeliveryView, WorkKindView } from './workspace-purpose.js';

/**
 * Seated `@work-kind` runtime packet context and work-kind knowledge derivation (WIR-9, `#157`).
 *
 * Strictly read-only, pure over `(handle, within, key)`:
 * - Never executes methods/capabilities, never writes files, never records a delivery.
 * - Omits band-0 (`runtime`) records from position packet derivation (runtime R15).
 * - Enforces PT5 narrowed-scope concealment (hidden === missing) and fail-closed `invalid-revision` gating on
 *   complete scopes.
 * - Annotates resolved work-system records with `provisional` | `ratified` maturity (aligned with `#156`) and
 *   `basisProvisional` lineage standing so provisional inputs remain readable with visible standing.
 */

export const WORK_CONTEXT_KNOWLEDGE_LIMIT = 64;

export type WorkMaturity = 'provisional' | 'ratified';
export const WORK_CONTEXT_WORDS = Object.freeze(['decision', 'milestone', 'plan', 'spec', 'task'] as const);
const WORK_WORD_SET: ReadonlySet<string> = new Set(WORK_CONTEXT_WORDS);
const SLUG = /^[a-z][a-z0-9-]*$/;
const CAPABILITY_CELLS_LIMIT = 4;

export interface ParsedWorkKindShorthand {
  readonly workspaceName: string;
  readonly localId: string;
}

/** Format `<workspaceName>#<localId>` shorthand for a `@work-kind`. */
export function formatWorkKindShorthand(workspaceName: string, localId: string): string {
  return `${workspaceName}#${localId}`;
}

/** Parse `<workspaceName>#<localId>` shorthand; returns undefined if malformed. */
export function parseWorkKindShorthand(text: string): ParsedWorkKindShorthand | undefined {
  if (typeof text !== 'string') return undefined;
  const hash = text.indexOf('#');
  if (hash <= 0 || hash !== text.lastIndexOf('#')) return undefined;
  const workspaceName = text.slice(0, hash);
  const localId = text.slice(hash + 1);
  if (!SLUG.test(workspaceName) || !isWorkKindLocalId(localId)) return undefined;
  return { workspaceName, localId };
}

/** Pure form check for a `workKind` selector: canonical `@work-kind` identity or `<workspace>#<local-id>`. */
export function validateWorkKindSelector(selector: unknown): string {
  if (typeof selector !== 'string' || selector.trim().length === 0) {
    throw new RuntimeError(
      'IA-RUNTIME-REQUEST-INVALID',
      'Work kind must be a non-empty @work-kind identity or <workspace>#<local-id> shorthand',
      'ia position',
    );
  }
  const parsed = parseLocator(selector);
  if (parsed?.form === 'identity' || parseWorkKindShorthand(selector) !== undefined) return selector;
  throw new RuntimeError(
    'IA-RUNTIME-REQUEST-INVALID',
    `Invalid work kind '${selector}'; expected a @work-kind identity or <workspace>#<local-id> shorthand`,
    'ia position',
  );
}

export interface SeatedWorkKnowledgeItem {
  readonly identity: string;
  readonly word: string;
  readonly via: 'reads-word' | 'read-ref' | 'read-source';
  /** Present for work-system words (`decision`, `spec`, `task`, `milestone`, `plan`); aligned with `#156`. */
  readonly maturity?: WorkMaturity;
  /**
   * True when this record is itself provisional OR depends (`cite`, `require`, `grounded-by`) on an in-scope
   * provisional work record. Provisional inputs remain readable with visible standing.
   */
  readonly basisProvisional: boolean;
  readonly digest: string;
  readonly sourcePath: string;
}

export interface SeatedWorkAuthority {
  readonly mandates: readonly string[];
  readonly allowedMoves?: readonly Move[];
  readonly allowedWords?: readonly string[];
  readonly excludedWords: readonly string[];
  readonly covers: readonly string[];
  readonly admissionRefused?: true;
  readonly notice?: string;
}

export interface SeatedWorkCapability {
  readonly availability: 'unbound' | 'available' | 'unchecked';
  readonly bindingIdentity?: string;
  readonly capabilityIdentity?: string;
  readonly profileIdentity?: string;
  readonly cells: readonly PositionCell[];
}

export interface SeatedWorkContext {
  readonly workKind: {
    readonly identity: string;
    readonly ownerWorkspace: string;
    readonly workspaceName: string;
    readonly localId: string;
    readonly shorthand: string;
    readonly transforms: string;
    readonly answers: string;
    readonly digest: string;
    readonly retired: boolean;
    readonly supersededBy?: string;
  };
  readonly knowledge: {
    readonly declaredReads: readonly string[];
    readonly declaredReadRefs: readonly string[];
    readonly declaredReadSources: readonly string[];
    readonly resolved: readonly SeatedWorkKnowledgeItem[];
    readonly truncated: boolean;
    readonly omittedCount: number;
    readonly unresolvedRefs: readonly string[];
  };
  readonly keeps: {
    readonly words: readonly string[];
    readonly refs: readonly string[];
    readonly sources: readonly string[];
  };
  readonly delivery: WorkKindDeliveryView & {
    readonly destination: string;
    readonly acceptance: string;
  };
  readonly authority: SeatedWorkAuthority;
  readonly capability: SeatedWorkCapability;
  readonly readOnlyNotice: 'packet-reads-only-no-delivery-recorded';
}

export interface DerivedWorkKindKnowledge {
  readonly items: readonly SeatedWorkKnowledgeItem[];
  readonly unresolvedRefs: readonly string[];
  readonly bindingIdentity?: string;
  readonly capabilityIdentity?: string;
  readonly stewardIdentity?: string;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isPublicWorkKind = (node: Node): boolean =>
  node.discriminator === 'work-kind' && node.system === 'workspace-system';
const isPublicWorkspace = (node: Node): boolean =>
  node.discriminator === 'workspace' && node.system === 'workspace-system';

function fieldsAt(node: CompiledRecord, section: string, key: string): readonly CompiledField[] {
  return node.sections
    .filter((s) => s.name === section)
    .flatMap((s) => s.fields)
    .filter((f): f is CompiledField => 'key' in f && f.key === key && f.when === undefined);
}

function valuesAt(node: CompiledRecord, section: string, key: string): readonly CompiledValue[] {
  return fieldsAt(node, section, key).flatMap((f) => (f.value.kind === 'list' ? f.value.items : [f.value]));
}

function statesField(node: Node, section: string, key: string): boolean {
  return node.sections.some((s) => s.name === section && s.fields.some((f) => 'key' in f && f.key === key));
}

function normalized(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function scopedGet(handle: ReadHandle, identity: string, within: string): Node | undefined {
  try {
    return handle.get(identity, { within });
  } catch (error) {
    if (error instanceof DbError && error.code === 'IA-DB-OUT-OF-SCOPE') return undefined;
    throw error;
  }
}

/**
 * Memoized work-word maturity evaluator aligned with `#156` (`maturity.ts`), keeping band-0 observations excluded on
 * `PositionBody` (R15).
 */
export function createWorkMaturityAssessor(
  handle: ReadHandle,
  within: string,
  options: { readonly includeRuntimeObservations?: boolean } = {},
): (node: Node) => WorkMaturity | undefined {
  const read = { within };
  const includeRuntime = options.includeRuntimeObservations ?? false;
  const complete = handle.isCompleteScope(within);
  let unseen: { readonly milestone: boolean; readonly plan: boolean } | undefined;
  const hasUnseen = (wholePlan: boolean): boolean => {
    if (!complete) return true;
    if (unseen === undefined) {
      const unparsed = handle.report.verdicts
        .filter((v) => v.check === 'COMP-PARSE')
        .flatMap((v) => v.findings)
        .some((f) => f.severity === 'error');
      const refusedWord = (word: string): boolean =>
        handle.refused.some(
          (rec) => rec.identity.split('/')[2] === word && scopedGet(handle, rec.identity, within) === undefined,
        );
      unseen = {
        milestone: unparsed || refusedWord('task'),
        plan: unparsed || refusedWord('task') || refusedWord('milestone'),
      };
    }
    return wholePlan ? unseen.plan : unseen.milestone;
  };

  const rowsCache = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = rowsCache.get(identity);
    if (rows === undefined) {
      rows = handle.directedView(identity, read);
      rowsCache.set(identity, rows);
    }
    return rows;
  };
  const nodeOf = (identity: string): Node | undefined => {
    const found = scopedGet(handle, identity, within);
    if (found === undefined) return undefined;
    if (!includeRuntime && (found.band === 0 || found.placement.kind === 'runtime')) return undefined;
    return found;
  };
  const refs = (identity: string, field: string, direction: 'out' | 'in', discriminator: string): readonly string[] => {
    const seen = new Set<string>();
    for (const row of rowsOf(identity)) {
      if (row.kind !== 'field-ref' || row.field !== field || row.direction !== direction) continue;
      const target = nodeOf(row.counterpart);
      if (target?.discriminator === discriminator) seen.add(target.identity);
    }
    return [...seen].sort(compare);
  };

  const hasQualifyingEvidence = (identity: string): boolean => {
    const subject = nodeOf(identity);
    if (subject === undefined) return false;
    const ownerAgent = refs(identity, 'work.owner-agent', 'out', 'agent')[0];
    const ownerText = normalized(statedText(subject, 'work.owner'));
    const hasOwnerAgentField = statesField(subject, 'work', 'owner-agent');
    const named = [
      ...new Set([
        ...refs(identity, 'evidence.subject', 'in', 'observation'),
        ...refs(identity, 'work.exit-evidence', 'out', 'observation'),
      ]),
    ].sort(compare);
    for (const observation of named) {
      const obs = nodeOf(observation);
      if (obs === undefined) continue;
      if (statedText(obs, 'evidence.verdict') !== 'success') continue;
      const revision = statedText(obs, 'evidence.subject-revision');
      const readiness: Readiness | undefined =
        revision === undefined ? undefined : handle.readiness(identity, revision, read);
      if (readiness !== 'current') continue;
      const evaluator = statedText(obs, 'evidence.evaluator');
      const actor = statedText(obs, 'evidence.actor');
      if (hasOwnerAgentField) {
        if (ownerAgent === undefined || evaluator === undefined || evaluator === ownerAgent) continue;
      }
      if (ownerText !== undefined) {
        const judge = normalized(evaluator ?? actor);
        if (judge !== undefined && judge === ownerText) continue;
      }
      return true;
    }
    return false;
  };

  const milestoneSatisfied = (identity: string, seen: ReadonlySet<string>): boolean => {
    if (seen.has(identity)) return false;
    if (hasQualifyingEvidence(identity)) return true;
    if (hasUnseen(false)) return false;
    const tasks = refs(identity, 'work.milestone', 'in', 'task');
    return tasks.length > 0 && tasks.every((task) => hasQualifyingEvidence(task));
  };

  const planSatisfied = (identity: string, seen: ReadonlySet<string>): boolean => {
    if (seen.has(identity)) return false;
    if (hasQualifyingEvidence(identity)) return true;
    if (hasUnseen(true)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(identity);
    const milestones = refs(identity, 'work.plan', 'in', 'milestone');
    return milestones.length > 0 && milestones.every((milestone) => milestoneSatisfied(milestone, nextSeen));
  };

  const cache = new Map<string, WorkMaturity>();
  return (node: Node): WorkMaturity | undefined => {
    if (!WORK_WORD_SET.has(node.discriminator)) return undefined;
    const key = `${node.identity}@${node.digest}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const status = statedText(node, 'work.status');
    let result: WorkMaturity;
    switch (node.discriminator) {
      case 'decision':
        result = status === 'made' ? 'ratified' : 'provisional';
        break;
      case 'spec':
        result = status === 'accepted' ? 'ratified' : 'provisional';
        break;
      case 'task':
        result = status === 'closed' && hasQualifyingEvidence(node.identity) ? 'ratified' : 'provisional';
        break;
      case 'milestone':
        result = status === 'closed' && milestoneSatisfied(node.identity, new Set()) ? 'ratified' : 'provisional';
        break;
      case 'plan':
        result = status === 'closed' && planSatisfied(node.identity, new Set()) ? 'ratified' : 'provisional';
        break;
      default:
        return undefined;
    }
    cache.set(key, result);
    return result;
  };
}

/**
 * Resolve a `workKind` selector (canonical `@work-kind` identity or `<workspace>#<local-id>` shorthand) strictly
 * inside the authorized `within` scope:
 * - Excludes band-0 (`runtime`) records.
 * - Fails closed on complete scopes when the owning workspace has `status: 'invalid-revision'`.
 * - Conceals out-of-scope records identically to absent records on narrowed scopes (PT5).
 */
export function resolveWorkKindSeat(handle: ReadHandle, within: string, selector: string): string {
  if (typeof within !== 'string' || within.length === 0) {
    throw new RuntimeError('IA-RUNTIME-REQUEST-INVALID', 'Runtime reads require an explicit scope token');
  }
  const valid = validateWorkKindSelector(selector);
  const read = { within };
  const snapshot = handle.snapshot(read);
  const records = snapshot.records.filter((node) => node.placement.kind !== 'runtime' && node.band !== 0);
  const nodes = new Map(records.map((node) => [node.identity, node] as const));
  const complete = handle.isCompleteScope(within);

  const checkRevision = (ownerWorkspace: string): void => {
    if (!complete) return;
    const projected = projectWorkspacePurpose(handle, ownerWorkspace, within);
    if (projected?.status === 'invalid-revision') {
      throw new RuntimeError(
        'IA-RUNTIME-REQUEST-INVALID',
        `Work kind '${valid}' is withheld because workspace '${ownerWorkspace}' has an invalid revision`,
        'ia validate',
      );
    }
  };

  const parsedLocator = parseLocator(valid);
  if (parsedLocator?.form === 'identity') {
    const node = nodes.get(valid);
    if (node === undefined || !isPublicWorkKind(node)) {
      throw new RuntimeError(
        'IA-RUNTIME-REQUEST-INVALID',
        `Work kind '${valid}' is not an admitted @work-kind in this scope`,
        'ia position',
      );
    }
    const wk = projectWorkKind(handle, node.identity, within);
    if (wk === undefined) {
      throw new RuntimeError(
        'IA-RUNTIME-REQUEST-INVALID',
        `Work kind '${valid}' is not an admitted @work-kind in this scope`,
        'ia position',
      );
    }
    checkRevision(wk.ownerWorkspace);
    return node.identity;
  }

  const shorthand = parseWorkKindShorthand(valid)!;
  if (complete) {
    for (const ws of projectWorkspacesPurpose(handle, within)) {
      if (ws.name === shorthand.workspaceName && ws.status === 'invalid-revision') {
        throw new RuntimeError(
          'IA-RUNTIME-REQUEST-INVALID',
          `Work kind '${valid}' is withheld because workspace '${ws.workspace}' has an invalid revision`,
          'ia validate',
        );
      }
    }
  }

  const matches: WorkKindView[] = [];
  for (const node of records) {
    if (!isPublicWorkKind(node)) continue;
    const wk = projectWorkKind(handle, node.identity, within);
    if (wk !== undefined && wk.workspaceName === shorthand.workspaceName && wk.localId === shorthand.localId) {
      matches.push(wk);
    }
  }
  const active = matches.filter((m) => !m.retired);
  const chosen = active.length > 0 ? active : matches;
  if (chosen.length === 0) {
    throw new RuntimeError(
      'IA-RUNTIME-REQUEST-INVALID',
      `Work kind '${valid}' is not an admitted @work-kind in this scope`,
      'ia position',
    );
  }
  if (chosen.length > 1) {
    throw new RuntimeError(
      'IA-RUNTIME-REQUEST-INVALID',
      `Work kind '${valid}' matches multiple admitted @work-kind records: ${chosen.map((m) => m.id).join(', ')}`,
      'ia position',
    );
  }
  checkRevision(chosen[0]!.ownerWorkspace);
  return chosen[0]!.id;
}

function boundDocumentPathOf(node: Node): string | undefined {
  const field = SOURCE_LOCATORS[node.discriminator];
  if (field === undefined) return undefined;
  const raw = statedText(node, field);
  if (raw === undefined || raw.length === 0) return undefined;
  const hash = raw.indexOf('#');
  return hash < 0 ? raw : raw.slice(0, hash);
}

interface WorkBindingMatch {
  readonly binding: Node;
  readonly capability?: Node;
  readonly profile?: Node;
}

function resolveLiveWorkBinding(
  handle: ReadHandle,
  within: string,
  nodes: ReadonlyMap<string, Node>,
  rowsOf: (identity: string) => readonly DirectedRow[],
  wk: WorkKindView,
): WorkBindingMatch | undefined {
  // Narrowed scopes cannot establish live-binding uniqueness or non-supersession because a superseding or competing
  // binding may lie outside `within`; fail closed to `'unbound'` without disclosing hidden records.
  if (!handle.isCompleteScope(within)) return undefined;
  const wkNode = nodes.get(wk.id);
  if (wkNode === undefined) return undefined;

  const candidates: Node[] = [];
  for (const node of nodes.values()) {
    if (node.discriminator !== 'execution-binding' || node.band !== 100) continue;
    if (statedText(node, 'binding.kind') !== 'work') continue;

    // Match binding.work via resolved field-ref or authored @work-kind ref (forward-compatible with WIR-7A/7B).
    const workRefs = rowsOf(node.identity)
      .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.work')
      .map((row) => row.counterpart);
    const authoredWorkRef = valuesAt(node, 'binding', 'work').find(
      (v) => v.kind === 'ref' && v.discriminator === 'work-kind',
    );
    const matchesWork =
      workRefs.includes(wk.id) ||
      (authoredWorkRef?.kind === 'ref' && authoredWorkRef.name.toLowerCase() === wkNode.name);
    if (!matchesWork) continue;

    const wsRefs = rowsOf(node.identity)
      .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.workspace')
      .map((row) => row.counterpart);
    if (wsRefs.length > 0 && !wsRefs.includes(wk.ownerWorkspace)) continue;

    candidates.push(node);
  }

  if (candidates.length === 0) return undefined;
  const candidateIds = new Set(candidates.map((c) => c.identity));
  const superseded = new Set<string>();
  for (const candidate of candidates) {
    for (const row of rowsOf(candidate.identity)) {
      if (row.kind === 'edge' && row.predicate === 'supersede' && row.direction === 'out') {
        if (candidateIds.has(row.counterpart)) superseded.add(row.counterpart);
      }
    }
  }
  const live = candidates.filter((c) => !superseded.has(c.identity));
  // Fail closed when multiple conflicting live bindings exist.
  if (live.length !== 1) return undefined;

  const binding = live[0]!;
  const targetId = rowsOf(binding.identity).find(
    (row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.target',
  )?.counterpart;
  const target = targetId === undefined ? undefined : nodes.get(targetId);
  const capability = target?.discriminator === 'capability' ? target : undefined;

  const profileId = rowsOf(binding.identity).find(
    (row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.profile',
  )?.counterpart;
  const profileNode = profileId === undefined ? undefined : nodes.get(profileId);
  const profile = profileNode?.discriminator === 'agent-profile' ? profileNode : undefined;

  return {
    binding,
    ...(capability === undefined ? {} : { capability }),
    ...(profile === undefined ? {} : { profile }),
  };
}

/**
 * Derive the complete (uncapped) knowledge record set for a seated `@work-kind` inside `within`:
 * - Matches `knowledge.reads`, `knowledge.read-refs`, and `knowledge.read-sources` strictly within the owner
 *   workspace's authored roots and the caller's authorized scope (`within`).
 * - Annotates every record with `#156` `maturity` (for work words) and `basisProvisional` standing.
 * - Shared by both `buildSeatedWorkContext` (runtime packet) and `captureKnowledge` (`@inventarch/kb` Tier 2).
 */
export function deriveWorkKindKnowledge(
  handle: ReadHandle,
  within: string,
  wk: WorkKindView,
  options: { readonly includeRuntimeObservations?: boolean } = {},
): DerivedWorkKindKnowledge {
  const read = { within };
  const snapshot = handle.snapshot(read);
  const records = snapshot.records.filter((node) => node.placement.kind !== 'runtime' && node.band !== 0);
  const nodes = new Map(records.map((node) => [node.identity, node] as const));
  const roots = handle.roots(read);
  const rootOf = new Map(snapshot.membership.map((row) => [row.identity, row.root] as const));

  const rowsCache = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = rowsCache.get(identity);
    if (rows === undefined) {
      rows = handle.directedView(identity, read).filter((row) => nodes.has(row.counterpart));
      rowsCache.set(identity, rows);
    }
    return rows;
  };

  const ownerPresent = nodes.has(wk.ownerWorkspace) && isPublicWorkspace(nodes.get(wk.ownerWorkspace)!);
  const ownAuthoredRoots = new Set(
    roots.filter((r) => r.workspace === wk.ownerWorkspace && r.placement === 'authored').map((r) => r.root),
  );
  const allAuthoredRoots = new Set(roots.filter((r) => r.placement === 'authored').map((r) => r.root));

  const inOwnerAuthoredClosure = (node: Node): boolean => {
    if (node.placement.kind !== 'authored') return false;
    if (!node.source.path.startsWith('.ia/src/') || node.source.path.startsWith('.ia/src/floor/')) return false;
    if (!ownerPresent) return true;
    const memRoot = rootOf.get(node.identity);
    if (ownAuthoredRoots.size > 0) {
      return (
        (memRoot !== undefined && ownAuthoredRoots.has(memRoot)) ||
        [...ownAuthoredRoots].some((declaredRoot) => reaches(declaredRoot, node.source.path))
      );
    }
    return memRoot === undefined || !allAuthoredRoots.has(memRoot);
  };

  const readSourceMatchesPath = (rawSelector: string, candidatePath: string): boolean => {
    const sel = rawSelector.trim().replace(/\s+@(?:authored|adopted|runtime|floor)$/, '');
    if (sel.length === 0) return false;
    return selects(sel, candidatePath) || reaches(sel, candidatePath);
  };

  const matchesReadSources = (node: Node): boolean => {
    if (wk.knowledge.readSources.length === 0) return false;
    const docPath = boundDocumentPathOf(node);
    return wk.knowledge.readSources.some(
      (sel) =>
        readSourceMatchesPath(sel, node.source.path) || (docPath !== undefined && readSourceMatchesPath(sel, docPath)),
    );
  };

  const selected = new Map<string, SeatedWorkKnowledgeItem['via']>();
  const priority: Record<SeatedWorkKnowledgeItem['via'], number> = {
    'read-ref': 0,
    'read-source': 1,
    'reads-word': 2,
  };
  const addSelected = (identity: string, via: SeatedWorkKnowledgeItem['via']): void => {
    const prev = selected.get(identity);
    if (prev === undefined || priority[via] < priority[prev]) selected.set(identity, via);
  };

  const unresolvedRefs: string[] = [];
  for (const ref of wk.knowledge.readRefs) {
    if (nodes.has(ref)) {
      addSelected(ref, 'read-ref');
    } else {
      unresolvedRefs.push(ref);
    }
  }

  const readWords = new Set(wk.knowledge.reads);
  const hasReadSources = wk.knowledge.readSources.length > 0;
  for (const node of records) {
    if (!inOwnerAuthoredClosure(node)) continue;
    if (readWords.size > 0) {
      if (!readWords.has(node.discriminator)) continue;
      if (hasReadSources && !matchesReadSources(node)) continue;
      addSelected(node.identity, hasReadSources ? 'read-source' : 'reads-word');
    } else if (hasReadSources) {
      if (matchesReadSources(node)) addSelected(node.identity, 'read-source');
    }
  }

  const assessMaturity = createWorkMaturityAssessor(handle, within, options);
  const basisCache = new Map<string, boolean>();
  const isBasisProvisional = (identity: string, visiting = new Set<string>()): boolean => {
    const cached = basisCache.get(identity);
    if (cached !== undefined) return cached;
    if (visiting.has(identity)) return false;
    const node = nodes.get(identity);
    if (node === undefined) return false;
    if (assessMaturity(node) === 'provisional') {
      basisCache.set(identity, true);
      return true;
    }
    visiting.add(identity);
    let provisional = false;
    for (const row of rowsOf(identity)) {
      if (row.kind !== 'edge') continue;
      const dependsOnCounterpart =
        (row.predicate === 'cite' && row.direction === 'out') ||
        (row.predicate === 'require' && row.direction === 'out') ||
        (row.predicate === 'ground' && row.direction === 'in');
      if (dependsOnCounterpart && isBasisProvisional(row.counterpart, visiting)) {
        provisional = true;
        break;
      }
    }
    visiting.delete(identity);
    basisCache.set(identity, provisional);
    return provisional;
  };

  const items: SeatedWorkKnowledgeItem[] = [...selected.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([identity, via]) => {
      const node = nodes.get(identity)!;
      const maturity = assessMaturity(node);
      return {
        identity,
        word: node.discriminator,
        via,
        ...(maturity === undefined ? {} : { maturity }),
        basisProvisional: isBasisProvisional(identity),
        digest: node.digest,
        sourcePath: node.source.path,
      };
    });

  const bindingMatch = resolveLiveWorkBinding(handle, within, nodes, rowsOf, wk);
  const stewardIdentity = ownerPresent
    ? rowsOf(wk.ownerWorkspace).find(
        (row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'composition.steward',
      )?.counterpart
    : undefined;

  return freeze({
    items,
    unresolvedRefs: [...new Set(unresolvedRefs)].sort(compare),
    ...(bindingMatch === undefined ? {} : { bindingIdentity: bindingMatch.binding.identity }),
    ...(bindingMatch?.capability === undefined ? {} : { capabilityIdentity: bindingMatch.capability.identity }),
    ...(stewardIdentity === undefined ? {} : { stewardIdentity }),
  });
}

function summarizeAuthority(
  handle: ReadHandle,
  within: string,
  wk: WorkKindView,
  nodes: ReadonlyMap<string, Node>,
  rowsOf: (identity: string) => readonly DirectedRow[],
  inOwnerClosure: (identity: string) => boolean,
): SeatedWorkAuthority {
  if (!nodes.has(wk.ownerWorkspace) || !isPublicWorkspace(nodes.get(wk.ownerWorkspace)!)) {
    return {
      mandates: [],
      excludedWords: [],
      covers: [],
      notice: 'owning @workspace is outside this narrowed scope',
    };
  }
  const refused = refusedMandates(handle);
  const deps = refusedDependencies(handle);
  if (refused.length > 0 || deps.length > 0) {
    const complete = handle.isCompleteScope(within);
    const detail = !complete
      ? 'an authored @mandate, or a record a mandate resolution reads, failed admission; read through a whole-workspace scope'
      : refused.length > 0
        ? `${refused[0]!.identity ?? `${refused[0]!.path}:${refused[0]!.line}`} failed admission: ${refused[0]!.code} ${refused[0]!.message}`
        : `${deps[0]!.dependent} depends on ${deps[0]!.reference} (${deps[0]!.path}:${deps[0]!.line}), which failed admission: ${deps[0]!.code} ${deps[0]!.message}`;
    return {
      mandates: [],
      excludedWords: [],
      covers: [],
      admissionRefused: true,
      notice: detail,
    };
  }
  const scopedIds = [
    ...new Set(
      rowsOf(wk.ownerWorkspace)
        .filter((row) => row.kind === 'field-ref' && row.direction === 'in' && row.field === 'authority.scope')
        .map((row) => row.counterpart)
        .filter((id) => {
          const node = nodes.get(id);
          return node !== undefined && node.discriminator === 'mandate' && node.band === 100 && inOwnerClosure(id);
        }),
    ),
  ].sort(compare);
  if (scopedIds.length === 0) {
    return {
      mandates: [],
      excludedWords: [],
      covers: [],
      notice: 'no authored @mandate governs this workspace, so no move or word is restricted',
    };
  }
  const authorities: MandateAuthority[] = [];
  for (const id of scopedIds) {
    try {
      authorities.push(mandateAuthorityOf(nodes.get(id)!));
    } catch (error) {
      return {
        mandates: [],
        excludedWords: [],
        covers: [],
        admissionRefused: true,
        notice: error instanceof Error ? error.message : 'mandate authority could not be read',
      };
    }
  }
  const restrictedMoves = authorities.filter((m) => m.moves !== undefined);
  const allowedMoves =
    restrictedMoves.length === 0
      ? undefined
      : MOVES.filter((move) => restrictedMoves.some((m) => m.moves!.includes(move)));
  const restrictedWords = authorities.filter((m) => m.words !== undefined);
  const allowedWords =
    restrictedWords.length === 0 ? undefined : [...new Set(restrictedWords.flatMap((m) => m.words!))].sort(compare);
  const excludedWords = [...new Set(authorities.flatMap((m) => m.excludedWords ?? []))].sort(compare);
  const covers = [...new Set(authorities.flatMap((m) => m.covers ?? []))].sort(compare);
  return {
    mandates: scopedIds,
    ...(allowedMoves === undefined ? {} : { allowedMoves }),
    ...(allowedWords === undefined ? {} : { allowedWords }),
    excludedWords,
    covers,
  };
}

function capabilityCellsFor(
  capability: Node,
  nodes: ReadonlyMap<string, Node>,
  rowsOf: (identity: string) => readonly DirectedRow[],
  key: ScopeKey,
): readonly PositionCell[] {
  const playbooks = [
    ...new Set(
      rowsOf(capability.identity)
        .filter((row) => row.direction === 'out')
        .map((row) => row.counterpart)
        .filter((id) => nodes.get(id)?.discriminator === 'playbook'),
    ),
  ]
    .sort((a, b) => nodes.get(b)!.band - nodes.get(a)!.band || compare(a, b))
    .slice(0, CAPABILITY_CELLS_LIMIT);

  const primitive = key.primitive ?? SHAPE_ROWS[key.shape].primitive;
  const phaseAt = PHASES.indexOf(key.phase);
  return playbooks.map((identity): PositionCell => {
    const node = nodes.get(identity)!;
    const fragment = `${key.phase}/${primitive}`;
    const text = fragmentText(node, fragment);
    if (text !== undefined) {
      return { playbook: identity, address: `${identity}#${fragment}`, text };
    }
    const has = (phase: Phase): boolean =>
      node.cells.some((cell) => cell.phase === phase && cell.primitive === primitive);
    const distance = (phase: Phase): number => {
      const apart = Math.abs(PHASES.indexOf(phase) - phaseAt);
      return Math.min(apart, PHASES.length - apart);
    };
    const nearest = PHASES.filter(has).sort(
      (a, b) => distance(a) - distance(b) || PHASES.indexOf(a) - PHASES.indexOf(b),
    )[0];
    return {
      playbook: identity,
      missing: `${identity}#${fragment}`,
      ...(nearest === undefined ? {} : { nearest }),
      message:
        nearest === undefined
          ? `no cell; no phase has a cell at ${primitive}`
          : `no cell; nearest phase with a cell: ${nearest}`,
    };
  });
}

/**
 * Assemble the immutable read-only `SeatedWorkContext` for an admitted `@work-kind` seat inside `within`.
 */
export function buildSeatedWorkContext(
  handle: ReadHandle,
  within: string,
  wk: WorkKindView,
  key: ScopeKey,
  limit: number = WORK_CONTEXT_KNOWLEDGE_LIMIT,
): SeatedWorkContext {
  const read = { within };
  const snapshot = handle.snapshot(read);
  const records = snapshot.records.filter((node) => node.placement.kind !== 'runtime' && node.band !== 0);
  const nodes = new Map(records.map((node) => [node.identity, node] as const));
  const rowsCache = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = rowsCache.get(identity);
    if (rows === undefined) {
      rows = handle.directedView(identity, read).filter((row) => nodes.has(row.counterpart));
      rowsCache.set(identity, rows);
    }
    return rows;
  };

  const derived = deriveWorkKindKnowledge(handle, within, wk, { includeRuntimeObservations: false });
  const resolved = derived.items.slice(0, limit);
  const omittedCount = Math.max(0, derived.items.length - resolved.length);

  const roots = handle.roots(read);
  const rootOf = new Map(snapshot.membership.map((row) => [row.identity, row.root] as const));
  const ownRoots = new Set(roots.filter((r) => r.workspace === wk.ownerWorkspace).map((r) => r.root));
  const allRoots = new Set(roots.map((r) => r.root));
  const inOwnerClosure = (identity: string): boolean => {
    const memRoot = rootOf.get(identity);
    if (memRoot === undefined) return true;
    return ownRoots.size > 0 ? ownRoots.has(memRoot) : !allRoots.has(memRoot);
  };
  const authority = summarizeAuthority(handle, within, wk, nodes, rowsOf, inOwnerClosure);
  const bindingMatch = resolveLiveWorkBinding(handle, within, nodes, rowsOf, wk);

  let capability: SeatedWorkCapability;
  if (bindingMatch === undefined) {
    capability = { availability: 'unbound', cells: [] };
  } else if (bindingMatch.capability === undefined) {
    capability = {
      availability: 'unbound',
      bindingIdentity: bindingMatch.binding.identity,
      ...(bindingMatch.profile === undefined ? {} : { profileIdentity: bindingMatch.profile.identity }),
      cells: [],
    };
  } else {
    const hasServes = bindingMatch.capability.sections.some((s) => s.name === 'serves');
    capability = {
      availability: hasServes ? 'available' : 'unchecked',
      bindingIdentity: bindingMatch.binding.identity,
      capabilityIdentity: bindingMatch.capability.identity,
      ...(bindingMatch.profile === undefined ? {} : { profileIdentity: bindingMatch.profile.identity }),
      cells: capabilityCellsFor(bindingMatch.capability, nodes, rowsOf, key),
    };
  }

  return freeze({
    workKind: {
      identity: wk.id,
      ownerWorkspace: wk.ownerWorkspace,
      workspaceName: wk.workspaceName,
      localId: wk.localId,
      shorthand: wk.shorthand,
      transforms: wk.transforms,
      answers: wk.answers,
      digest: wk.digest,
      retired: wk.retired,
      ...(wk.supersededBy === undefined ? {} : { supersededBy: wk.supersededBy }),
    },
    knowledge: {
      declaredReads: wk.knowledge.reads,
      declaredReadRefs: wk.knowledge.readRefs,
      declaredReadSources: wk.knowledge.readSources,
      resolved,
      truncated: omittedCount > 0,
      omittedCount,
      unresolvedRefs: derived.unresolvedRefs,
    },
    keeps: {
      words: wk.knowledge.keeps,
      refs: wk.knowledge.keepRefs,
      sources: wk.knowledge.keepSources,
    },
    delivery: {
      ...wk.delivery,
      destination: wk.destination,
      acceptance: wk.acceptance,
    },
    authority,
    capability,
    readOnlyNotice: 'packet-reads-only-no-delivery-recorded',
  });
}
