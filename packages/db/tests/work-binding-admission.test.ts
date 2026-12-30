import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORK_BINDING_CODE, WORK_BINDING_SUPERSEDED_CODE, WORK_COMPAT_CODE } from '@inventarch/compliance';
import { open, readInputs } from '../src/index.js';
import { viewBuilder } from '../src/view.js';

const repository = resolve(import.meta.dirname, '../../..');
const temporary: string[] = [];

function makeWorkspace(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-db-wb-'));
  temporary.push(root);
  cpSync(resolve(repository, '.ia/src/floor'), resolve(root, '.ia/src/floor'), { recursive: true });
  cpSync(resolve(repository, '.ia/src/systems'), resolve(root, '.ia/src/systems'), {
    recursive: true,
    filter: (p) => {
      if (/(?:^|[\\/])(node_modules|dist|\.git|tests)(?:[\\/]|$)/.test(p)) return false;
      return statSync(p).isDirectory() || p.endsWith('.ia');
    },
  });
  return root;
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(resolve(root, rel, '..'), { recursive: true });
  writeFileSync(resolve(root, rel), `#! ia 1.0\n${text}`, 'utf8');
}

afterEach(() => {
  for (const root of temporary.splice(0)) {
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (isAbsolute(rel) || !rel.startsWith('ia-db-wb-') || rel.includes('..')) {
      throw new Error('Unsafe temporary cleanup target');
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const WORKSPACES_IA = `
@workspace alpha
  meaning
    says "Alpha workspace."
    answers "What does alpha own?"
  composition
    systems [@system workspace-system, @system governance-system, @system agent-composition-system]
    sources [".ia/src/alpha @authored"]
  purpose
    says "Maintain alpha schemas."

@workspace beta
  meaning
    says "Beta workspace."
    answers "What does beta own?"
  composition
    systems [@system workspace-system, @system governance-system, @system agent-composition-system]
    sources [".ia/src/beta @authored"]
  purpose
    says "Maintain beta schemas."
`;

const CAPS_IA = `
@playbook pb-demo
  meaning
    says "Demo playbook."
    answers "How does demo execute?"
  cognition
    act
      primary Decision
      Decision means "Run step."

@capability cap-v1
  meaning
    says "Capability v1."
    answers "Which capability?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Edit schemas."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects [read, local-write]

@capability cap-v2
  meaning
    says "Capability v2."
    answers "Which capability?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Edit schemas v2."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
  execution
    effects [read, local-write]
`;

const ALPHA_WORK_KINDS = `
@work-kind alpha-schema-v1
  meaning
    says "Retired schema work-kind."
    answers "Retired?"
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
    says "Active schema work-kind."
    answers "Active?"
  owner
    workspace @workspace alpha
    local-id schema-edit
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."
  relationships
    supersedes @work-kind alpha-schema-v1
`;

describe('db admission fixpoint exclusion for work-kind @execution-binding (#154 WIR-7B)', () => {
  it('excludes BOTH colliding duplicate live work bindings in fixpoint and admits once superseded', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspaces.ia', WORKSPACES_IA);
    put(root, '.ia/src/alpha/caps.ia', CAPS_IA);
    put(root, '.ia/src/alpha/wk.ia', ALPHA_WORK_KINDS);
    put(
      root,
      '.ia/src/alpha/bindings.ia',
      `
@execution-binding bind-a
  meaning
    says "First live binding."
    answers "First?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1

@execution-binding bind-b
  meaning
    says "Second competing live binding."
    answers "Second?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v2
    implementation capability-v1
`,
    );

    const db = open(root, { cache: false });
    try {
      const admittedBindings = db.records().filter((r) => r.discriminator === 'execution-binding');
      expect(admittedBindings.some((r) => r.name === 'bind-a' || r.name === 'bind-b')).toBe(false);
      expect(db.unadmitted.some((u) => u.name === 'bind-a' && u.finding.code === WORK_BINDING_CODE)).toBe(true);
      expect(db.unadmitted.some((u) => u.name === 'bind-b' && u.finding.code === WORK_BINDING_CODE)).toBe(true);

      // Explicit supersession resolves duplicate conflict cleanly on refresh.
      put(
        root,
        '.ia/src/alpha/bindings.ia',
        `
@execution-binding bind-a
  meaning
    says "Superseded binding."
    answers "Old?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1

@execution-binding bind-b
  meaning
    says "Sole live binding."
    answers "Current?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v2
    implementation capability-v1
  relationships
    supersedes @execution-binding bind-a
`,
      );
      db.refresh();
      const after = db.records().filter((r) => r.discriminator === 'execution-binding');
      expect(after.some((r) => r.name === 'bind-b')).toBe(true);
      expect(db.report.findings.filter((f) => f.code === WORK_BINDING_CODE)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('excludes owner-mismatched bindings, dangling targets, and bindings targeting retired work-kinds in fixpoint', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspaces.ia', WORKSPACES_IA);
    put(root, '.ia/src/alpha/caps.ia', CAPS_IA);
    put(root, '.ia/src/alpha/wk.ia', ALPHA_WORK_KINDS);
    put(
      root,
      '.ia/src/beta/wk.ia',
      `
@work-kind beta-owned-wk
  meaning
    says "Work kind owned by beta."
    answers "Owned by beta?"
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
    );
    put(
      root,
      '.ia/src/alpha/bad-bindings.ia',
      `
@execution-binding owner-mismatch-bind
  meaning
    says "Alpha claims beta-owned-wk."
    answers "Should refuse?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind beta-owned-wk
    target @capability cap-v1
    implementation capability-v1

@execution-binding stale-target-bind
  meaning
    says "Targets nonexistent work-kind."
    answers "Should refuse?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind gone-wk
    target @capability cap-v1
    implementation capability-v1

@execution-binding retired-wk-bind
  meaning
    says "Targets retired alpha-schema-v1."
    answers "Should refuse?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema-v1
    target @capability cap-v1
    implementation capability-v1
`,
    );

    const db = open(root, { cache: false });
    try {
      const admitted = db.records().filter((r) => r.discriminator === 'execution-binding');
      expect(
        admitted.some((r) => ['owner-mismatch-bind', 'stale-target-bind', 'retired-wk-bind'].includes(r.name)),
      ).toBe(false);
      expect(db.unadmitted.some((u) => u.name === 'owner-mismatch-bind' && u.finding.code === WORK_BINDING_CODE)).toBe(
        true,
      );
      expect(db.unadmitted.some((u) => u.name === 'stale-target-bind' && u.finding.code === WORK_BINDING_CODE)).toBe(
        true,
      );
      expect(
        db.unadmitted.some((u) => u.name === 'retired-wk-bind' && u.finding.code === WORK_BINDING_SUPERSEDED_CODE),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('excludes statically incompatible work bindings, preserves deleted-capability superseded bindings, isolates foreign bindings, and asserts every work-binding refusal trace (#456)', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspaces.ia', WORKSPACES_IA);
    put(
      root,
      '.ia/src/alpha/caps.ia',
      CAPS_IA +
        `
@capability cap-law-only
  meaning
    says "Capability producing law instead of schema."
    answers "Incompatible delivery?"
  composition
    playbooks [@playbook pb-demo]
    operations []
  serves
    transforms "Edit law records."
    reads [workspace, schema]
    produces-words [law]
    requires-systems [@system workspace-system]
  execution
    effects [read, local-write]
`,
    );
    put(
      root,
      '.ia/src/alpha/wk.ia',
      ALPHA_WORK_KINDS +
        `
@work-kind alpha-compat-wk
  meaning
    says "Work kind for compatibility exclusion test."
    answers "Excluded on mismatch?"
  owner
    workspace @workspace alpha
    local-id compat-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."

@work-kind alpha-chain-wk
  meaning
    says "Work kind for supersession traces."
    answers "Chain tests?"
  owner
    workspace @workspace alpha
    local-id chain-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."

@work-kind alpha-fork-wk
  meaning
    says "Work kind for fork supersession trace."
    answers "Fork tests?"
  owner
    workspace @workspace alpha
    local-id fork-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."

@work-kind alpha-healthy-wk
  meaning
    says "Work kind whose valid binding must survive foreign rogue bindings and deleted superseded capabilities."
    answers "Healthy?"
  owner
    workspace @workspace alpha
    local-id healthy-wk
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."
`,
    );
    put(
      root,
      '.ia/src/alpha/all-cases.ia',
      `
@execution-binding healthy-old
  meaning
    says "Retired binding whose old capability was deleted."
    answers "Stays admitted when superseded?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-healthy-wk
    target @capability deleted-old-cap
    implementation capability-v1

@execution-binding healthy-live
  meaning
    says "Current valid binding superseding healthy-old."
    answers "Stays admitted?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-healthy-wk
    target @capability cap-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding healthy-old

@execution-binding incompat-bind
  meaning
    says "Binds alpha-compat-wk (schema) to cap-law-only (law)."
    answers "Excluded by IA-COMP-WORK-COMPAT at DB admission?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-compat-wk
    target @capability cap-law-only
    implementation capability-v1

@execution-binding missing-ws-bind
  meaning
    says "Omits binding.workspace."
    answers "missing-workspace?"
  binding
    kind work
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1

@execution-binding missing-profile-bind
  meaning
    says "Names nonexistent profile."
    answers "missing-profile?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    profile @agent-profile no-such-prof
    implementation capability-v1

@execution-binding non-work-with-field
  meaning
    says "Entry binding illegally stating binding.work."
    answers "non-work-binding-field?"
  binding
    kind entry
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1

@execution-binding cyc-a
  meaning
    says "Cycle A."
    answers "A?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-chain-wk
    target @capability cap-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding cyc-b

@execution-binding cyc-b
  meaning
    says "Cycle B."
    answers "B?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-chain-wk
    target @capability cap-v2
    implementation capability-v1
  relationships
    supersedes @execution-binding cyc-a

@execution-binding fork-base
  meaning
    says "Base for fork."
    answers "Base?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-fork-wk
    target @capability cap-v1
    implementation capability-v1

@execution-binding fork-1
  meaning
    says "Fork 1."
    answers "1?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-fork-wk
    target @capability cap-v2
    implementation capability-v1
  relationships
    supersedes @execution-binding fork-base

@execution-binding fork-2
  meaning
    says "Fork 2."
    answers "2?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-fork-wk
    target @capability cap-v2
    implementation capability-v1
  relationships
    supersedes @execution-binding fork-base

@execution-binding entry-non-work
  meaning
    says "Admitted non-work entry binding."
    answers "Non-work?"
  binding
    kind entry
    target @capability cap-v1
    implementation entry-v1

@execution-binding bad-sup-target
  meaning
    says "Supersedes non-work binding."
    answers "supersede-target?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding entry-non-work

@execution-binding bad-sup-cross-wk
  meaning
    says "Supersedes binding for unrelated work kind."
    answers "supersede-owner-mismatch?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding healthy-live

@execution-binding bad-target-playbook
  meaning
    says "Targets a playbook instead of a capability."
    answers "missing-target?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @playbook pb-demo
    implementation capability-v1

@execution-binding bad-target-nonexistent
  meaning
    says "Targets a capability that does not exist."
    answers "missing-target?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability nonexistent-capability
    implementation capability-v1
`,
    );
    // Foreign rogue binding in beta targeting alpha-healthy-wk must NOT remove alpha's healthy-live!
    put(
      root,
      '.ia/src/beta/rogue.ia',
      `
@execution-binding beta-rogue
  meaning
    says "Foreign binding in beta claiming alpha-healthy-wk."
    answers "Must not drop healthy-live?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-healthy-wk
    target @capability cap-v2
    implementation capability-v1
`,
    );

    const db = open(root, { cache: false });
    try {
      const admittedNames = new Set(db.records().map((r) => r.name));
      // Valid healthy-live AND cleanly superseded healthy-old (despite deleted capability!) stay admitted!
      expect(admittedNames.has('healthy-live')).toBe(true);
      expect(admittedNames.has('healthy-old')).toBe(true);
      // Incompatible binding is excluded at DB fixpoint with IA-COMP-WORK-COMPAT & targetWorkKind metadata!
      expect(admittedNames.has('incompat-bind')).toBe(false);
      expect(db.unadmitted).toContainEqual(
        expect.objectContaining({
          name: 'incompat-bind',
          targetWorkKind: 'alpha-compat-wk',
          finding: expect.objectContaining({ code: WORK_COMPAT_CODE }),
        }),
      );
      // Every distinct refusal trace is pinned in unadmitted:
      const byName = new Map(db.unadmitted.map((u) => [u.name, u]));
      expect(byName.get('missing-ws-bind')?.finding.message).toContain('missing-workspace:');
      expect(byName.get('missing-profile-bind')?.finding.message).toContain('missing-profile:');
      expect(byName.get('non-work-with-field')?.finding.message).toContain('non-work-binding-field:');
      expect(byName.get('cyc-a')?.finding.message).toContain('supersede-cycle:');
      expect(byName.get('fork-1')?.finding.message).toContain('supersede-branch:');
      expect(byName.get('bad-sup-target')?.finding.message).toContain('supersede-target:');
      expect(byName.get('bad-sup-cross-wk')?.finding.message).toContain('supersede-owner-mismatch:');
      expect(byName.get('bad-sup-cross-wk')?.supersedesBinding).toContain('healthy-live');
      expect(byName.get('bad-target-playbook')?.finding.message).toContain('missing-target:');
      expect(byName.get('bad-target-nonexistent')?.finding.message).toContain('missing-target:');
      expect(byName.get('beta-rogue')?.finding.message).toContain('binding-closure:');
    } finally {
      db.close();
    }
  });

  it('phase-narrowed views do not emit false requires-governed errors when the governing mandate activates only in act (#456)', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace alpha-ws
  meaning
    says "Governed workspace whose mandate activates only in act."
    answers "Alpha?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system agent-system, @system governance-system]
    sources [".ia/src/alpha @authored"]
  purpose
    says "Test phase-narrowed view compatibility stability."

@agent alpha-agent
  meaning
    says "Participant agent for alpha-ws."
    answers "Participant?"
  governance
    applies []

@mandate alpha-act-mandate
  meaning
    says "Mandate active in act phase."
    answers "Mandate?"
  governance
    requires "Claim no host permission from this mandate."
  authority
    participant @agent alpha-agent
    moves [Execution]
    scope [@workspace alpha-ws]
    covers [".ia/src/alpha/"]
  activation
    activate when phase is act
`,
    );
    put(
      root,
      '.ia/src/alpha/work.ia',
      `#! ia 1.0

@playbook alpha-pb
  meaning
    says "Playbook."
    answers "Playbook?"
  cognition
    act
      primary Decision
      Decision means "Run step."

@capability cap-governed
  meaning
    says "Capability requiring governed workspace."
    answers "Cap?"
  composition
    playbooks [@playbook alpha-pb]
    operations []
  serves
    transforms "Revise schemas under governance."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
    requires [governed]
  execution
    effects [read, local-write]

@work-kind alpha-wk
  meaning
    says "Schema work."
    answers "Work?"
  owner
    workspace @workspace alpha-ws
    local-id schema-change
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Admits."

@execution-binding alpha-bind
  meaning
    says "Live binding requiring governed."
    answers "Bind?"
  binding
    kind work
    workspace @workspace alpha-ws
    work @work-kind alpha-wk
    target @capability cap-governed
    implementation capability-v1
`,
    );
    const db = open(root, { cache: false });
    try {
      expect(db.report.findings.filter((f) => f.code === WORK_COMPAT_CODE && f.severity === 'error')).toHaveLength(0);
      const build = viewBuilder(readInputs(root));
      build('', undefined);
      for (const phase of ['orient', 'plan', 'act', 'learn'] as const) {
        const within = db.resolveScope({ phase }).token;
        expect(
          db.records({ within }).some((r) => r.name === 'alpha-bind'),
          phase,
        ).toBe(true);
        const phaseView = build('', phase);
        expect(
          phaseView.report.findings.filter((f) => f.code === WORK_COMPAT_CODE && f.severity === 'error'),
          phase,
        ).toHaveLength(0);
      }
    } finally {
      db.close();
    }
  });

  it('does not retire an admitted live binding when a replacing @work-kind is itself refused (#456 round-3)', () => {
    const cases: readonly { readonly label: string; readonly extraKinds: string }[] = [
      {
        label: 'mixed-delivery',
        extraKinds: `
@work-kind alpha-schema-v2-bad
  meaning
    says "Refused replacing work-kind mixing words and artifact-type."
    answers "Must not retire b1?"
  owner
    workspace @workspace alpha
    local-id schema-v2-bad
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    artifact-type "summary"
    artifact-set @artifact-set projection
    destination ".ia/src/alpha/"
    acceptance "Invalid."
  relationships
    supersedes @work-kind alpha-schema
`,
      },
      {
        label: 'missing-destination',
        extraKinds: `
@work-kind alpha-schema-v2-bad
  meaning
    says "Refused replacing work-kind omitting required delivery.destination."
    answers "Must not retire b1?"
  owner
    workspace @workspace alpha
    local-id schema-v2-bad
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    acceptance "Invalid."
  relationships
    supersedes @work-kind alpha-schema
`,
      },
      {
        label: 'branching-replacement',
        extraKinds: `
@work-kind alpha-schema-v2-bad
  meaning
    says "First branching replacement."
    answers "Branch 1?"
  owner
    workspace @workspace alpha
    local-id schema-v2-bad-a
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Branch."
  relationships
    supersedes @work-kind alpha-schema

@work-kind alpha-schema-v3-bad
  meaning
    says "Second branching replacement."
    answers "Branch 2?"
  owner
    workspace @workspace alpha
    local-id schema-v2-bad-b
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/alpha/"
    acceptance "Branch."
  relationships
    supersedes @work-kind alpha-schema
`,
      },
    ];

    for (const c of cases) {
      const root = makeWorkspace();
      put(root, '.ia/src/workspaces.ia', WORKSPACES_IA);
      put(root, '.ia/src/alpha/caps.ia', CAPS_IA);
      put(root, '.ia/src/alpha/wk.ia', `${ALPHA_WORK_KINDS}\n${c.extraKinds}`);
      put(
        root,
        '.ia/src/alpha/bindings.ia',
        `
@execution-binding b1-live
  meaning
    says "Valid live binding for alpha-schema."
    answers "Must stay admitted?"
  binding
    kind work
    workspace @workspace alpha
    work @work-kind alpha-schema
    target @capability cap-v1
    implementation capability-v1
`,
      );
      const db = open(root, { cache: false });
      try {
        const admittedNames = new Set(db.records().map((r) => r.name));
        expect(admittedNames.has('alpha-schema'), c.label).toBe(true);
        expect(admittedNames.has('b1-live'), c.label).toBe(true);
        expect(admittedNames.has('alpha-schema-v2-bad'), c.label).toBe(false);
        expect(
          db.report.findings.some((f) => f.code === WORK_BINDING_SUPERSEDED_CODE),
          c.label,
        ).toBe(false);
        expect(db.unadmitted, c.label).toContainEqual(
          expect.objectContaining({
            word: 'work-kind',
            name: 'alpha-schema-v2-bad',
            supersedesWorkKind: expect.stringContaining('alpha-schema'),
          }),
        );
      } finally {
        db.close();
      }
    }
  });
});
