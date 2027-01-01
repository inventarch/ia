import type { Diagnostic } from '@inventarch/language';
import type { Coordinate, Graph, Shadow } from '@inventarch/graph';
import { stableSerialize } from '@inventarch/graph';
import { validateAdoption } from './adoption.js';
import type { AdoptionEvaluators } from './adoption.js';
import { assertCatalog } from './catalog.js';
import type { EvaluatorCatalog } from './catalog.js';
import { bindConformance } from './conformance/bind.js';
import type { ConformanceOptions, ConformanceSummary } from './conformance/bind.js';
import {
  checkRunner,
  validateCheck,
  validateCheckStructure,
  validateConsent,
  validateCoverage,
  validateFragments,
  validateGraphSchema,
  validateIdentity,
  validateParse,
  validateSelectors,
} from './graph-checks.js';
import { validateMandateWords } from './mandate-words.js';
import { canonAssessments } from './canon/rules.js';
import { validateSystems } from './systems.js';
import { workspaceStructureAssessments } from './workspace-structure.js';
import { validateWorkKinds, workspacePurposeAssessments } from './workspace-purpose.js';
import type { WorkKindDeclaredRoot, WorkKindMembershipRow, WorkKindUnadmittedRow } from './workspace-purpose.js';
import {
  validateCapabilityServes,
  validateKitRulePrecedence,
  validateWorkBindings,
  validateWorkCompatibility,
} from './work-binding.js';
import type { WorkspaceFacts } from './work-binding.js';
import type { SystemFolder } from './systems.js';
import { validateVariants } from './variants.js';
import { assess, verdict } from './types.js';
import type { Assessment, Finding, Verdict } from './types.js';

