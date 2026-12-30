import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KERNEL_DIGEST, LANGUAGE_VERSION, buildRegistry, compile, parse } from '@inventarch/language';
import type { Location } from '@inventarch/language';
import { load } from '@inventarch/graph';
import {
  CAPABILITY_SERVES_CHECK,
  CAPABILITY_SERVES_CODE,
  CHECK_IDS,
  COMP_CODES,
  EVALUATOR_CATALOG_FORMAT,
  EVALUATOR_CATALOG_FORMAT_VERSION,
  KIT_PRECEDENCE_CHECK,
  KIT_RULE_CONFLICT_CODE,
  WORK_BINDING_CHECK,
  WORK_BINDING_CODE,
  WORK_BINDING_SUPERSEDED_CODE,
  WORK_COMPAT_CHECK,
  WORK_COMPAT_CODE,
  WORK_COMPAT_UNCHECKED_CODE,
  canEnforceBlockingLaw,
  createEvaluatorCatalog,
  evaluate,
  resolveObligations,
  ruleLayerOf,
  scopeRulesForWorkKind,
  validateCapabilityServes,
  validateKitRulePrecedence,
  validateWorkBindings,
  validateWorkCompatibility,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
function walkIa(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) return [];
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return walkIa(full);
    return entry.name.endsWith('.ia') ? [full] : [];
  });
}

