import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { open } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  PURPOSE_UNSET_PLACEHOLDER,
  WORK_KINDS_LIMIT,
  entryCount,
  position,
  projectWorkKind,
  projectWorkspacePurpose,
  projectWorkspacesPurpose,
  readBody,
  renderHost,
  renderPacket,
} from '../src/index.js';
import type { PacketCatalogRow } from '../src/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const repoRoot = resolve(import.meta.dirname, '../../..');
const tempDirs: string[] = [];
const handles: Handle[] = [];

afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-runtime-wir4-'));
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

function openDb(root: string, options: Parameters<typeof open>[1] = {}): Handle {
  const db = open(root, { cache: false, ...options });
  handles.push(db);
  return db;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const CATALOG: readonly PacketCatalogRow[] = [
  { command: 'ia position', mode: 'read', move: 'Observation', refuses: 'an unadmitted seat', next: 'ia position' },
];

const ALPHA_ID = 'workspace-system/definition/workspace/alpha';
const BETA_ID = 'workspace-system/definition/workspace/beta';

const ALPHA_WS = `#! ia 1.0

@workspace alpha
  meaning
    says "Alpha language and contracts workspace."
    answers "What does alpha own?"
  purpose
    says "Own language grammar, schema contracts, and compliance rules."
    select-when "A change alters IA syntax, schemas, or validation rules."
    avoid-when "A change only edits hosted UI components."
  composition
    systems [@system workspace-system, @system work-system, @system learning-system, @system governance-system, @system agent-system]
    sources [".ia/src/scopes/alpha @authored"]
    decides ["language-syntax: grammar and schemas", "compliance-rules: admission checks"]
`;

const BETA_WS = `#! ia 1.0

@workspace beta
  meaning
    says "Beta applications workspace."
    answers "What does beta own?"
  purpose
    says "Own web surfaces and hosted APIs."
  composition
    systems [@system workspace-system, @system work-system, @system learning-system, @system agent-system]
    sources [".ia/src/scopes/beta @authored"]
    decides ["web-surfaces: hosted UI and APIs"]
`;

const ALPHA_KIND_A = `@work-kind alpha-author-spec
  meaning
    says "Draft and maintain language specification records."
    answers "How are language specs delivered?"
  owner
    workspace @workspace alpha
    local-id author-spec
  knowledge
    reads [decision, spec]
    keeps [decision]
    read-sources [".ia/src/scopes/alpha @authored"]
  delivery
    words [spec]
    destination ".ia/src/scopes/alpha/specs/"
    acceptance "Spec passes compliance checks and links grounding decisions."
`;

const ALPHA_KIND_LEGACY = `@work-kind alpha-legacy-review
  meaning
    says "Legacy manual review note."
    answers "How were changes reviewed earlier?"
  owner
    workspace @workspace alpha
    local-id legacy-review
  knowledge
    reads [decision]
    keeps []
  delivery
    artifact-type "legacy review note"
    artifact-set @artifact-set decision
    destination "docs/legacy/"
    acceptance "Legacy review recorded."
`;

const ALPHA_KIND_B = `@work-kind alpha-review-change
  meaning
    says "Review proposed language changes against compliance criteria."
    answers "How are language PRs reviewed?"
  owner
    workspace @workspace alpha
    local-id review-change
  knowledge
    reads [spec, decision]
    keeps [observation]
  delivery
    artifact-type "review verdict report"
    artifact-set @artifact-set product-definition
    destination "docs/reviews/"
    acceptance "Every blocking check and trade-off is verified."
  relationships
    supersedes @work-kind alpha-legacy-review
`;

const BETA_KIND_REVIEW = `@work-kind beta-review-change
  meaning
    says "Review hosted application pull requests."
    answers "How are app changes reviewed?"
  owner
    workspace @workspace beta
    local-id review-change
  knowledge
    reads [decision]
    keeps [task]
  delivery
    words [task]
    destination ".ia/src/scopes/beta/tasks/"
    acceptance "Follow-up tasks are tracked."
`;

const BETA_KIND_DESIGN = `@work-kind beta-design-note
  meaning
    says "Author product design notes for UI flows."
    answers "How are UI proposals reviewed?"
  owner
    workspace @workspace beta
    local-id design-note
  knowledge
    reads [spec]
    keeps []
  delivery
    artifact-type "ui design note"
    artifact-set @artifact-set product-definition
    destination "docs/ui/"
    acceptance "Design note passes accessibility review."
`;

describe('WIR-4 runtime shared scoped workspace-purpose projection, position, packet and readBody', () => {
  it('projects multi-workspace checkout deterministically across source-order reversal, keeps swaps and supersession', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/scopes/alpha/workspace.ia', ALPHA_WS);
    put(
      root,
      '.ia/src/scopes/alpha/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_A}\n${ALPHA_KIND_LEGACY}\n${ALPHA_KIND_B}`,
    );
    put(root, '.ia/src/scopes/beta/workspace.ia', BETA_WS);
    put(root, '.ia/src/scopes/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_REVIEW}\n${BETA_KIND_DESIGN}`);

    const db = openDb(root);
    const scope = db.resolveScope().token;

    const all = projectWorkspacesPurpose(db, scope);
    expect(all.map((w) => w.workspace)).toEqual([ALPHA_ID, BETA_ID]);

    const alpha = projectWorkspacePurpose(db, ALPHA_ID, scope)!;
    expect(alpha.status).toBe('ready');
    expect(alpha.scopeComplete).toBe(true);
    expect(alpha.placeholder).toBe(false);
    expect(alpha.purpose).toEqual({
      says: 'Own language grammar, schema contracts, and compliance rules.',
      selectWhen: 'A change alters IA syntax, schemas, or validation rules.',
      avoidWhen: 'A change only edits hosted UI components.',
    });
    expect(alpha.decides).toEqual(['language-syntax: grammar and schemas', 'compliance-rules: admission checks']);
    // Active kinds sorted strictly by localId; retired legacy-review separated into retiredWorkKinds.
    expect(alpha.workKinds.map((k) => k.localId)).toEqual(['author-spec', 'review-change']);
    expect(alpha.workKinds[0]).toMatchObject({
      id: 'workspace-system/definition/work-kind/alpha-author-spec',
      localId: 'author-spec',
      ownerWorkspace: ALPHA_ID,
      shorthand: 'alpha#author-spec',
      knowledge: {
        reads: ['decision', 'spec'],
        keeps: ['decision'],
        readSources: ['.ia/src/scopes/alpha @authored'],
      },
      delivery: { kind: 'words', words: ['spec'] },
      destination: '.ia/src/scopes/alpha/specs/',
      retired: false,
    });
    expect(alpha.workKinds[1]).toMatchObject({
      id: 'workspace-system/definition/work-kind/alpha-review-change',
      localId: 'review-change',
      supersedes: 'workspace-system/definition/work-kind/alpha-legacy-review',
      delivery: {
        kind: 'artifact',
        artifactType: 'review verdict report',
        artifactSet: 'taxonomy/definition/artifact-set/product-definition',
      },
      retired: false,
    });
    expect(alpha.retiredWorkKinds).toHaveLength(1);
    expect(alpha.retiredWorkKinds[0]).toMatchObject({
      id: 'workspace-system/definition/work-kind/alpha-legacy-review',
      localId: 'legacy-review',
      retired: true,
      supersededBy: 'workspace-system/definition/work-kind/alpha-review-change',
    });

    // Shared local-id (`review-change`) coexists cleanly across distinct workspaces.
    const beta = projectWorkspacePurpose(db, BETA_ID, scope)!;
    expect(beta.status).toBe('ready');
    expect(beta.workKinds.map((k) => k.localId)).toEqual(['design-note', 'review-change']);
    expect(beta.workKinds[1]!.shorthand).toBe('beta#review-change');

    // Source-order reversal leaves projected workKinds order and localIds identical.
    const posBefore = position(db, scope, { seat: ALPHA_ID });
    expect(posBefore.body.workspacePurpose?.workKinds.map((k) => k.localId)).toEqual(['author-spec', 'review-change']);

    put(
      root,
      '.ia/src/scopes/alpha/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_B}\n${ALPHA_KIND_A}\n${ALPHA_KIND_LEGACY}`,
    );
    db.refresh();
    const scopeAfterReverse = db.resolveScope().token;
    const alphaReversed = projectWorkspacePurpose(db, ALPHA_ID, scopeAfterReverse)!;
    expect(alphaReversed.workKinds.map((k) => k.localId)).toEqual(['author-spec', 'review-change']);
    expect(alphaReversed.workKinds.map((k) => k.id)).toEqual(alpha.workKinds.map((k) => k.id));

    // Retained-record swap (`keeps [decision]` -> `keeps [observation]`) updates projection and readBody digest.
    const readBefore = readBody(db, 'workspace-system/definition/work-kind/alpha-author-spec', {
      within: scopeAfterReverse,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(readBefore.ok).toBe(true);
    if (!readBefore.ok) return;
    expect(readBefore.body.certified).toBe(false);
    expect(readBefore.body.digest).toBe(sha256(readBefore.body.body));
    expect(readBefore.body.body).toContain('keeps: words [decision]');

    put(
      root,
      '.ia/src/scopes/alpha/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_A.replace('keeps [decision]', 'keeps [observation]')}\n${ALPHA_KIND_LEGACY}\n${ALPHA_KIND_B}`,
    );
    db.refresh();
    const scopeAfterSwap = db.resolveScope().token;
    const swapped = projectWorkKind(db, 'workspace-system/definition/work-kind/alpha-author-spec', scopeAfterSwap)!;
    expect(swapped.knowledge.keeps).toEqual(['observation']);
    const readAfter = readBody(db, 'workspace-system/definition/work-kind/alpha-author-spec', {
      within: scopeAfterSwap,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(readAfter.ok).toBe(true);
    if (!readAfter.ok) return;
    expect(readAfter.body.body).toContain('keeps: words [observation]');
    expect(readAfter.body.digest).not.toBe(readBefore.body.digest);
  });

  it('fails closed on invalid-revision sibling and recovers cleanly once repaired', () => {
    const root = makeWorkspace();
    const brokenSibling = `@work-kind alpha-broken
  meaning
    says "Broken sibling."
    answers "Why?"
  owner
    workspace @workspace alpha
    local-id Bad_Slug
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/scopes/alpha/"
    acceptance "Broken."
`;
    put(root, '.ia/src/scopes/alpha/workspace.ia', ALPHA_WS);
    put(root, '.ia/src/scopes/alpha/work-kinds.ia', `#! ia 1.0\n\n${ALPHA_KIND_A}\n${brokenSibling}`);
    put(root, '.ia/src/scopes/beta/workspace.ia', BETA_WS);
    put(root, '.ia/src/scopes/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_DESIGN}`);

    const db = openDb(root);
    const scope = db.resolveScope().token;

    // Alpha withholds ALL work-kinds (including the valid sibling) on invalid-revision.
    const alphaInvalid = projectWorkspacePurpose(db, ALPHA_ID, scope)!;
    expect(alphaInvalid.status).toBe('invalid-revision');
    expect(alphaInvalid.workKinds).toEqual([]);
    expect(alphaInvalid.retiredWorkKinds).toEqual([]);
    // Every finding is unique (no duplicate header-line + field-line copy of the same error).
    expect(alphaInvalid.invalidFindings?.length).toBeGreaterThanOrEqual(1);
    const findingMessages = alphaInvalid.invalidFindings!.map((f) => `${f.code}\0${f.message}`);
    expect(new Set(findingMessages).size).toBe(findingMessages.length);

    // Direct projectWorkKind, readBody and position --seat on valid sibling all mark status unknown fail-closed.
    const directWk = projectWorkKind(db, 'workspace-system/definition/work-kind/alpha-author-spec', scope)!;
    expect(directWk.status).toBe('unknown');
    expect(directWk.revisionInvalid).toBe(true);
    expect(directWk.retired).toBe(false);
    expect(directWk.scopeComplete).toBe(true);
    const readSiblingInvalid = readBody(db, 'workspace-system/definition/work-kind/alpha-author-spec', {
      within: scope,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(readSiblingInvalid.ok).toBe(true);
    if (readSiblingInvalid.ok) {
      expect(readSiblingInvalid.body.body).toContain('status: unknown (invalid workspace revision)');
      expect(readSiblingInvalid.body.body).not.toContain('status: active');
    }
    const posSiblingInvalid = position(db, scope, { seat: 'workspace-system/definition/work-kind/alpha-author-spec' });
    expect(posSiblingInvalid.body.workKind?.status).toBe('unknown');
    expect(posSiblingInvalid.body.workKind?.revisionInvalid).toBe(true);
    expect(posSiblingInvalid.body.workspacePurpose?.status).toBe('invalid-revision');

    // Position and readBody on alpha also withhold work-kinds.
    const posInvalid = position(db, scope, { seat: ALPHA_ID });
    expect(posInvalid.body.workspacePurpose?.status).toBe('invalid-revision');
    expect(posInvalid.body.workspacePurpose?.workKinds).toEqual([]);
    const readWsInvalid = readBody(db, ALPHA_ID, {
      within: scope,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(readWsInvalid.ok).toBe(true);
    if (readWsInvalid.ok) {
      expect(readWsInvalid.body.body).toContain('status: invalid-revision');
      expect(readWsInvalid.body.body).toContain('work-kinds: withheld');
      expect(readWsInvalid.body.body).not.toContain('author-spec');
    }

    // Sibling workspace beta in its own authored root stays ready and unaffected.
    const betaOk = projectWorkspacePurpose(db, BETA_ID, scope)!;
    expect(betaOk.status).toBe('ready');
    expect(betaOk.workKinds.map((k) => k.localId)).toEqual(['design-note']);

    // Repair broken sibling and refresh -> stale scope throws IA-DB-STALE, fresh scope recovers to ready.
    put(root, '.ia/src/scopes/alpha/work-kinds.ia', `#! ia 1.0\n\n${ALPHA_KIND_A}`);
    db.refresh();
    expect(() => projectWorkspacePurpose(db, ALPHA_ID, scope)).toThrow(/IA-DB-STALE|stale/i);

    const freshScope = db.resolveScope().token;
    const alphaRecovered = projectWorkspacePurpose(db, ALPHA_ID, freshScope)!;
    expect(alphaRecovered.status).toBe('ready');
    expect(alphaRecovered.workKinds.map((k) => k.localId)).toEqual(['author-spec']);
    expect(alphaRecovered.invalidFindings).toBeUndefined();
  });

  it('conceals out-of-scope sibling kinds under narrowed scopes (PT5) and excludes band-0 runtime kinds', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/scopes/alpha/workspace.ia', ALPHA_WS);
    put(
      root,
      '.ia/src/scopes/alpha/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_A}\n${ALPHA_KIND_LEGACY}\n${ALPHA_KIND_B}`,
    );
    put(root, '.ia/src/scopes/beta/workspace.ia', BETA_WS);
    put(root, '.ia/src/scopes/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_DESIGN}`);

    const db = openDb(root);
    const narrowed = db.resolveScope({
      identities: [ALPHA_ID, 'workspace-system/definition/work-kind/alpha-author-spec'],
    }).token;

    const alphaNarrow = projectWorkspacePurpose(db, ALPHA_ID, narrowed)!;
    expect(alphaNarrow.scopeComplete).toBe(false);
    expect(alphaNarrow.invalidFindings).toBeUndefined();
    expect(alphaNarrow.workKinds.map((k) => k.localId)).toEqual(['author-spec']);
    expect(alphaNarrow.retiredWorkKinds).toEqual([]);

    // Out-of-scope workspace and sibling work-kind are completely concealed.
    expect(projectWorkspacePurpose(db, BETA_ID, narrowed)).toBeUndefined();
    expect(projectWorkKind(db, 'workspace-system/definition/work-kind/alpha-review-change', narrowed)).toBeUndefined();

    // readBody returns plain SCOPED_MISS without disclosing hidden sibling path or identity.
    const hiddenRead = readBody(db, 'workspace-system/definition/work-kind/alpha-review-change', {
      within: narrowed,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(hiddenRead).toEqual({
      ok: false,
      code: 'IA-RUNTIME-READ-UNADMITTED',
      message: 'The locator is not in this scope',
    });

    // Position seated directly on the in-scope work-kind returns workKind + workspacePurpose without leaking siblings.
    const posWk = position(db, narrowed, { seat: 'workspace-system/definition/work-kind/alpha-author-spec' });
    expect(posWk.body.workKind?.localId).toBe('author-spec');
    expect(posWk.body.workKind?.scopeComplete).toBe(false);
    expect(posWk.body.workspacePurpose?.workKinds.map((k) => k.localId)).toEqual(['author-spec']);

    // Narrowed readBody and PositionPacket qualify status with fixed non-leaking scope-only text.
    const narrowWsRead = readBody(db, ALPHA_ID, {
      within: narrowed,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(narrowWsRead.ok).toBe(true);
    if (narrowWsRead.ok) {
      expect(narrowWsRead.body.body).toContain('status: ready (this scope only; not checked for errors)');
    }
    const narrowWkRead = readBody(db, 'workspace-system/definition/work-kind/alpha-author-spec', {
      within: narrowed,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(narrowWkRead.ok).toBe(true);
    if (narrowWkRead.ok) {
      expect(narrowWkRead.body.body).toContain('status: active (this scope only; not checked for errors)');
    }
    // Phase-bound narrowed scope token carries identical scope-only qualification.
    const phaseScope = db.resolveScope({ phase: 'act' }).token;
    const phaseWsRead = readBody(db, ALPHA_ID, {
      within: phaseScope,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(phaseWsRead.ok).toBe(true);
    if (phaseWsRead.ok) {
      expect(phaseWsRead.body.body).toContain('status: ready (this scope only; not checked for errors)');
    }

    // Band-0 (runtime placement) @work-kind is omitted from projection, position, and readBody without includeRuntime.
    const rtPath = '.ia/src/scopes/alpha/runtime-kind.ia';
    put(
      root,
      rtPath,
      `#! ia 1.0

@work-kind alpha-runtime-only
  meaning
    says "Runtime band work kind that must never surface."
    answers "Should band 0 surface?"
  owner
    workspace @workspace alpha
    local-id runtime-only
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/scopes/alpha/"
    acceptance "Never."
`,
    );
    const rtDb = openDb(root, {
      locations: {
        [rtPath]: { placement: { kind: 'runtime', band: 0, reach: '' }, provenance: 'runtime' },
      },
    });
    const rtScope = rtDb.resolveScope().token;
    const rtAlpha = projectWorkspacePurpose(rtDb, ALPHA_ID, rtScope)!;
    expect(rtAlpha.workKinds.some((k) => k.localId === 'runtime-only')).toBe(false);
    expect(projectWorkKind(rtDb, 'workspace-system/definition/work-kind/alpha-runtime-only', rtScope)).toBeUndefined();
    const rtRead = readBody(rtDb, 'workspace-system/definition/work-kind/alpha-runtime-only', {
      within: rtScope,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(rtRead).toMatchObject({ ok: false, code: 'IA-RUNTIME-READ-PLACEMENT' });
  });

  it('keeps legacy workspaces byte-identical, omits placeholder from PositionPacket, and renders genuine purpose in packet + host', () => {
    const root = makeWorkspace();
    const baseWs = `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What is demo?"
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`;
    // 1. Legacy workspace without purpose or @work-kind -> omitted from PositionBody, PositionPacket, and plain readBody.
    put(root, '.ia/src/workspace.ia', baseWs);
    const db = openDb(root);
    const s1 = db.resolveScope().token;
    const legacyPos = position(db, s1);
    expect(legacyPos.body.workspacePurpose).toBeUndefined();
    expect(legacyPos.body.workKind).toBeUndefined();
    const legacyPacket = renderPacket(db, s1, CATALOG);
    expect(legacyPacket.packet.purpose).toBeUndefined();
    expect(legacyPacket.packet.workKinds).toBeUndefined();
    const legacyRead = readBody(db, 'workspace-system/definition/workspace/demo', {
      within: s1,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(legacyRead.ok).toBe(true);
    if (legacyRead.ok) expect(legacyRead.body.body).toBe('Demo workspace.');

    // 1b. Bare placeholder (zero work-kinds, as fresh `ia init` writes) keeps PositionBody / K0 / PositionPacket
    // byte-identical with v3.8.1 while projectWorkspacePurpose and readBody still report the placeholder.
    put(
      root,
      '.ia/src/workspace.ia',
      baseWs.replace('  composition\n', `  purpose\n    says "${PURPOSE_UNSET_PLACEHOLDER}"\n  composition\n`),
    );
    db.refresh();
    const s1b = db.resolveScope().token;
    expect(projectWorkspacePurpose(db, 'workspace-system/definition/workspace/demo', s1b)).toMatchObject({
      status: 'placeholder',
      placeholder: true,
    });
    expect(position(db, s1b).body.workspacePurpose).toBeUndefined();
    const phReadOnly = readBody(db, 'workspace-system/definition/workspace/demo', {
      within: s1b,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(phReadOnly.ok).toBe(true);
    if (phReadOnly.ok) expect(phReadOnly.body.body).toContain(`${PURPOSE_UNSET_PLACEHOLDER} (placeholder)`);

    // 2. Placeholder purpose WITH valid work-kinds -> PositionBody surfaces placeholder, PositionPacket and
    // renderHost omit BOTH purpose and workKinds (zero host drift until genuine purpose is authored).
    const demoKind = `#! ia 1.0

@work-kind demo-spec
  meaning
    says "Author demo specifications."
    answers "How are specs written?"
  owner
    workspace @workspace demo
    local-id author-spec
  knowledge
    reads [decision]
    keeps [spec]
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Reviewed by steward."
`;
    put(root, '.ia/src/work-kinds.ia', demoKind);
    db.refresh();
    const s2 = db.resolveScope().token;
    const phPos = position(db, s2);
    expect(phPos.body.workspacePurpose).toMatchObject({ status: 'placeholder', placeholder: true });
    const phPacket = renderPacket(db, s2, CATALOG);
    expect(phPacket.packet.purpose).toBeUndefined();
    expect(phPacket.packet.workKinds).toBeUndefined();
    expect(phPacket.packet.lines).toHaveLength(4);
    expect(legacyPacket.packet.lines).toHaveLength(4);
    const phRendered = renderHost('codex', phPacket.packet, phPacket.digest, phPacket.hostNote, 'repository');
    expect(phRendered.files[0]!.text).not.toContain('## Purpose');
    expect(phRendered.files[0]!.text).not.toContain('## Work kinds');

    // 2b. Missing purpose with valid work-kinds -> PositionPacket also omits both purpose and workKinds.
    put(root, '.ia/src/workspace.ia', baseWs);
    db.refresh();
    const s2b = db.resolveScope().token;
    const noPurposePacket = renderPacket(db, s2b, CATALOG);
    expect(noPurposePacket.packet.purpose).toBeUndefined();
    expect(noPurposePacket.packet.workKinds).toBeUndefined();

    // 3. Genuine purpose + work-kind -> PositionBody, PositionPacket, renderHost and readBody all surface them cleanly.
    put(
      root,
      '.ia/src/workspace.ia',
      baseWs.replace(
        '  composition\n',
        '  purpose\n    says "Own demo specifications and decisions."\n    select-when "Spec changes."\n  composition\n',
      ),
    );
    db.refresh();
    const s3 = db.resolveScope().token;
    const readyPacket = renderPacket(db, s3, CATALOG);
    expect(readyPacket.packet.purpose).toEqual({
      says: 'Own demo specifications and decisions.',
      selectWhen: 'Spec changes.',
    });
    expect(readyPacket.packet.workKinds).toEqual([
      {
        id: 'workspace-system/definition/work-kind/demo-spec',
        localId: 'author-spec',
        transforms: 'Author demo specifications.',
        destination: '.ia/src/specs/',
        reach: 'ia position --seat workspace-system/definition/work-kind/demo-spec',
      },
    ]);
    // +1 purpose, +1 workKind, +1 captured-record tally row for `work-kind`, +1 work-kind guidance line.
    expect(readyPacket.packet.lines).toHaveLength(5);
    expect(readyPacket.packet.lines[4]).toContain('ia position --work-kind');
    expect(entryCount(readyPacket.packet)).toBe(entryCount(legacyPacket.packet) + 4);
    const rendered = renderHost('codex', readyPacket.packet, readyPacket.digest, readyPacket.hostNote, 'repository');
    const entryText = rendered.files[0]!.text;
    expect(entryText).toContain('## Purpose');
    expect(entryText).toContain('Own demo specifications and decisions.');
    expect(entryText).toContain('## Work kinds');
    expect(entryText).toContain('`author-spec`');

    // Narrowed packet marks scopeComplete: false and renders the fixed scope-only note while preserving entryCount.
    const narrowS3 = db.resolveScope({
      identities: ['workspace-system/definition/workspace/demo', 'workspace-system/definition/work-kind/demo-spec'],
    }).token;
    const narrowPacket = renderPacket(db, narrowS3, CATALOG);
    expect(narrowPacket.packet.purpose?.scopeComplete).toBe(false);
    const narrowRendered = renderHost(
      'codex',
      narrowPacket.packet,
      narrowPacket.digest,
      narrowPacket.hostNote,
      'repository',
    );
    expect(narrowRendered.files[0]!.text).toContain('scope: this scope only; not checked for errors');
  });

  it('aligns invalid-revision closure with #448 across system folders, nested refused workspaces, and stray foreign-owner kinds', () => {
    // Case 1: workspace `demo` owns `.ia/src @authored` including `.ia/src/systems/demo/`; broken replacement `new`
    // in `.ia/src/systems/demo/` closes `demo`, reports one finding (no duplicate), and marks `old` status unknown.
    const root1 = makeWorkspace();
    put(
      root1,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What does demo own?"
  purpose
    says "Own demo specifications."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root1,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind demo-old
  meaning
    says "Old demo workflow."
    answers "Old?"
  owner
    workspace @workspace demo
    local-id old-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Old."
`,
    );
    put(
      root1,
      '.ia/src/systems/demo/new.ia',
      `#! ia 1.0

@work-kind demo-new
  meaning
    says "Broken replacement in own system folder."
    answers "New?"
  owner
    workspace @workspace demo
    local-id new-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words []
    destination ".ia/src/specs/"
    acceptance "Broken."
  relationships
    supersedes @work-kind demo-old
`,
    );
    const db1 = openDb(root1);
    const s1 = db1.resolveScope().token;
    const demoId = 'workspace-system/definition/workspace/demo';
    const demoView = projectWorkspacePurpose(db1, demoId, s1)!;
    expect(demoView.status).toBe('invalid-revision');
    expect(demoView.workKinds).toEqual([]);
    expect(demoView.invalidFindings).toHaveLength(1);
    expect(demoView.invalidFindings![0]!.path).toBe('.ia/src/systems/demo/new.ia');
    const oldView = projectWorkKind(db1, 'workspace-system/definition/work-kind/demo-old', s1)!;
    expect(oldView.status).toBe('unknown');
    expect(oldView.revisionInvalid).toBe(true);

    // Case 2: nested workspace `beta` inside `alpha`'s folder fails admission (duplicate purpose); `alpha` stays ready.
    const root2 = makeWorkspace();
    put(
      root2,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace alpha
  meaning
    says "Parent alpha workspace."
    answers "What does alpha own?"
  purpose
    says "Own top-level alpha contracts."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root2,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_A.replace('read-sources [".ia/src/scopes/alpha @authored"]', 'read-sources [".ia/src @authored"]')}`,
    );
    put(
      root2,
      '.ia/src/beta/workspace.ia',
      `#! ia 1.0

@workspace beta
  meaning
    says "Nested beta workspace."
    answers "What does beta own?"
  purpose
    says "First purpose."
  purpose
    says "Duplicate purpose refuses beta."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src/beta @authored"]
`,
    );
    put(root2, '.ia/src/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_DESIGN}`);
    const db2 = openDb(root2);
    const s2 = db2.resolveScope().token;
    const alpha2 = projectWorkspacePurpose(db2, ALPHA_ID, s2)!;
    expect(alpha2.status).toBe('ready');
    expect(alpha2.workKinds.map((k) => k.localId)).toEqual(['author-spec']);
    const beta2 = projectWorkspacePurpose(db2, BETA_ID, s2)!;
    expect(beta2.status).toBe('invalid-revision');
    expect(beta2.workKinds).toEqual([]);

    // Case 3: `stray` names `alpha` as owner but sits in `beta`'s folder -> closes `alpha`, leaves `beta` ready.
    const root3 = makeWorkspace();
    put(root3, '.ia/src/scopes/alpha/workspace.ia', ALPHA_WS);
    put(root3, '.ia/src/scopes/alpha/work-kinds.ia', `#! ia 1.0\n\n${ALPHA_KIND_A}`);
    put(root3, '.ia/src/scopes/beta/workspace.ia', BETA_WS);
    put(root3, '.ia/src/scopes/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_DESIGN}`);
    put(
      root3,
      '.ia/src/scopes/beta/stray.ia',
      `#! ia 1.0

@work-kind alpha-stray
  meaning
    says "Stray work kind placed in beta's folder."
    answers "Where does stray belong?"
  owner
    workspace @workspace alpha
    local-id stray-kind
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/scopes/alpha/"
    acceptance "Belongs in alpha."
`,
    );
    const db3 = openDb(root3);
    const s3 = db3.resolveScope().token;
    const alpha3 = projectWorkspacePurpose(db3, ALPHA_ID, s3)!;
    expect(alpha3.status).toBe('invalid-revision');
    expect(alpha3.workKinds).toEqual([]);
    const alphaDirect = projectWorkKind(db3, 'workspace-system/definition/work-kind/alpha-author-spec', s3)!;
    expect(alphaDirect.status).toBe('unknown');
    expect(alphaDirect.revisionInvalid).toBe(true);
    const beta3 = projectWorkspacePurpose(db3, BETA_ID, s3)!;
    expect(beta3.status).toBe('ready');
    expect(beta3.workKinds.map((k) => k.localId)).toEqual(['design-note']);

    // Case 4 (#5093647644 layout A): refused `beta` in `.ia/src/teams/beta.ia` (sources `.ia/src/teams/beta`) must NOT
    // hijack `.ia/src/teams/new.ia` naming `demo` -> `demo` is `invalid-revision` and `old` is `unknown`.
    const root4 = makeWorkspace();
    put(
      root4,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What does demo own?"
  purpose
    says "Own demo specifications."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root4,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind demo-old
  meaning
    says "Old demo workflow."
    answers "Old?"
  owner
    workspace @workspace demo
    local-id old-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Old."
`,
    );
    put(
      root4,
      '.ia/src/teams/new.ia',
      `#! ia 1.0

@work-kind demo-new
  meaning
    says "Broken replacement in shared teams folder."
    answers "New?"
  owner
    workspace @workspace demo
    local-id new-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words []
    destination ".ia/src/specs/"
    acceptance "Broken."
  relationships
    supersedes @work-kind demo-old
`,
    );
    put(
      root4,
      '.ia/src/teams/beta.ia',
      `#! ia 1.0

@workspace beta
  meaning
    answers "Missing meaning.says refuses beta."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src/teams/beta @authored"]
`,
    );
    const db4 = openDb(root4);
    const s4 = db4.resolveScope().token;
    const demo4 = projectWorkspacePurpose(db4, demoId, s4)!;
    expect(demo4.status).toBe('invalid-revision');
    expect(demo4.workKinds).toEqual([]);
    const old4 = projectWorkKind(db4, 'workspace-system/definition/work-kind/demo-old', s4)!;
    expect(old4.status).toBe('unknown');
    expect(old4.revisionInvalid).toBe(true);
    const old4Read = readBody(db4, 'workspace-system/definition/work-kind/demo-old', {
      within: s4,
      read: (p) => readFileSync(resolve(root4, p)),
    });
    expect(old4Read.ok).toBe(true);
    if (old4Read.ok) expect(old4Read.body.body).toContain('status: unknown (invalid workspace revision)');
    const beta4 = projectWorkspacePurpose(db4, BETA_ID, s4)!;
    expect(beta4.status).toBe('invalid-revision');

    // Case 5 (#5093647644 layout B): refused `beta` in `.ia/src/workspaces/beta.ia` with its kinds in `.ia/src/beta/`
    // attributes those kinds directly to `beta` via `UnadmittedRecord.ownerWorkspace`, keeping healthy parent `alpha` ready.
    const root5 = makeWorkspace();
    put(
      root5,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace alpha
  meaning
    says "Parent alpha workspace."
    answers "What does alpha own?"
  purpose
    says "Own top-level alpha contracts."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root5,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0\n\n${ALPHA_KIND_A.replace('read-sources [".ia/src/scopes/alpha @authored"]', 'read-sources [".ia/src @authored"]')}`,
    );
    put(
      root5,
      '.ia/src/workspaces/beta.ia',
      `#! ia 1.0

@workspace beta
  meaning
    answers "Missing meaning.says refuses beta."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src/beta @authored"]
`,
    );
    put(root5, '.ia/src/beta/work-kinds.ia', `#! ia 1.0\n\n${BETA_KIND_DESIGN}`);
    const db5 = openDb(root5);
    const s5 = db5.resolveScope().token;
    const alpha5 = projectWorkspacePurpose(db5, ALPHA_ID, s5)!;
    expect(alpha5.status).toBe('ready');
    expect(alpha5.workKinds.map((k) => k.localId)).toEqual(['author-spec']);
    const beta5 = projectWorkspacePurpose(db5, BETA_ID, s5)!;
    expect(beta5.status).toBe('invalid-revision');
    expect(beta5.workKinds).toEqual([]);

    // Case 6 (#5095714910 A): `demo` has valid `demo-old`, and a second kind `demo-new` in `demo`'s sources
    // supersedes `demo-old` with mistyped `workspace @workspace demoo` (neither admitted nor in handle.unadmitted).
    // Falls back to `demo`'s folder -> `demo` closes (`invalid-revision` with error) and `demo-old` becomes `unknown`.
    const root6 = makeWorkspace();
    put(
      root6,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What does demo own?"
  purpose
    says "Own demo specifications."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root6,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind demo-old
  meaning
    says "Old demo workflow."
    answers "Old?"
  owner
    workspace @workspace demo
    local-id old-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Old."
`,
    );
    put(
      root6,
      '.ia/src/new-kind.ia',
      `#! ia 1.0

@work-kind demo-new
  meaning
    says "Replacement with mistyped owner workspace."
    answers "New?"
  owner
    workspace @workspace demoo
    local-id new-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "New."
  relationships
    supersedes @work-kind demo-old
`,
    );
    const db6 = openDb(root6);
    const s6 = db6.resolveScope().token;
    const demo6 = projectWorkspacePurpose(db6, demoId, s6)!;
    expect(demo6.status).toBe('invalid-revision');
    expect(demo6.workKinds).toEqual([]);
    expect(demo6.invalidFindings?.length).toBeGreaterThanOrEqual(1);
    expect(demo6.invalidFindings?.some((f) => f.path === '.ia/src/new-kind.ia')).toBe(true);
    const old6 = projectWorkKind(db6, 'workspace-system/definition/work-kind/demo-old', s6)!;
    expect(old6.status).toBe('unknown');
    expect(old6.revisionInvalid).toBe(true);
    const demo6Read = readBody(db6, demoId, {
      within: s6,
      read: (p) => readFileSync(resolve(root6, p)),
    });
    expect(demo6Read.ok).toBe(true);
    if (demo6Read.ok) {
      expect(demo6Read.body.body).toContain('status: invalid-revision');
      expect(demo6Read.body.body).not.toContain('old-flow');
    }
    const old6Read = readBody(db6, 'workspace-system/definition/work-kind/demo-old', {
      within: s6,
      read: (p) => readFileSync(resolve(root6, p)),
    });
    expect(old6Read.ok).toBe(true);
    if (old6Read.ok) {
      expect(old6Read.body.body).toContain('status: unknown (invalid workspace revision)');
      expect(old6Read.body.body).not.toContain('status: active');
    }

    // Case 7 (#5095714910 B): workspace renamed (`demo` -> `demo-renamed`) while its kinds still cite `@workspace demo`.
    // `demo` does not exist -> falls back to folder and closes `demo-renamed` as `invalid-revision` (not `orientation-only`).
    const root7 = makeWorkspace();
    put(
      root7,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace demo-renamed
  meaning
    says "Renamed demo workspace."
    answers "What does demo-renamed own?"
  purpose
    says "Own demo specifications."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(
      root7,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind demo-old
  meaning
    says "Stale owner kind."
    answers "Old?"
  owner
    workspace @workspace demo
    local-id old-flow
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Old."
`,
    );
    const db7 = openDb(root7);
    const s7 = db7.resolveScope().token;
    const renamedId = 'workspace-system/definition/workspace/demo-renamed';
    const renamed7 = projectWorkspacePurpose(db7, renamedId, s7)!;
    expect(renamed7.status).toBe('invalid-revision');
    expect(renamed7.workKinds).toEqual([]);
    expect(renamed7.invalidFindings?.length).toBeGreaterThanOrEqual(1);
    expect(renamed7.invalidFindings?.some((f) => f.path === '.ia/src/work-kinds.ia')).toBe(true);
  });

  it('leaves legacy workspaces without purpose or work-kinds unchanged even when an unrelated source fails to parse', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace legacy
  meaning
    says "Legacy workspace."
    answers "What is legacy?"
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    put(root, '.ia/src/notes.ia', '<<<<<<< HEAD\nplain notes\n=======\nconflict\n>>>>>>> branch\n');
    const db = openDb(root);
    const scope = db.resolveScope().token;
    const pos = position(db, scope);
    expect(pos.body.workspacePurpose).toBeUndefined();
    const readWs = readBody(db, 'workspace-system/definition/workspace/legacy', {
      within: scope,
      read: (p) => readFileSync(resolve(root, p)),
    });
    expect(readWs.ok).toBe(true);
    if (readWs.ok) expect(readWs.body.body).toBe('Legacy workspace.');
  });

  it('bounds displayed workKinds in PositionBody and PositionPacket at WORK_KINDS_LIMIT with exact counts', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace big
  meaning
    says "Large workspace."
    answers "How many kinds?"
  purpose
    says "Own many bounded work kinds."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`,
    );
    const total = WORK_KINDS_LIMIT + 7;
    const records: string[] = ['#! ia 1.0'];
    for (let i = 1; i <= total; i++) {
      const slug = `kind-${String(i).padStart(3, '0')}`;
      records.push(`
@work-kind big-${slug}
  meaning
    says "Transform ${slug}."
    answers "What does ${slug} do?"
  owner
    workspace @workspace big
    local-id ${slug}
  knowledge
    reads [decision]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/out/${slug}/"
    acceptance "Done ${slug}."
`);
    }
    put(root, '.ia/src/work-kinds.ia', records.join('\n'));
    const db = openDb(root);
    const scope = db.resolveScope().token;

    // Shared projection keeps full list; position & packet cap at WORK_KINDS_LIMIT with truncatedWorkKinds.
    const full = projectWorkspacePurpose(db, 'workspace-system/definition/workspace/big', scope)!;
    expect(full.workKinds).toHaveLength(total);
    expect(full.truncatedWorkKinds).toBeUndefined();

    const pos = position(db, scope);
    expect(pos.body.workspacePurpose?.workKinds).toHaveLength(WORK_KINDS_LIMIT);
    expect(pos.body.workspacePurpose?.truncatedWorkKinds).toBe(7);

    const pkt = renderPacket(db, scope, CATALOG);
    expect(pkt.packet.workKinds).toHaveLength(WORK_KINDS_LIMIT);
    expect(pkt.packet.truncatedWorkKinds).toBe(7);
    const hostOut = renderHost('codex', pkt.packet, pkt.digest, pkt.hostNote, 'repository');
    const text = hostOut.files[0]!.text;
    expect(text).toContain(
      `... and 7 more work kinds (${total} total; run \`ia read workspace-system/definition/workspace/big\` for the full list)`,
    );
    expect(hostOut.receipt.entries).toBe(entryCount(pkt.packet));
  });

  it('treats blank purpose.says (advisory warning in #448) as missing-purpose and omits it from PositionPacket', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/workspace.ia',
      `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What is demo?"
  purpose
    says "   "
    select-when "   "
  composition
    systems [@system agent-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
`,
    );
    const db = openDb(root);
    const scope = db.resolveScope().token;
    const projected = projectWorkspacePurpose(db, 'workspace-system/definition/workspace/demo', scope);
    expect(projected).toMatchObject({
      status: 'missing-purpose',
      placeholder: false,
    });
    expect(projected?.purpose).toBeUndefined();
    const packet = renderPacket(db, scope, CATALOG);
    expect(packet.packet.purpose).toBeUndefined();
  });
});
