import { classifyEvidenceAttribution } from '@inventarch/language';
import type { EvidenceAttribution } from '@inventarch/language';
import type { Node } from '@inventarch/graph';
import { DbError } from '@inventarch/db';
import type { ReadHandle, Readiness } from '@inventarch/db';
import { statedText } from './render.js';

/**
 * Shared work-word maturity and independent-evidence assessment (SPEC, maturity and independent verification;
 * inventarch/ia#156).
 *
 * Every work-system word (`decision`, `spec`, `task`, `plan`, `milestone`) maps onto one of two maturities:
 * - `ratified`: a `@decision` with `work.status made`, a `@spec` with `work.status accepted`, a `@task` with
 *   `work.status closed` backed by qualifying independent exit evidence, or a `@milestone`/`@plan` with `work.status
 *   closed` backed by qualifying independent exit evidence (its own, or every member independently evidenced with no
 *   unread/refused member).
 * - `provisional`: every other status (including `open`, `draft`, `proposed`, `held`, `superseded`, `withdrawn`,
 *   `dropped`), and any `closed` `@task`, `@milestone` or `@plan` that lacks qualifying independent exit evidence.
 *
 * Non-work words carry no maturity.
 *
 * Exit evidence qualifies only when an admitted `@observation` records `evidence.verdict success`, its
 * `evidence.subject-revision` reads `current` under the handle's `readiness`, and its attribution is `other` (its
 * evaluator is established not to be the actor whose work it judges). Self-attributed observations (`self`) and
 * observations whose independence cannot be verified (`unknown`) are still reported where evidence is listed, but
 * never satisfy a verdict, prerequisite, milestone/plan satisfaction or ratification.
 */

export type Maturity = 'provisional' | 'ratified';
export const WORK_WORDS = Object.freeze(['decision', 'milestone', 'plan', 'spec', 'task'] as const);
export type WorkWord = (typeof WORK_WORDS)[number];
export const isWorkWord = (word: string): word is WorkWord => (WORK_WORDS as readonly string[]).includes(word);

export type { EvidenceAttribution };

export interface EvaluatedObservation {
  readonly observation: string;
  readonly verdict?: string;
  readonly readiness?: Readiness;
  readonly evaluator?: string;
  readonly actor?: string;
  readonly attribution: EvidenceAttribution;
}

export interface ExitEvidenceSelection {
  /** First current success observation with independent (`other`) attribution, if any. */
  readonly qualifying?: EvaluatedObservation;
  /** `qualifying`, else the first current success observation (even if `self` or `unknown`) for reporting. */
  readonly recorded?: EvaluatedObservation;
}

export interface MaturityAssessment {
  readonly maturity: Maturity;
  /** True on a ratified `@decision` (`work.status made`) whose `decision.decider` matches `work.owner`. */
  readonly selfRatified?: boolean;
  /** The actor attributed with ratification when the word names one (e.g. `decision.decider` on `made`). */
  readonly ratifiedBy?: string;
}