const liveBaseInputs = [...walkIa(resolve(repoRoot, '.ia/src/floor')), ...walkIa(resolve(repoRoot, '.ia/src/systems'))]
  .sort()
  .map((full) => {
    const rel = '.ia/src/' + relative(resolve(repoRoot, '.ia/src'), full).replaceAll('\\', '/');
    const location: Location = rel.startsWith('.ia/src/floor/')
      ? { placement: { kind: 'floor', band: 10, reach: '' }, provenance: 'bootstrap' }
      : { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
    return { path: rel, text: readFileSync(full, 'utf8'), location };
  });
const liveBaseSources = liveBaseInputs.map((i) => ({ ...parse(i.text, i.path), location: i.location }));
const liveRegistered = buildRegistry(liveBaseSources);
if (liveRegistered.diagnostics.length > 0) throw new Error(JSON.stringify(liveRegistered.diagnostics));
const liveRegistry = liveRegistered.registry;
const livePass1 = liveBaseSources.flatMap((s) => compile(s.ast, liveRegistry, s.location, []).records);
const liveBaseRecords = liveBaseSources.flatMap((s) => {
  const result = compile(
    s.ast,
    liveRegistry,
    s.location,
    livePass1.filter((r) => r.source.path !== s.ast.path),
  );
  if (result.diagnostics.length > 0) throw new Error(JSON.stringify(result.diagnostics));
  return result.records;
});

const AUTHORED: Location = { placement: { kind: 'authored', band: 100, reach: '' }, provenance: 'workspace' };
const ADOPTED: Location = { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' };

type SourceSpec = readonly [path: string, text: string, loc?: Location];
function graphOf(...entries: readonly SourceSpec[]) {
  const added = entries.map(([p, text, loc]) => ({ path: p, text: `#! ia 1.0\n${text}`, location: loc ?? AUTHORED }));
  const pass = (pool: typeof liveBaseRecords) =>
    added.flatMap(
      (s) =>
        compile(
          parse(s.text, s.path).ast,
          liveRegistry,
          s.location,
          pool.filter((r) => r.source.path !== s.path),
        ).records,
    );
  const compiled = pass([...liveBaseRecords, ...pass(liveBaseRecords)]);
  return load([...liveBaseRecords, ...compiled], liveRegistry, {
    sources: [...liveBaseInputs, ...added],
    languageVersion: LANGUAGE_VERSION,
    kernelDigest: KERNEL_DIGEST,
    location: '',
  });
}

const WORKSPACES_IA = `
@agent test-actor
  meaning
    says "Actor operating test workspaces."
    answers "Who operates alpha and beta?"
  governance
    applies [workspace, work-kind, execution-binding]

@mandate alpha-mandate
  meaning
    says "Govern alpha workspace."
    answers "Who governs alpha?"
  governance
    requires "Follow alpha rules."
  authority
    participant @agent test-actor
    moves [Observation, Verification, Synthesis]
    scope [@workspace alpha]

@workspace alpha
  meaning
    says "Alpha workspace."
    answers "What does alpha own?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system agent-composition-system, @system work-system]
    sources [".ia/src/alpha @authored"]
  purpose
    says "Maintain alpha schemas, inquiry briefs, and release artifacts."

@workspace beta
  meaning
    says "Beta workspace."
    answers "What does beta own?"
  composition
    systems [@system workspace-system, @system agent-composition-system]
    sources [".ia/src/beta @authored"]
  purpose
    says "Maintain beta schemas without work-system or mandate."
`;

const BASE_PLAYBOOK_AND_CAPS = `
@playbook pb-demo
  meaning
    says "Demo playbook."
    answers "How does the demo capability execute?"
  cognition
    act
      primary Decision
      Decision means "Perform step."

@capability cap-schema-ok
  meaning
    says "Write-capable schema authoring capability."
    answers "Which capability edits schemas?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Edit vocabulary schemas."
    reads [workspace, schema]
    read-artifact-sets [@artifact-set product-definition]
    produces-words [schema]
    requires-systems [@system workspace-system]
    requires [governed, git-tree, claude]
  execution
    effects [read, local-write]

@capability cap-artifact-ok
  meaning
    says "Write-capable artifact capability."
    answers "Which capability builds release notes?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Build release summary artifact."
    reads [schema]
    produces-artifact-type "release summary"
    produces-artifact-set @artifact-set projection
    requires-systems [@system workspace-system]
    requires [governed]
  execution
    effects [read, local-write]

@capability cap-readonly-inquiry
  meaning
    says "Read-only inquiry capability."
    answers "Which capability answers read-only inquiries?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Produce a read-only inquiry brief."
    reads [workspace]
    produces-artifact-type "inquiry brief"
    produces-artifact-set @artifact-set inquiry
    requires-systems [@system workspace-system]
  execution
    effects [read]

@capability cap-readonly-schema
  meaning
    says "Read-only capability claiming to produce schema words."
    answers "Can a read-only capability serve a mutating work-kind?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Attempt schema edit read-only."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects [read]

@capability cap-legacy-unchecked
  meaning
    says "Legacy capability omitting serves."
    answers "How does a legacy capability behave?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  execution
    effects [read, local-write]

@agent-profile prof-schema
  meaning
    says "Profile composing cap-schema-ok."
    answers "Which profile wraps cap-schema-ok?"
  composition
    agent @agent test-actor
    capabilities [@capability cap-schema-ok]
  execution
    role author
    outcomes default-outcomes
    mandate-contract default-mandate

@agent-profile prof-other
  meaning
    says "Profile composing cap-artifact-ok only."
    answers "Which profile wraps cap-artifact-ok?"
  composition
    agent @agent test-actor
    capabilities [@capability cap-artifact-ok]
  execution
    role author
    outcomes default-outcomes
    mandate-contract default-mandate
`;

const BASE_WORK_KINDS = `
@work-kind alpha-schema-v1
  meaning
    says "Retired schema work-kind."
    answers "What was the v1 schema work-kind?"
  owner
    workspace @workspace alpha
    local-id schema-v1
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."

@work-kind alpha-schema
  meaning
    says "Update alpha schema records."
    answers "Which schema changes ship?"
  owner
    workspace @workspace alpha
    local-id schema-edit
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits cleanly."
  relationships
    supersedes @work-kind alpha-schema-v1

@work-kind alpha-notes
  meaning
    says "Produce alpha release summary."
    answers "Which release summary ships?"
  owner
    workspace @workspace alpha
    local-id release-notes
  knowledge
    reads [schema]
    keeps [task]
  delivery
    artifact-type "release summary"
    artifact-set @artifact-set projection
    destination "CHANGELOG.md"
    acceptance "Matches admitted records."

@work-kind alpha-inquiry
  meaning
    says "Answer a read-only alpha workspace question."
    answers "What does the inquiry report show?"
  owner
    workspace @workspace alpha
    local-id inquiry-brief
  knowledge
    reads [workspace]
    keeps []
  delivery
    artifact-type "inquiry brief"
    artifact-set @artifact-set inquiry
    destination "conversation"
    acceptance "Cites admitted records only."
`;

describe('WIR-7B check inventory registration', () => {
  it('registers all four WIR-7B checks as blocking built-ins and exports all six new COMP_CODES', () => {
    for (const id of [CAPABILITY_SERVES_CHECK, WORK_BINDING_CHECK, WORK_COMPAT_CHECK, KIT_PRECEDENCE_CHECK]) {
      expect(CHECK_IDS).toContain(id);
      expect(canEnforceBlockingLaw(id)).toBe(true);
    }
    for (const code of [
      CAPABILITY_SERVES_CODE,
      WORK_BINDING_CODE,
      WORK_BINDING_SUPERSEDED_CODE,
      WORK_COMPAT_CODE,
      WORK_COMPAT_UNCHECKED_CODE,
      KIT_RULE_CONFLICT_CODE,
    ]) {
      expect(COMP_CODES).toContain(code);
    }
  });
});

describe('COMP-CAPABILITY-SERVES (#153)', () => {
  it('admits valid serves declarations and capabilities omitting serves, and refuses CS1-CS6 violations', () => {
    const cleanGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
    );
    expect(validateCapabilityServes(cleanGraph)).toEqual([]);

    const brokenGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      [
        '.ia/src/alpha/bad-caps.ia',
        `
@playbook pb-bad
  meaning
    says "Playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Step."

@capability cap-bad-serves
  meaning
    says "Broken serves capability."
    answers "Broken?"
  composition
    playbooks [@playbook pb-bad]
    operations []
  serves
    transforms "   "
    reads [unregistered, any-adopter]
    read-artifact-sets [@artifact-set nonexistent-set]
    produces-words [schema]
    produces-artifact-type "mixed"
    produces-artifact-set @artifact-set projection
    requires-systems [@system missing-system]
    requires [git-tree, no-git-tree]
  execution
    effects [read]
`,
      ],
    );
    const findings = validateCapabilityServes(brokenGraph).flatMap((a) => a.findings);
    expect(findings.every((f) => f.code === CAPABILITY_SERVES_CODE && f.severity === 'error')).toBe(true);
    const msgs = findings.map((f) => f.message).join('\n');
    expect(msgs).toContain('blank-field');
    expect(msgs).toContain('produces-mixed');
    expect(msgs).toContain('broken-ref');
    expect(msgs).toContain('uncomposed-word');
    expect(msgs).toContain('contradictory-requires');
  });
});

