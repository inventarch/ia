import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { open } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  WORK_KIND_BINDING_ACTIVATION_ENABLED,
  WORK_KIND_PIN_FILE,
  WORK_KIND_PIN_FORMAT,
  activateWorkKindBinding,
  assertSidecarParity,
  assertWorkKindActivationAllowed,
  compareWorkKindWithSidecar,
  formatWorkKindShorthand,
  laneCatalogue,
  listKits,
  methodRefusal,
  parseWorkKindShorthand,
  planBinding,
  previewWorkKindBinding,
  rankBindingCandidates,
  readCapabilityServes,
  readOrphanWorkBindings,
  readPin,
  readWorkKindBindings,
  readWorkKindPin,
  revalidateWorkKindPin,
  selectBinding,
  writePin,
} from '../src/method/index.js';
import type { Bindings } from '../src/method/index.js';
import { put, workspace } from './workspace.js';

const nativeSystemsRoot = resolve(import.meta.dirname, '../../../.ia/src');
const tempDirs: string[] = [];
const openHandles: Handle[] = [];

afterEach(() => {
  while (openHandles.length > 0) openHandles.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function makeNativeWorkspace(extraFiles: Readonly<Record<string, string>>): { root: string; db: Handle } {
  const root = workspace(nativeSystemsRoot);
  // Replace repo-level workspace.ia with our isolated test workspace fixture so tests control workspaces explicitly.
  put(
    root,
    '.ia/src/workspace.ia',
    `#! ia 1.0

@agent test-steward
  meaning
    says "Test steward for work-kind binding previews."
    answers "Who stewards the test workspace?"
  governance
    applies [workspace, work-kind, capability, execution-binding]

@workspace demo-ws
  meaning
    says "Primary workspace owning schema-change and release-notes work kinds."
    answers "Which workspace owns demo work kinds?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/demo @authored"]
    steward @agent test-steward
  purpose
    says "Own demo vocabulary schemas and release note summaries."

@workspace sibling-ws
  meaning
    says "Separate sibling workspace used to verify owner-parity and closure isolation."
    answers "Which sibling workspace owns separate authored records?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling workspace records."

@mandate demo-ws-mandate
  meaning
    says "Governing mandate for demo-ws and sibling-ws in binding tests."
    answers "What mandate governs the test workspaces?"
  governance
    requires "Claim no host permission or execution from this mandate."
  authority
    participant @agent test-steward
    moves [Observation, Verification, Synthesis, Delegation, Execution]
    scope [@workspace demo-ws, @workspace sibling-ws]
    covers [".ia/src/demo/", ".ia/src/sibling/"]
`,
  );
  for (const [relPath, text] of Object.entries(extraFiles)) {
    put(root, relPath, text);
  }
  const db = open(root, { cache: false });
  openHandles.push(db);
  return { root, db };
}

const baseCapabilities = `#! ia 1.0

@playbook demo-playbook
  meaning
    says "Minimal playbook for test capabilities."
    answers "How does the test capability operate?"
  cognition
    act
      primary Decision
      Decision means "Perform the test step."

@capability cap-schema-v1
  meaning
    says "Capability with declared serves metadata producing schema records."
    answers "Which capability serves schema-change?"
  composition
    playbooks [@playbook demo-playbook]
    operations []
  serves
    transforms "Revise vocabulary schema records and maintain schema references."
    reads [workspace, schema]
    read-artifact-sets [@artifact-set product-definition]
    produces-words [schema]
    requires-systems [@system workspace-system]
    requires [governed, git-tree]
  execution
    effects [read, local-write]

@capability cap-notes-artifact
  meaning
    says "Capability with declared serves metadata producing a release-notes artifact."
    answers "Which capability serves release-notes?"
  composition
    playbooks [@playbook demo-playbook]
    operations []
  serves
    transforms "Produce a markdown release summary artifact."
    reads [schema, work-kind]
    produces-artifact-type "markdown release summary"
    produces-artifact-set @artifact-set projection
    requires-systems [@system workspace-system]
    requires [governed]
  execution
    effects [read, local-write]

@capability cap-legacy-no-serves
  meaning
    says "Legacy capability omitting the optional serves section."
    answers "How does a capability without serves project?"
  composition
    playbooks [@playbook demo-playbook]
    operations []
  execution
    effects [read]

@agent-profile profile-schema
  meaning
    says "Profile composing cap-schema-v1."
    answers "Which profile composes cap-schema-v1?"
  composition
    agent @agent test-steward
    capabilities [@capability cap-schema-v1]
  execution
    role author
    outcomes example-outcomes
    mandate-contract example-mandate

@agent-profile profile-other
  meaning
    says "Profile composing only cap-legacy-no-serves."
    answers "Which profile does not compose cap-schema-v1?"
  composition
    agent @agent test-steward
    capabilities [@capability cap-legacy-no-serves]
  execution
    role reader
    outcomes example-outcomes
    mandate-contract example-mandate
`;

const baseWorkKinds = `#! ia 1.0

@work-kind demo-schema-change-v1
  meaning
    says "Retired version of schema-change."
    answers "What was the earlier schema-change work kind?"
  owner
    workspace @workspace demo-ws
    local-id schema-change-v1
  knowledge
    reads [schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/demo/"
    acceptance "Schemas validate."

@work-kind demo-schema-change
  meaning
    says "Update vocabulary schemas in demo-ws."
    answers "What work updates demo-ws schemas?"
  owner
    workspace @workspace demo-ws
    local-id schema-change
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/demo/"
    acceptance "Schemas validate cleanly."
  relationships
    supersedes @work-kind demo-schema-change-v1

@work-kind demo-release-notes
  meaning
    says "Prepare release summary artifacts."
    answers "What work updates release summaries?"
  owner
    workspace @workspace demo-ws
    local-id release-notes
  knowledge
    reads [schema, work-kind]
    keeps [work-kind]
  delivery
    artifact-type "markdown release summary"
    artifact-set @artifact-set projection
    destination "CHANGELOG.md"
    acceptance "Release notes match admitted changes."

@work-kind demo-unbound-work
  meaning
    says "Discoverable work kind with zero bindings."
    answers "Does an unbound work kind stay discoverable as unavailable?"
  owner
    workspace @workspace demo-ws
    local-id unbound-work
  knowledge
    reads [workspace]
    keeps [workspace]
  delivery
    words [workspace]
    destination ".ia/src/demo/"
    acceptance "Workspace validates."
`;

describe('shared planBinding and laneCatalogue precedence parity', () => {
  const mkBindings = (bindings: Bindings['bindings'], extra: Partial<Bindings> = {}): Bindings => ({
    format: 1,
    path: '.ia/bindings.json',
    bindings,
    precedence: [],
    defaults: {},
    ...extra,
  });

  it('orders competing candidates by precedence rank regardless of declaration order and rejects ties', () => {
    const kitA = { kit: 'inventarch/alpha-kit', capability: 'alpha-cap' };
    const kitB = { kit: 'inventarch/beta-kit', capability: 'beta-cap' };
    const kitA2 = { kit: 'inventarch/alpha-kit', capability: 'alpha-cap-alt' };

    // Reversed candidate order [beta, alpha] with precedence [alpha, beta] MUST choose alpha.
    const planned = planBinding(
      mkBindings({ 'work.task': [kitB, kitA] }, { precedence: ['inventarch/alpha-kit', 'inventarch/beta-kit'] }),
      'work',
      'task',
    );
    expect(planned).toMatchObject({
      status: 'selected',
      binding: { kit: 'inventarch/alpha-kit', capability: 'alpha-cap', key: 'work.task', via: 'exact+precedence' },
    });
    expect(
      selectBinding(
        mkBindings({ 'work.task': [kitB, kitA] }, { precedence: ['inventarch/alpha-kit', 'inventarch/beta-kit'] }),
        'work',
        'task',
      ),
    ).toEqual(planned.status === 'selected' ? planned.binding : null);

    // Unranked candidates -> conflict.
    expect(planBinding(mkBindings({ 'work.task': [kitB, kitA] }), 'work', 'task')).toMatchObject({
      status: 'conflict',
      key: 'work.task',
      via: 'exact',
    });

    // Tied rank (same kit twice) -> conflict.
    expect(rankBindingCandidates([kitA, kitA2], ['inventarch/alpha-kit'])).toMatchObject({ status: 'conflict' });
  });

  it('keeps laneCatalogue in exact parity with selectBinding for reversed precedence and 3-kit conflicts', () => {
    const root = makeTempDir('ia-cat-parity-');
    const bundled = join(root, 'kits');
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.ia', 'src'), { recursive: true });
    writeFileSync(
      join(repo, '.ia', 'src', 'workspace.ia'),
      '#! ia 1.0\n\n@workspace repo\n  meaning\n    says "Repo."\n',
      'utf8',
    );

    for (const [folder, cap] of [
      ['alpha', 'alpha-task'],
      ['beta', 'beta-task'],
    ] as const) {
      const kdir = join(bundled, folder);
      writeJson(join(kdir, '.ia', 'release.json'), { id: `inventarch/${folder}-kit`, version: '0.1.0' });
      writeJson(join(kdir, 'releases.json'), {
        kit: `inventarch/${folder}-kit`,
        releases: [
          {
            version: '0.1.0',
            archive: 'a'.repeat(64),
            manifest: 'm'.repeat(64),
            sources: 's'.repeat(64),
            language: 'inventarch/language ^3.2.0',
            cli: '@inventarch/cli 3.13.0',
            records: [{ system: folder, word: 'capability', name: cap }],
          },
        ],
      });
      writeJson(join(kdir, 'bindings.json'), {
        recommend: { 'work.task': { capability: cap } },
      });
    }

    // Reversed array order [beta, alpha] with precedence [alpha, beta]: BOTH selectBinding and laneCatalogue pick alpha!
    writeJson(join(repo, '.ia', 'bindings.json'), {
      format: 1,
      bindings: {
        'work.task': [
          { kit: 'inventarch/beta-kit', capability: 'beta-task' },
          { kit: 'inventarch/alpha-kit', capability: 'alpha-task' },
        ],
      },
      precedence: ['inventarch/alpha-kit', 'inventarch/beta-kit'],
    });
    const kits = listKits({ bundled, home: null });
    const cat = laneCatalogue({ lane: 'work' }, { root: repo, kits });
    expect(cat.items.find((item) => item.key === 'work.task')).toMatchObject({
      key: 'work.task',
      kit: 'inventarch/alpha-kit',
      capability: 'alpha-task',
      state: 'bound',
    });

    // Remove precedence with a 3rd recommending kit (`alpha` recommends `work.task` while `.ia/bindings.json` has
    // unranked `[beta, gamma]`): MUST report `conflict` naming beta & gamma, NEVER falling through to `alpha`,
    // and a conflicting key with NO recommending kit (`work.orphan-conflict`) MUST also surface as `conflict`!
    writeJson(join(repo, '.ia', 'bindings.json'), {
      format: 1,
      bindings: {
        'work.task': [
          { kit: 'inventarch/beta-kit', capability: 'beta-task' },
          { kit: 'inventarch/gamma-kit', capability: 'gamma-task' },
        ],
        'work.orphan-conflict': [
          { kit: 'inventarch/beta-kit', capability: 'beta-task' },
          { kit: 'inventarch/gamma-kit', capability: 'gamma-task' },
        ],
      },
      precedence: [],
    });
    const conflictedCat = laneCatalogue({ lane: 'work' }, { root: repo, kits });
    expect(conflictedCat.items.find((item) => item.key === 'work.task')).toEqual({
      key: 'work.task',
      display: 'ia-work:task',
      kit: 'inventarch/beta-kit, inventarch/gamma-kit',
      version: null,
      description:
        'Conflicting bindings in .ia/bindings.json (inventarch/beta-kit, inventarch/gamma-kit); rank them with precedence in .ia/bindings.json.',
      state: 'conflict',
    });
    expect(conflictedCat.items.find((item) => item.key === 'work.orphan-conflict')).toMatchObject({
      key: 'work.orphan-conflict',
      kit: 'inventarch/beta-kit, inventarch/gamma-kit',
      state: 'conflict',
    });
  });
});

describe('WIR-7B work-kind binding resolution, compatibility, hardening, sidecar parity, and format-4 pin activation', () => {
  it('enables live work-kind binding activation gated through compatibility and admission checks', () => {
    expect(WORK_KIND_BINDING_ACTIVATION_ENABLED).toBe(true);
    let thrown: unknown;
    try {
      assertWorkKindActivationAllowed(null);
    } catch (error) {
      thrown = error;
    }
    expect(methodRefusal(thrown)).toMatchObject({
      error: { code: 'IA-CORE-WORK-BINDING-UNAVAILABLE' },
    });
  });

  it('formats and parses canonical <workspace>#<local-id> shorthands strictly (normalizing mixed-case workspace names)', () => {
    expect(formatWorkKindShorthand('demo-ws', 'schema-change')).toBe('demo-ws#schema-change');
    expect(parseWorkKindShorthand('demo-ws#schema-change')).toEqual({
      workspace: 'demo-ws',
      localId: 'schema-change',
    });
    expect(parseWorkKindShorthand('Shop#k1')).toEqual({
      workspace: 'shop',
      localId: 'k1',
    });
    expect(parseWorkKindShorthand('Demo-WS#schema-change')).toEqual({
      workspace: 'demo-ws',
      localId: 'schema-change',
    });
    expect(parseWorkKindShorthand('no-hash')).toBeNull();
    expect(parseWorkKindShorthand('a#b#c')).toBeNull();
    expect(parseWorkKindShorthand('9bad#schema')).toBeNull();
    expect(parseWorkKindShorthand('demo#Bad_Slug')).toBeNull();
    expect(parseWorkKindShorthand('demo#Upper')).toBeNull();
  });

  it('resolves bound (compatible & unchecked), superseded, and unavailable work kinds, enforces narrowed-scope refusal, and surfaces narrowed orphans', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind-v1
  meaning
    says "Older binding superseded by demo-schema-bind-v2."
    answers "Which binding was superseded?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-legacy-no-serves
    implementation capability-v1

@execution-binding demo-schema-bind-v2
  meaning
    says "Current binding for demo-schema-change with declared serves and profile."
    answers "Which capability currently serves demo-schema-change?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    profile @agent-profile profile-schema
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-bind-v1

@execution-binding demo-notes-bind
  meaning
    says "Binding targeting a capability without serves (unchecked)."
    answers "How does a legacy capability without serves project?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-legacy-no-serves
    implementation capability-v1
`,
    });

    const within = db.resolveScope().token;
    const previews = readWorkKindBindings(db, {
      within,
      workspace: 'demo-ws',
      workspaceFacts: { hasGitTree: true },
    });
    expect(previews.map((p) => [p.qualifiedId, p.status, p.compatibility, p.activationAllowed])).toEqual([
      ['demo-ws#release-notes', 'bound', 'unchecked', true],
      ['demo-ws#schema-change', 'bound', 'compatible', true],
      ['demo-ws#unbound-work', 'unavailable', 'not-applicable', false],
    ]);

    const schemaPreview = previewWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(schemaPreview.bindingIdentity).toBe(
      'agent-composition-system/binding/execution-binding/demo-schema-bind-v2',
    );
    expect(schemaPreview.supersededBindings).toEqual([
      'agent-composition-system/binding/execution-binding/demo-schema-bind-v1',
    ]);
    expect(schemaPreview.profileName).toBe('profile-schema');
    expect(schemaPreview.serves).toEqual({
      transforms: 'Revise vocabulary schema records and maintain schema references.',
      reads: ['workspace', 'schema'],
      readArtifactSets: ['product-definition'],
      producesWords: ['schema'],
      producesArtifactType: null,
      producesArtifactSet: null,
      requiresSystems: ['workspace-system'],
      requires: ['governed', 'git-tree'],
    });
    expect(() => assertWorkKindActivationAllowed(schemaPreview)).not.toThrow();

    const notesPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(notesPreview.serves).toBeNull();
    expect(notesPreview.findings).toEqual([
      expect.objectContaining({ code: 'IA-CORE-WORK-COMPAT-UNCHECKED', severity: 'warning' }),
    ]);

    // Verify readCapabilityServes directly on artifact-producing capability and legacy capability.
    const artCap = db.get('agent-composition-system/definition/capability/cap-notes-artifact', { within })!;
    expect(readCapabilityServes(artCap)).toEqual({
      transforms: 'Produce a markdown release summary artifact.',
      reads: ['schema', 'work-kind'],
      readArtifactSets: [],
      producesWords: [],
      producesArtifactType: 'markdown release summary',
      producesArtifactSet: 'projection',
      requiresSystems: ['workspace-system'],
      requires: ['governed'],
    });
    const legacyCap = db.get('agent-composition-system/definition/capability/cap-legacy-no-serves', { within })!;
    expect(readCapabilityServes(legacyCap)).toBeNull();

    // Narrowed scope hiding demo-schema-bind-v2 MUST refuse (`IA-CORE-WORK-BINDING-SCOPE`) without leaking v2,
    // and hiding demo-schema-change's binding altogether MUST ALSO refuse (never silently returning `unavailable`).
    const narrowWithoutV2 = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
        'agent-composition-system/binding/execution-binding/demo-schema-bind-v1',
        'agent-composition-system/definition/capability/cap-legacy-no-serves',
      ],
    }).token;
    const narrowPreviews = readWorkKindBindings(db, {
      within: narrowWithoutV2,
      workspaceFacts: { hasGitTree: true },
    });
    expect(narrowPreviews.map((p) => p.qualifiedId)).toEqual(['demo-ws#schema-change']);
    expect(narrowPreviews[0]).toMatchObject({
      status: 'refused',
      activationAllowed: false,
      compatibility: 'not-applicable',
      findings: [expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SCOPE', severity: 'error' })],
    });
    expect(narrowPreviews[0]!.findings[0]!.message).not.toContain('demo-schema-bind-v2');
    expect(previewWorkKindBinding(db, { within: narrowWithoutV2, workKind: 'demo-ws#unbound-work' })).toBeNull();

    const narrowWithoutAnyBinding = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
      ],
    }).token;
    expect(
      previewWorkKindBinding(db, { within: narrowWithoutAnyBinding, workKind: 'demo-ws#schema-change' }),
    ).toMatchObject({
      status: 'refused',
      findings: [expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SCOPE', severity: 'error' })],
    });

    // Narrowed scope including demo-schema-bind-v2 without its target @work-kind must NOT misreport a valid binding
    // whose target simply lies outside `within` as an orphan error.
    const narrowOrphan = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-release-notes',
        'agent-composition-system/binding/execution-binding/demo-schema-bind-v2',
      ],
    }).token;
    expect(readOrphanWorkBindings(db, { within: narrowOrphan, workspace: 'demo-ws' })).toEqual([]);
  });

  it('excludes duplicate live bindings at DB admission fixpoint and fails closed at Layer 3', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding dup-a
  meaning
    says "First live binding."
    answers "First?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding dup-b
  meaning
    says "Second competing live binding."
    answers "Second?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-legacy-no-serves
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    const admittedIds = new Set(db.snapshot({ within }).records.map((r) => r.identity));
    expect(admittedIds.has('agent-composition-system/binding/execution-binding/dup-a')).toBe(false);
    expect(admittedIds.has('agent-composition-system/binding/execution-binding/dup-b')).toBe(false);
    const preview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(preview.status).toBe('refused');
    expect(preview.activationAllowed).toBe(false);
    expect(preview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-WORK-BINDING', severity: 'error' }),
    );
  });

  it('excludes foreign closure, profile mismatch, and retired-work-kind bindings at DB fixpoint and isolates admission per workspace', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/sibling/foreign-binding.ia': `#! ia 1.0

@execution-binding foreign-closure-bind
  meaning
    says "Authored inside sibling-ws but claims demo-ws."
    answers "Is a sibling workspace allowed to bind demo-ws work?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/demo/bad-bindings.ia': `#! ia 1.0

@execution-binding bad-profile-bind
  meaning
    says "Names a profile that does not compose target capability."
    answers "Is profile mismatch refused?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-schema-v1
    profile @agent-profile profile-other
    implementation capability-v1

@execution-binding retired-target-bind
  meaning
    says "Targets retired demo-schema-change-v1 instead of replacement."
    answers "Are bindings to superseded work kinds refused?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change-v1
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    expect(db.unadmitted.map((u) => u.name)).toEqual(
      expect.arrayContaining(['foreign-closure-bind', 'bad-profile-bind', 'retired-target-bind']),
    );
    // Per-work-kind targeting: demo-ws#release-notes gets bad-profile-bind (single path:line prefix!) and refuses;
    // demo-ws#schema-change has only a stray non-superseding binding outside demo-ws's folder (warning, unavailable);
    // and demo-ws#unbound-work stays cleanly unaffected!
    const notesPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(notesPreview.status).toBe('refused');
    expect(notesPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-WORK-BINDING', severity: 'error' }),
    );
    const notesMsg = notesPreview.findings[0]!.message;
    expect(notesMsg).toContain('.ia/src/demo/bad-bindings.ia:');
    expect(notesMsg.match(/\.ia\/src\/demo\/bad-bindings\.ia:\d+:/g)?.length).toBe(1);

    const schemaPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(schemaPreview.status).toBe('unavailable');
    expect(schemaPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-WORK-BINDING', severity: 'warning' }),
    );

    const unboundPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#unbound-work' })!;
    expect(unboundPreview.status).toBe('unavailable');
  });

  it('catches wrong-folder replacement bindings, cross-folder capability serves errors, and parent governs edges without blocking unrelated work kinds (#456)', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/sibling/bad-cap.ia': `#! ia 1.0

@capability cap-broken-serves-in-sibling
  meaning
    says "Capability in sibling folder mixing produces-words and produces-artifact-type."
    answers "Caught even outside demo-ws folder?"
  composition
    playbooks [@playbook demo-playbook]
    operations []
  serves
    transforms "Broken mixed serves."
    reads [workspace]
    produces-words [workspace]
    produces-artifact-type "summary"
    produces-artifact-set @artifact-set projection
    requires-systems [@system workspace-system]
  execution
    effects [read, local-write]
`,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-b1
  meaning
    says "Original valid binding for demo-schema-change."
    answers "Original?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding demo-notes-ok
  meaning
    says "Valid binding for demo-release-notes that must stay healthy despite other broken bindings."
    answers "Stays healthy?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1

@execution-binding demo-unbound-bad-cap
  meaning
    says "Binds demo-unbound-work to sibling capability with invalid serves."
    answers "Must refuse on IA-COMP-CAPABILITY-SERVES?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-unbound-work
    target @capability cap-broken-serves-in-sibling
    implementation capability-v1
`,
      // Wrong-folder replacement binding b2 supersedes b1 -> b2 is refused at DB admission AND must refuse
      // demo-ws#schema-change rather than silently reviving b1!
      '.ia/src/sibling/wrong-folder-b2.ia': `#! ia 1.0

@execution-binding demo-schema-b2-wrong-folder
  meaning
    says "Replacement saved in sibling folder by mistake."
    answers "Must refuse rather than reviving b1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-b1
`,
    });
    const within = db.resolveScope().token;

    // 1. Healthy demo-ws#release-notes stays bound & activatable despite broken sibling/other work-kind bindings!
    const notesPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(notesPreview.status).toBe('bound');
    expect(notesPreview.activationAllowed).toBe(true);

    // 2. Wrong-folder replacement refuses demo-ws#schema-change rather than silently reviving b1!
    const schemaPreview = previewWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(schemaPreview.status).toBe('refused');
    expect(schemaPreview.activationAllowed).toBe(false);

    // 3. Cross-folder capability serves error refuses demo-ws#unbound-work with IA-COMP-CAPABILITY-SERVES!
    const badCapPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#unbound-work' })!;
    expect(badCapPreview.status).toBe('refused');
    expect(badCapPreview.findings.some((f) => f.code === 'IA-COMP-CAPABILITY-SERVES')).toBe(true);
  });

  it('recognizes parent workspace outgoing governs edges identically in compliance and runtime (#456)', () => {
    const root = workspace(nativeSystemsRoot);
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace parent-ws
  meaning
    says "Parent workspace governing child-ws via outgoing governs."
    answers "Parent?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system governance-system]
    sources [".ia/src/parent @authored"]
  purpose
    says "Govern child workspaces."
  relationships
    governs @workspace child-ws

@workspace child-ws
  meaning
    says "Child workspace with no mandate, governed only by parent-ws governs edge."
    answers "Governed by parent?"
  composition
    systems [@system workspace-system, @system agent-composition-system, @system governance-system]
    sources [".ia/src/child @authored"]
  purpose
    says "Own child work kinds."
`,
    );
    put(root, '.ia/src/child/caps.ia', baseCapabilities);
    put(
      root,
      '.ia/src/child/wk.ia',
      `#! ia 1.0

@work-kind child-notes
  meaning
    says "Child release notes."
    answers "Child notes?"
  owner
    workspace @workspace child-ws
    local-id notes
  knowledge
    reads [schema, work-kind]
    keeps [work-kind]
  delivery
    artifact-type "markdown release summary"
    artifact-set @artifact-set projection
    destination "CHANGELOG.md"
    acceptance "Done."

@execution-binding child-notes-bind
  meaning
    says "Binds child-notes to cap-notes-artifact requiring governed."
    answers "Accepts parent governs edge?"
  binding
    kind work
    workspace @workspace child-ws
    work @work-kind child-notes
    target @capability cap-notes-artifact
    implementation capability-v1
`,
    );
    const db = open(root, { cache: false });
    openHandles.push(db);
    const within = db.resolveScope().token;
    const activated = activateWorkKindBinding(db, { within, workKind: 'child-ws#notes' });
    expect(activated.preview.status).toBe('bound');
    expect(activated.preview.compatibility).toBe('compatible');
  });

  it('isolates bad bindings in sibling-ws (with path:line) while demo-ws stays live and activatable', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Healthy binding in demo-ws."
    answers "Healthy?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/sibling/work-and-bad-bind.ia': `#! ia 1.0

@work-kind sibling-task
  meaning
    says "Sibling task."
    answers "Sibling task?"
  owner
    workspace @workspace sibling-ws
    local-id task
  knowledge
    reads [workspace]
    keeps [workspace]
  delivery
    words [workspace]
    destination ".ia/src/sibling/"
    acceptance "Validates."

@execution-binding sibling-bad-bind
  meaning
    says "Invalid binding omitting required binding.implementation."
    answers "Isolated to sibling-ws?"
  binding
    kind work
    workspace @workspace sibling-ws
    work @work-kind sibling-task
    target @capability cap-schema-v1
`,
    });
    const within = db.resolveScope().token;
    // demo-ws is completely unaffected by sibling-ws's unadmitted binding!
    const demoPreview = previewWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(demoPreview.status).toBe('bound');
    expect(demoPreview.activationAllowed).toBe(true);
    expect(demoPreview.capabilityName).toBe('cap-schema-v1');

    // sibling-ws is refused with a finding naming the exact file path of the bad record.
    const siblingPreview = previewWorkKindBinding(db, { within, workKind: 'sibling-ws#task' })!;
    expect(siblingPreview.status).toBe('refused');
    expect(siblingPreview.activationAllowed).toBe(false);
    expect(siblingPreview.findings[0]!.message).toContain('.ia/src/sibling/work-and-bad-bind.ia:');
  });

  it('excludes cross-work-kind supersession at DB admission fixpoint and fails Layer 3 closed', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bad-supersede.ia': `#! ia 1.0

@execution-binding bind-notes
  meaning
    says "Binding for release-notes."
    answers "Release notes?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1

@execution-binding bind-schema-bad-sup
  meaning
    says "Invalidly supersedes release-notes binding from schema-change."
    answers "Cross-work-kind supersede?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding bind-notes
`,
    });
    const within = db.resolveScope().token;
    const admittedIds = new Set(db.snapshot({ within }).records.map((r) => r.identity));
    expect(admittedIds.has('agent-composition-system/binding/execution-binding/bind-schema-bad-sup')).toBe(false);
    const preview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(preview.status).toBe('refused');
    expect(preview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-COMP-WORK-BINDING', severity: 'error' }),
    );
  });

  it('fails Layer 3 closed on whole-file parse refusals (word === undefined)', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Valid binding."
    answers "Valid?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/demo/broken.ia': 'NOT_VALID_HEADER\n@broken\n',
    });
    const within = db.resolveScope().token;
    expect(db.unadmitted.some((u) => u.band === 100 && u.word === undefined)).toBe(true);
    const preview = previewWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(preview.status).toBe('refused');
    expect(preview.activationAllowed).toBe(false);
  });

  it('fails Layer 3 closed on unadmitted band-100 @mandate records', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Valid binding."
    answers "Valid?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/demo/broken-mandate.ia': `#! ia 1.0

@mandate broken-demo-mandate
  meaning
    says "Malformed mandate missing required authority fields."
    answers "Does an unadmitted band-100 mandate fail Layer 3 closed?"
  authority
    participant @agent test-steward
`,
    });
    const within = db.resolveScope().token;
    expect(db.unadmitted.some((u) => u.band === 100 && u.word === 'mandate')).toBe(true);
    const preview = previewWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(preview.status).toBe('refused');
    expect(preview.activationAllowed).toBe(false);
  });

  it('enforces same-owner parity so cross-owner @work-kind supersession is rejected in sibling-ws without retiring or DoSing demo-ws', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/sibling/work-kinds.ia': `#! ia 1.0

@work-kind sibling-ok
  meaning
    says "Healthy sibling work kind."
    answers "Sibling work?"
  owner
    workspace @workspace sibling-ws
    local-id ok
  knowledge
    reads [workspace]
    keeps [workspace]
  delivery
    words [workspace]
    destination ".ia/src/sibling/"
    acceptance "Validates."

@work-kind sibling-cross-sup
  meaning
    says "Illegally attempts to supersede demo-schema-change across owners."
    answers "Can sibling-ws retire demo-ws work kinds?"
  owner
    workspace @workspace sibling-ws
    local-id hijack
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/sibling/"
    acceptance "Refused."
  relationships
    supersedes @work-kind demo-schema-change
`,
    });
    const within = db.resolveScope().token;
    const admittedIds = new Set(db.snapshot({ within }).records.map((r) => r.identity));
    expect(admittedIds.has('workspace-system/definition/work-kind/sibling-cross-sup')).toBe(false);
    expect(admittedIds.has('workspace-system/definition/work-kind/demo-schema-change')).toBe(true);
    // sibling-cross-sup is excluded at DB admission without retiring or blocking healthy sibling-ws#ok or demo-ws#schema-change!
    expect(previewWorkKindBinding(db, { within, workKind: 'sibling-ws#ok' })!.status).toBe('unavailable');
    expect(previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!.status).toBe('unavailable');
  });

  it('activates compatible and unchecked bindings, coexists with format-3 pins, derives kit/root provenance, revalidates digests without unrelated-edit churn, and preserves refusal precedence (#456)', () => {
    const validFiles = {
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Valid compatible binding for demo-schema-change."
    answers "Which capability serves demo-schema-change?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    profile @agent-profile profile-schema
    implementation capability-v1

@execution-binding demo-notes-unchecked
  meaning
    says "Valid unchecked binding for demo-release-notes."
    answers "Unchecked binding?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-legacy-no-serves
    implementation capability-v1
`,
    };
    const { root, db } = makeNativeWorkspace(validFiles);
    const within = db.resolveScope().token;
    const pinRoot = makeTempDir('ia-wk-pin-');

    // Write a format-3 activity pin (`binding.json`) into the SAME task folder to verify format-3 & format-4 coexist!
    const actPin = writePin(
      pinRoot,
      {
        workspace: { root },
        task: 'task-schema-1',
        kits: { 'inventarch/demo-kit': { version: '1.0.0' } },
        keys: { 'delivery.change': { kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' } },
      },
      undefined,
    );
    expect(actPin.revision).toBe(1);

    // 1. Unevaluated `git-tree` requirement refuses live activation (no silent pass!).
    let unevalErr: unknown;
    try {
      activateWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' });
    } catch (error) {
      unevalErr = error;
    }
    expect(methodRefusal(unevalErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-COMPAT' } });

    // 2. `hasGitTree: false` refuses with IA-CORE-WORK-COMPAT.
    let noGitErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: false },
      });
    } catch (error) {
      noGitErr = error;
    }
    expect(methodRefusal(noGitErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-COMPAT' } });

    // 3. Unchecked legacy capability activates with explicit IA-CORE-WORK-COMPAT-UNCHECKED warning.
    const uncheckedRes = activateWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' });
    expect(uncheckedRes.preview.compatibility).toBe('unchecked');
    expect(uncheckedRes.preview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-WORK-COMPAT-UNCHECKED', severity: 'warning' }),
    );

    // 4. Forged kitId / kitDigest / sidecar.nativeKit for a workspace-local capability refuses IA-CORE-BINDING-DIVERGENCE!
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });
    for (const badReq of [
      {
        sidecar: {
          bindings: mkSidecar({
            'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
          }),
          entry: 'delivery',
          activity: 'change',
          nativeKit: 'inventarch/demo-kit',
        },
      },
      {
        pin: { pinRoot, workspaceRoot: root, kitId: 'nobody/else', kitDigest: 'x' },
      },
    ]) {
      let forgeErr: unknown;
      try {
        activateWorkKindBinding(db, {
          within,
          workKind: 'demo-ws#schema-change',
          workspaceFacts: { hasGitTree: true },
          ...badReq,
        });
      } catch (error) {
        forgeErr = error;
      }
      expect(methodRefusal(forgeErr)).toMatchObject({ error: { code: 'IA-CORE-BINDING-DIVERGENCE' } });
    }

    // 5. Passing another folder as `workspaceRoot` refuses immediately with IA-CORE-RUN-MISMATCH!
    const foreignRoot = makeTempDir('ia-foreign-root-');
    let rootMismatchErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: foreignRoot },
      });
    } catch (error) {
      rootMismatchErr = error;
    }
    expect(methodRefusal(rootMismatchErr)).toMatchObject({ error: { code: 'IA-CORE-RUN-MISMATCH' } });

    // 6. Compatible activation writes dedicated `work-binding.json` (format 4) coexisting with format-3 `binding.json`!
    const first = activateWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      pin: {
        pinRoot,
        workspaceRoot: root,
        task: 'task-schema-1',
      },
    });
    expect(first.rebound).toBe(false);
    expect(first.pin?.format).toBe(WORK_KIND_PIN_FORMAT);
    expect(first.pin?.revision).toBe(1);
    expect(first.pin?.supersedes).toBeNull();
    expect(first.pin?.path).toBe(join(pinRoot, WORK_KIND_PIN_FILE));
    expect(first.pin?.workspace.repositoryRoot).toBe(root);
    expect(first.pinnedWorkKind).toMatchObject({
      rootIdentity: root,
      workspaceIdentity: 'workspace-system/definition/workspace/demo-ws',
      localId: 'schema-change',
      workKindIdentity: 'workspace-system/definition/work-kind/demo-schema-change',
      bindingIdentity: 'agent-composition-system/binding/execution-binding/demo-schema-bind',
      capabilityIdentity: 'agent-composition-system/definition/capability/cap-schema-v1',
      profileIdentity: 'agent-composition-system/binding/agent-profile/profile-schema',
      kitId: null,
      kitDigest: null,
    });
    expect(first.pinnedWorkKind!.capabilityDigest.length).toBeGreaterThan(0);
    expect(first.pinnedWorkKind!.profileDigest!.length).toBeGreaterThan(0);
    expect(readWorkKindPin(pinRoot, root)?.revision).toBe(1);
    // Format-3 activity pin in the same folder remains completely readable and untouched!
    expect(readPin(pinRoot, root)?.revision).toBe(1);

    // 7. Prototype-key safety (`workKind: 'constructor'`) returns clean IA-CORE-WORK-BINDING-UNAVAILABLE, never root error!
    let ctorErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within,
        workKind: 'constructor',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: root },
      });
    } catch (error) {
      ctorErr = error;
    }
    expect(methodRefusal(ctorErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-BINDING-UNAVAILABLE' } });

    // 8. Refusal precedence with existing pin: narrowed scope MUST return IA-CORE-WORK-BINDING-SCOPE (NOT REBIND-REQUIRED),
    //    and hidden work-kind MUST return IA-CORE-WORK-BINDING-UNAVAILABLE!
    const narrowWithSchema = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
        'agent-composition-system/binding/execution-binding/demo-schema-bind',
        'agent-composition-system/definition/capability/cap-schema-v1',
        'agent-composition-system/binding/agent-profile/profile-schema',
      ],
    }).token;
    let scopePinErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within: narrowWithSchema,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: root },
      });
    } catch (error) {
      scopePinErr = error;
    }
    expect(methodRefusal(scopePinErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-BINDING-SCOPE' } });

    const narrowHidingSchema = db.resolveScope({
      within,
      identities: ['workspace-system/definition/workspace/demo-ws'],
    }).token;
    let hiddenPinErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within: narrowHidingSchema,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: root },
      });
    } catch (error) {
      hiddenPinErr = error;
    }
    expect(methodRefusal(hiddenPinErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-BINDING-UNAVAILABLE' } });

    // 9. Unrelated repository edit (adding an @agent in sibling-ws) changes authoredRevision WITHOUT breaking demo-ws's pin!
    put(
      root,
      '.ia/src/sibling/unrelated-agent.ia',
      `#! ia 1.0

@agent sibling-unrelated
  meaning
    says "Unrelated agent in sibling workspace."
    answers "Should unrelated edits leave demo-ws pin valid?"
  governance
    applies [workspace]
`,
    );
    db.refresh();
    const withinAfterUnrelated = db.resolveScope().token;
    const stillValid = activateWorkKindBinding(db, {
      within: withinAfterUnrelated,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: root },
    });
    expect(stillValid.pin?.revision).toBe(1);
    expect(stillValid.rebound).toBe(false);
    expect(stillValid.pinnedWorkKind).toEqual(stillValid.pin?.workKinds['demo-ws#schema-change']);

    // 10. Unknown scope token -> IA-DB-SCOPE-UNAVAILABLE; stale token after refresh -> IA-DB-STALE.
    let unknownScopeErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within: 'stale-nonexistent-scope-token',
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
      });
    } catch (error) {
      unknownScopeErr = error;
    }
    expect((unknownScopeErr as { code?: string }).code).toBe('IA-DB-SCOPE-UNAVAILABLE');

    // 11. Mutating the work-kind itself drifts workKindDigest -> stale token (IA-DB-STALE) AND fresh token requires
    //     explicit `rebind: true` (IA-CORE-REBIND-REQUIRED), preserving `work-binding.1.json` history!
    put(
      root,
      '.ia/src/demo/work-kinds.ia',
      baseWorkKinds.replace('Schemas validate cleanly.', 'Schemas validate cleanly after edit.'),
    );
    db.refresh();
    let staleErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within: withinAfterUnrelated,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
      });
    } catch (error) {
      staleErr = error;
    }
    expect((staleErr as { code?: string }).code).toBe('IA-DB-STALE');

    const dbAfterEdit = open(root, { cache: false });
    openHandles.push(dbAfterEdit);
    const withinAfterEdit = dbAfterEdit.resolveScope().token;

    let driftErr: unknown;
    try {
      activateWorkKindBinding(dbAfterEdit, {
        within: withinAfterEdit,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: root },
      });
    } catch (error) {
      driftErr = error;
    }
    expect(methodRefusal(driftErr)).toMatchObject({ error: { code: 'IA-CORE-REBIND-REQUIRED' } });

    const rebound = activateWorkKindBinding(dbAfterEdit, {
      within: withinAfterEdit,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: root, rebind: true },
    });
    expect(rebound.rebound).toBe(true);
    expect(rebound.pin?.revision).toBe(2);
    expect(rebound.pin?.supersedes).toBe(1);
    expect(existsSync(join(pinRoot, 'work-binding.1.json'))).toBe(true);

    // 12. Direct revalidateWorkKindPin catches owner move, capability/profile/kit digest drift, and supersession!
    expect(() =>
      revalidateWorkKindPin(rebound.pinnedWorkKind!, {
        ...rebound.pinnedWorkKind!,
        workspaceIdentity: 'workspace-system/definition/workspace/sibling-ws',
        live: true,
      }),
    ).toThrow(/owner workspace changed/);
    expect(() =>
      revalidateWorkKindPin(rebound.pinnedWorkKind!, {
        ...rebound.pinnedWorkKind!,
        capabilityDigest: 'sha256:cap-drifted',
        live: true,
      }),
    ).toThrow(/capability digest drifted/);
    expect(() =>
      revalidateWorkKindPin(rebound.pinnedWorkKind!, {
        ...rebound.pinnedWorkKind!,
        profileDigest: 'sha256:profile-drifted',
        live: true,
      }),
    ).toThrow(/profile digest drifted/);
    expect(() =>
      revalidateWorkKindPin(rebound.pinnedWorkKind!, {
        ...rebound.pinnedWorkKind!,
        kitDigest: 'sha256:other',
        live: true,
      }),
    ).toThrow(/kit digest drifted/);
    expect(() =>
      revalidateWorkKindPin(rebound.pinnedWorkKind!, {
        ...rebound.pinnedWorkKind!,
        live: false,
      }),
    ).toThrow(/no longer live/);
  });

  it('refuses live activation when serves.requires declares a host marker and workspaceFacts.host is omitted or mismatched', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia':
        baseCapabilities +
        `
@capability cap-codex-only
  meaning
    says "Capability requiring codex host."
    answers "Does host requirement refuse silent pass when omitted?"
  composition
    playbooks [@playbook demo-playbook]
    operations []
  serves
    transforms "Update schemas on codex."
    reads [workspace, schema]
    produces-words [schema]
    requires-systems [@system workspace-system]
    requires [governed, codex]
  execution
    effects [read, local-write]
`,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-codex-bind
  meaning
    says "Binds schema-change to codex-only capability."
    answers "Host gated?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-codex-only
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;

    // Preview warns IA-CORE-NOT-EVALUATED when host omitted; activateWorkKindBinding refuses with IA-CORE-WORK-COMPAT!
    const omittedPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(omittedPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-NOT-EVALUATED', severity: 'warning' }),
    );
    let omittedErr: unknown;
    try {
      activateWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' });
    } catch (error) {
      omittedErr = error;
    }
    expect(methodRefusal(omittedErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-COMPAT' } });

    // Mismatched host ('claude') refuses with IA-CORE-WORK-COMPAT.
    let mismatchErr: unknown;
    try {
      activateWorkKindBinding(db, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { host: 'claude' },
      });
    } catch (error) {
      mismatchErr = error;
    }
    expect(methodRefusal(mismatchErr)).toMatchObject({ error: { code: 'IA-CORE-WORK-COMPAT' } });

    // Matching host ('codex') activates cleanly.
    const activated = activateWorkKindBinding(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { host: 'codex' },
    });
    expect(activated.preview.compatibility).toBe('compatible');
    expect(activated.preview.findings).toEqual([]);
  });

  it('compares native work bindings against sidecar bindings with kit provenance and fails closed on divergent, name-only, and refused cases', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Native binding for demo-schema-change."
    answers "Native binding?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    profile @agent-profile profile-schema
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    const expectParityThrows = (comp: ReturnType<typeof compareWorkKindWithSidecar>): void => {
      let err: unknown;
      try {
        assertSidecarParity(comp);
      } catch (e) {
        err = e;
      }
      expect(methodRefusal(err)).toMatchObject({
        error: { code: 'IA-CORE-BINDING-DIVERGENCE', key: 'delivery.change' },
      });
    };

    // 1. Workspace-local capability matching sidecar by name only -> `name-only` (assertSidecarParity refuses!).
    const nameOnly = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'stranger/other-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(nameOnly.parity).toBe('name-only');
    expectParityThrows(nameOnly);

    // 2. Confirmed matching kit + capability + profile -> `match` (passes).
    const exactMatch = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(exactMatch.parity).toBe('match');
    expect(() => assertSidecarParity(exactMatch)).not.toThrow();

    // 3. Confirmed mismatched kit, mismatched capability, or mismatched profile -> `divergent` (throws).
    const wrongKit = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      nativeKit: 'inventarch/alpha-kit',
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'inventarch/beta-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(wrongKit.parity).toBe('divergent');
    expectParityThrows(wrongKit);

    const wrongProfile = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1', profile: 'profile-other' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(wrongProfile.parity).toBe('divergent');
    expectParityThrows(wrongProfile);

    const divergentCap = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'different-cap' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(divergentCap.parity).toBe('divergent');
    expectParityThrows(divergentCap);

    // 4. Refused cases: unranked sidecar conflict & misspelt work-kind -> `refused` (assertSidecarParity throws!).
    const sidecarConflict = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({
        'delivery.change': [
          { kit: 'inventarch/kit-a', capability: 'cap-schema-v1' },
          { kit: 'inventarch/kit-b', capability: 'cap-schema-v1' },
        ],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(sidecarConflict.parity).toBe('refused');
    expectParityThrows(sidecarConflict);

    const misspeltWorkKind = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-chnage',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(misspeltWorkKind.parity).toBe('refused');
    expectParityThrows(misspeltWorkKind);

    // 5. Native-only, sidecar-only (for an admitted unbound work-kind), and neither pass cleanly.
    const nativeOnly = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: null,
      entry: 'delivery',
      activity: 'change',
    });
    expect(nativeOnly.parity).toBe('native-only');
    expect(() => assertSidecarParity(nativeOnly)).not.toThrow();

    const sidecarOnly = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#unbound-work',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(sidecarOnly.parity).toBe('sidecar-only');
    expect(() => assertSidecarParity(sidecarOnly)).not.toThrow();

    const neither = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#unbound-work',
      workspaceFacts: { hasGitTree: true },
      sidecar: null,
      entry: 'delivery',
      activity: 'change',
    });
    expect(neither.parity).toBe('neither');
    expect(() => assertSidecarParity(neither)).not.toThrow();
  });

  it('refuses hidden bindings in a narrowed scope and resolves lock kit provenance for direct and npm-package installs (#449/#456)', () => {
    const { root, db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-bind
  meaning
    says "Native binding for demo-schema-change."
    answers "Native binding?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    profile @agent-profile profile-schema
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    // Narrowed scope hiding demo-schema-bind refuses (`IA-CORE-WORK-BINDING-SCOPE`) rather than `unavailable`.
    const narrowWithoutBinding = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
      ],
    }).token;
    const hiddenPreview = previewWorkKindBinding(db, {
      within: narrowWithoutBinding,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(hiddenPreview.status).toBe('refused');
    expect(hiddenPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SCOPE', severity: 'error' }),
    );
    const hiddenComp = compareWorkKindWithSidecar(db, {
      within: narrowWithoutBinding,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'other-cap' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(hiddenComp.parity).toBe('refused');
    expect(() => assertSidecarParity(hiddenComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|diverges|Cannot verify/);

    // Lock-based kit lookup WITHOUT passing `nativeKit`: direct `packages[]` and multi-kit npm-package `entries[].kits[]`.
    const directArchive = 'a'.repeat(64);
    const npmArchive = 'b'.repeat(64);
    writeJson(join(root, '.ia', 'distributions.lock.json'), {
      format: 2,
      packages: [{ id: 'inventarch/direct-kit', version: '1.0.0', archive: directArchive }],
      entries: [
        {
          kind: 'package',
          package: '@inventarch/public-kits',
          version: '1.0.0',
          kits: [
            { id: 'inventarch/other-npm-kit', version: '1.0.0', archive: 'c'.repeat(64) },
            { id: 'inventarch/npm-kit', version: '1.0.0', archive: npmArchive },
          ],
        },
      ],
    });
    const wrapCapArchive = (archive: string): Handle => {
      const capId = 'agent-composition-system/definition/capability/cap-schema-v1';
      return new Proxy(db, {
        get(target, prop, _receiver) {
          if (prop === 'snapshot') {
            return (opts?: Parameters<Handle['snapshot']>[0]) => {
              const snap = target.snapshot(opts);
              return {
                ...snap,
                records: snap.records.map((rec) =>
                  rec.identity === capId
                    ? {
                        ...rec,
                        band: 90,
                        source: {
                          ...rec.source,
                          path: `.ia/distributions/store/${archive}/.ia/src/systems/demo/records/cap.ia`,
                        },
                      }
                    : rec,
                ),
              };
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };

    const directHandle = wrapCapArchive(directArchive);
    expect(
      compareWorkKindWithSidecar(directHandle, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceRoot: root,
        workspaceFacts: { hasGitTree: true },
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/direct-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('match');

    const npmHandle = wrapCapArchive(npmArchive);
    const npmMatch = compareWorkKindWithSidecar(npmHandle, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceRoot: root,
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({
        'delivery.change': [{ kit: 'inventarch/npm-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
      }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(npmMatch.parity).toBe('match');
    expect(npmMatch.native.kit).toBe('inventarch/npm-kit');
    expect(() => assertSidecarParity(npmMatch)).not.toThrow();

    expect(
      compareWorkKindWithSidecar(npmHandle, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceRoot: root,
        workspaceFacts: { hasGitTree: true },
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/other-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('divergent');
  });

  it('refuses activation fail-closed on all 5 syntax/malformed-replacement file shapes and broken @work-kind replacements (#456 round-3)', () => {
    const baseB1 = `#! ia 1.0

@execution-binding demo-schema-b1
  meaning
    says "Valid b1 binding for demo-schema-change."
    answers "b1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding demo-notes-ok
  meaning
    says "Unrelated valid binding for demo-release-notes."
    answers "Notes?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1
`;

    // All 5 rows of blocking inline 5096070737 must refuse demo-ws#schema-change rather than leaving b1 active!
    const syntaxShapes: readonly { readonly label: string; readonly file: string; readonly content: string }[] = [
      {
        label: 'tab-in-b2',
        file: '.ia/src/demo/b2.ia',
        content: `#! ia 1.0

@execution-binding demo-schema-b2
  meaning
\tsays "Tab indentation in b2."
    answers "Refused?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-b1
`,
      },
      {
        label: 'unclosed-string-in-b2',
        file: '.ia/src/demo/b2.ia',
        content: `#! ia 1.0

@execution-binding demo-schema-b2
  meaning
    says "Unclosed string in b2
    answers "Refused?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-b1
`,
      },
      {
        label: 'tab-in-sibling-record-of-b2-file',
        file: '.ia/src/demo/b2.ia',
        content: `#! ia 1.0

@execution-binding demo-schema-b2
  meaning
    says "Valid b2 record."
    answers "Refused because another record in same file has tab?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-b1

@agent bad-tab-agent
  meaning
\tsays "Tab in another record of the same file."
    answers "Refused?"
  governance
    applies []
`,
      },
      {
        label: 'malformed-kind-string',
        file: '.ia/src/demo/b2.ia',
        content: `#! ia 1.0

@execution-binding demo-schema-b2
  meaning
    says "Malformed binding.kind."
    answers "Refused?"
  binding
    kind "work and more"
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-b1
`,
      },
      {
        label: 'tab-in-replacing-work-kind-k2',
        file: '.ia/src/demo/k2.ia',
        content: `#! ia 1.0

@work-kind demo-schema-change-v2
  meaning
\tsays "Tab in replacing k2."
    answers "Refused?"
  owner
    workspace @workspace demo-ws
    local-id schema-change-v2
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    destination ".ia/src/demo/"
    acceptance "Done."
  relationships
    supersedes @work-kind demo-schema-change
`,
      },
    ];

    for (const shape of syntaxShapes) {
      const { db } = makeNativeWorkspace({
        '.ia/src/demo/capabilities.ia': baseCapabilities,
        '.ia/src/demo/work-kinds.ia': baseWorkKinds,
        '.ia/src/demo/bindings.ia': baseB1,
        [shape.file]: shape.content,
      });
      const within = db.resolveScope().token;
      const preview = previewWorkKindBinding(db, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
      })!;
      expect(preview.status, shape.label).toBe('refused');
      expect(preview.activationAllowed, shape.label).toBe(false);
      expect(
        preview.findings.some((f) => f.severity === 'error'),
        shape.label,
      ).toBe(true);
    }

    // Broken replacement @work-kind k2 (mixed delivery): b1 stays admitted in DB, YET demo-ws#schema-change refuses
    // activation while unrelated demo-ws#release-notes stays bound & activatable!
    const { db: badWkDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': `${baseWorkKinds}

@work-kind demo-schema-change-v2-bad
  meaning
    says "Refused replacement mixing words and artifact delivery."
    answers "Refuses activation of demo-schema-change?"
  owner
    workspace @workspace demo-ws
    local-id schema-change-v2-bad
  knowledge
    reads [workspace, schema]
    keeps [schema]
  delivery
    words [schema]
    artifact-type "notes"
    artifact-set @artifact-set projection
    destination ".ia/src/demo/"
    acceptance "Broken."
  relationships
    supersedes @work-kind demo-schema-change
`,
      '.ia/src/demo/bindings.ia': baseB1,
    });
    const badWkWithin = badWkDb.resolveScope().token;
    // b1 stays admitted in DB (no false work-kind-retired):
    expect(badWkDb.records().some((r) => r.name === 'demo-schema-b1')).toBe(true);
    // Activation / preview of demo-ws#schema-change refuses fail-closed:
    const k1Preview = previewWorkKindBinding(badWkDb, {
      within: badWkWithin,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    })!;
    expect(k1Preview.status).toBe('refused');
    expect(k1Preview.activationAllowed).toBe(false);
    // Unrelated demo-ws#release-notes stays healthy & activatable:
    const notesPreview = previewWorkKindBinding(badWkDb, {
      within: badWkWithin,
      workKind: 'demo-ws#release-notes',
    })!;
    expect(notesPreview.status).toBe('bound');
    expect(notesPreview.activationAllowed).toBe(true);
  });

  it('warns without blocking on stray external non-superseding bindings, agrees on governed with bare workspaces, surfaces unadmitted orphans in parity, and preserves both entries across local-id swaps (#456 round-3)', () => {
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    // 1. Stray non-superseding bindings outside demo-ws's folder (all 3 rows of 5096070749) warn without blocking
    //    activation of demo-ws#schema-change, while a wrong-folder replacement (supersedes b1) still refuses!
    const strayCases: readonly { readonly label: string; readonly path: string; readonly ws: string }[] = [
      { label: 'sib-folder-naming-demo', path: '.ia/src/sibling/stray.ia', ws: 'demo-ws' },
      { label: 'undeclared-folder-naming-demo', path: '.ia/src/undeclared/stray.ia', ws: 'demo-ws' },
      { label: 'sib-folder-naming-sib', path: '.ia/src/sibling/stray.ia', ws: 'sibling-ws' },
    ];
    for (const c of strayCases) {
      const { db } = makeNativeWorkspace({
        '.ia/src/demo/capabilities.ia': baseCapabilities,
        '.ia/src/demo/work-kinds.ia': baseWorkKinds,
        '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-b1
  meaning
    says "Valid b1 binding."
    answers "b1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
        [c.path]: `#! ia 1.0

@execution-binding stray-non-superseding
  meaning
    says "Stray non-superseding binding outside demo-ws folder."
    answers "Must warn without blocking demo-ws#schema-change?"
  binding
    kind work
    workspace @workspace ${c.ws}
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      });
      const within = db.resolveScope().token;
      const preview = previewWorkKindBinding(db, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
      })!;
      expect(preview.status, c.label).toBe('bound');
      expect(preview.activationAllowed, c.label).toBe(true);
      expect(
        preview.findings.some((f) => f.severity === 'warning'),
        c.label,
      ).toBe(true);
    }

    // 2. Governed parity when a bare workspace (no sources) coexists with demo & sib and an unrestricted mandate sits
    //    in `.ia/src/notes/` (5096070757): BOTH DB compliance report AND activation agree `demo-ws` IS governed!
    const rootGov = workspace(nativeSystemsRoot);
    put(
      rootGov,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@agent test-steward
  meaning
    says "Steward."
    answers "Steward?"
  governance
    applies [workspace, work-kind, capability, execution-binding]

@workspace demo-ws
  meaning
    says "Demo workspace."
    answers "Demo?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/demo @authored"]
    steward @agent test-steward
  purpose
    says "Own demo records."

@workspace sibling-ws
  meaning
    says "Sibling workspace."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling records."

@workspace bare-ws
  meaning
    says "Bare workspace without composition.sources."
    answers "Bare?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    steward @agent test-steward
  purpose
    says "Bare workspace."
`,
    );
    put(
      rootGov,
      '.ia/src/notes/mandate.ia',
      `#! ia 1.0

@mandate repo-unrestricted-mandate
  meaning
    says "Unrestricted mandate placed in .ia/src/notes/."
    answers "Governs demo-ws despite bare-ws?"
  governance
    requires "Claim no host permission from this mandate."
  authority
    participant @agent test-steward
    moves [Observation, Verification, Synthesis, Execution]
`,
    );
    put(rootGov, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(rootGov, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      rootGov,
      '.ia/src/demo/bindings.ia',
      `#! ia 1.0

@execution-binding demo-schema-b1
  meaning
    says "Binding requiring governed."
    answers "Governed?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const dbGov = open(rootGov, { cache: false });
    openHandles.push(dbGov);
    expect(dbGov.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    const withinGov = dbGov.resolveScope().token;
    const govActivated = activateWorkKindBinding(dbGov, {
      within: withinGov,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
    });
    expect(govActivated.preview.status).toBe('bound');
    expect(govActivated.preview.activationAllowed).toBe(true);

    // 3. Unadmitted missing/misspelt `work` bindings surface in `readOrphanWorkBindings` and refuse `compareWorkKindWithSidecar`
    //    instead of returning `sidecar-only`!
    const { db: orphanDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/orphan.ia': `#! ia 1.0

@execution-binding demo-misspelt-work
  meaning
    says "Misspelt binding.work excluded at DB admission."
    answers "Still reported by readOrphanWorkBindings and refused by sidecar parity?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const orphanWithin = orphanDb.resolveScope().token;
    const orphans = readOrphanWorkBindings(orphanDb, { within: orphanWithin, workspace: 'demo-ws' });
    expect(orphans).toHaveLength(1);
    expect(orphans[0]!.bindingIdentity).toContain('demo-misspelt-work');
    const orphanComp = compareWorkKindWithSidecar(orphanDb, {
      within: orphanWithin,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(orphanComp.parity).toBe('refused');
    expect(() => assertSidecarParity(orphanComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);

    // 4. Local-id swap rebind preserves BOTH pinned work kinds without overwriting the second entry!
    const { root: swapRoot, db: swapDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding swap-b1
  meaning
    says "Binds demo-schema-change."
    answers "b1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding swap-b2
  meaning
    says "Binds demo-release-notes."
    answers "b2?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1
`,
    });
    const pinRoot = makeTempDir('ia-swap-pin-');
    const swapWithin1 = swapDb.resolveScope().token;
    activateWorkKindBinding(swapDb, {
      within: swapWithin1,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: swapRoot },
    });
    activateWorkKindBinding(swapDb, {
      within: swapWithin1,
      workKind: 'demo-ws#release-notes',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: swapRoot },
    });
    // Swap local-ids: demo-schema-change gets `release-notes`, demo-release-notes gets `schema-change`!
    const swappedKinds = baseWorkKinds
      .replace('local-id schema-change\n', 'local-id TEMP-SWAP\n')
      .replace('local-id release-notes\n', 'local-id schema-change\n')
      .replace('local-id TEMP-SWAP\n', 'local-id release-notes\n');
    put(swapRoot, '.ia/src/demo/work-kinds.ia', swappedKinds);
    swapDb.refresh();
    const swapWithin2 = swapDb.resolveScope().token;

    // Rebind first kind (demo-schema-change, now at `demo-ws#release-notes`): must NOT overwrite demo-release-notes!
    const reboundFirst = activateWorkKindBinding(swapDb, {
      within: swapWithin2,
      workKind: 'demo-ws#release-notes',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: swapRoot, rebind: true },
    });
    const pinEntriesAfterFirst = Object.values(reboundFirst.pin!.workKinds);
    expect(pinEntriesAfterFirst).toHaveLength(2);
    expect(pinEntriesAfterFirst.map((e) => e.workKindIdentity).sort()).toEqual([
      'workspace-system/definition/work-kind/demo-release-notes',
      'workspace-system/definition/work-kind/demo-schema-change',
    ]);

    // Second kind (demo-release-notes, now at `demo-ws#schema-change`) still detects drift and refuses until rebound!
    let swapErr: unknown;
    try {
      activateWorkKindBinding(swapDb, {
        within: swapWithin2,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
        pin: { pinRoot, workspaceRoot: swapRoot },
      });
    } catch (error) {
      swapErr = error;
    }
    expect(methodRefusal(swapErr)).toMatchObject({ error: { code: 'IA-CORE-REBIND-REQUIRED' } });

    // Rebinding second kind cleans up its relocated entry and leaves both cleanly keyed!
    const reboundSecond = activateWorkKindBinding(swapDb, {
      within: swapWithin2,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      pin: { pinRoot, workspaceRoot: swapRoot, rebind: true },
    });
    expect(Object.keys(reboundSecond.pin!.workKinds).sort()).toEqual([
      'demo-ws#release-notes',
      'demo-ws#schema-change',
    ]);
  });

  it('handles bare workspace in sibling-file, ignores band-90 adopted kit and sibling-only orphans in parity, isolates cross-workspace broken-work superseder, hints composition.sources, and refuses outside-roots unadmitted bindings (#449 round-4)', () => {
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    // 1. Bare workspace `demo-ws` (no `sources`), `.ia/src/sib-ws.ia` declaring `sibling-ws` with `.ia/src/sibling`,
    //    and no workspace declaring `.ia/src` (all 3 rows of Leo #5096990531 + bare composition.sources hint).
    const bareSetup = (sibWsExtra: string, demoBindings?: string) => {
      const r = workspace(nativeSystemsRoot);
      put(
        r,
        '.ia/src/workspace.ia',
        `#! ia 1.0

@agent test-steward
  meaning
    says "Steward."
    answers "Steward?"
  governance
    applies [workspace, work-kind, capability, execution-binding]

@workspace demo-ws
  meaning
    says "Bare workspace without sources."
    answers "Bare?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    steward @agent test-steward
  purpose
    says "Own demo records."

@mandate bare-demo-mandate
  meaning
    says "Mandate governing bare demo-ws."
    answers "Mandate?"
  governance
    requires "Claim no host permission from this mandate."
  authority
    participant @agent test-steward
    moves [Observation, Verification, Synthesis, Execution]
    scope [@workspace demo-ws]
`,
      );
      put(
        r,
        '.ia/src/sib-ws.ia',
        `#! ia 1.0

@workspace sibling-ws
  meaning
    says "Sibling declaring .ia/src/sibling."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling records."

${sibWsExtra}
`,
      );
      put(r, '.ia/src/demo/capabilities.ia', baseCapabilities);
      put(r, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
      if (demoBindings) put(r, '.ia/src/demo/bindings.ia', demoBindings);
      const handle = open(r, { cache: false });
      openHandles.push(handle);
      return handle;
    };

    // Row 1: v2 without implementation in sib-ws.ia superseding valid v1 in demo/ -> refused, parity throws.
    const bareDb1 = bareSetup(
      `@execution-binding demo-v2-missing-impl
  meaning
    says "Refused replacement in sib-ws.ia."
    answers "Refused?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
  relationships
    supersedes @execution-binding demo-v1`,
      `#! ia 1.0

@execution-binding demo-v1
  meaning
    says "Valid v1 in demo/."
    answers "v1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const bareW1 = bareDb1.resolveScope().token;
    expect(previewWorkKindBinding(bareDb1, { within: bareW1, workKind: 'demo-ws#schema-change' })!.status).toBe(
      'refused',
    );
    const bareComp1 = compareWorkKindWithSidecar(bareDb1, {
      within: bareW1,
      workKind: 'demo-ws#schema-change',
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(bareComp1.parity).toBe('refused');
    expect(() => assertSidecarParity(bareComp1)).toThrow(/Cannot verify sidecar parity/);

    // Row 2: only binding in sib-ws.ia has misspelt work -> parity refused, throws.
    const bareDb2 = bareSetup(`@execution-binding demo-typo-in-sib-ws
  meaning
    says "Misspelt work in sib-ws.ia."
    answers "Orphan?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1`);
    const bareW2 = bareDb2.resolveScope().token;
    const bareComp2 = compareWorkKindWithSidecar(bareDb2, {
      within: bareW2,
      workKind: 'demo-ws#schema-change',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(bareComp2.parity).toBe('refused');
    expect(() => assertSidecarParity(bareComp2)).toThrow(/Cannot verify sidecar parity/);

    // Row 3: valid v1 for demo-ws in sib-ws.ia -> bound and match!
    const bareDb3 = bareSetup(`@execution-binding demo-valid-in-sib-ws
  meaning
    says "Valid binding for bare demo-ws inside sib-ws.ia."
    answers "Valid?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1`);
    const bareW3 = bareDb3.resolveScope().token;
    expect(
      previewWorkKindBinding(bareDb3, {
        within: bareW3,
        workKind: 'demo-ws#schema-change',
        workspaceFacts: { hasGitTree: true },
      })!.status,
    ).toBe('bound');
    const bareComp3 = compareWorkKindWithSidecar(bareDb3, {
      within: bareW3,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(bareComp3.parity).toBe('match');
    expect(() => assertSidecarParity(bareComp3)).not.toThrow();

    // Bare workspace closure refusal hint mentions composition.sources when a binding sits in sibling-ws's folder.
    const bareHintRoot = workspace(nativeSystemsRoot);
    put(
      bareHintRoot,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@agent test-steward
  meaning
    says "Steward."
    answers "Steward?"
  governance
    applies [workspace, work-kind, capability, execution-binding]

@workspace demo-ws
  meaning
    says "Bare demo-ws."
    answers "Bare?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    steward @agent test-steward
  purpose
    says "Own demo records."

@workspace sibling-ws
  meaning
    says "Sibling declaring .ia/src/sibling."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling records."
`,
    );
    put(bareHintRoot, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(bareHintRoot, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      bareHintRoot,
      '.ia/src/sibling/in-sib.ia',
      `#! ia 1.0

@execution-binding bare-in-sib
  meaning
    says "Valid binding for bare demo-ws inside sibling folder."
    answers "Refused with composition.sources hint?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const bareHintDb = open(bareHintRoot, { cache: false });
    openHandles.push(bareHintDb);
    const bareHintPrev = previewWorkKindBinding(bareHintDb, {
      within: bareHintDb.resolveScope().token,
      workKind: 'demo-ws#schema-change',
    })!;
    // In WIR-7B, DB admission refuses bare-in-sib (in sibling-ws's folder) with the composition.sources hint, and
    // runtime surfaces the stray non-superseding out-of-folder binding as an advisory warning on demo-ws#schema-change.
    expect(bareHintPrev.status).toBe('unavailable');
    expect(bareHintPrev.findings).toContainEqual(
      expect.objectContaining({ severity: 'warning', message: expect.stringContaining('composition.sources') }),
    );
    expect(bareHintDb.unadmitted).toContainEqual(
      expect.objectContaining({
        name: 'bare-in-sib',
        finding: expect.objectContaining({ message: expect.stringContaining('composition.sources') }),
      }),
    );

    // 2. Band-90 adopted kit containing an orphan work binding does NOT refuse host unbound work-kind parity!
    const { db: kitOrphanDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
    });
    const adoptedOrphanHandle = new Proxy(kitOrphanDb, {
      get(target, prop, _receiver) {
        if (prop === 'snapshot') {
          return (opts?: Parameters<Handle['snapshot']>[0]) => {
            const snap = target.snapshot(opts);
            const syntheticAdoptedOrphan = {
              ...snap.records[0]!,
              identity: 'agent-composition-system/binding/execution-binding/kit-orphan-work',
              system: 'agent-composition-system',
              discriminator: 'execution-binding',
              name: 'kit-orphan-work',
              band: 90 as const,
              placement: { kind: 'adopted' as const, band: 90 as const, reach: '' },
              source: { path: '.ia/adopted/third-party/aaa/.ia/src/kit-bind.ia', line: 1, endLine: 10 },
              sections: [
                {
                  name: 'binding',
                  span: { line: 2, endLine: 8 },
                  fields: [
                    { key: 'kind', value: { kind: 'scalar' as const, text: 'work' }, span: { line: 3, endLine: 3 } },
                    {
                      key: 'work',
                      value: { kind: 'ref' as const, discriminator: 'work-kind', name: 'missing-kit-kind' },
                      span: { line: 4, endLine: 4 },
                    },
                  ],
                },
              ],
              edges: [],
            };
            return { ...snap, records: [...snap.records, syntheticAdoptedOrphan] };
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const kitOrphanComp = compareWorkKindWithSidecar(adoptedOrphanHandle, {
      within: kitOrphanDb.resolveScope().token,
      workKind: 'demo-ws#unbound-work',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(kitOrphanComp.parity).toBe('sidecar-only');
    expect(() => assertSidecarParity(kitOrphanComp)).not.toThrow();

    // 3. Sibling-only band-100 orphan does NOT refuse parity for demo-ws#unbound-work, AND a sibling-ws typo
    //    superseding demo-ws's valid v1 does NOT break demo-ws's v1!
    const { db: sibIsoDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-v1-ok
  meaning
    says "Valid demo-ws binding."
    answers "Stays match?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/sibling/sib-typos.ia': `#! ia 1.0

@execution-binding sib-only-orphan
  meaning
    says "Orphan belonging solely to sibling-ws."
    answers "Does not affect demo-ws parity?"
  binding
    kind work
    workspace @workspace sibling-ws
    work @work-kind nonexistent-sib-kind
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding sib-cross-ws-typo-sup
  meaning
    says "Sibling binding naming sibling-ws, misspelling work, superseding demo-v1-ok."
    answers "Must not revoke demo-v1-ok?"
  binding
    kind work
    workspace @workspace sibling-ws
    work @work-kind typo-sib-work
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-v1-ok
`,
    });
    const sibIsoWithin = sibIsoDb.resolveScope().token;
    const demoUnboundComp = compareWorkKindWithSidecar(sibIsoDb, {
      within: sibIsoWithin,
      workKind: 'demo-ws#unbound-work',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(demoUnboundComp.parity).toBe('sidecar-only');
    expect(() => assertSidecarParity(demoUnboundComp)).not.toThrow();

    const demoV1Comp = compareWorkKindWithSidecar(sibIsoDb, {
      within: sibIsoWithin,
      workKind: 'demo-ws#schema-change',
      workspaceFacts: { hasGitTree: true },
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(demoV1Comp.parity).toBe('match');
    expect(() => assertSidecarParity(demoV1Comp)).not.toThrow();

    // 4. Band-100 unadmitted binding (missing implementation) placed outside ALL source folders refuses parity
    //    both standalone and when superseding v1 (Step 3 of kit-runtime guide).
    const { db: outsideBadDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-v1-outside-test
  meaning
    says "Valid v1."
    answers "v1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/outside/bad-replacement.ia': `#! ia 1.0

@execution-binding outside-missing-impl
  meaning
    says "Unadmitted binding missing implementation outside all declared source roots."
    answers "Must refuse?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
  relationships
    supersedes @execution-binding demo-v1-outside-test
`,
    });
    const outsideBadWithin = outsideBadDb.resolveScope().token;
    expect(
      previewWorkKindBinding(outsideBadDb, { within: outsideBadWithin, workKind: 'demo-ws#schema-change' })!.status,
    ).toBe('refused');
    const outsideBadComp = compareWorkKindWithSidecar(outsideBadDb, {
      within: outsideBadWithin,
      workKind: 'demo-ws#schema-change',
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(outsideBadComp.parity).toBe('refused');
    expect(() => assertSidecarParity(outsideBadComp)).toThrow(/Cannot verify sidecar parity/);
  });
});