export interface MaturityOptions {
  /** Scope token every handle lookup reads through; omitted reads the handle's root view. */
  readonly within?: string;
  /**
   * Whether runtime-band (`band === 0`) `@observation` records may establish exit evidence. True for `ia next`,
   * `ia read` and `ia context`; false for `positionBody` so runtime sources never move an authored position (R15).
   */
  readonly includeRuntimeObservations?: boolean;
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const nonblank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

/** Whether `node` states `section.key`, regardless of value kind or whether a reference resolved. */
export function statesField(node: Node, section: string, key: string): boolean {
  return node.sections.some((s) => s.name === section && s.fields.some((f) => 'key' in f && f.key === key));
}

/**
 * Whether a `@decision` with `work.status made` was ratified by its own author: both `work.owner` and
 * `decision.decider` are stated and match case-insensitively after trimming.
 */
export function decisionRatification(node: Node): {
  readonly ratifiedBy?: string;
  readonly selfRatified: boolean;
} {
  if (node.discriminator !== 'decision' || statedText(node, 'work.status') !== 'made') return { selfRatified: false };
  const decider = statedText(node, 'decision.decider')?.trim();
  const owner = statedText(node, 'work.owner')?.trim();
  const selfRatified =
    decider !== undefined &&
    owner !== undefined &&
    decider.length > 0 &&
    owner.length > 0 &&
    decider.toLowerCase() === owner.toLowerCase();
  return {
    ...(decider !== undefined && decider.length > 0 ? { ratifiedBy: decider } : {}),
    selfRatified,
  };
}

/**
 * Attribution of an observation judging `subject` (delegates to `@inventarch/language`'s shared
 * `classifyEvidenceAttribution`, ensuring `ia next`, `ia read`, `ia position`, `ia context`, `ia kb` and
 * `CANON-INDEPENDENT-VERIFICATION` apply the exact same rule):
 * - `'self'` when trimmed `evaluator` (or `actor` when `evaluator` is absent/blank) matches any known `work.owner` or
 *   `work.owner-agent` (canonical identity, short name, or `@agent <name>`, case-insensitively), including any
 *   descendant owners/agents supplied via `extra`;
 * - `'unknown'` when `evaluator` is absent/blank, any stated `work.owner-agent` did not resolve in scope, or neither
 *   the subject nor its members declare a known owner or owner-agent to compare against;
 * - `'other'` only when a nonblank `evaluator` was compared against at least one known owner or owner-agent and
 *   matched none of them.
 */
export function evidenceAttribution(
  subject: Node,
  ownerAgent: string | undefined,
  evaluator: string | undefined,
  actor?: string,
  extra?: {
    readonly owners?: readonly (string | undefined)[];
    readonly ownerAgents?: readonly (string | undefined)[];
    readonly hasUnresolvedOwnerAgent?: boolean;
  },
): EvidenceAttribution {
  const ownerAgentStated = statesField(subject, 'work', 'owner-agent');
  return classifyEvidenceAttribution({
    owners: [statedText(subject, 'work.owner'), ...(extra?.owners ?? [])],
    ownerAgents: [ownerAgent, ...(extra?.ownerAgents ?? [])],
    hasUnresolvedOwnerAgent: (ownerAgentStated && ownerAgent === undefined) || extra?.hasUnresolvedOwnerAgent === true,
    evaluator,
    actor,
  });
}

/** Select the qualifying independent current success observation, and the best current success observation to report. */
export function selectExitEvidence(observations: readonly EvaluatedObservation[]): ExitEvidenceSelection {
  const qualifying = observations.find(
    (o) => o.verdict === 'success' && o.readiness === 'current' && o.attribution === 'other',
  );
  const recorded = qualifying ?? observations.find((o) => o.verdict === 'success' && o.readiness === 'current');
  return {
    ...(qualifying === undefined ? {} : { qualifying }),
    ...(recorded === undefined ? {} : { recorded }),
  };
}

function scopedGet(handle: ReadHandle, identity: string, within: string | undefined): Node | undefined {
  try {
    return within === undefined ? handle.get(identity) : handle.get(identity, { within });
  } catch (error) {
    if (error instanceof DbError && error.code === 'IA-DB-OUT-OF-SCOPE') return undefined;
    throw error;
  }
}

export interface MaturityEvaluator {
  assess(node: Node): MaturityAssessment | undefined;
  observationsOf(identity: string): readonly EvaluatedObservation[];
  exitEvidenceOf(identity: string): ExitEvidenceSelection;
}

/**
 * Memoized evaluator of work-word maturity and exit evidence over one handle/scope view.
 *
 * Non-work records, `@spec`, `@decision`, and non-closed `@task`/`@milestone`/`@plan` records resolve in O(1) without
 * scanning the handle snapshot. Only closed `@task`, `@milestone` and `@plan` records inspect their directed
 * observations and member records.
 */
export function createMaturityEvaluator(handle: ReadHandle, options: MaturityOptions = {}): MaturityEvaluator {
  const within = options.within;
  const read = within === undefined ? undefined : { within };
  const includeRuntime = options.includeRuntimeObservations ?? true;
  const complete = within === undefined ? true : handle.isCompleteScope(within);
  let unseenComputed: { readonly milestone: boolean; readonly plan: boolean } | undefined;
  const hasUnseen = (wholePlan: boolean): boolean => {
    if (!complete) return true;
    if (unseenComputed === undefined) {
      const unparsed = handle.report.verdicts
        .filter((verdict) => verdict.check === 'COMP-PARSE')
        .flatMap((verdict) => verdict.findings)
        .some((finding) => finding.severity === 'error');
      const refusedWord = (word: string): boolean =>
        handle.refused.some(
          (record) =>
            record.identity.split('/')[2] === word && scopedGet(handle, record.identity, within) === undefined,
        );
      unseenComputed = {
        milestone: unparsed || refusedWord('task'),
        plan: unparsed || refusedWord('task') || refusedWord('milestone'),
      };
    }
    return wholePlan ? unseenComputed.plan : unseenComputed.milestone;
  };

  const rowsCache = new Map<string, ReturnType<ReadHandle['directedView']>>();
  const rowsOf = (identity: string) => {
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
    if (!includeRuntime && found.band === 0) return undefined;
    return found;
  };
  const refs = (identity: string, field: string, direction: 'out' | 'in', discriminator: string): readonly string[] => {
    const seen = new Set<string>();
    for (const row of rowsOf(identity)) {
      if (row.kind !== 'field-ref' || row.field !== field || row.direction !== direction) continue;
      const target = nodeOf(row.counterpart);
      if (target?.discriminator === discriminator) seen.add(target.identity);
    }
    return [...seen].sort(order);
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

  const observationsCache = new Map<string, readonly EvaluatedObservation[]>();
  const observationsOf = (identity: string): readonly EvaluatedObservation[] => {
    const cached = observationsCache.get(identity);
    if (cached !== undefined) return cached;
    const subject = nodeOf(identity);
    if (subject === undefined) return [];
    const ownerAgent = refs(identity, 'work.owner-agent', 'out', 'agent')[0];
    const extra =
      subject.discriminator === 'milestone' || subject.discriminator === 'plan' ? memberOwnership(subject) : undefined;
    const named = [
      ...new Set([
        ...refs(identity, 'evidence.subject', 'in', 'observation'),
        ...refs(identity, 'work.exit-evidence', 'out', 'observation'),
      ]),
    ].sort(order);
    const evaluated = named.map((observation): EvaluatedObservation => {
      const obs = nodeOf(observation)!;
      const verdict = statedText(obs, 'evidence.verdict');
      const revision = statedText(obs, 'evidence.subject-revision');
      const evaluator = nonblank(statedText(obs, 'evidence.evaluator'));
      const actor = nonblank(statedText(obs, 'evidence.actor'));
      return {
        observation,
        ...(verdict === undefined ? {} : { verdict }),
        ...(revision === undefined ? {} : { readiness: handle.readiness(identity, revision, read) }),
        ...(evaluator === undefined ? {} : { evaluator }),
        ...(actor === undefined ? {} : { actor }),
        attribution: evidenceAttribution(subject, ownerAgent, evaluator, actor, extra),
      };
    });
    observationsCache.set(identity, evaluated);
    return evaluated;
  };

  const exitEvidenceOf = (identity: string): ExitEvidenceSelection => selectExitEvidence(observationsOf(identity));

  const milestoneSatisfied = (identity: string, seen: ReadonlySet<string>): boolean => {
    if (seen.has(identity)) return false;
    if (exitEvidenceOf(identity).qualifying !== undefined) return true;
    if (hasUnseen(false)) return false;
    const tasks = refs(identity, 'work.milestone', 'in', 'task');
    return tasks.length > 0 && tasks.every((task) => exitEvidenceOf(task).qualifying !== undefined);
  };

  const planSatisfied = (identity: string, seen: ReadonlySet<string>): boolean => {
    if (seen.has(identity)) return false;
    if (exitEvidenceOf(identity).qualifying !== undefined) return true;
    if (hasUnseen(true)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(identity);
    const milestones = refs(identity, 'work.plan', 'in', 'milestone');
    return milestones.length > 0 && milestones.every((milestone) => milestoneSatisfied(milestone, nextSeen));
  };

  const maturityCache = new Map<string, MaturityAssessment>();
  const assess = (node: Node): MaturityAssessment | undefined => {
    if (!isWorkWord(node.discriminator)) return undefined;
    const key = `${node.identity}@${node.digest}`;
    const cached = maturityCache.get(key);
    if (cached !== undefined) return cached;
    const status = statedText(node, 'work.status');
    let result: MaturityAssessment;
    switch (node.discriminator) {
      case 'decision': {
        if (status === 'made') {
          const { ratifiedBy, selfRatified } = decisionRatification(node);
          result = {
            maturity: 'ratified',
            ...(ratifiedBy === undefined ? {} : { ratifiedBy }),
            ...(selfRatified ? { selfRatified: true } : {}),
          };
        } else {
          result = { maturity: 'provisional' };
        }
        break;
      }
      case 'spec':
        result = { maturity: status === 'accepted' ? 'ratified' : 'provisional' };
        break;
      case 'task':
        result = {
          maturity:
            status === 'closed' && exitEvidenceOf(node.identity).qualifying !== undefined ? 'ratified' : 'provisional',
        };
        break;
      case 'milestone':
        result = {
          maturity: status === 'closed' && milestoneSatisfied(node.identity, new Set()) ? 'ratified' : 'provisional',
        };
        break;
      case 'plan':
        result = {
          maturity: status === 'closed' && planSatisfied(node.identity, new Set()) ? 'ratified' : 'provisional',
        };
        break;
    }
    maturityCache.set(key, result);
    return result;
  };

  return { assess, observationsOf, exitEvidenceOf };
}

/** Convenience single-record maturity assessment. */
export function assessMaturity(
  handle: ReadHandle,
  node: Node,
  options: MaturityOptions = {},
): MaturityAssessment | undefined {
  if (!isWorkWord(node.discriminator)) return undefined;
  return createMaturityEvaluator(handle, options).assess(node);
}