describe('COMP-WORK-BINDING (#154 & Decision B Layer 2)', () => {
  it('admits valid work bindings with explicit supersession leaving 1 live binding and optional matching profile', () => {
    const graph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        '.ia/src/alpha/bindings.ia',
        `
@execution-binding bind-v1
  meaning
    says "Old binding."
    answers "Old?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-legacy-unchecked
    implementation capability-v1

@execution-binding bind-v2
  meaning
    says "Current binding."
    answers "Current?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-schema-ok
    profile @agent-profile prof-schema
    implementation capability-v1
  relationships
    supersedes @execution-binding bind-v1
`,
      ],
    );
    expect(validateWorkBindings(graph)).toEqual([]);
  });

  it('refuses owner-moved work-kind binding, foreign/band-90 binding closure, stale work-kind ref, profile mismatch, duplicate live bindings, bad supersession, and bindings to retired work-kinds', () => {
    // 1. Owner move: alpha-schema moved to beta -> alpha's binding refused; beta has 0 bindings until explicitly authored.
    const movedOwnerGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      [
        '.ia/src/beta/moved-wk.ia',
        `
@work-kind moved-schema
  meaning
    says "Work kind now owned by beta."
    answers "Who owns moved-schema?"
  owner
    workspace @workspace beta
    local-id schema-edit
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/beta/"
    acceptance "Admits."
`,
      ],
      [
        '.ia/src/alpha/old-owner-bind.ia',
        `
@execution-binding stale-alpha-bind
  meaning
    says "Alpha's old binding before ownership moved to beta."
    answers "Does alpha's binding stay valid after owner move?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind moved-schema
    target @capability cap-schema-ok
    implementation capability-v1
`,
      ],
    );
    const ownerFindings = validateWorkBindings(movedOwnerGraph).flatMap((a) => a.findings);
    expect(ownerFindings).toContainEqual(
      expect.objectContaining({
        code: WORK_BINDING_CODE,
        severity: 'error',
        message: expect.stringContaining('owner-mismatch'),
      }),
    );

    // 2. Band-90 kit binding + stale missing target + profile mismatch + duplicate live bindings + retired work-kind
    const multiBadGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        `.ia/distributions/store/${'b'.repeat(64)}/.ia/src/systems/demo-kit/records/kit-bind.ia`,
        `
@execution-binding band90-kit-bind
  meaning
    says "Band-90 kit attempting to bind alpha's work-kind."
    answers "Allowed?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-inquiry
    target @capability cap-readonly-inquiry
    implementation capability-v1
`,
        ADOPTED,
      ],
      [
        '.ia/src/alpha/bad-bindings.ia',
        `
@execution-binding stale-missing-bind
  meaning
    says "Targets nonexistent work-kind."
    answers "Stale?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind nonexistent-wk
    target @capability cap-schema-ok
    implementation capability-v1

@execution-binding bad-profile-bind
  meaning
    says "Profile does not compose target capability."
    answers "Mismatch?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-notes
    target @capability cap-schema-ok
    profile @agent-profile prof-other
    implementation capability-v1

@execution-binding dup-1
  meaning
    says "First live binding."
    answers "Dup 1?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-schema-ok
    implementation capability-v1

@execution-binding dup-2
  meaning
    says "Second live binding."
    answers "Dup 2?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-legacy-unchecked
    implementation capability-v1

@execution-binding retired-wk-bind
  meaning
    says "Targets superseded alpha-schema-v1."
    answers "Auto-follow?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema-v1
    target @capability cap-schema-ok
    implementation capability-v1
`,
      ],
    );
    const findings = validateWorkBindings(multiBadGraph).flatMap((a) => a.findings);
    expect(
      findings.some((f) => f.identity?.endsWith('/band90-kit-bind') && f.message.includes('binding-closure')),
    ).toBe(true);
    expect(
      findings.some((f) => f.identity?.endsWith('/stale-missing-bind') && f.message.includes('missing-work')),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.identity?.endsWith('/bad-profile-bind') && f.message.includes('profile-capability-mismatch'),
      ),
    ).toBe(true);
    // BOTH duplicate live bindings refused!
    expect(findings.some((f) => f.identity?.endsWith('/dup-1') && f.message.includes('duplicate-live-binding'))).toBe(
      true,
    );
    expect(findings.some((f) => f.identity?.endsWith('/dup-2') && f.message.includes('duplicate-live-binding'))).toBe(
      true,
    );
    // Retired work-kind binding refused with exact IA-COMP-WORK-BINDING-SUPERSEDED code!
    expect(
      findings.some(
        (f) =>
          f.identity?.endsWith('/retired-wk-bind') && f.code === WORK_BINDING_SUPERSEDED_CODE && f.severity === 'error',
      ),
    ).toBe(true);
  });
});

