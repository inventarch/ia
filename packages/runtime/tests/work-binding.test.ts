import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { open } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  WORK_KIND_BINDING_ACTIVATION_ENABLED,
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
  readWorkKindBindings,
  selectBinding,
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

  it('keeps laneCatalogue in exact parity with selectBinding for reversed precedence and conflicts', () => {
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
        'work.conflict': [
          { kit: 'inventarch/beta-kit', capability: 'beta-task' },
          { kit: 'inventarch/alpha-kit', capability: 'alpha-task' },
        ],
      },
      precedence: ['inventarch/alpha-kit', 'inventarch/beta-kit'],
    });
    const kits = listKits({ bundled, home: null });
    const cat = laneCatalogue({ lane: 'work' }, { root: repo, kits });
    const taskItem = cat.items.find((item) => item.key === 'work.task');
    expect(taskItem).toMatchObject({
      key: 'work.task',
      kit: 'inventarch/alpha-kit',
      capability: 'alpha-task',
      state: 'bound',
    });

    // Remove precedence with a 3rd recommending kit (`alpha` recommending `work.task`, while `.ia/bindings.json`
    // has unranked `[beta, gamma]`): MUST report `conflict` naming beta & gamma, NEVER falling through to `alpha`,
    // and a conflicting key with NO recommending kit (`work.orphan-conflict`) MUST also appear with state `conflict`!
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

