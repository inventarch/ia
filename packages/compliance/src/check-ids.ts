export const WORKSPACE_STRUCTURE_CHECKS = Object.freeze({
  /** REQ-WSSYS-01: one governed-by parent, no cycle. */
  parent: 'WORKSPACE-PARENT',
  /** REQ-WSSYS-02: every ancestor's rule roots reach the child. */
  ruleRoots: 'WORKSPACE-RULE-ROOTS',
  /** REQ-WSSYS-03: a shared root is declared by a common ancestor. */
  sharedRoot: 'WORKSPACE-SHARED-ROOT',
  /** REQ-WSSYS-05 and 06: a link counts when declared at both ends, and names a workspace this repository holds. */
  links: 'WORKSPACE-LINKS',
  /** REQ-WSSYS-07: each decides id has one lister. */
  lister: 'WORKSPACE-LISTER',
  /** REQ-WSSYS-10: a source outside a repository is reported unchecked. */
  source: 'WORKSPACE-SOURCE',
  /** REQ-WSSYS-11: the tree is no deeper than the guard. */
  depth: 'WORKSPACE-DEPTH',
});

/** Advisory workspace purpose check (`#152`): warns without refusing. */
export const WORKSPACE_PURPOSE_CHECK = 'WORKSPACE-PURPOSE' as const;
/** Blocking work-kind and workspace purpose integrity check (`#152`). */
export const WORK_KIND_CHECK = 'COMP-WORK-KIND' as const;
/** Blocking capability serves declaration check (`#153`). */
export const CAPABILITY_SERVES_CHECK = 'COMP-CAPABILITY-SERVES' as const;
/** Blocking work-kind execution-binding integrity check (`#154`, Decision B Layer 2). */
export const WORK_BINDING_CHECK = 'COMP-WORK-BINDING' as const;
/** Blocking capability-to-work-kind compatibility check (`#155`). */
export const WORK_COMPAT_CHECK = 'COMP-WORK-COMPAT' as const;
/** Blocking three-layer rule precedence and kit scoping check (`#155`). */
export const KIT_PRECEDENCE_CHECK = 'COMP-KIT-PRECEDENCE' as const;

/** The built-in compliance evaluators (C16). A leaf module so catalog code can import it without a cycle. */
export const CHECK_IDS = Object.freeze([
  'COMP-PARSE',
  'COMP-SCHEMA',
  'COMP-SYSTEM',
  'COMP-SCHEMA-ENROLLED',
  'COMP-CONSENT-DECLARED',
  'COMP-CONSENT',
  'COMP-IDENTITY',
  'COMP-SELECTOR',
  'COMP-VARIANT',
  'COMP-COVERAGE',
  'COMP-FRAGMENT',
  'COMP-ADOPTION',
  'COMP-KERNEL',
  'COMP-FIXTURES',
  'COMP-STEWARD',
  'COMP-BOOTSTRAP',
  'COMP-CHECK',
  'COMP-MANDATE',
  WORK_KIND_CHECK,
  CAPABILITY_SERVES_CHECK,
  WORK_BINDING_CHECK,
  WORK_COMPAT_CHECK,
  KIT_PRECEDENCE_CHECK,
  'CANON-WORK-PLACEMENT',
  'CANON-KIT-WORDS',
  'CANON-KIT-WORKSPACE',
  'CANON-TEACHING-LINKS',
  'CANON-SOURCE-ROOTS',
  'CANON-KIT-SCRIPTS',
  'CANON-MANDATE-NARROW',
  'CANON-LOCAL-TIGHTEN',
  ...Object.values(WORKSPACE_STRUCTURE_CHECKS),
  WORKSPACE_PURPOSE_CHECK,
] as const);
export const isBuiltinCheck = (id: string): boolean => (CHECK_IDS as readonly string[]).includes(id);

const warningOnlyChecks = new Set<string>([...Object.values(WORKSPACE_STRUCTURE_CHECKS), WORKSPACE_PURPOSE_CHECK]);
export const canEnforceBlockingLaw = (id: string): boolean => isBuiltinCheck(id) && !warningOnlyChecks.has(id);
