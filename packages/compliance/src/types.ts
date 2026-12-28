import type { Diagnostic } from '@inventarch/language';
import type { GraphCode } from '@inventarch/graph';

export const COMP_CODES = [
  'IA-COMP-SCHEMA-MISSING',
  'IA-COMP-SCHEMA-KIND-MISMATCH',
  'IA-COMP-SECTION-MISSING',
  'IA-COMP-SECTION-UNKNOWN',
  'IA-COMP-FIELD-MISSING',
  'IA-COMP-FIELD-UNKNOWN',
  'IA-COMP-FIELD-DUPLICATE',
  'IA-COMP-FIELD-TYPE',
  'IA-COMP-FIELD-VALUE',
  'IA-COMP-FIELD-REF-TARGET',
  'IA-COMP-FIELD-REF-MISSING',
  'IA-COMP-FIELD-FORM',
  'IA-COMP-EDGE-CARDINALITY',
  'IA-COMP-EDGE-UNRESOLVED',
  'IA-COMP-SYSTEM-MALFORMED',
  'IA-COMP-DISCRIMINATOR-FOREIGN',
  'IA-COMP-BOOTSTRAP-ORDER',
  'IA-COMP-STEWARD-MISSING',
  'IA-COMP-CONSENT-EMPTY',
  'IA-COMP-SCHEMA-UNREFERENCED',
  'IA-COMP-SCHEMA-MULTIPLE',
  'IA-COMP-FRAGMENT-MISSING',
  'IA-COMP-COVERAGE-MISSING',
  'IA-COMP-COVERAGE-KIND',
  'IA-COMP-SELECTOR-INVALID',
  'IA-COMP-CHECK-UNKNOWN',
  'IA-COMP-CHECK-CONFLICT',
  'IA-COMP-VARIANT-AMBIGUOUS',
  'IA-COMP-ADOPTION-FAILED',
  'IA-COMP-NOT-EVALUATED',
  'IA-COMP-FIXTURE-MISMATCH',
  'IA-COMP-CANON-WORK-PLACEMENT',
  'IA-COMP-CANON-KIT-WORDS',
  'IA-COMP-CANON-KIT-WORKSPACE',
  'IA-COMP-CANON-TEACHING-LINKS',
  'IA-COMP-CANON-SOURCE-ROOTS',
  'IA-COMP-CANON-KIT-SCRIPTS',
  'IA-COMP-CANON-MANDATE-WIDEN',
  'IA-COMP-CANON-LOCAL-TIGHTEN',
  'IA-COMP-MANDATE-WORD',
  'IA-COMP-WORKSPACE-STRUCTURE',
] as const;
export type CompCode = (typeof COMP_CODES)[number];
/** Evaluator-catalog, obligation and receipt codes (C25-C29). A separate inventory: the repository
 * fixture gate (tools/compliance/check.ts) covers COMP_CODES and does not enrol these (open follow-up, SPEC C29). */
export const EVIDENCE_CODES = Object.freeze([
  'IA-COMP-CATALOG-VERSION',
  'IA-COMP-CATALOG-ENTRY-INVALID',
  'IA-COMP-CATALOG-LIMITS',
  'IA-COMP-CATALOG-DUPLICATE',
  'IA-COMP-CATALOG-DIGEST-CONFLICT',
  'IA-COMP-CATALOG-BUILTIN-OVERRIDE',
  'IA-COMP-CATALOG-CODEC-UNKNOWN',
  'IA-COMP-EVALUATOR-UNAVAILABLE',
  'IA-COMP-EVALUATOR-REVOKED',
  'IA-COMP-EVALUATOR-SUBSTITUTED',
  'IA-COMP-EVALUATOR-OUTPUT-INVALID',
  'IA-COMP-OBLIGATION-UNRESOLVED',
  'IA-COMP-OBLIGATION-CONFLICT',
  'IA-COMP-OBLIGATION-UNDETERMINED',
  'IA-COMP-OBLIGATION-WEAKENED',
  'IA-COMP-OBLIGATION-FAILED',
  'IA-COMP-OBLIGATION-BLOCKED',
  'IA-COMP-OBLIGATION-UNVERIFIED',
  'IA-COMP-RECEIPT-INVALID',
  'IA-COMP-RECEIPT-SUBJECT',
  'IA-COMP-RECEIPT-STALE',
  'IA-COMP-RECEIPT-CODE',
  'IA-COMP-RECEIPT-TOOLCHAIN',
  'IA-COMP-RECEIPT-EVALUATOR',
  'IA-COMP-RECEIPT-REVOKED',
  'IA-COMP-RECEIPT-EXPIRED',
  'IA-COMP-RECEIPT-FRESH-RUN',
  'IA-COMP-RECEIPT-UNTRUSTED',
] as const);
export type EvidenceCode = (typeof EVIDENCE_CODES)[number];
export interface Finding extends Omit<Diagnostic, 'code'> {
  readonly code: CompCode | EvidenceCode | Diagnostic['code'] | GraphCode;
}
export interface Assessment {
  readonly check: string;
  readonly scope: string;
  readonly outcome: 'pass' | 'fail' | 'not-evaluated';
  readonly findings: readonly Finding[];
  /**
   * True where warnings state that the rule this check evaluates is broken (C34). A warning refuses nothing, so
   * `outcome` stays what it is without them, and whoever asks whether the rule is kept reads `ruleOutcome`. Absent
   * beside the outcome `fail`, which says so itself.
   */
  readonly breached?: true;
}
export interface Verdict extends Assessment {
  readonly revision: string;
  /**
   * Where a COMP-KERNEL or COMP-FIXTURES result came from (C31): `verified` evidence bound to the graph, or the
   * caller-asserted `evidence` map. Absent on every other verdict.
   */
  readonly basis?: 'verified' | 'caller-asserted';
}
export function verdict(assessment: Assessment, revision: string): Verdict {
  if (revision.trim() === '') throw new TypeError('A verdict requires an explicit nonempty revision');
  return Object.freeze({
    ...assessment,
    findings: Object.freeze(assessment.findings.map((f) => Object.freeze({ ...f }))),
    revision,
  });
}
/**
 * Whether the rule that a verdict's check evaluates is kept (C34): `fail` where it is broken, whether errors or warnings
 * say so and whatever was not evaluated beside it, else the verdict's own outcome. `outcome` alone says what the verdict
 * does to admission.
 */
export const ruleOutcome = ({ outcome, breached }: Pick<Assessment, 'outcome' | 'breached'>): Assessment['outcome'] =>
  breached === true ? 'fail' : outcome;
/** `breached`: a finding states that the rule is broken, so warnings alone do not leave it reading as kept (C34). */
export function assess(
  check: string,
  scope: string,
  findings: readonly Finding[],
  unavailable = false,
  breached = false,
): Assessment {
  const outcome = findings.some((f) => f.severity === 'error')
    ? 'fail'
    : unavailable || findings.some((f) => f.code === 'IA-COMP-EDGE-UNRESOLVED' || f.code === 'IA-COMP-NOT-EVALUATED')
      ? 'not-evaluated'
      : 'pass';
  return Object.freeze({
    check,
    scope,
    outcome,
    ...(breached && outcome !== 'fail' ? { breached: true as const } : {}),
    findings: Object.freeze(
      findings
        .map((f) => Object.freeze({ ...f }))
        .sort(
          (a, b) =>
            compare(a.path, b.path) || a.line - b.line || compare(a.code, b.code) || compare(a.message, b.message),
        ),
    ),
  });
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
