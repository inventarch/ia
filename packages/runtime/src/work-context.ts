import { PHASES, SHAPE_ROWS, parseWorkKindRef } from '@inventarch/language';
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
 * - Enforces PT5 narrowed-scope concealment (hidden === missing), marks narrowed-scope unchecked standing and
 *   authority explicitly as scope-only, and enforces fail-closed `invalid-revision` gating on complete scopes.
 * - Annotates resolved work-system records with `provisional` | `ratified` maturity (mirroring `#156`'s
 *   `classifyEvidenceAttribution` + `agentMatchTokens` + descendant-owner rules verbatim; delegates directly to
 *   `createMaturityEvaluator` once `#454` merges) and iterative reverse-BFS `basisProvisional` lineage standing.
 */

export const WORK_CONTEXT_KNOWLEDGE_LIMIT = 64;

export type WorkMaturity = 'provisional' | 'ratified';
/**
 * Whether a record rests on a provisional input:
 * - `true`: directly provisional or transitively depends on an in-scope provisional work record.
 * - `false`: complete scope verified no provisional dependency.
 * - `'unknown'`: narrowed scope found no in-scope provisional dependency, but hidden out-of-scope records were not checked.
 */
export type WorkBasisStanding = boolean | 'unknown';
export const WORK_CONTEXT_WORDS = Object.freeze(['decision', 'milestone', 'plan', 'spec', 'task'] as const);
const WORK_WORD_SET: ReadonlySet<string> = new Set(WORK_CONTEXT_WORDS);
const CAPABILITY_CELLS_LIMIT = 4;
const PLACEMENT_SUFFIXES = ['@authored', '@adopted', '@runtime', '@floor'] as const;

type EvidenceAttribution = 'self' | 'other' | 'unknown';

export interface ParsedWorkKindShorthand {
  readonly workspaceName: string;
  readonly localId: string;
}

/** Format `<workspaceName>#<localId>` shorthand for a `@work-kind`. */
export function formatWorkKindShorthand(workspaceName: string, localId: string): string {
  return `${workspaceName}#${localId}`;
}

/** Parse `<workspaceName>#<localId>` shorthand via `@inventarch/language`'s `parseWorkKindRef`; returns undefined if malformed. */
export function parseWorkKindShorthand(text: string): ParsedWorkKindShorthand | undefined {
  if (typeof text !== 'string') return undefined;
  const parsed = parseWorkKindRef(text);
  if (parsed === undefined) return undefined;
  return { workspaceName: parsed.workspace, localId: parsed.localId };
}

/** Strip an optional trailing whitespace + `@<placement>` suffix in strict O(n) time without backtracking regexes. */
function normalizeReadSourceSelector(rawSelector: string): string {
  const trimmed = rawSelector.trim();
  for (const suffix of PLACEMENT_SUFFIXES) {
    if (trimmed.length > suffix.length && trimmed.endsWith(suffix)) {
      const before = trimmed[trimmed.length - suffix.length - 1]!;
      if (/\s/.test(before)) {
        return trimmed.slice(0, trimmed.length - suffix.length).trimEnd();
      }
    }
  }
  return trimmed;
}

function safeReaches(from: string, to: string): boolean {
  try {
    return reaches(from, to);
  } catch {
    return false;
  }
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
   * `true` when this record is itself provisional OR depends (`cite`, `require`, `grounded-by`) on an in-scope
   * provisional work record; `false` on a complete scope with no provisional dependency; `'unknown'` on a narrowed
   * scope where no in-scope dependency is provisional (out-of-scope records were not checked).
   */
  readonly basisProvisional: WorkBasisStanding;
  readonly digest: string;
  readonly sourcePath: string;
}

export interface SeatedWorkParticipantAuthority {
  /** Admitted `@agent` identity (or authored `@agent <name>`, `'all'` for general-only, or `'other agents'` when general mandates coexist with named participants). */
  readonly participant: string;
  readonly mandates: readonly string[];
  /** Effective moves allowed for this participant; omitted when at least one binding mandate restricts no move. */
  readonly allowedMoves?: readonly Move[];
  /** Effective word allow-list combining general word ceilings and participant `authority.words` grants, when restricted. */
  readonly allowedWords?: readonly string[];
  readonly excludedWords: readonly string[];
  readonly covers: readonly string[];
}