export interface ReportOptions {
  /** Admission observations; only those that do not pass are kept. */
  readonly admission?: readonly Assessment[];
  /**
   * The canon file rules' assessments (C12, A6, C6), which read the checkout. They are kept as given, unfiltered: a
   * warning-only assessment passes, and its findings and its passing verdict both reach the report.
   */
  readonly canonFiles?: readonly Assessment[];
  readonly sourceDiagnostics?: readonly Diagnostic[];
  readonly folders?: readonly SystemFolder[];
  /** Caller-asserted COMP-KERNEL and COMP-FIXTURES verdicts (C19); a result taken from it is labelled `caller-asserted`. */
  readonly evidence?: ReadonlyMap<'COMP-KERNEL' | 'COMP-FIXTURES', Verdict>;
  /** Verified conformance evidence bound to this graph (C31). Not with `evidence`. */
  readonly conformance?: ConformanceOptions;
  readonly adoptionEvaluators?: AdoptionEvaluators;
  readonly coordinate?: Coordinate;
  /** Trusted evaluator catalog (C26). Absent: built-in-only COMP-CHECK, unchanged. */
  readonly catalog?: EvaluatorCatalog;
  /**
   * Which COMP-CHECK a check record gets (C30): `strict`, the default, is validateCheck with `catalog`; `structural` is
   * validateCheckStructure, for the admitted graph of a structural admission, whose checks are bound separately.
   */
  readonly checks?: 'strict' | 'structural';
  /**
   * The deepest level a workspace tree may reach before WORKSPACE-DEPTH reports it (REQ-WSSYS-11); `null` turns the
   * guard off. Absent: the default of 8.
   */
  readonly workspaceDepthGuard?: number | null;
  /** D15 unadmitted occurrences, supplied by db views so WORKSPACE-PURPOSE does not warn on unadmitted kinds. */
  readonly unadmitted?: readonly WorkKindUnadmittedRow[];
  /** D02a declared workspace roots, supplied by db views for COMP-WORK-KIND and WORKSPACE-PURPOSE. */
  readonly declared?: readonly WorkKindDeclaredRoot[];
  /** D02a capture membership rows, supplied by db views for COMP-WORK-KIND closure checks. */
  readonly membership?: readonly WorkKindMembershipRow[];
  /**
   * When true, `evaluate` skips re-running `validateWorkKinds`, `validateWorkBindings` and `validateWorkCompatibility`
   * on `graph` (used by db phase/location-narrowed views that reuse the root view's admission decisions via `admission`).
   */
  readonly skipWorkKindValidation?: boolean;
  /** Pure workspace/host facts for COMP-WORK-COMPAT serves.requires checks (`#155`). */
  readonly workspaceFacts?: WorkspaceFacts;
}
export interface Report {
  readonly revision: string;
  readonly outcome: Assessment['outcome'];
  readonly verdicts: readonly Verdict[];
  readonly findings: readonly Finding[];
  readonly shadows: readonly Shadow[];
  /** Present only when both COMP-KERNEL and COMP-FIXTURES are verified evidence bound to this graph (C31). */
  readonly conformance?: ConformanceSummary;
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const STANDARD_FINDING_KEYS = new Set(['code', 'severity', 'path', 'line', 'endLine', 'message', 'identity']);
function findingDedupKey(f: Finding): string {
  for (const key in f) if (!STANDARD_FINDING_KEYS.has(key)) return stableSerialize(f);
  return `${f.code}\0${f.severity}\0${f.path}\0${f.line}\0${f.endLine ?? ''}\0${f.identity ?? ''}\0${f.message}`;
}
function unavailable(check: string, message: string): Assessment {
  return assess(check, 'graph', [{ code: 'IA-COMP-NOT-EVALUATED', severity: 'warning', path: '', line: 1, message }]);
}
export function evaluate(graph: Graph, options: ReportOptions = {}): Report {
  if (options.catalog !== undefined) assertCatalog(options.catalog);
  if (options.evidence !== undefined && options.conformance !== undefined)
    throw new TypeError('Pass caller-asserted evidence or verified conformance, not both');
  const bound = options.conformance === undefined ? undefined : bindConformance(graph, options.conformance);
  const nodes = [...graph.nodes.values()];
  const sourceDiagnostics = options.sourceDiagnostics?.filter(
    (d) =>
      d.code !== 'IA-LANG-EDGE-TARGET-MISSING' ||
      !graph.edges.some((edge) => edge.assertions.some((a) => a.source.path === d.path && a.source.line === d.line)),
  );
  const workKindContext = {
    ...(options.declared === undefined ? {} : { declared: options.declared }),
    ...(options.membership === undefined ? {} : { membership: options.membership }),
    ...(options.unadmitted === undefined ? {} : { unadmitted: options.unadmitted }),
    ...(options.workspaceFacts === undefined ? {} : { workspaceFacts: options.workspaceFacts }),
  };
  const folders = options.folders?.map((folder) => ({
    ...folder,
    records: nodes.filter((node) =>
      (folder.roots ?? [folder.path]).some((root) => node.source.path.startsWith(root + '/')),
    ),
  }));
  const workKindAssessments = options.skipWorkKindValidation === true ? [] : validateWorkKinds(graph, workKindContext);
  const refusedByWorkKinds = new Set<string>();
  for (const a of workKindAssessments) {
    if (a.outcome === 'pass') continue;
    for (const f of a.findings) {
      if (f.severity === 'error' && f.identity !== undefined) refusedByWorkKinds.add(f.identity);
    }
  }
  const workBindingContext =
    refusedByWorkKinds.size > 0 ? { ...workKindContext, priorRefused: refusedByWorkKinds } : workKindContext;
  const assessments: Assessment[] = [
    validateParse(sourceDiagnostics),
    validateConsent(graph),
    validateIdentity(graph),
    validateFragments(graph),
    ...validateSystems(folders ?? [], graph.registry, nodes),
    ...validateAdoption(graph, options.adoptionEvaluators, options.coordinate),
    ...canonAssessments(nodes, folders, graph),
    ...workspaceStructureAssessments(
      nodes,
      graph,
      options.workspaceDepthGuard === undefined ? {} : { depthGuard: options.workspaceDepthGuard },
    ),
    ...(options.skipWorkKindValidation === true
      ? []
      : [
          ...workKindAssessments,
          ...validateWorkBindings(graph, workBindingContext),
          ...validateWorkCompatibility(graph, workBindingContext),
        ]),
    ...validateCapabilityServes(graph),
    ...validateKitRulePrecedence(graph),
    ...workspacePurposeAssessments(graph, workKindContext),
  ];
  const mandateWords = validateMandateWords(graph);
  if (
    mandateWords.findings.length > 0 ||
    nodes.some((node) => node.discriminator === 'check' && checkRunner(node) === 'COMP-MANDATE')
  ) {
    assessments.push(mandateWords);
  }
  for (const a of options.admission ?? []) if (a.outcome !== 'pass') assessments.push(a);
  for (const a of options.canonFiles ?? []) assessments.push(a);
  if (options.folders === undefined)
    for (const check of ['COMP-SYSTEM', 'COMP-STEWARD'])
      assessments.push(unavailable(check, 'System folder discovery observations were not supplied'));
  for (const node of nodes) {
    assessments.push(validateGraphSchema(node, graph), validateSelectors(node), validateVariants(node));
    if (node.discriminator === 'contract') assessments.push(validateCoverage(node, graph));
    if (node.discriminator === 'check')
      assessments.push(
        options.checks === 'structural' ? validateCheckStructure(node) : validateCheck(node, options.catalog),
      );
  }
  for (const diagnostic of graph.diagnostics)
    if (diagnostic.code === 'IA-GRAPH-DIMENSION-UNKNOWN')
      assessments.push(assess('COMP-SCHEMA', `${diagnostic.path}:${diagnostic.line}`, [diagnostic]));
  const basis = new WeakMap<Assessment, NonNullable<Verdict['basis']>>();
  if (bound !== undefined)
    for (const result of bound.results) {
      assessments.push(result.assessment);
      if (result.verified) basis.set(result.assessment, 'verified');
    }
  else
    for (const check of ['COMP-KERNEL', 'COMP-FIXTURES'] as const) {
      const evidence = options.evidence?.get(check);
      if (evidence === undefined || evidence.revision !== graph.revision || evidence.check !== check)
        assessments.push(unavailable(check, `${check}: matching-revision verification evidence was not supplied`));
      else {
        const { scope, outcome, findings } = evidence,
          asserted: Assessment = { check, scope, outcome, findings };
        basis.set(asserted, 'caller-asserted');
        assessments.push(asserted);
      }
    }
  const grouped = new Map<string, Assessment>();
  const rank = { pass: 0, 'not-evaluated': 1, fail: 2 } as const;
  for (const assessment of assessments) {
    const key = stableSerialize([assessment.check, assessment.scope]),
      previous = grouped.get(key);
    if (previous === undefined) {
      grouped.set(key, assessment);
      continue;
    }
    const findings = new Map<string, Finding>();
    for (const f of previous.findings) findings.set(findingDedupKey(f), f);
    for (const f of assessment.findings) findings.set(findingDedupKey(f), f);
    const outcome = rank[assessment.outcome] > rank[previous.outcome] ? assessment.outcome : previous.outcome;
    grouped.set(key, { ...assess(assessment.check, assessment.scope, [...findings.values()]), outcome });
  }
  const verdicts = Object.freeze(
    [...grouped.values()]
      .map((a): Verdict => {
        // Only this assembler labels a result's basis; a `basis` an input carried is dropped.
        const { basis: _carried, ...result } = verdict(a, graph.revision),
          label = basis.get(a);
        return Object.freeze(label === undefined ? result : { ...result, basis: label });
      })
      .sort((a, b) => compare(a.check, b.check) || compare(a.scope, b.scope)),
  );
  const findings = new Map<string, Finding>();
  for (const result of verdicts) for (const item of result.findings) findings.set(findingDedupKey(item), item);
  return Object.freeze({
    revision: graph.revision,
    outcome: verdicts.some((v) => v.outcome === 'fail')
      ? 'fail'
      : verdicts.some((v) => v.outcome === 'not-evaluated')
        ? 'not-evaluated'
        : 'pass',
    verdicts,
    findings: Object.freeze(
      [...findings.values()].sort(
        (a, b) =>
          compare(a.path, b.path) || a.line - b.line || compare(a.code, b.code) || compare(a.message, b.message),
      ),
    ),
    shadows: graph.shadows,
    ...(bound?.summary === undefined ? {} : { conformance: bound.summary }),
  });
}