describe('COMP-WORK-COMPAT (#155)', () => {
  it('passes compatible words, artifact, and read-only inquiry bindings; warns on unchecked; refuses delivery, knowledge, systems, requires, and read-only mismatches', () => {
    const graph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        '.ia/src/alpha/bindings.ia',
        `
@execution-binding bind-schema-ok
  meaning
    says "Compatible schema binding."
    answers "Compatible?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-schema-ok
    implementation capability-v1

@execution-binding bind-notes-ok
  meaning
    says "Compatible artifact binding."
    answers "Compatible?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-notes
    target @capability cap-artifact-ok
    implementation capability-v1

@execution-binding bind-inquiry-ok
  meaning
    says "Read-only capability bound to read-only inquiry work-kind."
    answers "Read-only fits read-only?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-inquiry
    target @capability cap-readonly-inquiry
    implementation capability-v1
`,
      ],
    );

    // With matching WorkspaceFacts (hasGitTree: true, host: 'claude') -> all 3 pass with 0 findings.
    const passAll = validateWorkCompatibility(graph, { workspaceFacts: { hasGitTree: true, host: 'claude' } });
    expect(passAll.every((a) => a.outcome === 'pass' && a.findings.length === 0)).toBe(true);

    // Omitting hasGitTree or host -> IA-COMP-NOT-EVALUATED warnings on BOTH git-tree and host requirements (never silent pass).
    const omitFacts = validateWorkCompatibility(graph).flatMap((a) => a.findings);
    expect(
      omitFacts.some(
        (f) =>
          f.code === 'IA-COMP-NOT-EVALUATED' && f.severity === 'warning' && f.message.includes('requires-git-tree'),
      ),
    ).toBe(true);
    expect(
      omitFacts.some(
        (f) => f.code === 'IA-COMP-NOT-EVALUATED' && f.severity === 'warning' && f.message.includes('requires-host'),
      ),
    ).toBe(true);

    // Contradicting WorkspaceFacts (hasGitTree: false, host: 'codex') -> blocking IA-COMP-WORK-COMPAT errors.
    const wrongFacts = validateWorkCompatibility(graph, {
      workspaceFacts: { hasGitTree: false, host: 'codex' },
    }).flatMap((a) => a.findings);
    expect(wrongFacts.some((f) => f.code === WORK_COMPAT_CODE && f.message.includes('requires-git-tree'))).toBe(true);
    expect(wrongFacts.some((f) => f.code === WORK_COMPAT_CODE && f.message.includes('requires-host'))).toBe(true);

    // Unchecked capability (serves absent) -> explicit IA-COMP-WORK-COMPAT-UNCHECKED warning, outcome pass.
    const uncheckedGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        '.ia/src/alpha/bind-legacy.ia',
        `
@execution-binding bind-legacy
  meaning
    says "Unchecked legacy capability binding."
    answers "Unchecked?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-legacy-unchecked
    implementation capability-v1
`,
      ],
    );
    const unchecked = validateWorkCompatibility(uncheckedGraph);
    expect(unchecked).toHaveLength(1);
    expect(unchecked[0]!.outcome).toBe('pass');
    expect(unchecked[0]!.findings).toContainEqual(
      expect.objectContaining({ code: WORK_COMPAT_UNCHECKED_CODE, severity: 'warning' }),
    );

    // Incompatibilities: delivery mismatch, knowledge unavailable, missing required system, ungoverned workspace, read-only vs mutating.
    const incompatGraph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        '.ia/src/beta/beta-wk.ia',
        `
@capability cap-needs-work-sys
  meaning
    says "Requires work-system and governed workspace."
    answers "Needs work-system?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Edit beta schemas."
    reads [workspace, schema, task]
    produces-words [schema]
    requires-systems [@system work-system]
    requires [governed]
  execution
    effects [read, local-write]

@work-kind beta-schema
  meaning
    says "Beta schema edit."
    answers "Beta?"
  owner
    workspace @workspace beta
    local-id beta-schema
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/beta/"
    acceptance "Admits."

@execution-binding beta-incompat-bind
  meaning
    says "Incompatible systems, knowledge, and governance."
    answers "Refused?"
  binding
    kind work
    workspace @workspace beta
    work @work-kind beta-schema
    target @capability cap-needs-work-sys
    implementation capability-v1
`,
      ],
      [
        '.ia/src/alpha/alpha-incompat.ia',
        `
@execution-binding alpha-delivery-mismatch
  meaning
    says "Artifact capability bound to words work-kind."
    answers "Refused?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-artifact-ok
    implementation capability-v1

@execution-binding alpha-readonly-mutating
  meaning
    says "Read-only capability bound to mutating work-kind."
    answers "Refused?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-notes
    target @capability cap-readonly-schema
    implementation capability-v1
`,
      ],
    );
    const incompatFindings = validateWorkCompatibility(incompatGraph).flatMap((a) => a.findings);
    const combined = incompatFindings.map((f) => `${f.identity}:${f.message}`).join('\n');
    expect(combined).toContain('missing-required-system');
    expect(combined).toContain('knowledge-unavailable');
    expect(combined).toContain('requires-governed');
    expect(combined).toContain('delivery-mismatch');
    expect(combined).toContain('effects-readonly-mismatch');
  });
});