export interface SeatedWorkAuthority {
  readonly scopeComplete: boolean;
  readonly mandates: readonly string[];
  /** Per-participant effective authority (matching `governingMandates` + `profileRefusal` without cross-participant pooling). */
  readonly byParticipant: readonly SeatedWorkParticipantAuthority[];
  /** Populated only when `byParticipant.length === 1` and `scopeComplete === true` (never pooled across participants). */
  readonly allowedMoves?: readonly Move[];
  /** Populated only when `byParticipant.length === 1` and `scopeComplete === true`. */
  readonly allowedWords?: readonly string[];
  readonly excludedWords: readonly string[];
  readonly covers: readonly string[];
  readonly admissionRefused?: true;
  readonly notice?: string;
}

export interface SeatedWorkCapability {
  /**
   * - `'unbound'`: no unique live `binding.kind work` `@execution-binding` (or narrowed scope).
   * - `'declared'`: unique live binding names a `@capability` with a `serves` section (read-only metadata; never activation permission).
   * - `'unchecked'`: unique live binding names a `@capability` without `serves`.
   */
  readonly availability: 'unbound' | 'declared' | 'unchecked';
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
    readonly scopeComplete: boolean;
    readonly declaredReads: readonly string[];
    readonly declaredReadRefs: readonly string[];
    readonly declaredReadSources: readonly string[];
    readonly resolved: readonly SeatedWorkKnowledgeItem[];
    readonly truncated: boolean;
    readonly omittedCount: number;
    readonly unresolvedRefs: readonly string[];
    /** Declared `knowledge.read-sources` selectors that matched zero records under this work kind's combined `reads` + `read-sources` filter (present only when nonempty). */
    readonly unmatchedReadSources?: readonly string[];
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
  readonly unmatchedReadSources: readonly string[];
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

function statesValue(node: CompiledRecord, section: string, key: string): boolean {
  return valuesAt(node, section, key).length > 0;
}

const nonblank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

/**
 * Mirrors `@inventarch/language`'s `classifyEvidenceAttribution` (`#156` / `#454` `sameActor` predicate) verbatim so
 * WIR-9 shares identical independent-verification semantics before `#454` merges onto `main`.
 */
function normalizedActorToken(value: string | undefined): string | undefined {
  let trimmed = value?.trim().replace(/\s+/g, ' ').toLowerCase();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  if (trimmed.startsWith('@agent ')) {
    trimmed = trimmed.slice('@agent '.length).trim();
  } else if (trimmed === '@agent') {
    return undefined;
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

const sameActor = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

function classifyEvidenceAttribution(input: {
  readonly owners: readonly (string | undefined)[];
  readonly ownerAgents: readonly (string | undefined)[];
  readonly hasUnresolvedOwnerAgent?: boolean;
  readonly evaluator?: string;
  readonly actor?: string;
}): EvidenceAttribution {
  const known = [...input.owners, ...input.ownerAgents]
    .map(normalizedActorToken)
    .filter((value): value is string => value !== undefined);
  const evaluator = normalizedActorToken(input.evaluator);
  const judge = evaluator ?? normalizedActorToken(input.actor);
  if (judge !== undefined && known.some((name) => sameActor(name, judge))) return 'self';
  if (evaluator === undefined) return 'unknown';
  if (input.hasUnresolvedOwnerAgent === true) return 'unknown';
  return known.length === 0 ? 'unknown' : 'other';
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
 * Memoized work-word maturity evaluator mirroring `#156` (`#454` `createMaturityEvaluator`), keeping band-0
 * observations excluded on `PositionBody` (R15).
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

  const memberOwnership = (
    subject: Node,
  ): {
    readonly owners: readonly (string | undefined)[];
    readonly ownerAgents: readonly (string | undefined)[];
    readonly hasUnresolvedOwnerAgent: boolean;
  } => {
    const owners: (string | undefined)[] = [];
    const ownerAgents: (string | undefined)[] = [];
    // Narrowed scopes can hide member tasks/milestones whose owners match the evaluator, so fail closed (`unknown`).
    let hasUnresolvedOwnerAgent = !complete;
    const collectFrom = (memberId: string): void => {
      const member = nodeOf(memberId);
      if (member === undefined) return;
      owners.push(statedText(member, 'work.owner'));
      const agent = refs(memberId, 'work.owner-agent', 'out', 'agent')[0];
      if (agent !== undefined) ownerAgents.push(agent);
      else if (statesField(member, 'work', 'owner-agent')) hasUnresolvedOwnerAgent = true;
    };
    if (subject.discriminator === 'milestone') {
      for (const taskId of refs(subject.identity, 'work.milestone', 'in', 'task')) collectFrom(taskId);
    } else if (subject.discriminator === 'plan') {
      for (const milestoneId of refs(subject.identity, 'work.plan', 'in', 'milestone')) {
        collectFrom(milestoneId);
        for (const taskId of refs(milestoneId, 'work.milestone', 'in', 'task')) collectFrom(taskId);
      }
    }
    return { owners, ownerAgents, hasUnresolvedOwnerAgent };
  };

  const hasQualifyingEvidence = (identity: string): boolean => {
    const subject = nodeOf(identity);
    if (subject === undefined) return false;
    const ownerAgent = refs(identity, 'work.owner-agent', 'out', 'agent')[0];
    const ownerAgentStated = statesField(subject, 'work', 'owner-agent');
    const extra =
      subject.discriminator === 'milestone' || subject.discriminator === 'plan' ? memberOwnership(subject) : undefined;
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
      const evaluator = nonblank(statedText(obs, 'evidence.evaluator'));
      const actor = nonblank(statedText(obs, 'evidence.actor'));
      const attribution = classifyEvidenceAttribution({
        owners: [statedText(subject, 'work.owner'), ...(extra?.owners ?? [])],
        ownerAgents: [ownerAgent, ...(extra?.ownerAgents ?? [])],
        hasUnresolvedOwnerAgent:
          (ownerAgentStated && ownerAgent === undefined) || extra?.hasUnresolvedOwnerAgent === true,
        ...(evaluator === undefined ? {} : { evaluator }),
        ...(actor === undefined ? {} : { actor }),
      });
      if (attribution === 'other') return true;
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

/**
 * Resolve the unique live `@work-kind` bound to an admitted `@capability` seat via a live band-100
 * `binding.kind work` `@execution-binding` on a complete scope. Fails closed (returns `undefined`) on narrowed scopes,
 * ambiguous live bindings, or when the bound `@work-kind` is not an admitted public `workspace-system` record.
 */
export function resolveCapabilityWorkKind(
  handle: ReadHandle,
  within: string,
  capabilityId: string,
): string | undefined {
  if (!handle.isCompleteScope(within)) return undefined;
  const read = { within };
  const snapshot = handle.snapshot(read);
  const records = snapshot.records.filter((node) => node.placement.kind !== 'runtime' && node.band !== 0);
  const nodes = new Map(records.map((node) => [node.identity, node] as const));
  const capNode = nodes.get(capabilityId);
  if (capNode === undefined || capNode.discriminator !== 'capability') return undefined;

  const rowsCache = new Map<string, readonly DirectedRow[]>();
  const rowsOf = (identity: string): readonly DirectedRow[] => {
    let rows = rowsCache.get(identity);
    if (rows === undefined) {
      rows = handle.directedView(identity, read).filter((row) => nodes.has(row.counterpart));
      rowsCache.set(identity, rows);
    }
    return rows;
  };

  // Collect candidate `@work-kind` records referenced by any band-100 `binding.kind work` binding pointing at
  // `capabilityId`, then verify each candidate through `resolveLiveWorkBinding` across ALL bindings of that work
  // kind so superseded (`c1` -> `c2`) or conflicting bindings never attach stale `workContext` to `capabilityId`.
  const candidateWorkKinds = new Set<string>();
  for (const node of records) {
    if (node.discriminator !== 'execution-binding' || node.band !== 100) continue;
    if (statedText(node, 'binding.kind') !== 'work') continue;
    const targets = rowsOf(node.identity)
      .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.target')
      .map((row) => row.counterpart);
    if (!targets.includes(capabilityId)) continue;

    const workRefs = rowsOf(node.identity)
      .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'binding.work')
      .map((row) => row.counterpart)
      .filter((id) => {
        const target = nodes.get(id);
        return target !== undefined && isPublicWorkKind(target);
      });
    for (const id of workRefs) candidateWorkKinds.add(id);

    if (workRefs.length === 0) {
      const authoredWorkRef = valuesAt(node, 'binding', 'work').find(
        (v) => v.kind === 'ref' && v.discriminator === 'work-kind',
      );
      if (authoredWorkRef?.kind === 'ref') {
        const id = `workspace-system/definition/work-kind/${authoredWorkRef.name.toLowerCase()}`;
        const target = nodes.get(id);
        if (target !== undefined && isPublicWorkKind(target)) candidateWorkKinds.add(id);
      }
    }
  }
  if (candidateWorkKinds.size === 0) return undefined;

  const matchedWorkKinds: string[] = [];
  for (const wkId of [...candidateWorkKinds].sort(compare)) {
    const wk = projectWorkKind(handle, wkId, within);
    if (wk === undefined) continue;
    const liveMatch = resolveLiveWorkBinding(handle, within, nodes, rowsOf, wk);
    if (liveMatch?.capability?.identity === capabilityId) {
      matchedWorkKinds.push(wkId);
    }
  }
  return matchedWorkKinds.length === 1 ? matchedWorkKinds[0] : undefined;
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
 * Compute iterative reverse-BFS `basisProvisional` closure across all in-scope `records`:
 * starts from directly provisional records and marks every dependent that `cite`s, `require`s, or is `ground`ed-by
 * a provisional record. O(V + E), order-independent on cycles, and stack-safe on arbitrarily long chains.
 */
function computeBasisProvisionalSet(
  records: readonly Node[],
  rowsOf: (identity: string) => readonly DirectedRow[],
  assessMaturity: (node: Node) => WorkMaturity | undefined,
): ReadonlySet<string> {
  const provisional = new Set<string>();
  const queue: string[] = [];
  for (const node of records) {
    if (assessMaturity(node) === 'provisional') {
      provisional.add(node.identity);
      queue.push(node.identity);
    }
  }
  if (queue.length === 0) return provisional;

  // Build reverse dependency edges: target -> records that depend on target.
  const dependentsOf = new Map<string, string[]>();
  const addDependent = (target: string, dependent: string): void => {
    let list = dependentsOf.get(target);
    if (list === undefined) {
      list = [];
      dependentsOf.set(target, list);
    }
    list.push(dependent);
  };
  for (const node of records) {
    for (const row of rowsOf(node.identity)) {
      if (row.kind !== 'edge') continue;
      if ((row.predicate === 'cite' || row.predicate === 'require') && row.direction === 'out') {
        addDependent(row.counterpart, node.identity);
      } else if (row.predicate === 'ground' && row.direction === 'in') {
        addDependent(row.counterpart, node.identity);
      }
    }
  }

  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    for (const dependent of dependentsOf.get(current) ?? []) {
      if (!provisional.has(dependent)) {
        provisional.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return provisional;
}

/**
 * Derive the complete (uncapped) knowledge record set for a seated `@work-kind` inside `within`:
 * - Matches `knowledge.reads`, `knowledge.read-refs`, and `knowledge.read-sources` strictly within the owner
 *   workspace's own membership roots and the caller's authorized scope (`within`). When `reads` is nonempty,
 *   `read-sources` narrows matching records of those words; when `reads` is empty, `read-sources` selects all
 *   eligible records under those sources. When the owner workspace is outside a narrowed scope, selects only
 *   explicit `read-refs`.
 * - Sorts explicit `read-refs` ahead of `read-source` and `reads-word` entries (tie-breaking by identity) so bounded
 *   packet truncation never drops an explicitly named `read-ref`.
 * - Annotates every record with `#156` `maturity` (for work words) and iterative reverse-BFS `basisProvisional`
 *   standing (`'unknown'` on narrowed scopes when no in-scope dependency is provisional).
 * - Shared by both `buildSeatedWorkContext` (runtime packet) and `captureKnowledge` (`@inventarch/kb` Tier 2).
 */
export function deriveWorkKindKnowledge(
  handle: ReadHandle,
  within: string,
  wk: WorkKindView,
  options: { readonly includeRuntimeObservations?: boolean } = {},
): DerivedWorkKindKnowledge {
  const read = { within };
  const complete = handle.isCompleteScope(within);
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
    // When the owning workspace lies outside a narrowed scope, never widen to every authored record in scope.
    if (!ownerPresent) return false;
    const memRoot = rootOf.get(node.identity);
    // Rely strictly on longest-root membership so a parent workspace never pulls in a nested workspace's records.
    if (ownAuthoredRoots.size > 0) return memRoot !== undefined && ownAuthoredRoots.has(memRoot);
    return memRoot === undefined || !allAuthoredRoots.has(memRoot);
  };

  // Pre-normalize each `read-sources` selector ONCE per source in strict O(n) time (no per-record regex).
  const normalizedReadSources = wk.knowledge.readSources.map((raw) => ({
    raw,
    selector: normalizeReadSourceSelector(raw),
  }));

  const matchedReadSources = new Set<string>();
  const matchesReadSources = (node: Node): boolean => {
    if (normalizedReadSources.length === 0) return false;
    const docPath = boundDocumentPathOf(node);
    let matched = false;
    for (const { raw, selector } of normalizedReadSources) {
      if (selector.length === 0) continue;
      if (
        selects(selector, node.source.path) ||
        safeReaches(selector, node.source.path) ||
        (docPath !== undefined && (selects(selector, docPath) || safeReaches(selector, docPath)))
      ) {
        matchedReadSources.add(raw);
        matched = true;
      }
    }
    return matched;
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

  const unmatchedReadSources = ownerPresent
    ? wk.knowledge.readSources.filter((sel) => !matchedReadSources.has(sel))
    : [];

  const assessMaturity = createWorkMaturityAssessor(handle, within, options);
  const provisionalSet = computeBasisProvisionalSet(records, rowsOf, assessMaturity);

  // Order explicit `read-refs` first (then `read-source`, then `reads-word`), tie-breaking by identity, so bounded
  // packet truncation never drops an explicitly cited `read-ref`.
  const items: SeatedWorkKnowledgeItem[] = [...selected.entries()]
    .sort(([aId, aVia], [bId, bVia]) => priority[aVia] - priority[bVia] || compare(aId, bId))
    .map(([identity, via]) => {
      const node = nodes.get(identity)!;
      const maturity = assessMaturity(node);
      const isProvisional = provisionalSet.has(identity);
      const basisProvisional: WorkBasisStanding = isProvisional ? true : complete ? false : 'unknown';
      return {
        identity,
        word: node.discriminator,
        via,
        ...(maturity === undefined ? {} : { maturity }),
        basisProvisional,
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
    unmatchedReadSources,
    ...(bindingMatch === undefined ? {} : { bindingIdentity: bindingMatch.binding.identity }),
    ...(bindingMatch?.capability === undefined ? {} : { capabilityIdentity: bindingMatch.capability.identity }),
    ...(stewardIdentity === undefined ? {} : { stewardIdentity }),
  });
}

function effectiveParticipantAuthority(
  participant: string,
  binding: readonly MandateAuthority[],
): SeatedWorkParticipantAuthority {
  const mandates = binding.map((m) => m.identity).sort(compare);
  // Matches `profileRefusal`: a move is allowed when ANY binding mandate grants it or states no `moves`.
  const unrestrictedMoves = binding.some((m) => m.moves === undefined);
  const allowedMoves = unrestrictedMoves
    ? undefined
    : MOVES.filter((move) => binding.some((m) => m.moves!.includes(move)));

  // 1. Participant-less mandates stating `authority.words` act as a word ceiling (intersection across ceilings).
  const ceilings = binding.filter((m) => m.participant === undefined && m.words !== undefined);
  let ceilingSet: Set<string> | undefined;
  if (ceilings.length > 0) {
    ceilingSet = new Set(ceilings[0]!.words!);
    for (const ceiling of ceilings.slice(1)) {
      const next = new Set(ceiling.words!);
      ceilingSet = new Set([...ceilingSet].filter((w) => next.has(w)));
    }
  }

  // 2. Granting mandates: include participant-specific `authority.words` limits (matching `profileRefusal`, where a
  // word is allowed only when a mandate granting the requested move omits `words` or lists the word).
  const coversAllAllowedMoves = (m: MandateAuthority): boolean =>
    m.moves === undefined || (allowedMoves !== undefined && allowedMoves.every((move) => m.moves!.includes(move)));
  const unrestrictedWords =
    binding.every((m) => m.words === undefined) ||
    binding.some((m) => m.words === undefined && coversAllAllowedMoves(m));
  let grantedSet: Set<string> | undefined;
  if (!unrestrictedWords) {
    grantedSet = new Set(binding.flatMap((m) => m.words ?? []));
  }

  let allowedWords: readonly string[] | undefined;
  if (ceilingSet !== undefined && grantedSet !== undefined) {
    allowedWords = [...grantedSet].filter((w) => ceilingSet.has(w)).sort(compare);
  } else if (ceilingSet !== undefined) {
    allowedWords = [...ceilingSet].sort(compare);
  } else if (grantedSet !== undefined) {
    allowedWords = [...grantedSet].sort(compare);
  }

  const excludedWords = [...new Set(binding.flatMap((m) => m.excludedWords ?? []))].sort(compare);
  const covers = [...new Set(binding.flatMap((m) => m.covers ?? []))].sort(compare);
  return {
    participant,
    mandates,
    ...(allowedMoves === undefined ? {} : { allowedMoves }),
    ...(allowedWords === undefined ? {} : { allowedWords }),
    excludedWords,
    covers,
  };
}

function summarizeAuthority(
  handle: ReadHandle,
  within: string,
  wk: WorkKindView,
  nodes: ReadonlyMap<string, Node>,
  rowsOf: (identity: string) => readonly DirectedRow[],
  inOwnerClosure: (identity: string) => boolean,
): SeatedWorkAuthority {
  const complete = handle.isCompleteScope(within);
  if (!complete) {
    // Narrowed scopes can hide governing or refused mandates; return one fixed non-leaking notice.
    return {
      scopeComplete: false,
      mandates: [],
      byParticipant: [],
      excludedWords: [],
      covers: [],
      notice: 'not checked in this scope (narrowed scope may omit governing mandates)',
    };
  }
  if (!nodes.has(wk.ownerWorkspace) || !isPublicWorkspace(nodes.get(wk.ownerWorkspace)!)) {
    return {
      scopeComplete: true,
      mandates: [],
      byParticipant: [],
      excludedWords: [],
      covers: [],
      notice: 'owning @workspace is not admitted in this scope',
    };
  }
  const refused = refusedMandates(handle);
  const deps = refusedDependencies(handle);
  if (refused.length > 0 || deps.length > 0) {
    const detail =
      refused.length > 0
        ? `${refused[0]!.identity ?? `${refused[0]!.path}:${refused[0]!.line}`} failed admission: ${refused[0]!.code} ${refused[0]!.message}`
        : `${deps[0]!.dependent} depends on ${deps[0]!.reference} (${deps[0]!.path}:${deps[0]!.line}), which failed admission: ${deps[0]!.code} ${deps[0]!.message}`;
    return {
      scopeComplete: true,
      mandates: [],
      byParticipant: [],
      excludedWords: [],
      covers: [],
      admissionRefused: true,
      notice: detail,
    };
  }

  // Matches `mandate-modes.ts` `governingMandates` for `workspace` + delivery/keep paths: includes band-100 mandates
  // in the workspace's closure whose `authority.scope` names `wk.ownerWorkspace`, whose `authority.covers` covers
  // `wk.destination` (or `wk.knowledge.keepSources`), OR participant-only mandates (neither `scope` nor `covers`
  // stated with a value, and `participant` stated).
  const coveredTargets = [wk.destination.trim(), ...wk.knowledge.keepSources.map(normalizeReadSourceSelector)].filter(
    (target) => target.length > 0,
  );
  const coversDeliveryPath = (node: Node): boolean => {
    if (coveredTargets.length === 0) return false;
    const patterns = valuesAt(node, 'authority', 'covers').flatMap((v) => ('text' in v ? [v.text] : []));
    return patterns.some((pattern) =>
      coveredTargets.some((target) => {
        const probe = target.endsWith('/') ? `${target}__delivery__` : target;
        return (
          selects(pattern, target) ||
          selects(pattern, probe) ||
          safeReaches(pattern, target) ||
          safeReaches(target, pattern)
        );
      }),
    );
  };

  const governingNodes: Node[] = [];
  for (const node of nodes.values()) {
    if (node.discriminator !== 'mandate' || node.band !== 100) continue;
    if (!inOwnerClosure(node.identity)) continue;
    const hasScopeOrCovers = statesValue(node, 'authority', 'scope') || statesValue(node, 'authority', 'covers');
    if (hasScopeOrCovers) {
      const scopedWs = rowsOf(node.identity)
        .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'authority.scope')
        .map((row) => row.counterpart);
      if (scopedWs.includes(wk.ownerWorkspace) || coversDeliveryPath(node)) governingNodes.push(node);
    } else if (statesField(node, 'authority', 'participant')) {
      governingNodes.push(node);
    }
  }
  governingNodes.sort((a, b) => compare(a.identity, b.identity));

  if (governingNodes.length === 0) {
    return {
      scopeComplete: true,
      mandates: [],
      byParticipant: [],
      excludedWords: [],
      covers: [],
      notice: 'no authored @mandate governs this workspace, so no move or word is restricted',
    };
  }

  const resolved: { readonly participant?: string; readonly authority: MandateAuthority }[] = [];
  for (const node of governingNodes) {
    try {
      const authority = mandateAuthorityOf(node);
      const agentId = rowsOf(node.identity)
        .filter((row) => row.kind === 'field-ref' && row.direction === 'out' && row.field === 'authority.participant')
        .map((row) => row.counterpart)
        .find((id) => nodes.get(id)?.discriminator === 'agent');
      const participant =
        authority.participant === undefined ? undefined : (agentId ?? `@agent ${authority.participant}`);
      resolved.push({ ...(participant === undefined ? {} : { participant }), authority });
    } catch (error) {
      return {
        scopeComplete: true,
        mandates: [],
        byParticipant: [],
        excludedWords: [],
        covers: [],
        admissionRefused: true,
        notice: error instanceof Error ? error.message : 'mandate authority could not be read',
      };
    }
  }

  const shared = resolved.filter((r) => r.participant === undefined).map((r) => r.authority);
  const participantNames = [
    ...new Set(resolved.map((r) => r.participant).filter((p): p is string => p !== undefined)),
  ].sort(compare);

  const byParticipant: SeatedWorkParticipantAuthority[] =
    participantNames.length === 0
      ? [effectiveParticipantAuthority('all', shared)]
      : [
          ...participantNames.map((participant) =>
            effectiveParticipantAuthority(participant, [
              ...shared,
              ...resolved.filter((r) => r.participant === participant).map((r) => r.authority),
            ]),
          ),
          ...(shared.length > 0 ? [effectiveParticipantAuthority('other agents', shared)] : []),
        ];

  const mandates = governingNodes.map((n) => n.identity);
  const excludedWords = [...new Set(byParticipant.flatMap((p) => p.excludedWords))].sort(compare);
  const covers = [...new Set(byParticipant.flatMap((p) => p.covers))].sort(compare);
  const single = byParticipant.length === 1 ? byParticipant[0]! : undefined;
  return {
    scopeComplete: true,
    mandates,
    byParticipant,
    ...(single?.allowedMoves === undefined ? {} : { allowedMoves: single.allowedMoves }),
    ...(single?.allowedWords === undefined ? {} : { allowedWords: single.allowedWords }),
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
  const complete = handle.isCompleteScope(within);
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
      availability: hasServes ? 'declared' : 'unchecked',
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
      scopeComplete: complete,
      declaredReads: wk.knowledge.reads,
      declaredReadRefs: wk.knowledge.readRefs,
      declaredReadSources: wk.knowledge.readSources,
      resolved,
      truncated: omittedCount > 0,
      omittedCount,
      unresolvedRefs: derived.unresolvedRefs,
      ...(derived.unmatchedReadSources.length === 0 ? {} : { unmatchedReadSources: derived.unmatchedReadSources }),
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