describe('WIR-7A work-kind binding preview, serves reader, supersession, and sidecar comparison', () => {
  it('keeps live work-kind binding activation gated off in WIR-7A', () => {
    expect(WORK_KIND_BINDING_ACTIVATION_ENABLED).toBe(false);
    let thrown: unknown;
    try {
      assertWorkKindActivationAllowed();
    } catch (error) {
      thrown = error;
    }
    expect(methodRefusal(thrown)).toMatchObject({
      error: { code: 'IA-CORE-WORK-BINDING-GATED' },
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

  it('previews bound (declared-pending-check & unchecked), superseded, and unavailable work kinds with serves metadata', () => {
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
    const previews = readWorkKindBindings(db, { within, workspace: 'demo-ws' });
    expect(previews.map((p) => [p.qualifiedId, p.status, p.compatibility, p.activationAllowed])).toEqual([
      ['demo-ws#release-notes', 'bound-preview', 'unchecked', false],
      ['demo-ws#schema-change', 'bound-preview', 'declared-pending-check', false],
      ['demo-ws#unbound-work', 'unavailable', 'not-applicable', false],
    ]);

    const schemaPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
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

    // Narrowed scope hides unbound-work when excluded from `within`, AND refuses live-binding claims (`IA-CORE-WORK-BINDING-SCOPE`)
    // so an older binding (`v1` without `v2`) or one half of a duplicate pair can never appear as live `bound-preview`.
    const narrowWithoutV2 = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
        'agent-composition-system/binding/execution-binding/demo-schema-bind-v1',
        'agent-composition-system/definition/capability/cap-legacy-no-serves',
      ],
    }).token;
    const narrowPreviews = readWorkKindBindings(db, { within: narrowWithoutV2 });
    expect(narrowPreviews.map((p) => p.qualifiedId)).toEqual(['demo-ws#schema-change']);
    expect(narrowPreviews[0]).toMatchObject({
      status: 'refused',
      compatibility: 'not-applicable',
      findings: [expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SCOPE', severity: 'error' })],
    });
    expect(narrowPreviews[0]!.findings[0]!.message).not.toContain('demo-schema-bind-v2');
    expect(previewWorkKindBinding(db, { within: narrowWithoutV2, workKind: 'demo-ws#unbound-work' })).toBeNull();
  });

  it('refuses duplicate live bindings in complete scope AND refuses a single visible duplicate in a narrowed scope', () => {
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
    const preview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(preview.status).toBe('conflict');
    expect(preview.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-DUPLICATE',
        severity: 'error',
        message: expect.stringContaining('2 live work bindings'),
      }),
    );

    const narrowOneDup = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-schema-change',
        'agent-composition-system/binding/execution-binding/dup-a',
        'agent-composition-system/definition/capability/cap-schema-v1',
      ],
    }).token;
    const narrowPreview = previewWorkKindBinding(db, { within: narrowOneDup, workKind: 'demo-ws#schema-change' })!;
    expect(narrowPreview.status).toBe('refused');
    expect(narrowPreview.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SCOPE',
        message: expect.stringContaining('cannot be proven in a narrowed scope'),
      }),
    );
    expect(narrowPreview.findings[0]!.message).not.toContain('dup-b');
  });

  it('refuses missing workspace, wrong-owner workspace, foreign closure, non-capability target, unknown profile, profile mismatch, and retired work-kind bindings with distinct messages', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/sibling/foreign-binding.ia': `#! ia 1.0

@execution-binding foreign-closure-bind
  meaning
    says "Authored inside sibling-ws but claims demo-ws."
    answers "Foreign closure?"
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
    answers "Profile mismatch?"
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
    answers "Retired target?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change-v1
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    const closurePreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(closurePreview.status).toBe('refused');
    expect(closurePreview.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        message: expect.stringContaining('must both reside at band 100'),
      }),
    );

    const profilePreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(profilePreview.status).toBe('refused');
    expect(profilePreview.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-TARGET',
        message: expect.stringContaining('does not compose target capability'),
      }),
    );

    const retiredPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change-v1' })!;
    expect(retiredPreview.status).toBe('refused');
    expect(retiredPreview.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        message: expect.stringContaining('targets retired @work-kind'),
      }),
    );
  });

  it('refuses missing binding.workspace, wrong owner workspace, non-capability target, and unknown profile with exact messages', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bad-fields.ia': `#! ia 1.0

@execution-binding missing-ws-bind
  meaning
    says "Omits binding.workspace."
    answers "Missing workspace?"
  binding
    kind work
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding wrong-owner-bind
  meaning
    says "Names sibling-ws instead of owner demo-ws."
    answers "Wrong owner?"
  binding
    kind work
    workspace @workspace sibling-ws
    work @work-kind demo-release-notes
    target @playbook demo-playbook
    profile @agent-profile nonexistent-profile
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    const missingWs = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(missingWs.status).toBe('refused');
    expect(missingWs.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        message: expect.stringContaining('missing an admitted binding.workspace reference'),
      }),
    );

    const wrongOwner = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(wrongOwner.status).toBe('refused');
    expect(wrongOwner.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-OWNER',
        message: expect.stringContaining('does not match'),
      }),
    );
    expect(wrongOwner.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-TARGET',
        message: expect.stringContaining('must target an admitted @capability'),
      }),
    );
    expect(wrongOwner.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-TARGET',
        message: expect.stringContaining('unavailable or non-@agent-profile binding.profile'),
      }),
    );
  });

  it('refuses cyclic, branching (fork), self, cross-work-kind, and unavailable supersession with exact messages', () => {
    // 1. Cycle (a -> b -> a) + Self (self -> self) + Fork (fork-1 & fork-2 -> base) + Cross-work-kind
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bad-supersedes.ia': `#! ia 1.0

@execution-binding cyc-a
  meaning
    says "Cycle A."
    answers "A?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding cyc-b

@execution-binding cyc-b
  meaning
    says "Cycle B."
    answers "B?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-legacy-no-serves
    implementation capability-v1
  relationships
    supersedes @execution-binding cyc-a

@execution-binding fork-base
  meaning
    says "Base binding for fork test."
    answers "Base?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-legacy-no-serves
    implementation capability-v1

@execution-binding fork-a
  meaning
    says "Fork A."
    answers "Fork A?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1
  relationships
    supersedes @execution-binding fork-base

@execution-binding fork-b
  meaning
    says "Fork B."
    answers "Fork B?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1
  relationships
    supersedes @execution-binding fork-base

@execution-binding self-sup
  meaning
    says "Supersedes itself."
    answers "Self?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-unbound-work
    target @capability cap-legacy-no-serves
    implementation capability-v1
  relationships
    supersedes @execution-binding self-sup
`,
    });
    const within = db.resolveScope().token;
    const cyc = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(cyc.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        message: expect.stringContaining('Cyclic supersession'),
      }),
    );

    const fork = previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!;
    expect(fork.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        message: expect.stringContaining('Branching supersession'),
      }),
    );

    const self = previewWorkKindBinding(db, { within, workKind: 'demo-ws#unbound-work' })!;
    expect(self.status).toBe('refused');
    expect(self.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        message: expect.stringContaining('cannot supersede itself'),
      }),
    );
  });

  it('refuses cross-work-kind supersession and isolates orphan bindings (missing/unknown binding.work, forged workspace, outside roots) without refusing valid work kinds', () => {
    const { db } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bad-supersede-and-orphan.ia': `#! ia 1.0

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

@execution-binding demo-orphan-typo
  meaning
    says "Second binding in demo-ws with misspelt work."
    answers "Does a typo in one binding avoid breaking valid demo-ws bindings?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/sibling/orphan.ia': `#! ia 1.0

@work-kind sibling-task
  meaning
    says "Sibling workspace task."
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

@execution-binding orphan-unknown-work
  meaning
    says "Binding in sibling-ws naming a nonexistent work-kind and forging demo-ws."
    answers "Does unknown binding.work attribute to sibling-ws by folder without breaking demo-ws?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind no-such-kind
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding orphan-missing-work
  meaning
    says "Binding omitting binding.work."
    answers "Does missing binding.work surface as an error?"
  binding
    kind work
    workspace @workspace sibling-ws
    target @capability cap-schema-v1
    implementation capability-v1
`,
      '.ia/src/unclaimed-orphan.ia': `#! ia 1.0

@execution-binding orphan-no-workspace
  meaning
    says "Orphan binding outside both workspace source folders with no workspace."
    answers "Does an unowned orphan surface with null workspace without refusing workspaces?"
  binding
    kind work
    work @work-kind no-such-global
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const within = db.resolveScope().token;
    // Cross-work-kind supersession refused on demo-ws#schema-change, while valid demo-ws#release-notes stays healthy
    // despite demo-orphan-typo, sibling's forged-workspace orphan, and the unowned global orphan!
    const demoSchema = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(demoSchema.status).toBe('refused');
    expect(demoSchema.findings).toContainEqual(
      expect.objectContaining({
        code: 'IA-CORE-WORK-BINDING-SUPERSEDE',
        message: expect.stringContaining('same workspace and work-kind'),
      }),
    );
    expect(previewWorkKindBinding(db, { within, workKind: 'demo-ws#release-notes' })!.status).toBe('bound-preview');
    expect(previewWorkKindBinding(db, { within, workKind: 'sibling-ws#task' })!.status).toBe('unavailable');

    // Orphans are reported explicitly via readOrphanWorkBindings, attributed by path ownership (forged demo-ws stays
    // on sibling-ws; outside-root orphan has workspaceIdentity: null).
    const siblingOrphans = readOrphanWorkBindings(db, { within, workspace: 'sibling-ws' });
    expect(siblingOrphans.map((o) => o.bindingIdentity)).toEqual([
      'agent-composition-system/binding/execution-binding/orphan-missing-work',
      'agent-composition-system/binding/execution-binding/orphan-unknown-work',
    ]);
    expect(siblingOrphans[0]!.findings[0]!.message).toContain('missing binding.work');
    expect(siblingOrphans[1]!.findings[0]!.message).toContain('@work-kind no-such-kind');

    const allOrphans = readOrphanWorkBindings(db, { within });
    expect(allOrphans.find((o) => o.bindingIdentity.endsWith('/orphan-no-workspace'))).toMatchObject({
      workspaceIdentity: null,
      workspaceName: null,
      workReference: '@work-kind no-such-global',
    });
    expect(allOrphans.find((o) => o.bindingIdentity.endsWith('/demo-orphan-typo'))).toMatchObject({
      workspaceName: 'demo-ws',
      workReference: '@work-kind demo-schema-chnage',
    });

    // Narrowed scope hiding a valid target @work-kind must NOT misreport a visible valid binding as an orphan!
    const narrowVisibleBindingOnly = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/demo-ws',
        'workspace-system/definition/work-kind/demo-unbound-work',
        'agent-composition-system/binding/execution-binding/bind-notes',
      ],
    }).token;
    expect(readOrphanWorkBindings(db, { within: narrowVisibleBindingOnly })).toEqual([]);
  });

  it('isolates admission errors across nested source folders, handles whole-file parse refusals, and hides paths on narrowed scopes', () => {
    const root = workspace(nativeSystemsRoot);
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@agent test-steward
  meaning
    says "Test steward for nested-root isolation."
    answers "Steward?"
  governance
    applies [workspace, work-kind, capability, execution-binding]

@workspace demo-ws
  meaning
    says "Parent workspace declaring broad .ia/src root."
    answers "Parent workspace?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src @authored"]
    steward @agent test-steward
  purpose
    says "Own parent demo records."

@workspace sibling-ws
  meaning
    says "Nested child workspace declaring narrower .ia/src/sibling root."
    answers "Child workspace?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling workspace records."
`,
    );
    put(root, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(root, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      root,
      '.ia/src/demo/bindings.ia',
      `#! ia 1.0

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
    );
    put(
      root,
      '.ia/src/sibling/work-and-bad-bind.ia',
      `#! ia 1.0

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
    answers "Isolated to nested sibling-ws?"
  binding
    kind work
    workspace @workspace sibling-ws
    work @work-kind sibling-task
    target @capability cap-schema-v1
`,
    );
    const db = open(root, { cache: false });
    openHandles.push(db);
    const within = db.resolveScope().token;

    // Longest-prefix ownership keeps demo-ws (.ia/src) healthy even though sibling-ws (.ia/src/sibling) is nested inside it!
    const demoPreview = previewWorkKindBinding(db, { within, workKind: 'demo-ws#schema-change' })!;
    expect(demoPreview.status).toBe('bound-preview');
    expect(demoPreview.capabilityName).toBe('cap-schema-v1');

    // sibling-ws is refused with exact path:line on complete scope.
    const siblingPreview = previewWorkKindBinding(db, { within, workKind: 'sibling-ws#task' })!;
    expect(siblingPreview.status).toBe('refused');
    expect(siblingPreview.findings[0]!.message).toContain('.ia/src/sibling/work-and-bad-bind.ia:');

    // On a narrowed scope, sibling-ws fails closed WITHOUT leaking the hidden file path.
    const narrowSibling = db.resolveScope({
      within,
      identities: [
        'workspace-system/definition/workspace/sibling-ws',
        'workspace-system/definition/work-kind/sibling-task',
      ],
    }).token;
    const narrowSiblingPreview = previewWorkKindBinding(db, { within: narrowSibling, workKind: 'sibling-ws#task' })!;
    expect(narrowSiblingPreview.status).toBe('refused');
    expect(narrowSiblingPreview.findings[0]!.code).toBe('IA-CORE-WORK-BINDING-ADMISSION');
    expect(narrowSiblingPreview.findings[0]!.message).not.toContain('work-and-bad-bind.ia');

    // Whole-file parse refusal (`word === undefined`) inside demo-ws refuses demo-ws with exact file path.
    put(root, '.ia/src/demo/broken.ia', 'NOT_A_VALID_HEADER\n@broken\n');
    db.refresh();
    const withinBroken = db.resolveScope().token;
    const demoBroken = previewWorkKindBinding(db, { within: withinBroken, workKind: 'demo-ws#schema-change' })!;
    expect(demoBroken.status).toBe('refused');
    expect(demoBroken.findings.some((f) => f.message.includes('.ia/src/demo/broken.ia:'))).toBe(true);
  });

  it('refuses hidden bindings in a narrowed scope (no false unavailable / sidecar-only pass) and resolves lock kit provenance for both direct and npm-package installs', () => {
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

    // 1. Narrowed scope hiding demo-schema-bind MUST refuse (`IA-CORE-WORK-BINDING-SCOPE`) rather than returning
    //    `unavailable`, so sidecar parity fails closed as `refused` instead of passing as `sidecar-only`.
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
    })!;
    expect(hiddenPreview.status).toBe('refused');
    expect(hiddenPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SCOPE', severity: 'error' }),
    );
    const hiddenComp = compareWorkKindWithSidecar(db, {
      within: narrowWithoutBinding,
      workKind: 'demo-ws#schema-change',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'other-cap' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(hiddenComp.parity).toBe('refused');
    expect(() => assertSidecarParity(hiddenComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|diverges|Cannot verify/);

    // 2. Lock-based kit lookup WITHOUT passing `nativeKit` by hand: test BOTH direct `packages[]` and npm-package
    //    `entries: [{ kind: 'package', kits: [...] }]` archive rows in `.ia/distributions.lock.json`!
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

    // Direct kit archive -> match / divergent / name-only (without workspaceRoot)
    const directHandle = wrapCapArchive(directArchive);
    expect(
      compareWorkKindWithSidecar(directHandle, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceRoot: root,
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/direct-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('match');
    expect(
      compareWorkKindWithSidecar(directHandle, {
        within,
        workKind: 'demo-ws#schema-change',
        workspaceRoot: root,
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/other-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('divergent');

    // npm-package nested `entry.kits[]` archive -> match / divergent / name-only (without workspaceRoot)
    const npmHandle = wrapCapArchive(npmArchive);
    const npmMatch = compareWorkKindWithSidecar(npmHandle, {
      within,
      workKind: 'demo-ws#schema-change',
      workspaceRoot: root,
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
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/other-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('divergent');

    expect(
      compareWorkKindWithSidecar(npmHandle, {
        within,
        workKind: 'demo-ws#schema-change',
        sidecar: mkSidecar({
          'delivery.change': [{ kit: 'inventarch/npm-kit', capability: 'cap-schema-v1', profile: 'profile-schema' }],
        }),
        entry: 'delivery',
        activity: 'change',
      }).parity,
    ).toBe('name-only');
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
      sidecar: null,
      entry: 'delivery',
      activity: 'change',
    });
    expect(nativeOnly.parity).toBe('native-only');
    expect(() => assertSidecarParity(nativeOnly)).not.toThrow();

    const sidecarOnly = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#unbound-work',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(sidecarOnly.parity).toBe('sidecar-only');
    expect(() => assertSidecarParity(sidecarOnly)).not.toThrow();

    const neither = compareWorkKindWithSidecar(db, {
      within,
      workKind: 'demo-ws#unbound-work',
      sidecar: null,
      entry: 'delivery',
      activity: 'change',
    });
    expect(neither.parity).toBe('neither');
    expect(() => assertSidecarParity(neither)).not.toThrow();
  });

  it('fails sidecar parity closed on orphan bindings and broken-work supersession while keeping unrelated work kinds healthy', () => {
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    // Row 1: sole binding in demo-ws with misspelt `work` -> compareWorkKindWithSidecar returns `refused` and throws!
    const { db: orphanDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/orphan.ia': `#! ia 1.0

@execution-binding demo-misspelt-work
  meaning
    says "Binding with misspelt binding.work."
    answers "Refused by parity?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const orphanWithin = orphanDb.resolveScope().token;
    const orphanComp = compareWorkKindWithSidecar(orphanDb, {
      within: orphanWithin,
      workKind: 'demo-ws#schema-change',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(orphanComp.parity).toBe('refused');
    expect(() => assertSidecarParity(orphanComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);

    // Also verify an unowned outside-all-roots orphan refuses parity for an unbound work kind.
    const { db: outsideDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/outside/orphan.ia': `#! ia 1.0

@execution-binding outside-orphan
  meaning
    says "Orphan binding outside every workspace root."
    answers "Refused by parity?"
  binding
    kind work
    target @capability cap-schema-v1
    implementation capability-v1
`,
    });
    const outsideWithin = outsideDb.resolveScope().token;
    const outsideComp = compareWorkKindWithSidecar(outsideDb, {
      within: outsideWithin,
      workKind: 'demo-ws#unbound-work',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(outsideComp.parity).toBe('refused');
    expect(() => assertSidecarParity(outsideComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);

    // Row 2: valid v1 + v2 superseding v1 with misspelt `work` -> v1 refuses and parity throws, while unrelated
    // demo-ws#release-notes stays bound-preview and passes parity!
    const { db: supDb } = makeNativeWorkspace({
      '.ia/src/demo/capabilities.ia': baseCapabilities,
      '.ia/src/demo/work-kinds.ia': baseWorkKinds,
      '.ia/src/demo/bindings.ia': `#! ia 1.0

@execution-binding demo-schema-v1
  meaning
    says "Original valid binding for demo-schema-change."
    answers "Original?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1

@execution-binding demo-schema-v2-broken-work
  meaning
    says "Replacement superseding v1 with misspelt work."
    answers "Must refuse v1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1
  relationships
    supersedes @execution-binding demo-schema-v1

@execution-binding demo-notes-ok
  meaning
    says "Unrelated valid binding for demo-release-notes."
    answers "Stays healthy?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-release-notes
    target @capability cap-notes-artifact
    implementation capability-v1
`,
    });
    const supWithin = supDb.resolveScope().token;
    const v1Preview = previewWorkKindBinding(supDb, { within: supWithin, workKind: 'demo-ws#schema-change' })!;
    expect(v1Preview.status).toBe('refused');
    expect(v1Preview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-SUPERSEDE', severity: 'error' }),
    );
    const v1Comp = compareWorkKindWithSidecar(supDb, {
      within: supWithin,
      workKind: 'demo-ws#schema-change',
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(v1Comp.parity).toBe('refused');
    expect(() => assertSidecarParity(v1Comp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);

    const notesPreview = previewWorkKindBinding(supDb, { within: supWithin, workKind: 'demo-ws#release-notes' })!;
    expect(notesPreview.status).toBe('bound-preview');
    const notesComp = compareWorkKindWithSidecar(supDb, {
      within: supWithin,
      workKind: 'demo-ws#release-notes',
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.notes': [{ kit: 'inventarch/demo-kit', capability: 'cap-notes-artifact' }] }),
      entry: 'delivery',
      activity: 'notes',
    });
    expect(notesComp.parity).toBe('match');
    expect(() => assertSidecarParity(notesComp)).not.toThrow();
  });

  it('catches refused bindings in files declaring another workspace, keeps bare-workspace closure symmetric, and lists shared-root orphans for every declarer', () => {
    const mkSidecar = (bindings: Bindings['bindings']): Bindings => ({
      format: 1,
      path: '.ia/bindings.json',
      bindings,
      precedence: [],
      defaults: {},
    });

    // 1. File `.ia/src/sib-ws.ia` inside demo-ws's `.ia/src` declares `sibling-ws` AND holds refused v2 superseding v1.
    const root1 = workspace(nativeSystemsRoot);
    put(
      root1,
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
    says "Demo workspace owning .ia/src."
    answers "Demo?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src @authored"]
    steward @agent test-steward
  purpose
    says "Own demo records."
`,
    );
    put(
      root1,
      '.ia/src/sib-ws.ia',
      `#! ia 1.0

@workspace sibling-ws
  meaning
    says "Sibling workspace declared in a file under .ia/src."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling records."

@execution-binding demo-schema-v2-refused
  meaning
    says "Refused binding (missing implementation) placed in sib-ws.ia."
    answers "Caught for demo-ws?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
  relationships
    supersedes @execution-binding demo-schema-v1
`,
    );
    put(root1, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(root1, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      root1,
      '.ia/src/demo/bindings.ia',
      `#! ia 1.0

@execution-binding demo-schema-v1
  meaning
    says "Valid v1 binding."
    answers "v1?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const db1 = open(root1, { cache: false });
    openHandles.push(db1);
    const within1 = db1.resolveScope().token;
    expect(previewWorkKindBinding(db1, { within: within1, workKind: 'demo-ws#schema-change' })!.status).toBe('refused');
    const comp1 = compareWorkKindWithSidecar(db1, {
      within: within1,
      workKind: 'demo-ws#schema-change',
      nativeKit: 'inventarch/demo-kit',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(comp1.parity).toBe('refused');
    expect(() => assertSidecarParity(comp1)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);

    // 2. Bare workspace `demo-ws` (no `sources`) vs `sibling-ws` declaring `.ia/src/sibling`: BOTH valid and refused
    //    bindings placed inside `.ia/src/sibling/` do NOT belong to `demo-ws` (symmetric closure & admission rules).
    const root2 = workspace(nativeSystemsRoot);
    put(
      root2,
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
    says "Bare workspace without composition.sources."
    answers "Bare?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    steward @agent test-steward
  purpose
    says "Own bare demo records."

@workspace sibling-ws
  meaning
    says "Sibling workspace declaring .ia/src/sibling."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src/sibling @authored"]
    steward @agent test-steward
  purpose
    says "Own sibling records."
`,
    );
    put(root2, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(root2, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      root2,
      '.ia/src/sibling/valid-in-sibling.ia',
      `#! ia 1.0

@execution-binding demo-in-sibling-valid
  meaning
    says "Valid binding naming bare demo-ws but placed in sibling-ws's declared folder."
    answers "Outside demo-ws closure?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const db2 = open(root2, { cache: false });
    openHandles.push(db2);
    const within2 = db2.resolveScope().token;
    const bareValidPreview = previewWorkKindBinding(db2, { within: within2, workKind: 'demo-ws#schema-change' })!;
    expect(bareValidPreview.status).toBe('refused');
    expect(bareValidPreview.findings).toContainEqual(
      expect.objectContaining({ code: 'IA-CORE-WORK-BINDING-OWNER', severity: 'error' }),
    );
    // Replace with a refused binding (missing implementation) in `.ia/src/sibling/`: attributed to sibling-ws, not demo-ws!
    put(
      root2,
      '.ia/src/sibling/valid-in-sibling.ia',
      `#! ia 1.0

@execution-binding demo-in-sibling-refused
  meaning
    says "Refused binding in sibling-ws folder."
    answers "Belongs to sibling-ws?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-change
    target @capability cap-schema-v1
`,
    );
    db2.refresh();
    const within2b = db2.resolveScope().token;
    expect(previewWorkKindBinding(db2, { within: within2b, workKind: 'demo-ws#schema-change' })!.status).toBe(
      'unavailable',
    );

    // 3. Shared source folder `.ia/src` declared by BOTH `demo-ws` and `sibling-ws`: orphan listed for BOTH!
    const root3 = workspace(nativeSystemsRoot);
    put(
      root3,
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
    says "First workspace sharing .ia/src."
    answers "Demo?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src @authored"]
    steward @agent test-steward
  purpose
    says "Share .ia/src."

@workspace sibling-ws
  meaning
    says "Second workspace sharing .ia/src."
    answers "Sibling?"
  composition
    systems [@system agent-system, @system workspace-system, @system governance-system, @system compliance-system, @system authoring-system, @system template-system, @system agent-composition-system]
    sources [".ia/src @authored"]
    steward @agent test-steward
  purpose
    says "Share .ia/src."
`,
    );
    put(root3, '.ia/src/demo/capabilities.ia', baseCapabilities);
    put(root3, '.ia/src/demo/work-kinds.ia', baseWorkKinds);
    put(
      root3,
      '.ia/src/shared-orphan.ia',
      `#! ia 1.0

@execution-binding shared-misspelt-work
  meaning
    says "Orphan binding inside shared .ia/src root."
    answers "Listed for both workspaces?"
  binding
    kind work
    workspace @workspace demo-ws
    work @work-kind demo-schema-chnage
    target @capability cap-schema-v1
    implementation capability-v1
`,
    );
    const db3 = open(root3, { cache: false });
    openHandles.push(db3);
    const within3 = db3.resolveScope().token;
    const forDemo = readOrphanWorkBindings(db3, { within: within3, workspace: 'demo-ws' });
    const forSibling = readOrphanWorkBindings(db3, { within: within3, workspace: 'sibling-ws' });
    const unfiltered = readOrphanWorkBindings(db3, { within: within3 });
    expect(forDemo).toHaveLength(1);
    expect(forDemo[0]!.bindingIdentity).toContain('shared-misspelt-work');
    expect(forSibling).toHaveLength(1);
    expect(forSibling[0]!.bindingIdentity).toContain('shared-misspelt-work');
    expect(unfiltered).toHaveLength(1);
    expect(unfiltered[0]!.bindingIdentity).toContain('shared-misspelt-work');

    // Shared-root band-100 orphan DOES refuse sidecar parity for demo-ws#unbound-work (line 1155 shared-folder check).
    const sharedComp = compareWorkKindWithSidecar(db3, {
      within: within3,
      workKind: 'demo-ws#unbound-work',
      sidecar: mkSidecar({ 'delivery.change': [{ kit: 'inventarch/demo-kit', capability: 'cap-schema-v1' }] }),
      entry: 'delivery',
      activity: 'change',
    });
    expect(sharedComp.parity).toBe('refused');
    expect(() => assertSidecarParity(sharedComp)).toThrow(/IA-CORE-BINDING-DIVERGENCE|Cannot verify sidecar parity/);
  });

  it('handles bare workspace in sibling-file, ignores band-90 adopted kit and sibling-only orphans in parity, isolates cross-workspace broken-work superseder, hints composition.sources, and refuses outside-roots unadmitted bindings', () => {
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

    // Row 3: valid v1 for demo-ws in sib-ws.ia -> bound-preview and match!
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
    expect(previewWorkKindBinding(bareDb3, { within: bareW3, workKind: 'demo-ws#schema-change' })!.status).toBe(
      'bound-preview',
    );
    const bareComp3 = compareWorkKindWithSidecar(bareDb3, {
      within: bareW3,
      workKind: 'demo-ws#schema-change',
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
    expect(bareHintPrev.status).toBe('refused');
    expect(bareHintPrev.findings[0]!.message).toContain('composition.sources');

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