describe('3-Layer Governance Precedence, Kit Scoping & Widened D1 (#155)', () => {
  it('classifies 3 layers, scopes Layer 3 kit rules strictly to bound work-kinds, warns on L3 weakening L2, and refuses L2/L3 contradicting L1', () => {
    const kitAStore = `.ia/distributions/store/${'1'.repeat(64)}/.ia/src/systems/kit-a`;
    const kitBStore = `.ia/distributions/store/${'2'.repeat(64)}/.ia/src/systems/kit-b`;
    const graph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      [
        '.ia/src/systems/governance-system/records/sys-law.ia',
        `
@law l1-system-law
  meaning
    says "Immutable Layer 1 system law."
    answers "What is the Layer 1 floor?"
  governance
    severity blocking
    requires "Never bypass system floor."
  subject
    subject-word schema
`,
        ADOPTED,
      ],
      [
        '.ia/src/alpha/root-laws.ia',
        `
@law l2-root-law
  meaning
    says "Layer 2 workspace-root blocking law."
    answers "What does alpha require?"
  governance
    severity blocking
    requires "All alpha schema edits require review."
  subject
    subject-word schema

@law l2-weaken-l1
  meaning
    says "Workspace rule trying to weaken Layer 1 system law."
    answers "Should L2 weakening L1 refuse?"
  governance
    severity advisory
    requires "Relax system floor."
  subject
    subject-word schema
  relationships
    cites @law l1-system-law
`,
      ],
      [
        `${kitAStore}/records/kit-a.ia`,
        `
@playbook pb-kit-a
  meaning
    says "Kit A playbook."
    answers "Kit A?"
  cognition
    act
      primary Decision
      Decision means "Run Kit A."

@capability cap-kit-a
  meaning
    says "Kit A capability."
    answers "Kit A cap?"
  composition
    playbooks [@playbook pb-kit-a]
    operations []
  serves
    transforms "Edit alpha schemas."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects [read, local-write]

@law l3-kit-a-scoped
  meaning
    says "Kit A scoped rule."
    answers "Kit A rule?"
  governance
    severity blocking
    requires "Follow Kit A schema checks."

@law l3-kit-a-weakens-root
  meaning
    says "Kit A rule trying to weaken L2 root law."
    answers "Should emit IA-COMP-OBLIGATION-WEAKENED warning?"
  governance
    severity advisory
    requires "Try to relax root review."
  subject
    subject-word schema
  relationships
    cites @law l2-root-law

@law l3-kit-a-conflicts-l1
  meaning
    says "Kit A rule trying to weaken L1 system law."
    answers "Should refuse IA-COMP-KIT-RULE-CONFLICT?"
  governance
    severity informational
    requires "Try to bypass system floor."
  subject
    subject-word schema
  relationships
    cites @law l1-system-law
`,
        ADOPTED,
      ],
      [
        `${kitBStore}/records/kit-b.ia`,
        `
@law l3-kit-b-other
  meaning
    says "Kit B rule not bound to alpha-schema."
    answers "Should be excluded from alpha-schema?"
  governance
    severity blocking
    requires "Kit B rule."
`,
        ADOPTED,
      ],
      [
        '.ia/src/alpha/bind-kit-a.ia',
        `
@execution-binding bind-alpha-to-kit-a
  meaning
    says "Bind alpha-schema to Kit A capability."
    answers "Bound to Kit A?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-kit-a
    implementation capability-v1
`,
      ],
    );

    // 1. Layer classification
    const l1 = graph.nodes.get('governance-system/governance/law/l1-system-law')!;
    const l2 = graph.nodes.get('governance-system/governance/law/l2-root-law')!;
    const l3a = graph.nodes.get('governance-system/governance/law/l3-kit-a-scoped')!;
    expect(ruleLayerOf(l1, graph)).toBe('system');
    expect(ruleLayerOf(l2, graph)).toBe('workspace-root');
    expect(ruleLayerOf(l3a, graph)).toBe('kit-adopted');

    // 2. Strict kit-rule scoping: alpha-schema sees Kit A rules and excludes Kit B; unbound alpha-notes excludes BOTH!
    const schemaScoped = scopeRulesForWorkKind(graph, 'workspace-system/definition/work-kind/alpha-schema');
    expect(schemaScoped.kitAdopted.map((n) => n.name)).toContain('l3-kit-a-scoped');
    expect(schemaScoped.kitAdopted.map((n) => n.name)).not.toContain('l3-kit-b-other');
    expect(schemaScoped.excludedKitRules.map((n) => n.name)).toContain('l3-kit-b-other');

    const notesScoped = scopeRulesForWorkKind(graph, 'workspace-system/definition/work-kind/alpha-notes');
    expect(notesScoped.kitAdopted).toHaveLength(0);
    expect(notesScoped.excludedKitRules.map((n) => n.name)).toEqual(
      expect.arrayContaining(['l3-kit-a-scoped', 'l3-kit-b-other']),
    );

    // 3. Precedence enforcement via validateKitRulePrecedence & evaluate()
    const precFindings = validateKitRulePrecedence(graph).flatMap((a) => a.findings);
    expect(precFindings).toContainEqual(
      expect.objectContaining({
        code: 'IA-COMP-OBLIGATION-WEAKENED',
        severity: 'warning',
        identity: 'governance-system/governance/law/l3-kit-a-weakens-root',
      }),
    );
    expect(precFindings).toContainEqual(
      expect.objectContaining({
        code: KIT_RULE_CONFLICT_CODE,
        severity: 'error',
        identity: 'governance-system/governance/law/l3-kit-a-conflicts-l1',
      }),
    );
    expect(precFindings).toContainEqual(
      expect.objectContaining({
        code: KIT_RULE_CONFLICT_CODE,
        severity: 'error',
        identity: 'governance-system/governance/law/l2-weaken-l1',
      }),
    );

    const report = evaluate(graph, { workspaceFacts: { hasGitTree: true } });
    expect(report.outcome).toBe('fail');
    expect(report.findings.some((f) => f.code === KIT_RULE_CONFLICT_CODE && f.severity === 'error')).toBe(true);
    expect(report.findings.some((f) => f.code === 'IA-COMP-OBLIGATION-WEAKENED' && f.severity === 'warning')).toBe(
      true,
    );
  });

  it('widens D1 in resolveObligations across system, root, package, and kit adoption sources', () => {
    const built = createEvaluatorCatalog(
      { format: EVALUATOR_CATALOG_FORMAT, formatVersion: EVALUATOR_CATALOG_FORMAT_VERSION, entries: [] },
      { codecs: [] },
    );
    if (!built.ok) throw new Error('catalog');

    // Kit directive trying to weaken Layer 2 root obligation -> ignored + IA-COMP-OBLIGATION-WEAKENED warning; obligation stays required.
    const rootRes = resolveObligations({
      subject: 'workspace/alpha',
      policyRevision: 'rev-1',
      catalog: built.catalog,
      catalogDigest: built.catalog.digest,
      facts: {},
      adoptions: [
        { identity: 'adopt/root', source: 'root', mandatory: true },
        { identity: 'adopt/kit', source: 'kit', mandatory: false },
      ],
      occurrences: [
        {
          identity: 'law/root-review',
          word: 'law',
          adoption: 'adopt/root',
          requirement: 'REQ-1',
          runs: 'COMP-WORK-KIND',
          provenance: { path: '.ia/src/laws.ia', line: 3 },
        },
      ],
      packageMetadata: [
        { occurrence: 'law/root-review', requirement: 'REQ-1', action: 'disable', source: 'kit-a/bindings' },
      ],
    });
    expect(rootRes.status).toBe('resolved');
    expect(rootRes.obligations[0]!.required).toBe(true);
    expect(rootRes.obligations[0]!.applicability.status).toBe('applicable');
    expect(rootRes.assessment.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-OBLIGATION-WEAKENED', severity: 'warning' }),
    );

    // Directive trying to weaken Layer 1 system obligation -> REFUSED with IA-COMP-KIT-RULE-CONFLICT!
    const sysRes = resolveObligations({
      subject: 'workspace/alpha',
      policyRevision: 'rev-1',
      catalog: built.catalog,
      catalogDigest: built.catalog.digest,
      facts: {},
      adoptions: [{ identity: 'adopt/system', source: 'system', mandatory: true }],
      occurrences: [
        {
          identity: 'law/system-floor',
          word: 'law',
          adoption: 'adopt/system',
          requirement: 'REQ-SYS',
          runs: 'COMP-SCHEMA',
          provenance: { path: '.ia/src/systems/governance-system/records/canon/sys.ia', line: 3 },
        },
      ],
      packageMetadata: [
        { occurrence: 'law/system-floor', requirement: 'REQ-SYS', action: 'optional', source: 'kit-a/bindings' },
      ],
    });
    expect(sysRes.status).toBe('refused');
    expect(sysRes.obligations).toEqual([]);
    expect(sysRes.assessment.findings).toContainEqual(
      expect.objectContaining({ code: KIT_RULE_CONFLICT_CODE, severity: 'error' }),
    );
  });

  it('keeps open mounts, workspace systems, third-party canon folders, and CANON-LOCAL-TIGHTEN targets free of false IA-COMP-KIT-RULE-CONFLICT (#456)', () => {
    const OPEN_MOUNT: Location = { placement: { kind: 'open', band: 50, reach: '' }, provenance: 'methodology' };
    const thirdPartyKit = `.ia/distributions/store/${'9'.repeat(64)}/.ia/src/systems/third-party-kit/records/canon/kit-law.ia`;
    const graph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      [
        '.ia/open/demo-open/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/.ia/src/laws.ia',
        `
@law open-mount-blocking
  meaning
    says "Blocking law from open mount (band 50)."
    answers "Is band 50 treated as Layer 3 kit-adopted?"
  governance
    severity blocking
    requires "Open mount rule."
  subject
    subject-word schema
`,
        OPEN_MOUNT,
      ],
      [
        thirdPartyKit,
        `
@law third-party-canon-blocking
  meaning
    says "Blocking law inside a third-party installed kit records/canon folder."
    answers "Is a third-party kit canon folder Layer 3 kit-adopted?"
  governance
    severity blocking
    requires "Third-party kit rule."
  subject
    subject-word schema
`,
        ADOPTED,
      ],
      [
        '.ia/src/systems/custom-ws-sys/records/canon/ws-sys-law.ia',
        `
@law ws-own-system-blocking
  meaning
    says "Workspace's own system blocking law under records/canon."
    answers "Is a band-100 workspace system law Layer 2?"
  governance
    severity blocking
    requires "Workspace system rule."
  subject
    subject-word schema
`,
      ],
      [
        '.ia/src/alpha/local-laws.ia',
        `
@law ws-info-cites-open
  meaning
    says "Workspace informational law citing open mount, third-party kit, own system, and canon-e4-local-tighten."
    answers "Does none of these falsely trigger IA-COMP-KIT-RULE-CONFLICT?"
  governance
    severity informational
    requires "Document local guidance."
  subject
    subject-word schema
  relationships
    cites @law open-mount-blocking
    cites @law third-party-canon-blocking
    cites @law ws-own-system-blocking
    cites @law canon-e4-local-tighten
`,
      ],
    );

    expect(ruleLayerOf(graph.nodes.get('governance-system/governance/law/open-mount-blocking')!, graph)).toBe(
      'kit-adopted',
    );
    expect(ruleLayerOf(graph.nodes.get('governance-system/governance/law/third-party-canon-blocking')!, graph)).toBe(
      'kit-adopted',
    );
    expect(ruleLayerOf(graph.nodes.get('governance-system/governance/law/ws-own-system-blocking')!, graph)).toBe(
      'workspace-root',
    );

    const kitConflicts = validateKitRulePrecedence(graph)
      .flatMap((a) => a.findings)
      .filter((f) => f.code === KIT_RULE_CONFLICT_CODE);
    expect(kitConflicts).toEqual([]);
  });

  it('treats self-contained installed band-90 work bindings as non-live, isolates foreign records, allows superseding across work-kind replacements, preserves deleted-capability retired bindings, and handles effects/governed/3.4.0 cleanly (#456)', () => {
    const pkgStore = `.ia/distributions/store/${'c'.repeat(64)}/.ia/src`;
    const graph = graphOf(
      ['.ia/src/workspaces.ia', WORKSPACES_IA],
      ['.ia/src/alpha/caps.ia', BASE_PLAYBOOK_AND_CAPS],
      ['.ia/src/alpha/wk.ia', BASE_WORK_KINDS],
      // Self-contained band-90 installed package carrying its own workspace + work-kind + work binding -> 0 errors!
      [
        `${pkgStore}/pkg-all.ia`,
        `
@workspace pkg-ws
  meaning
    says "Packaged example workspace."
    answers "Packaged workspace?"
  composition
    systems [@system workspace-system, @system agent-composition-system]
  purpose
    says "Packaged example."

@work-kind pkg-wk
  meaning
    says "Packaged work kind."
    answers "Packaged work kind?"
  owner
    workspace @workspace pkg-ws
    local-id pkg-edit
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/"
    acceptance "Validates."

@execution-binding pkg-bind
  meaning
    says "Packaged example work binding (non-live in consumer)."
    answers "Does an installed package work binding install without binding-closure error?"
  binding
    kind work
    workspace @workspace pkg-ws
    work @work-kind pkg-wk
    target @capability cap-schema-ok
    implementation capability-v1
`,
        ADOPTED,
      ],
      // Deleted-capability superseded binding + cross-work-kind replacement supersession on alpha:
      [
        '.ia/src/alpha/bindings.ia',
        `
@execution-binding alpha-old-v1-bind
  meaning
    says "Superseded binding for retired alpha-schema-v1 whose old capability was deleted."
    answers "Does a deleted capability on a cleanly superseded binding stay valid?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema-v1
    target @capability deleted-old-cap
    implementation capability-v1

@execution-binding alpha-new-bind
  meaning
    says "Replacement binding for alpha-schema superseding alpha-old-v1-bind."
    answers "Can a binding for replacement work-kind supersede the binding for the retired kind?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-schema-ok
    profile @agent-profile prof-schema
    implementation capability-v1
  relationships
    supersedes @execution-binding alpha-old-v1-bind
`,
      ],
      // Rogue foreign binding in beta targeting alpha + alpha-schema -> refuses ONLY the rogue record, NEVER alpha-new-bind!
      [
        '.ia/src/beta/rogue.ia',
        `
@execution-binding beta-rogue-bind
  meaning
    says "Rogue binding inside beta attempting to bind alpha's alpha-schema."
    answers "Does a foreign invalid binding leave alpha-new-bind intact?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-schema-ok
    implementation capability-v1
`,
      ],
      // Effects test: [delete] is NOT misclassified as read-only; effects [] IS refused for mutating work!
      [
        '.ia/src/alpha/effects-test.ia',
        `
@capability cap-delete-effect
  meaning
    says "Capability with custom mutating effect [delete]."
    answers "Not falsely refused as read-only?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Delete obsolete schema records."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects [delete]

@capability cap-empty-effects
  meaning
    says "Capability declaring empty effects []."
    answers "Empty effects refused for mutating work?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Empty effects capability."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects []

@work-kind alpha-delete-wk
  meaning
    says "Mutating delete work kind."
    answers "Delete work?"
  owner
    workspace @workspace alpha
    local-id delete-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Done."

@work-kind alpha-empty-eff-wk
  meaning
    says "Mutating empty-effects work kind."
    answers "Empty effects work?"
  owner
    workspace @workspace alpha
    local-id empty-eff-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Done."

@execution-binding bind-delete-ok
  meaning
    says "Binds alpha-delete-wk to [delete] capability."
    answers "Valid?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-delete-wk
    target @capability cap-delete-effect
    implementation capability-v1

@execution-binding bind-empty-eff-bad
  meaning
    says "Binds alpha-empty-eff-wk to effects [] capability."
    answers "Refused?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-empty-eff-wk
    target @capability cap-empty-effects
    implementation capability-v1
`,
      ],
    );

    const wbFindings = validateWorkBindings(graph).flatMap((a) => a.findings);
    // Only beta-rogue-bind fails (binding-closure); pkg-bind, alpha-old-v1-bind, and alpha-new-bind have ZERO errors!
    expect(wbFindings.map((f) => f.identity)).toEqual([
      'agent-composition-system/binding/execution-binding/beta-rogue-bind',
    ]);
    expect(wbFindings[0]!.message).toContain('binding-closure');

    const compatFindings = validateWorkCompatibility(graph, {
      workspaceFacts: { hasGitTree: true, host: 'claude' },
    }).flatMap((a) => a.findings);
    expect(
      compatFindings.some(
        (f) =>
          f.identity === 'agent-composition-system/binding/execution-binding/bind-delete-ok' && f.severity === 'error',
      ),
    ).toBe(false);
    expect(compatFindings).toContainEqual(
      expect.objectContaining({
        code: WORK_COMPAT_CODE,
        severity: 'error',
        identity: 'agent-composition-system/binding/execution-binding/bind-empty-eff-bad',
        message: expect.stringContaining('effects-readonly-mismatch'),
      }),
    );

    // Language <= 3.4.0 schema without binding.work skips validateWorkBindings & validateWorkCompatibility cleanly.
    const execReg = graph.registry.registrations.get('execution-binding')!;
    const execSchema = graph.registry.schemas.get(execReg.schema)!;
    const legacySchemas = new Map(graph.registry.schemas);
    legacySchemas.set(execReg.schema, {
      ...execSchema,
      fields: execSchema.fields.filter(
        (f) => !(f.section === 'binding' && (f.key === 'work' || f.key === 'workspace')),
      ),
    });
    const legacyGraph = { ...graph, registry: { ...graph.registry, schemas: legacySchemas } };
    expect(validateWorkBindings(legacyGraph)).toEqual([]);
    expect(validateWorkCompatibility(legacyGraph)).toEqual([]);
  });

  it('exempts legacy <=3.4.0 band<100 kind work bindings without workspace/work, admits mount-level capabilities outside system folders, and asserts work-kind-closure and missing-target traces (#456 round-3)', () => {
    const mountOpenRoot = '.ia/open/legacy-mount/' + 'c'.repeat(64);
    const mountAdoptedRoot = '.ia/adopted/adopted-mount/' + 'd'.repeat(64);
    const pkgStoreRoot = '.ia/distributions/store/' + 'e'.repeat(64);
    const graph = graphOf(
      [
        `${mountOpenRoot}/.ia/src/workspace.ia`,
        `
@workspace open-ws
  meaning
    says "Open mount workspace."
    answers "Open?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system work-system]
    sources ["${mountOpenRoot}/.ia/src @authored"]
  purpose
    says "Open mount work."
`,
        { placement: { kind: 'open', band: 50, reach: mountOpenRoot }, provenance: 'methodology' },
      ],
      [
        `${mountOpenRoot}/.ia/src/caps/mount-cap.ia`,
        `
@playbook open-pb
  meaning
    says "Open playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Run."

@capability open-cap-outside-sys
  meaning
    says "Capability outside a system folder in an open mount reading composed work-system word."
    answers "Admitted without uncomposed-word?"
  composition
    playbooks [@playbook open-pb]
    operations []
  serves
    transforms "Read decision records from composed work-system."
    reads [decision]
    produces-words [decision]
  execution
    effects [read, local-write]

@execution-binding legacy-340-open-work-bind
  meaning
    says "Legacy <=3.4.0 kind work binding in an open mount without workspace/work fields."
    answers "Exempted below band 100?"
  binding
    kind work
    target @capability open-cap-outside-sys
    implementation capability-v1
`,
        { placement: { kind: 'open', band: 50, reach: mountOpenRoot }, provenance: 'methodology' },
      ],
      [
        `${mountAdoptedRoot}/.ia/src/workspace.ia`,
        `
@workspace adopted-ws
  meaning
    says "Adopted mount workspace."
    answers "Adopted?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system work-system]
    sources ["${mountAdoptedRoot}/.ia/src @authored"]
  purpose
    says "Adopted mount work."
`,
        { placement: { kind: 'adopted', band: 90, reach: mountAdoptedRoot }, provenance: 'methodology' },
      ],
      [
        `${mountAdoptedRoot}/.ia/src/caps/adopted-cap.ia`,
        `
@playbook adopted-pb
  meaning
    says "Adopted playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Run."

@capability adopted-cap-outside-sys
  meaning
    says "Capability outside a system folder in an adopted mount reading composed work-system word."
    answers "Admitted without uncomposed-word?"
  composition
    playbooks [@playbook adopted-pb]
    operations []
  serves
    transforms "Read decision records from composed work-system."
    reads [decision]
    produces-words [decision]
  execution
    effects [read, local-write]
`,
        { placement: { kind: 'adopted', band: 90, reach: mountAdoptedRoot }, provenance: 'methodology' },
      ],
      [
        `${pkgStoreRoot}/.ia/src/systems/agent-composition-system/records/legacy.ia`,
        `
@execution-binding legacy-340-installed-work-bind
  meaning
    says "Legacy <=3.4.0 kind work binding installed from a 3.4.0 kit without workspace/work fields."
    answers "Installs cleanly into 3.5.0 workspace?"
  binding
    kind work
    target @capability open-cap-outside-sys
    implementation capability-v1
`,
        { placement: { kind: 'adopted', band: 90, reach: '' }, provenance: 'methodology' },
      ],
      [
        '.ia/src/workspace.ia',
        `
@workspace alpha
  meaning
    says "Alpha workspace."
    answers "Alpha?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system governance-system]
    sources [".ia/src/alpha @authored"]
  purpose
    says "Alpha purpose."

@workspace beta
  meaning
    says "Beta workspace."
    answers "Beta?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system governance-system]
    sources [".ia/src/beta @authored"]
  purpose
    says "Beta purpose."
`,
      ],
      [
        '.ia/src/beta/misplaced-wk.ia',
        `
@work-kind alpha-wk-outside-closure
  meaning
    says "Work kind owned by alpha but placed inside beta's folder."
    answers "Triggers work-kind-closure?"
  owner
    workspace @workspace alpha
    local-id misplaced
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Done."
`,
      ],
      [
        '.ia/src/alpha/targets.ia',
        `
@playbook alpha-pb
  meaning
    says "Playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Run."

@work-kind alpha-live-wk
  meaning
    says "Valid live work kind in alpha."
    answers "Live?"
  owner
    workspace @workspace alpha
    local-id live-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Done."

@execution-binding bind-to-playbook
  meaning
    says "Targets a @playbook instead of @capability."
    answers "Triggers missing-target?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-live-wk
    target @playbook alpha-pb
    implementation capability-v1

@execution-binding bind-to-missing-cap
  meaning
    says "Targets a nonexistent @capability."
    answers "Triggers missing-target?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-live-wk
    target @capability nonexistent-cap
    implementation capability-v1

@execution-binding bind-to-outside-closure-wk
  meaning
    says "Targets alpha's work-kind placed outside alpha's authored closure."
    answers "Triggers work-kind-closure?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-wk-outside-closure
    target @capability open-cap-outside-sys
    implementation capability-v1
`,
      ],
    );

    // 1. Capabilities outside a system folder in open (band 50) & adopted (band 90) mounts pass COMP-CAPABILITY-SERVES.
    const servesFindings = validateCapabilityServes(graph).flatMap((a) => a.findings);
    expect(servesFindings).toEqual([]);

    // 2. Legacy <= 3.4.0 band<100 kind work bindings (both open mount and installed store) produce ZERO errors,
    //    while bind-to-playbook, bind-to-missing-cap, and bind-to-outside-closure-wk emit exact traces!
    const wbFindings = validateWorkBindings(graph).flatMap((a) => a.findings);
    expect(wbFindings.some((f) => f.identity?.includes('legacy-340'))).toBe(false);
    expect(wbFindings).toContainEqual(
      expect.objectContaining({
        code: WORK_BINDING_CODE,
        identity: 'agent-composition-system/binding/execution-binding/bind-to-playbook',
        message: expect.stringContaining('missing-target:'),
      }),
    );
    expect(wbFindings).toContainEqual(
      expect.objectContaining({
        code: WORK_BINDING_CODE,
        identity: 'agent-composition-system/binding/execution-binding/bind-to-missing-cap',
        message: expect.stringContaining('missing-target:'),
      }),
    );
    expect(wbFindings).toContainEqual(
      expect.objectContaining({
        code: WORK_BINDING_CODE,
        identity: 'agent-composition-system/binding/execution-binding/bind-to-outside-closure-wk',
        message: expect.stringContaining('work-kind-closure:'),
      }),
    );
  });
});
