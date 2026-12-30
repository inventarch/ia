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
  formatWorkKindShorthand,
  parseWorkKindShorthand,
  position,
  projectWorkKind,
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

    // Narrowed scope including @work-kind + only dec-made conceals dec-draft and puts excluded read-ref in unresolvedRefs.
    const narrow = db.resolveScope({
      identities: [wkId, 'work-system/definition/decision/dec-made'],
    }).token;
    const narrowPos = position(db, narrow, {}, { workKind: 'demo#decision-draft' });
    const narrowCtx = narrowPos.body.workContext!;
    expect(narrowCtx.knowledge.resolved.map((i) => i.identity)).toEqual(['work-system/definition/decision/dec-made']);
    expect(narrowCtx.knowledge.unresolvedRefs).toEqual(['@law demo-rule']);
    expect(JSON.stringify(narrowCtx)).not.toContain('dec-draft');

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
});
