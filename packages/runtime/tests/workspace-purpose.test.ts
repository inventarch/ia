import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { open } from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  PURPOSE_UNSET_PLACEHOLDER,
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
    expect(alphaInvalid.invalidFindings?.length).toBeGreaterThanOrEqual(1);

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
    expect(posWk.body.workspacePurpose?.workKinds.map((k) => k.localId)).toEqual(['author-spec']);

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

    // 2. Placeholder purpose -> PositionBody surfaces placeholder status, PositionPacket omits purpose (zero host drift).
    put(
      root,
      '.ia/src/workspace.ia',
      baseWs.replace('  composition\n', `  purpose\n    says "${PURPOSE_UNSET_PLACEHOLDER}"\n  composition\n`),
    );
    db.refresh();
    const s2 = db.resolveScope().token;
    const phPos = position(db, s2);
    expect(phPos.body.workspacePurpose).toMatchObject({ status: 'placeholder', placeholder: true });
    const phPacket = renderPacket(db, s2, CATALOG);
    expect(phPacket.packet.purpose).toBeUndefined();
    expect(phPacket.packet.workKinds).toBeUndefined();

    // 3. Genuine purpose + work-kind -> PositionBody, PositionPacket, renderHost and readBody all surface them cleanly.
    put(
      root,
      '.ia/src/workspace.ia',
      baseWs.replace(
        '  composition\n',
        '  purpose\n    says "Own demo specifications and decisions."\n    select-when "Spec changes."\n  composition\n',
      ),
    );
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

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
`,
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
    // +1 purpose, +1 workKind, +1 captured-record tally row for `work-kind`.
    expect(entryCount(readyPacket.packet)).toBe(entryCount(legacyPacket.packet) + 3);
    const rendered = renderHost('codex', readyPacket.packet, readyPacket.digest, readyPacket.hostNote, 'repository');
    const entryText = rendered.files[0]!.text;
    expect(entryText).toContain('## Purpose');
    expect(entryText).toContain('Own demo specifications and decisions.');
    expect(entryText).toContain('## Work kinds');
    expect(entryText).toContain('`author-spec`');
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
