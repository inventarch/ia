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

/** The desk structure checks: rules 1 to 4 of docs/specs/desks, section 3. */
export const DESK_STRUCTURE_CHECKS = Object.freeze({
  /** Rule 1: a desk sits in one workspace, which composes the systems that register its takes and gives words. */
  seat: 'DESK-SEAT',
  /** Rule 2: a workspace that declares desks has exactly one entry desk, occupied by its public agent. */
  entry: 'DESK-ENTRY',
  /** Rule 3: a desk routes to a desk of its own workspace, or to the entry desk of another. */
  routes: 'DESK-ROUTES',
  /** Rule 4: a desk's name and its activity names fit a binding key. */
  names: 'DESK-NAMES',
});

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
  'CANON-WORK-PLACEMENT',
  'CANON-KIT-WORDS',
  'CANON-KIT-WORKSPACE',
  'CANON-TEACHING-LINKS',
  'CANON-SOURCE-ROOTS',
  'CANON-KIT-SCRIPTS',
  'CANON-MANDATE-NARROW',
  'CANON-LOCAL-TIGHTEN',
  ...Object.values(WORKSPACE_STRUCTURE_CHECKS),
  ...Object.values(DESK_STRUCTURE_CHECKS),
] as const);
export const isBuiltinCheck = (id: string): boolean => (CHECK_IDS as readonly string[]).includes(id);

const warningOnlyChecks = new Set<string>([
  ...Object.values(WORKSPACE_STRUCTURE_CHECKS),
  ...Object.values(DESK_STRUCTURE_CHECKS),
]);
export const canEnforceBlockingLaw = (id: string): boolean => isBuiltinCheck(id) && !warningOnlyChecks.has(id);
