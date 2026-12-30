/**
 * WIR-9 runtime tests (`inventarch/ia#157`): seated `@work-kind` packet context (`PositionBody.workContext`),
 * `--work-kind` / Door `workKind` resolution (shorthand & canonical), `#156`-aligned `provisional`/`ratified` +
 * `basisProvisional` standing, `keeps` / XOR `delivery` / `authority` / `capability` surface, PT5 narrowed-scope
 * concealment, band-0 omission, fail-closed `invalid-revision`, zero writes/executions, and legacy byte-identity.
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Location } from '@inventarch/language';
import { open } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  Door,
  buildSeatedWorkContext,
  deriveWorkKindKnowledge,
  formatWorkKindShorthand,
  parseWorkKindShorthand,
  position,
  projectWorkKind,
  renderPacket,
  resolveWorkKindSeat,
  validateWorkKindSelector,
} from '../src/index.js';
import type { PositionOutput } from '../src/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const repoRoot = resolve(import.meta.dirname, '../../..');
const tempDirs: string[] = [];
const handles: Handle[] = [];
const doors: Door[] = [];

afterEach(() => {
  for (const d of doors.splice(0)) d.close();
  for (const h of handles.splice(0)) h.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-runtime-wir9-'));
  tempDirs.push(root);
  cpSync(resolve(repoRoot, '.ia/src/floor'), resolve(root, '.ia/src/floor'), { recursive: true });
  const systemsSrc = resolve(repoRoot, '.ia/src/systems');
  cpSync(systemsSrc, resolve(root, '.ia/src/systems'), {
    recursive: true,
    filter: (src) => {
      if (src === systemsSrc) return true;
      const rel = src.slice(systemsSrc.length + 1).replaceAll('\\', '/');
      if (/(?:^|\/)(?:node_modules|dist|tests|src|\.git)(?:\/|$)/.test(rel)) return false;
      return src.endsWith('.ia') || !/\.[^/\\]+$/.test(src);
    },
  });
  return root;
}

function put(root: string, relPath: string, text: string): void {
  const target = resolve(root, relPath);
  mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

function treeDigest(directory: string): string {
  const hash = createHash('sha256');
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    hash
      .update(`${relative(directory, file)}\0`)
      .update(readFileSync(file))
      .update('\0');
  }
  return hash.digest('hex');
}

function openDb(root: string, options: Parameters<typeof open>[1] = {}): Handle {
  const db = open(root, { cache: false, ...options });
  handles.push(db);
  return db;
}

function openDoor(root: string, options: ConstructorParameters<typeof Door>[1] = {}): Door {
  const door = new Door(root, { cache: false, ...options });
  doors.push(door);
  return door;
}

const RUNTIME: Location = { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' };

const DEMO_WS = `#! ia 1.0

@workspace demo
  meaning
    says "Demo engineering workspace."
    answers "What does demo own?"
  purpose
    says "Own demo specifications and architecture decisions."
    select-when "A task updates demo specs or records technical decisions."
    avoid-when "A task belongs to another product workspace."
  composition
    systems [@system agent-composition-system, @system agent-system, @system authoring-system, @system compliance-system, @system governance-system, @system hook-authoring-system, @system learning-system, @system session-system, @system template-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored", ".ia/src/active @authored", ".ia/src/decisions @authored"]
    steward @agent demo-agent

@agent demo-agent
  meaning
    says "Demo workspace participant."
    answers "Who operates in demo?"
  governance
    applies []

@mandate demo-mandate
  meaning
    says "Mandate for demo participant."
    answers "What may demo-agent do?"
  governance
    requires "Never claim host permissions from this mandate."
  authority
    participant @agent demo-agent
    moves [Observation, Verification, Synthesis]
    excluded-words [mandate]
    scope [@workspace demo]
    covers [".ia/src/"]
`;

const WORK_KINDS = `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions for demo."
    answers "How are technical trade-offs recorded?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision, spec, task]
    read-refs [@law demo-rule]
    keeps [decision]
    keep-sources [".ia/src/decisions @authored"]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Decision captures context, choice and trade-offs."

@work-kind active-spec-review
  meaning
    says "Review active specifications and write a Markdown summary."
    answers "Are active specifications coherent?"
  owner
    workspace @workspace demo
    local-id active-spec-review
  knowledge
    reads [spec]
    read-sources [".ia/src/active @authored"]
    keeps []
  delivery
    artifact-type "markdown review note"
    artifact-set @artifact-set product-definition
    destination "docs/reviews/"
    acceptance "Review note cites each active specification."
`;

const KNOWLEDGE_RECORDS = `#! ia 1.0

@law demo-rule
  meaning
    says "Every architectural decision names its trade-offs."
    answers "What must every decision include?"
  governance
    severity advisory

@decision dec-made
  meaning
    says "Use immutable snapshots for read queries."
    answers "How do reads isolate snapshots?"
  work
    title "Immutable read snapshots"
    status made
    owner "Architect A"
  decision
    question "How should read queries isolate snapshots?"
    options ["immutable snapshots", "shared mutable state"]
    decider "Reviewer B"
    choice "Use immutable snapshots for read queries."
    rationale "Guarantees deterministic reads."
    constraints ["No mutation during reads."]
    effective-revision "v1"

@decision dec-draft
  meaning
    says "Explore streaming snapshots for large repositories."
    answers "Should snapshots stream?"
  work
    title "Streaming snapshots"
    status open
    owner "Architect A"
  decision
    question "Should snapshots stream for large repositories?"
    options ["stream", "buffer"]
    decider "Reviewer B"
    choice "Pending exploration."
    rationale "Needs profiling."
    constraints ["Keep bounded memory."]
    effective-revision "pending"

@spec spec-clean
  meaning
    says "Accepted specification grounded on ratified decision."
    answers "What is the snapshot contract?"
  work
    title "Snapshot contract"
    status accepted
  relationships
    cites @decision dec-made

@spec spec-on-provisional
  meaning
    says "Accepted specification that cites a provisional draft decision."
    answers "What depends on streaming snapshots?"
  work
    title "Streaming contract"
    status accepted
  relationships
    cites @decision dec-draft

@plan demo-plan
  meaning
    says "Demo delivery plan."
    answers "What is the demo plan?"
  work
    title "Demo plan"
    status open

@milestone demo-milestone
  meaning
    says "Demo milestone."
    answers "What is the demo milestone?"
  work
    title "Demo milestone"
    status open
    plan @plan demo-plan
    exit "All tasks pass independent verification."

@task task-unverified
  meaning
    says "Closed task lacking exit evidence."
    answers "Was cleanup verified?"
  work
    title "Cleanup without observation"
    status closed
    milestone @milestone demo-milestone
    owner "Author A"
`;

function setupRichWorkspace(): { readonly root: string; readonly taskVerifiedId: string } {
  const root = makeWorkspace();
  put(root, '.ia/src/workspace.ia', DEMO_WS);
  put(root, '.ia/src/work-kinds.ia', WORK_KINDS);
  put(root, '.ia/src/knowledge.ia', KNOWLEDGE_RECORDS);
  put(
    root,
    '.ia/src/active/active-spec.ia',
    `#! ia 1.0\n\n@spec active-one\n  meaning\n    says "Active specification."\n  work\n    title "Active one"\n    status accepted\n`,
  );
  put(
    root,
    '.ia/src/archive/archived-spec.ia',
    `#! ia 1.0\n\n@spec archived-one\n  meaning\n    says "Archived specification."\n  work\n    title "Archived one"\n    status accepted\n`,
  );
  put(
    root,
    '.ia/src/verified-task.ia',
    `#! ia 1.0\n\n@task task-verified\n  meaning\n    says "Closed task backed by independent exit evidence."\n    answers "Was task-verified checked?"\n  work\n    title "Verified task"\n    status closed\n    milestone @milestone demo-milestone\n    owner "Author A"\n`,
  );
  // Read the task's exact G13 digest so the authored observation marks it current and independent.
  const first = openDb(root);
  const taskVerifiedId = 'work-system/definition/task/task-verified';
  const taskNode = first.get(taskVerifiedId)!;
  put(
    root,
    '.ia/src/observations.ia',
    `#! ia 1.0\n\n@observation obs-verified\n  meaning\n    says "Independent check passed for task-verified."\n    answers "Does task-verified pass?"\n  evidence\n    origin check\n    actor "Verifier B"\n    observed-at "2026-12-29T00:00:00Z"\n    captured-at "2026-12-29T00:00:00Z"\n    workspace "demo"\n    locator "${taskVerifiedId}"\n    revision "${taskNode.digest}"\n    bundle "local"\n    digest "${taskNode.digest}"\n    availability complete\n    subject @task task-verified\n    subject-revision "${taskNode.digest}"\n    verdict success\n    evaluator "Verifier B"\n  interpretation\n    applies "Verification of task-verified."\n    limits "Scoped to current digest."\n    reason "Independent review succeeded."\n    basis verified\n  retention\n    status active\n`,
  );
  return { root, taskVerifiedId };
}

describe('WIR-9 seated work-kind context and Door workKind resolution', () => {
  it('parses and validates work-kind shorthands and canonical selectors', () => {
    expect(formatWorkKindShorthand('demo', 'decision-draft')).toBe('demo#decision-draft');
    expect(parseWorkKindShorthand('demo#decision-draft')).toEqual({
      workspaceName: 'demo',
      localId: 'decision-draft',
    });
    expect(parseWorkKindShorthand('demo#Bad_Slug')).toBeUndefined();
    expect(parseWorkKindShorthand('demo')).toBeUndefined();
    expect(parseWorkKindShorthand('#draft')).toBeUndefined();
    expect(validateWorkKindSelector('demo#decision-draft')).toBe('demo#decision-draft');
    expect(validateWorkKindSelector('workspace-system/definition/work-kind/decision-draft')).toBe(
      'workspace-system/definition/work-kind/decision-draft',
    );
    for (const bad of ['', '   ', 'demo#Bad_Slug', 'not-a-selector', 42, null]) {
      expect(() => validateWorkKindSelector(bad)).toThrow(/IA-RUNTIME-REQUEST-INVALID/);
    }
  });

  it('delivers identical body and digest via workKind shorthand, canonical seat, and Door, with mixed maturity and basisProvisional standing', () => {
    const { root, taskVerifiedId } = setupRichWorkspace();
    const before = treeDigest(root);
    const db = openDb(root);
    const within = db.resolveScope().token;
    const wkId = 'workspace-system/definition/work-kind/decision-draft';

    const byShorthand = position(db, within, {}, { workKind: 'demo#decision-draft' });
    const byCanonicalOption = position(db, within, {}, { workKind: wkId });
    const bySeat = position(db, within, { seat: wkId });
    const gate = openDoor(root);
    const doorResp = gate.request({ operation: 'position', params: { workKind: 'demo#decision-draft' } });
    expect(doorResp.ok).toBe(true);
    const byDoor = (doorResp as { ok: true; result: PositionOutput }).result;

    // Exact byte-for-byte parity across shorthand, canonical option, direct seat, and Door.
    expect(JSON.stringify(byShorthand.body)).toBe(JSON.stringify(bySeat.body));
    expect(JSON.stringify(byCanonicalOption.body)).toBe(JSON.stringify(bySeat.body));
    expect(JSON.stringify(byDoor.body)).toBe(JSON.stringify(bySeat.body));
    expect(byShorthand.digest).toBe(bySeat.digest);
    expect(byDoor.digest).toBe(bySeat.digest);

    const ctx = byShorthand.body.workContext!;
    expect(ctx).toBeDefined();
    expect(ctx.workKind).toMatchObject({
      identity: wkId,
      ownerWorkspace: 'workspace-system/definition/workspace/demo',
      workspaceName: 'demo',
      localId: 'decision-draft',
      shorthand: 'demo#decision-draft',
      retired: false,
    });
    expect(ctx.readOnlyNotice).toBe('packet-reads-only-no-delivery-recorded');
    expect(ctx.keeps).toEqual({ words: ['decision'], refs: [], sources: ['.ia/src/decisions @authored'] });
    expect(ctx.delivery).toEqual({
      kind: 'words',
      words: ['decision'],
      destination: '.ia/src/decisions/',
      acceptance: 'Decision captures context, choice and trade-offs.',
    });
    expect(ctx.authority).toMatchObject({
      mandates: ['agent-system/policy/mandate/demo-mandate'],
      allowedMoves: ['Observation', 'Synthesis', 'Verification'],
      excludedWords: ['mandate'],
      covers: ['.ia/src/'],
    });
    expect(ctx.capability).toEqual({ availability: 'unbound', cells: [] });

    const byId = new Map(ctx.knowledge.resolved.map((item) => [item.identity, item]));
    expect(byId.get('governance-system/governance/law/demo-rule')).toMatchObject({
      word: 'law',
      via: 'read-ref',
      basisProvisional: false,
    });
    expect('maturity' in byId.get('governance-system/governance/law/demo-rule')!).toBe(false);
    expect(byId.get('work-system/definition/decision/dec-made')).toMatchObject({
      word: 'decision',
      via: 'reads-word',
      maturity: 'ratified',
      basisProvisional: false,
    });
    expect(byId.get('work-system/definition/decision/dec-draft')).toMatchObject({
      word: 'decision',
      via: 'reads-word',
      maturity: 'provisional',
      basisProvisional: true,
    });
    expect(byId.get('work-system/contract/spec/spec-clean')).toMatchObject({
      word: 'spec',
      via: 'reads-word',
      maturity: 'ratified',
      basisProvisional: false,
    });
    expect(byId.get('work-system/contract/spec/spec-on-provisional')).toMatchObject({
      word: 'spec',
      via: 'reads-word',
      maturity: 'ratified',
      basisProvisional: true,
    });
    expect(byId.get('work-system/definition/task/task-unverified')).toMatchObject({
      word: 'task',
      via: 'reads-word',
      maturity: 'provisional',
      basisProvisional: true,
    });
    expect(byId.get(taskVerifiedId)).toMatchObject({
      word: 'task',
      via: 'reads-word',
      maturity: 'ratified',
      basisProvisional: false,
    });
    expect(ctx.knowledge.truncated).toBe(false);
    expect(ctx.knowledge.omittedCount).toBe(0);
    expect(ctx.knowledge.unresolvedRefs).toEqual([]);

    // Non-work-kind seats strictly omit workContext.
    const wsPos = position(db, within);
    expect('workContext' in wsPos.body).toBe(false);

    // Strictly read-only: zero filesystem writes or edits.
    expect(treeDigest(root)).toBe(before);
  });

  it('narrows reads by read-sources, projects artifact delivery, and bounds truncation deterministically', () => {
    const { root } = setupRichWorkspace();
    const db = openDb(root);
    const within = db.resolveScope().token;

    const review = position(db, within, {}, { workKind: 'demo#active-spec-review' });
    const ctx = review.body.workContext!;
    expect(ctx.delivery).toEqual({
      kind: 'artifact',
      artifactType: 'markdown review note',
      artifactSet: 'taxonomy/definition/artifact-set/product-definition',
      destination: 'docs/reviews/',
      acceptance: 'Review note cites each active specification.',
    });
    expect(ctx.knowledge.resolved.map((i) => i.identity)).toEqual(['work-system/contract/spec/active-one']);
    expect(ctx.knowledge.resolved[0]?.via).toBe('read-source');

    // Explicit limit triggers deterministic truncation & omittedCount.
    const wk = projectWorkKind(db, 'workspace-system/definition/work-kind/decision-draft', within)!;
    const bounded = buildSeatedWorkContext(db, within, wk, review.body.key, 2);
    expect(bounded.knowledge.resolved).toHaveLength(2);
    expect(bounded.knowledge.truncated).toBe(true);
    expect(bounded.knowledge.omittedCount).toBeGreaterThan(0);
  });

  it('refuses simultaneous seat and workKind, enforces PT5 narrowed-scope concealment, omits band-0, and fails closed on invalid-revision', () => {
    const { root } = setupRichWorkspace();
    const db = openDb(root);
    const full = db.resolveScope().token;
    const wkId = 'workspace-system/definition/work-kind/decision-draft';

    // Simultaneous seat + workKind refuses cleanly.
    expect(() => position(db, full, { seat: wkId }, { workKind: 'demo#decision-draft' })).toThrow(
      expect.objectContaining({ code: 'IA-RUNTIME-REQUEST-INVALID', next: 'ia position' }),
    );
    const gate = openDoor(root);
    expect(
      gate.request({ operation: 'position', params: { seat: wkId, workKind: 'demo#decision-draft' } }),
    ).toMatchObject({
      ok: false,
      code: 'IA-RUNTIME-REQUEST-INVALID',
      next: 'ia position',
    });

    // Narrowed scope omitting the @work-kind gives identical refusal to a nonexistent work kind (PT5: hidden === missing).
    const excludingWk = db.resolveScope({ identities: ['work-system/definition/decision/dec-made'] }).token;
    let hiddenMsg = '';
    let missingMsg = '';
    try {
      resolveWorkKindSeat(db, excludingWk, 'demo#decision-draft');
    } catch (e) {
      hiddenMsg = (e as Error).message;
    }
    try {
      resolveWorkKindSeat(db, excludingWk, 'demo#no-such-kind');
    } catch (e) {
      missingMsg = (e as Error).message;
    }
    expect(hiddenMsg.replace('decision-draft', '<x>')).toBe(missingMsg.replace('no-such-kind', '<x>'));

    // Narrowed scope including owner @workspace + @work-kind + only dec-made conceals dec-draft, puts excluded
    // read-ref in unresolvedRefs, marks authority scopeComplete: false, and reports basisProvisional: 'unknown'.
    const wsId = 'workspace-system/definition/workspace/demo';
    const narrowWithOwner = db.resolveScope({
      identities: [wsId, wkId, 'work-system/definition/decision/dec-made'],
    }).token;
    const narrowPos = position(db, narrowWithOwner, {}, { workKind: 'demo#decision-draft' });
    const narrowCtx = narrowPos.body.workContext!;
    expect(narrowCtx.knowledge.scopeComplete).toBe(false);
    expect(narrowCtx.knowledge.resolved).toEqual([
      expect.objectContaining({
        identity: 'work-system/definition/decision/dec-made',
        via: 'reads-word',
        maturity: 'ratified',
        basisProvisional: 'unknown',
      }),
    ]);
    expect(narrowCtx.knowledge.unresolvedRefs).toEqual(['@law demo-rule']);
    expect(narrowCtx.authority).toEqual({
      scopeComplete: false,
      mandates: [],
      byParticipant: [],
      excludedWords: [],
      covers: [],
      notice: 'not checked in this scope (narrowed scope may omit governing mandates)',
    });
    expect(JSON.stringify(narrowCtx)).not.toContain('dec-draft');

    // Narrowed scope omitting the owner @workspace selects ONLY explicit in-scope read-refs (never arbitrary
    // sibling-workspace records matching reads words).
    const narrowWithoutOwner = db.resolveScope({
      identities: [wkId, 'work-system/definition/decision/dec-made', 'governance-system/governance/law/demo-rule'],
    }).token;
    const noOwnerPos = position(db, narrowWithoutOwner, {}, { workKind: 'demo#decision-draft' });
    expect(noOwnerPos.body.workContext!.knowledge.resolved.map((i) => i.identity)).toEqual([
      'governance-system/governance/law/demo-rule',
    ]);
    expect(noOwnerPos.body.workContext!.knowledge.resolved[0]?.basisProvisional).toBe('unknown');

    // Band-0 runtime @decision is omitted from workContext.
    const runtimePath = '.ia/src/runtime-dec.ia';
    put(
      root,
      runtimePath,
      `#! ia 1.0\n\n@decision runtime-only\n  meaning\n    says "Runtime band decision."\n  work\n    title "Runtime"\n    status open\n  decision\n    question "Runtime?"\n    options ["yes"]\n    decider "Reviewer B"\n    choice "yes"\n    rationale "Test."\n    constraints ["None."]\n    effective-revision "r0"\n`,
    );
    const dbRuntime = openDb(root, { locations: { [runtimePath]: RUNTIME } });
    const rtPos = position(dbRuntime, dbRuntime.resolveScope().token, {}, { workKind: 'demo#decision-draft' });
    expect(rtPos.body.workContext!.knowledge.resolved.some((i) => i.identity.includes('runtime-only'))).toBe(false);

    // Invalid sibling @work-kind triggers fail-closed refusal on workKind option and withholds workContext on direct seat.
    put(
      root,
      '.ia/src/work-kinds.ia',
      `${WORK_KINDS}\n@work-kind broken-sibling\n  meaning\n    says "Broken."\n    answers "Why?"\n  owner\n    workspace @workspace demo\n    local-id Bad_Slug\n  knowledge\n    reads [decision]\n    keeps []\n  delivery\n    words [decision]\n    destination ".ia/src/"\n    acceptance "Never."\n`,
    );
    const brokenDb = openDb(root);
    const brokenWithin = brokenDb.resolveScope().token;
    expect(() => position(brokenDb, brokenWithin, {}, { workKind: 'demo#decision-draft' })).toThrow(
      expect.objectContaining({ code: 'IA-RUNTIME-REQUEST-INVALID', next: 'ia validate' }),
    );
    const directSeat = position(brokenDb, brokenWithin, { seat: wkId });
    expect(directSeat.body.workspacePurpose?.status).toBe('invalid-revision');
    expect(directSeat.body.workContext).toBeUndefined();
  });

  it('reports mandate admission refusal read-only without crashing position', () => {
    const { root } = setupRichWorkspace();
    put(
      root,
      '.ia/src/broken-mandate.ia',
      `#! ia 1.0\n\n@mandate bad-mandate\n  meaning\n    says "Malformed mandate."\n  governance\n    requires "Invalid."\n  authority\n    moves []\n`,
    );
    const db = openDb(root);
    const pos = position(db, db.resolveScope().token, {}, { workKind: 'demo#decision-draft' });
    expect(pos.body.workContext?.authority.admissionRefused).toBe(true);
    expect(pos.body.workContext?.authority.mandates).toEqual([]);
  });

  it('prevents self-ratification across blank/agent-alias evaluators, unowned tasks, and descendant-owned milestones', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', DEMO_WS);
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind task-audit
  meaning
    says "Audit tasks and milestones."
    answers "Which tasks are ratified?"
  owner
    workspace @workspace demo
    local-id task-audit
  knowledge
    reads [task, milestone]
    keeps []
  delivery
    words [task]
    destination ".ia/src/"
    acceptance "Verified."
`,
    );
    put(
      root,
      '.ia/src/work-items.ia',
      `#! ia 1.0

@plan p1
  meaning
    says "Plan."
  work
    title "Plan"
    status open

@milestone m-owned-child
  meaning
    says "Closed milestone whose child task is owned by the milestone evaluator."
  work
    title "Milestone"
    status closed
    plan @plan p1
    owner "Lead A"
    exit "All tasks checked."

@task t-agent-owned
  meaning
    says "Task owned by demo-agent."
  work
    title "Agent owned task"
    status closed
    milestone @milestone m-owned-child
    owner-agent @agent demo-agent

@task t-unowned
  meaning
    says "Unowned closed task."
  work
    title "Unowned task"
    status closed
    milestone @milestone m-owned-child

@task t-child-by-verifier
  meaning
    says "Child task owned by Verifier B."
  work
    title "Child owned by Verifier B"
    status closed
    milestone @milestone m-owned-child
    owner "Verifier B"
`,
    );
    const seed = openDb(root);
    const tAgentId = 'work-system/definition/task/t-agent-owned';
    const tUnownedId = 'work-system/definition/task/t-unowned';
    const mId = 'work-system/definition/milestone/m-owned-child';
    const tAgentDigest = seed.get(tAgentId)!.digest;
    const tUnownedDigest = seed.get(tUnownedId)!.digest;
    const mDigest = seed.get(mId)!.digest;

    const obs = (name: string, subjectRef: string, subjectId: string, digest: string, evaluator: string): string => `
@observation ${name}
  meaning
    says "Observation ${name}."
    answers "What did ${name} observe?"
  evidence
    origin check
    actor "${evaluator || 'Someone'}"
    observed-at "2026-12-29T00:00:00Z"
    captured-at "2026-12-29T00:00:00Z"
    workspace "demo"
    locator "${subjectId}"
    revision "${digest}"
    bundle "local"
    digest "${digest}"
    availability complete
    subject ${subjectRef}
    subject-revision "${digest}"
    verdict success
    evaluator "${evaluator}"
  interpretation
    applies "Check."
    limits "None."
    reason "Test."
    basis verified
  retention
    status active
`;
    // Every self-alias / blank evaluator on t-agent-owned must keep it provisional; unowned stays provisional;
    // milestone evaluated by child task's owner "Verifier B" stays provisional.
    put(
      root,
      '.ia/src/obs.ia',
      [
        '#! ia 1.0',
        obs('obs-blank', '@task t-agent-owned', tAgentId, tAgentDigest, '   '),
        obs('obs-short', '@task t-agent-owned', tAgentId, tAgentDigest, 'demo-agent'),
        obs('obs-ref', '@task t-agent-owned', tAgentId, tAgentDigest, '@agent demo-agent'),
        obs('obs-canon', '@task t-agent-owned', tAgentId, tAgentDigest, 'AGENT-SYSTEM/BINDING/AGENT/DEMO-AGENT '),
        obs('obs-unowned', '@task t-unowned', tUnownedId, tUnownedDigest, 'Verifier B'),
        obs('obs-milestone-child-owner', '@milestone m-owned-child', mId, mDigest, 'Verifier B'),
      ].join('\n'),
    );

    const db = openDb(root);
    const items = new Map(
      position(
        db,
        db.resolveScope().token,
        {},
        { workKind: 'demo#task-audit' },
      ).body.workContext!.knowledge.resolved.map((item) => [item.identity, item]),
    );
    expect(items.get(tAgentId)?.maturity).toBe('provisional');
    expect(items.get(tUnownedId)?.maturity).toBe('provisional');
    expect(items.get(mId)?.maturity).toBe('provisional');

    // Adding an independent evaluator ("Auditor C") ratifies t-agent-owned and m-owned-child.
    put(
      root,
      '.ia/src/obs-independent.ia',
      `#! ia 1.0\n${obs('obs-ind-task', '@task t-agent-owned', tAgentId, tAgentDigest, 'Auditor C')}\n${obs('obs-ind-m', '@milestone m-owned-child', mId, mDigest, 'Auditor C')}`,
    );
    db.refresh();
    const after = new Map(
      position(
        db,
        db.resolveScope().token,
        {},
        { workKind: 'demo#task-audit' },
      ).body.workContext!.knowledge.resolved.map((item) => [item.identity, item]),
    );
    expect(after.get(tAgentId)?.maturity).toBe('ratified');
    expect(after.get(mId)?.maturity).toBe('ratified');
    expect(after.get(tUnownedId)?.maturity).toBe('provisional');
  });

  it('isolates nested workspaces and reports per-participant authority without pooling across participants', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace alpha
  meaning
    says "Parent workspace alpha."
    answers "What does alpha own?"
  purpose
    says "Own top-level alpha decisions."
  composition
    systems [@system agent-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent agent-a

@agent agent-a
  meaning
    says "Participant A."
    answers "Who is agent-a?"
  governance
    applies []

@agent agent-b
  meaning
    says "Participant B."
    answers "Who is agent-b?"
  governance
    applies []

@mandate m-a
  meaning
    says "Restrict agent-a to Observation."
    answers "What may agent-a do?"
  governance
    requires "Observation only."
  authority
    participant @agent agent-a
    moves [Observation]
    scope [@workspace alpha]

@mandate m-b-participant-only
  meaning
    says "Participant-only mandate for agent-b with no scope or covers."
    answers "What may agent-b do?"
  governance
    requires "Synthesis only."
  authority
    participant @agent agent-b
    moves [Synthesis]

@mandate m-shared-ceiling
  meaning
    says "Shared word ceiling."
    answers "Which words may be authored?"
  governance
    requires "Only decisions."
  authority
    words [decision, spec]
    scope [@workspace alpha]
`,
    );
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind alpha-decisions
  meaning
    says "Read alpha decisions only."
    answers "Which decisions?"
  owner
    workspace @workspace alpha
    local-id decisions
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Isolated."
`,
    );
    put(
      root,
      '.ia/src/alpha-dec.ia',
      `#! ia 1.0\n\n@decision alpha-only\n  meaning\n    says "Alpha decision."\n  work\n    title "Alpha"\n    status made\n  decision\n    question "Alpha?"\n    options ["a"]\n    decider "Reviewer"\n    choice "a"\n    rationale "Alpha."\n    constraints ["Alpha."]\n    effective-revision "v1"\n`,
    );
    put(
      root,
      '.ia/src/beta/workspace.ia',
      `#! ia 1.0

@workspace beta
  meaning
    says "Nested workspace beta."
    answers "What does beta own?"
  purpose
    says "Own nested beta decisions."
  composition
    systems [@system agent-system, @system work-system, @system workspace-system]
    sources [".ia/src/beta @authored"]
`,
    );
    put(
      root,
      '.ia/src/beta/beta-dec.ia',
      `#! ia 1.0\n\n@decision beta-secret\n  meaning\n    says "Nested beta decision."\n  work\n    title "Beta"\n    status made\n  decision\n    question "Beta?"\n    options ["b"]\n    decider "Reviewer"\n    choice "b"\n    rationale "Beta."\n    constraints ["Beta."]\n    effective-revision "v1"\n`,
    );

    const db = openDb(root);
    const ctx = position(db, db.resolveScope().token, {}, { workKind: 'alpha#decisions' }).body.workContext!;
    // Alpha must NOT read nested beta's decision!
    expect(ctx.knowledge.resolved.map((i) => i.identity)).toEqual(['work-system/definition/decision/alpha-only']);
    expect(JSON.stringify(ctx)).not.toContain('beta-secret');

    // Authority reports both participants separately (including participant-only m-b-participant-only) PLUS
    // `other agents` bound only by the general mandate `m-shared-ceiling`, without pooling distinct participants.
    expect(ctx.authority.scopeComplete).toBe(true);
    expect(ctx.authority.allowedMoves).toBeUndefined();
    expect(ctx.authority.byParticipant).toEqual([
      expect.objectContaining({
        participant: 'agent-system/binding/agent/agent-a',
        allowedWords: ['decision', 'spec'],
      }),
      expect.objectContaining({
        participant: 'agent-system/binding/agent/agent-b',
        mandates: expect.arrayContaining(['agent-system/policy/mandate/m-b-participant-only']),
        allowedWords: ['decision', 'spec'],
      }),
      expect.objectContaining({
        participant: 'other agents',
        mandates: ['agent-system/policy/mandate/m-shared-ceiling'],
        allowedWords: ['decision', 'spec'],
      }),
    ]);
    // Shared mandate m-shared-ceiling has unrestricted moves -> omitted allowedMoves for both participants.
    expect(ctx.authority.byParticipant[0]?.allowedMoves).toBeUndefined();
    expect(ctx.authority.byParticipant[1]?.allowedMoves).toBeUndefined();

    // When shared mandate is removed, agent-a has [Observation] and agent-b has [Synthesis], never pooled!
    put(
      root,
      '.ia/src/workspace.ia',
      readFileSync(resolve(root, '.ia/src/workspace.ia'), 'utf8').split('@mandate m-shared-ceiling')[0]!,
    );
    db.refresh();
    const ctx2 = position(db, db.resolveScope().token, {}, { workKind: 'alpha#decisions' }).body.workContext!;
    expect(ctx2.authority.allowedMoves).toBeUndefined();
    expect(ctx2.authority.byParticipant).toEqual([
      expect.objectContaining({
        participant: 'agent-system/binding/agent/agent-a',
        allowedMoves: ['Observation'],
      }),
      expect.objectContaining({
        participant: 'agent-system/binding/agent/agent-b',
        allowedMoves: ['Synthesis'],
      }),
    ]);
  });

  it('prioritizes explicit read-refs ahead of truncation cap, reports unmatchedReadSources, and handles cycles + deep chains iteratively', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', DEMO_WS);
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind many-and-cycles
  meaning
    says "Reads many specs plus explicit read-ref and checks cycles."
    answers "Are read-refs preserved?"
  owner
    workspace @workspace demo
    local-id many-and-cycles
  knowledge
    reads [spec]
    read-refs [@decision zz-pinned]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "Done."

@work-kind empty-source
  meaning
    says "Declares a read-source with zero matching records."
    answers "Are unmatched read-sources reported?"
  owner
    workspace @workspace demo
    local-id empty-source
  knowledge
    reads [spec]
    read-sources [".ia/src/nonexistent"]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "Done."
`,
    );
    put(
      root,
      '.ia/src/zz-pinned.ia',
      `#! ia 1.0\n\n@decision zz-pinned\n  meaning\n    says "Pinned read-ref."\n  work\n    title "Pinned"\n    status open\n  decision\n    question "Pinned?"\n    options ["yes"]\n    decider "Reviewer"\n    choice "yes"\n    rationale "Test."\n    constraints ["None."]\n    effective-revision "v1"\n`,
    );
    // Cyclic specs (cyc-a <-> cyc-b, cyc-a -> zz-pinned) plus 70 specs so total > 64 cap.
    const specs: string[] = [
      '#! ia 1.0',
      `@spec cyc-a\n  meaning\n    says "Cycle A."\n  work\n    title "Cycle A"\n    status accepted\n  relationships\n    cites @spec cyc-b\n    cites @decision zz-pinned\n`,
      `@spec cyc-b\n  meaning\n    says "Cycle B."\n  work\n    title "Cycle B"\n    status accepted\n  relationships\n    cites @spec cyc-a\n`,
    ];
    for (let i = 1; i <= 70; i++) {
      const slug = `aa-spec-${String(i).padStart(3, '0')}`;
      specs.push(
        `@spec ${slug}\n  meaning\n    says "Spec ${slug}."\n  work\n    title "${slug}"\n    status accepted\n`,
      );
    }
    put(root, '.ia/src/specs.ia', specs.join('\n'));

    const db = openDb(root);
    const ctx = position(db, db.resolveScope().token, {}, { workKind: 'demo#many-and-cycles' }).body.workContext!;
    // Explicit read-ref `zz-pinned` sorts FIRST and is never dropped by the 64-item truncation cap!
    expect(ctx.knowledge.resolved).toHaveLength(64);
    expect(ctx.knowledge.truncated).toBe(true);
    expect(ctx.knowledge.resolved[0]?.identity).toBe('work-system/definition/decision/zz-pinned');
    expect(ctx.knowledge.resolved[0]?.via).toBe('read-ref');

    // Unmatched read-sources selector is reported explicitly on empty-source.
    const emptyCtx = position(db, db.resolveScope().token, {}, { workKind: 'demo#empty-source' }).body.workContext!;
    expect(emptyCtx.knowledge.resolved).toEqual([]);
    expect(emptyCtx.knowledge.unmatchedReadSources).toEqual(['.ia/src/nonexistent']);

    // Check cycle propagation in a full (untruncated) derivation: BOTH cyc-a and cyc-b are basisProvisional: true.
    const wk = projectWorkKind(db, 'workspace-system/definition/work-kind/many-and-cycles', db.resolveScope().token)!;
    const allItems = new Map(
      buildSeatedWorkContext(
        db,
        db.resolveScope().token,
        wk,
        position(db, db.resolveScope().token).body.key,
        200,
      ).knowledge.resolved.map((i) => [i.identity, i]),
    );
    expect(allItems.get('work-system/contract/spec/cyc-a')?.basisProvisional).toBe(true);
    expect(allItems.get('work-system/contract/spec/cyc-b')?.basisProvisional).toBe(true);

    // Deep chain (1,200 specs chained linearly to zz-pinned) completes cleanly without recursion overflow.
    const chainRoot = makeWorkspace();
    put(chainRoot, '.ia/src/workspace.ia', DEMO_WS);
    put(
      chainRoot,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind deep-chain
  meaning
    says "Reads deep chain."
    answers "Stack safe?"
  owner
    workspace @workspace demo
    local-id deep-chain
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/"
    acceptance "Done."
`,
    );
    put(
      chainRoot,
      '.ia/src/zz-pinned.ia',
      `#! ia 1.0\n\n@decision zz-pinned\n  meaning\n    says "Provisional root."\n  work\n    title "Root"\n    status open\n  decision\n    question "Root?"\n    options ["yes"]\n    decider "Reviewer"\n    choice "yes"\n    rationale "Test."\n    constraints ["None."]\n    effective-revision "v1"\n`,
    );
    const chain: string[] = ['#! ia 1.0'];
    const N = 1200;
    for (let i = 0; i < N; i++) {
      const slug = `c-${String(i).padStart(4, '0')}`;
      const target = i === N - 1 ? '@decision zz-pinned' : `@spec c-${String(i + 1).padStart(4, '0')}`;
      chain.push(
        `@spec ${slug}\n  meaning\n    says "Node ${i}."\n  work\n    title "${slug}"\n    status accepted\n  relationships\n    cites ${target}\n`,
      );
    }
    put(chainRoot, '.ia/src/chain.ia', chain.join('\n'));
    const chainDb = openDb(chainRoot);
    const chainCtx = position(chainDb, chainDb.resolveScope().token, {}, { workKind: 'demo#deep-chain' }).body
      .workContext!;
    expect(chainCtx.knowledge.resolved[0]).toMatchObject({
      identity: 'work-system/contract/spec/c-0000',
      maturity: 'ratified',
      basisProvisional: true,
    });
  });

  it('attaches workContext and declared capability availability when seated on a bound @capability', () => {
    const root = makeWorkspace();
    // Extend local test copy of execution-binding & capability schemas with WIR-7A's `binding.work`/`serves` fields.
    const ebSchemaPath = resolve(root, '.ia/src/systems/agent-composition-system/schemas/execution-binding.schema.ia');
    writeFileSync(
      ebSchemaPath,
      `${readFileSync(ebSchemaPath, 'utf8')}\n    may have binding.work as ref\n    may have binding.workspace as ref\n`,
      'utf8',
    );
    const acsSystemPath = resolve(root, '.ia/src/systems/agent-composition-system/system.ia');
    writeFileSync(
      acsSystemPath,
      readFileSync(acsSystemPath, 'utf8').replace(
        '    use * using *\n',
        '    use * using *\n    supersede * using *\n',
      ),
      'utf8',
    );
    const capSchemaPath = resolve(root, '.ia/src/systems/agent-composition-system/schemas/capability.schema.ia');
    writeFileSync(
      capSchemaPath,
      readFileSync(capSchemaPath, 'utf8')
        .replace('    may have relationships\n', '    may have serves\n    may have relationships\n')
        .concat('\n    may have serves.work-kinds as list of ref\n'),
      'utf8',
    );
    put(root, '.ia/src/workspace.ia', DEMO_WS);
    put(root, '.ia/src/work-kinds.ia', WORK_KINDS);
    put(root, '.ia/src/knowledge.ia', KNOWLEDGE_RECORDS);
    put(
      root,
      '.ia/src/cap-binding.ia',
      `#! ia 1.0

@capability draft-decisions-cap
  meaning
    says "Capability bound to decision-draft."
    answers "How is decision-draft run?"
  serves
    work-kinds [@work-kind decision-draft]
  execution
    effects [none]

@execution-binding draft-decisions-binding
  meaning
    says "Binds decision-draft work kind to draft-decisions-cap."
    answers "What executes decision-draft?"
  binding
    kind work
    implementation local-method
    target @capability draft-decisions-cap
    work @work-kind decision-draft
    workspace @workspace demo
`,
    );

    const db = openDb(root);
    const within = db.resolveScope().token;
    const capId = 'agent-composition-system/definition/capability/draft-decisions-cap';
    const byCap = position(db, within, { seat: capId });
    const byWk = position(db, within, {}, { workKind: 'demo#decision-draft' });

    expect(byCap.body.workKind?.id).toBe('workspace-system/definition/work-kind/decision-draft');
    expect(byCap.body.workspacePurpose?.workspace).toBe('workspace-system/definition/workspace/demo');
    expect(byCap.body.workContext?.capability).toMatchObject({
      availability: 'declared',
      capabilityIdentity: capId,
      bindingIdentity: 'agent-composition-system/binding/execution-binding/draft-decisions-binding',
    });
    expect(JSON.stringify(byCap.body.workContext)).toBe(JSON.stringify(byWk.body.workContext));

    // Superseded capability binding (`b1` -> `cap-1`, `b2` supersedes `b1` -> `cap-2`): `cap-1` receives NO
    // `workContext` while `cap-2` receives `workContext` bound to `cap-2` (`5097191272`).
    put(
      root,
      '.ia/src/cap-binding.ia',
      `#! ia 1.0

@capability draft-decisions-cap
  meaning
    says "Old capability."
    answers "Old?"
  serves
    work-kinds [@work-kind decision-draft]
  execution
    effects [none]

@capability draft-decisions-cap-v2
  meaning
    says "New replacement capability."
    answers "New?"
  serves
    work-kinds [@work-kind decision-draft]
  execution
    effects [none]

@execution-binding draft-decisions-binding
  meaning
    says "Old binding to cap 1."
    answers "Old?"
  binding
    kind work
    implementation local-method
    target @capability draft-decisions-cap
    work @work-kind decision-draft
    workspace @workspace demo

@execution-binding draft-decisions-binding-v2
  meaning
    says "Superseding binding to cap 2."
    answers "New?"
  binding
    kind work
    implementation local-method
    target @capability draft-decisions-cap-v2
    work @work-kind decision-draft
    workspace @workspace demo
  relationships
    supersedes @execution-binding draft-decisions-binding
`,
    );
    db.refresh();
    expect(db.report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    const withinSup = db.resolveScope().token;
    const cap2Id = 'agent-composition-system/definition/capability/draft-decisions-cap-v2';
    expect(position(db, withinSup, { seat: capId }).body.workContext).toBeUndefined();
    const byCap2 = position(db, withinSup, { seat: cap2Id });
    expect(byCap2.body.workContext?.capability).toMatchObject({
      availability: 'declared',
      capabilityIdentity: cap2Id,
      bindingIdentity: 'agent-composition-system/binding/execution-binding/draft-decisions-binding-v2',
    });

    // Conflicting live bindings (`b1` -> `cap-1`, `b2` -> `cap-2`, neither superseding): NEITHER capability gets `workContext`.
    put(
      root,
      '.ia/src/cap-binding.ia',
      readFileSync(resolve(root, '.ia/src/cap-binding.ia'), 'utf8').replace(
        '  relationships\n    supersedes @execution-binding draft-decisions-binding\n',
        '',
      ),
    );
    db.refresh();
    const withinConflict = db.resolveScope().token;
    expect(position(db, withinConflict, { seat: capId }).body.workContext).toBeUndefined();
    expect(position(db, withinConflict, { seat: cap2Id }).body.workContext).toBeUndefined();
  });

  it('handles 60,000-space read-sources linearly, round-3 authority limits, mixed-case shorthand, packet line, and sameActor attribution', () => {
    // 1. Mixed-case workspace shorthand via @inventarch/language parseWorkKindRef (`Demo#decision-draft`).
    expect(parseWorkKindShorthand('Demo#decision-draft')).toEqual({
      workspaceName: 'demo',
      localId: 'decision-draft',
    });

    // 2. CodeQL 5096460331 / 5097191265: 60,000 spaces in `read-sources` with 20 decisions finishes well under 100ms.
    const perfRoot = makeWorkspace();
    put(perfRoot, '.ia/src/workspace.ia', DEMO_WS);
    const hugeSource = `.ia/src/decisions/${' '.repeat(60_000)}x`;
    put(
      perfRoot,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind wide-spaces
  meaning
    says "Reads decisions with huge whitespace run."
    answers "Is read-sources linear time?"
  owner
    workspace @workspace demo
    local-id wide-spaces
  knowledge
    reads [decision]
    read-sources [".ia/src/decisions", "${hugeSource}", ".ia/src/specs-only"]
    keeps []
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Fast."
`,
    );
    for (let i = 0; i < 20; i++) {
      put(
        perfRoot,
        `.ia/src/decisions/d-${i}.ia`,
        `#! ia 1.0\n\n@decision d-${i}\n  meaning\n    says "Decision ${i}."\n  work\n    title "D${i}"\n    status made\n  decision\n    question "Q${i}?"\n    options ["a"]\n    decider "Reviewer"\n    choice "a"\n    rationale "R"\n    constraints ["C"]\n    effective-revision "v1"\n`,
      );
    }
    put(
      perfRoot,
      '.ia/src/specs-only/s-0.ia',
      '#! ia 1.0\n\n@spec s-0\n  meaning\n    says "Spec only."\n  work\n    title "S0"\n    status accepted\n',
    );
    const perfDb = openDb(perfRoot);
    const perfScope = perfDb.resolveScope().token;
    const perfWk = projectWorkKind(perfDb, 'workspace-system/definition/work-kind/wide-spaces', perfScope)!;
    const t0 = Date.now();
    const perfDerived = deriveWorkKindKnowledge(perfDb, perfScope, perfWk);
    const elapsedMs = Date.now() - t0;
    expect(elapsedMs).toBeLessThan(100);
    expect(perfDerived.items).toHaveLength(20);
    // `.ia/src/specs-only` has only @spec while reads=[decision] -> reported in unmatchedReadSources.
    expect(perfDerived.unmatchedReadSources).toContain('.ia/src/specs-only');
    // Also verify a 60,000-tab + `@authored` suffix directly on `deriveWorkKindKnowledge` in linear time.
    const t1 = Date.now();
    const tabDerived = deriveWorkKindKnowledge(perfDb, perfScope, {
      ...perfWk,
      knowledge: {
        ...perfWk.knowledge,
        readSources: [`.ia/src/decisions${'\t'.repeat(60_000)}@authored`],
      },
    });
    expect(Date.now() - t1).toBeLessThan(100);
    expect(tabDerived.items).toHaveLength(20);
    // Mixed-case selector resolves cleanly on position.
    expect(position(perfDb, perfScope, {}, { workKind: 'Demo#wide-spaces' }).body.workKind?.localId).toBe(
      'wide-spaces',
    );

    // 3. Packet guidance line (`5097191245`): real CLI subcommand + delivery AND what the work keeps when done.
    const pkt = renderPacket(perfDb, perfScope, []).packet;
    const wkLine = pkt.lines.find((line) => line.includes('--work-kind'));
    expect(wkLine).toBeDefined();
    expect(wkLine).not.toContain('ia kb --work-kind');
    expect(wkLine).toContain('ia kb search');
    expect(wkLine).toContain('what the work keeps when done');

    // 4. Authority summary (`5097191239`) — ALL 3 rows of Leo's table:
    const makeAuthWs = (mandatesIa: string) => {
      const r = makeWorkspace();
      put(
        r,
        '.ia/src/workspace.ia',
        `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What does demo own?"
  purpose
    says "Own demo decisions."
  composition
    systems [@system agent-system, @system governance-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent demo-agent

@agent demo-agent
  meaning
    says "Demo participant."
    answers "Who acts?"
  governance
    applies []

${mandatesIa}
`,
      );
      put(
        r,
        '.ia/src/work-kinds.ia',
        `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Author architectural decisions for demo."
    answers "How are decisions recorded?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Reviewed."
`,
      );
      const d = openDb(r);
      return position(d, d.resolveScope().token, {}, { workKind: 'demo#decision-draft' }).body.workContext!.authority;
    };

    // Row 1: `demo-agent`: `words [law]`, scope `demo` -> participant's own word limit IS shown!
    const authRow1 = makeAuthWs(`@mandate m-words
  meaning
    says "Restricts demo-agent to law."
    answers "What words?"
  governance
    requires "Law only."
  authority
    participant @agent demo-agent
    words [law]
    scope [@workspace demo]`);
    expect(authRow1.byParticipant).toEqual([
      expect.objectContaining({
        participant: 'agent-system/binding/agent/demo-agent',
        allowedWords: ['law'],
      }),
    ]);
    expect(authRow1.allowedWords).toEqual(['law']);

    // Row 2: `demo-agent`: `moves [Observation]`, `covers [".ia/src/decisions/"]`, no `scope` -> governs delivery path!
    const authRow2 = makeAuthWs(`@mandate m-covers
  meaning
    says "Restricts decisions folder to Observation."
    answers "What moves at decisions?"
  governance
    requires "Observe only."
  authority
    participant @agent demo-agent
    moves [Observation]
    covers [".ia/src/decisions/"]`);
    expect(authRow2.notice).toBeUndefined();
    expect(authRow2.mandates).toEqual(['agent-system/policy/mandate/m-covers']);
    expect(authRow2.byParticipant).toEqual([
      expect.objectContaining({
        participant: 'agent-system/binding/agent/demo-agent',
        allowedMoves: ['Observation'],
        covers: ['.ia/src/decisions/'],
      }),
    ]);

    // Row 3: everyone `moves [Observation]` + `demo-agent` `moves [Synthesis]` -> BOTH named and `other agents` listed!
    const authRow3 = makeAuthWs(`@mandate m-everyone
  meaning
    says "Everyone observes."
    answers "General?"
  governance
    requires "Observe."
  authority
    moves [Observation]
    scope [@workspace demo]

@mandate m-demo
  meaning
    says "Demo agent synthesizes."
    answers "Demo agent?"
  governance
    requires "Synthesize."
  authority
    participant @agent demo-agent
    moves [Synthesis]
    scope [@workspace demo]`);
    expect(authRow3.allowedMoves).toBeUndefined();
    expect(authRow3.byParticipant).toEqual([
      expect.objectContaining({
        participant: 'agent-system/binding/agent/demo-agent',
        allowedMoves: ['Observation', 'Synthesis'],
      }),
      expect.objectContaining({
        participant: 'other agents',
        allowedMoves: ['Observation'],
      }),
    ]);

    // 5. `#454` `sameActor` predicate: distinct agents sharing a leaf segment classify as independent (`ratified`).
    const sameActorRoot = makeWorkspace();
    put(sameActorRoot, '.ia/src/workspace.ia', DEMO_WS);
    put(
      sameActorRoot,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind task-review
  meaning
    says "Inspect task maturity."
    answers "Maturity?"
  owner
    workspace @workspace demo
    local-id task-review
  knowledge
    reads [task]
    keeps []
  delivery
    words [task]
    destination ".ia/src/tasks/"
    acceptance "Done."
`,
    );
    put(
      sameActorRoot,
      '.ia/src/tasks.ia',
      `#! ia 1.0

@agent reviewer
  meaning
    says "Agent system reviewer."
    answers "Who?"
  governance
    applies []

@plan p-sa
  meaning
    says "Plan."
  work
    title "Plan"
    status open

@milestone m-sa
  meaning
    says "Milestone."
  work
    title "Milestone"
    status open
    plan @plan p-sa
    exit "Done."

@task t-cross-agent
  meaning
    says "Owned by agent-system reviewer, evaluated by sales-system reviewer."
  work
    title "Cross agent"
    status closed
    milestone @milestone m-sa
    owner-agent @agent reviewer

@task t-cross-team
  meaning
    says "Owned by acme/platform, evaluated by globex/platform."
  work
    title "Cross team"
    status closed
    milestone @milestone m-sa
    owner "acme/platform"

@task t-self-short
  meaning
    says "Owned by agent-system reviewer, self-evaluated by short name reviewer."
  work
    title "Self short"
    status closed
    milestone @milestone m-sa
    owner-agent @agent reviewer
`,
    );
    const saDb0 = openDb(sameActorRoot);
    const revCrossAgent = saDb0.get('work-system/definition/task/t-cross-agent', {
      within: saDb0.resolveScope().token,
    })!.digest;
    const revCrossTeam = saDb0.get('work-system/definition/task/t-cross-team', {
      within: saDb0.resolveScope().token,
    })!.digest;
    const revSelfShort = saDb0.get('work-system/definition/task/t-self-short', {
      within: saDb0.resolveScope().token,
    })!.digest;
    const makeObs = (
      name: string,
      subjectRef: string,
      subjectId: string,
      digest: string,
      evaluator: string,
    ): string => `
@observation ${name}
  meaning
    says "Observation ${name}."
    answers "What did ${name} observe?"
  evidence
    origin check
    actor "${evaluator}"
    observed-at "2026-12-30T00:00:00Z"
    captured-at "2026-12-30T00:00:00Z"
    workspace "demo"
    locator "${subjectId}"
    revision "${digest}"
    bundle "local"
    digest "${digest}"
    availability complete
    subject ${subjectRef}
    subject-revision "${digest}"
    verdict success
    evaluator "${evaluator}"
  interpretation
    applies "Check."
    limits "None."
    reason "Test."
    basis verified
  retention
    status active
`;
    put(
      sameActorRoot,
      '.ia/src/obs.ia',
      [
        '#! ia 1.0',
        makeObs(
          'obs-cross-agent',
          '@task t-cross-agent',
          'work-system/definition/task/t-cross-agent',
          revCrossAgent,
          'sales-system/binding/agent/reviewer',
        ),
        makeObs(
          'obs-cross-team',
          '@task t-cross-team',
          'work-system/definition/task/t-cross-team',
          revCrossTeam,
          'globex/platform',
        ),
        makeObs(
          'obs-self-short',
          '@task t-self-short',
          'work-system/definition/task/t-self-short',
          revSelfShort,
          'reviewer',
        ),
      ].join('\n'),
    );
    saDb0.refresh();
    const saResolved = new Map(
      position(
        saDb0,
        saDb0.resolveScope().token,
        {},
        { workKind: 'demo#task-review' },
      ).body.workContext!.knowledge.resolved.map((item) => [item.identity, item.maturity]),
    );
    expect(saResolved.get('work-system/definition/task/t-cross-agent')).toBe('ratified');
    expect(saResolved.get('work-system/definition/task/t-cross-team')).toBe('ratified');
    expect(saResolved.get('work-system/definition/task/t-self-short')).toBe('provisional');
  });
});
