/**
 * WIR-9 `@inventarch/kb` tests (`inventarch/ia#157`): deterministic 3-tier selection precedence
 * (`.ia/knowledge.json` > seated `workKind` > workspace default), >100-file workspace recovery via work-kind
 * derivation, fail-closed `IA-KB-BUDGET-EXCEEDED`, `invalid-revision` gating, PT5 narrowed-scope concealment,
 * `#156`-aligned `maturity` annotations, and `KB_OPERATIONS` `workKind` protocol validation.
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceBytes } from '@inventarch/db';
import {
  canonicalDistributionJson,
  decodeActivationPointer,
  decodeBundleManifest,
  decodeDistributionLock,
  deriveGenerationInputs,
  DISTRIBUTION_ENGINE_VERSION,
  generationDigest,
  installationWorkspace,
  sha256,
} from '@inventarch/db/distribution';
import { LIMITS } from '../src/format.js';
import { captureKnowledge } from '../src/local.js';
import { executeKnowledge, KB_OPERATIONS, parseKnowledgeRequest } from '../src/protocol.js';
import { openKnowledgeView } from '../src/view.js';

vi.mock('@inventarch/db', { spy: true });
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const repoRoot = resolve(import.meta.dirname, '../../..');
const roots: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function put(root: string, relPath: string, text: string): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

/** Collect the repository's current 3.5.0 public systems once and install them into `.ia/distributions/store/`. */
const PUBLIC_SYSTEM_FILES: readonly { readonly path: string; readonly text: string }[] = (() => {
  const systemsRoot = resolve(repoRoot, '.ia/src/systems');
  const sources: { readonly path: string; readonly text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(systemsRoot, full).replaceAll('\\', '/');
      if (/(?:^|\/)(?:node_modules|dist|tests|src|\.git)(?:\/|$)/.test(rel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ia')) {
        sources.push({ path: `.ia/src/systems/${rel}`, text: readFileSync(full, 'utf8') });
      }
    }
  };
  walk(systemsRoot);
  return sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
})();

const PUBLIC_SYSTEM_NAMES = [
  ...new Set(
    PUBLIC_SYSTEM_FILES.map((f) => /^\.ia\/src\/systems\/([^/]+)\//.exec(f.path)?.[1]).filter(
      (n): n is string => n !== undefined,
    ),
  ),
].sort();

function installPublicBase(root: string): void {
  const archive = 'b'.repeat(64);
  const store = `.ia/distributions/store/${archive}`;
  const engine = `^${DISTRIBUTION_ENGINE_VERSION}`;
  const manifest = decodeBundleManifest({
    formatVersion: 1,
    id: 'inventarch/language',
    version: '3.5.0',
    distribution: 'workspace-system/binding/distribution/language-distribution',
    engine,
    language: ['1.0'],
    source: { repository: 'https://example.invalid/ia', commit: 'a'.repeat(40), recipe: 'ustar-v1', epoch: 0 },
    license: 'Apache-2.0',
    description: 'Installed public language 3.5.0 test fixture',
    roots: ['workspace-system/definition/workspace/language-workspace'],
    systems: PUBLIC_SYSTEM_NAMES.map((name) => ({
      name,
      provider: 'inventarch.dev',
      version: '3.5.0',
      path: `.ia/src/systems/${name}`,
    })),
    dependencies: [],
    files: PUBLIC_SYSTEM_FILES.map((file) => ({
      path: file.path,
      bytes: Buffer.byteLength(file.text),
      sha256: sha256(file.text),
      role: 'source' as const,
    })),
  });
  const manifestText = canonicalDistributionJson(manifest);
  const lock = decodeDistributionLock({
    formatVersion: 1,
    engine,
    requests: [{ id: manifest.id, range: '^3.5.0' }],
    packages: [
      {
        id: manifest.id,
        version: manifest.version,
        archive,
        manifest: sha256(manifestText),
        location: `sha256:${archive}`,
        dependencies: [],
      },
    ],
  });
  const bundles = new Map([[manifest.id, { manifest, archiveDigest: archive, manifestDigest: sha256(manifestText) }]]);
  const inputs = deriveGenerationInputs(lock, bundles);
  const workspaceText = installationWorkspace(lock, inputs, bundles)!;
  const generation = generationDigest(lock, inputs, workspaceText);
  const directory = `.ia/distributions/generations/${generation}`;
  put(root, '.ia/distributions.lock.json', canonicalDistributionJson(lock));
  put(
    root,
    '.ia/distributions/active.json',
    canonicalDistributionJson(decodeActivationPointer({ formatVersion: 1, generation, previous: null, counter: 1 })),
  );
  put(root, `${directory}/lock.json`, canonicalDistributionJson(lock));
  put(root, `${directory}/inputs.json`, canonicalDistributionJson(inputs));
  put(root, `${directory}/workspace.ia`, workspaceText);
  put(root, `${store}/distribution.json`, manifestText);
  for (const file of PUBLIC_SYSTEM_FILES) {
    put(root, `${store}/${file.path}`, file.text);
  }
}

const DEMO_WS = `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace for KB work-kind derivation."
    answers "What does demo own?"
  purpose
    says "Own demo specifications and architecture decisions."
  composition
    systems [@system agent-composition-system, @system agent-system, @system authoring-system, @system compliance-system, @system governance-system, @system hook-authoring-system, @system learning-system, @system session-system, @system template-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent demo-agent

@agent demo-agent
  meaning
    says "Demo agent."
    answers "Who operates in demo?"
  governance
    applies []
`;

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ia-kb-wir9-'));
  roots.push(root);
  cpSync(resolve(repoRoot, '.ia/src/floor'), join(root, '.ia/src/floor'), { recursive: true });
  installPublicBase(root);
  put(root, '.ia/src/workspace.ia', DEMO_WS);
  return root;
}

function decisionRecord(name: string, status: 'made' | 'open', source?: string): string {
  return [
    '#! ia 1.0',
    '',
    `@decision ${name}`,
    '  meaning',
    `    says "Decision ${name}."`,
    '  work',
    `    title "${name}"`,
    `    status ${status}`,
    ...(source === undefined ? [] : [`    source "${source}"`]),
    '  decision',
    `    question "Question for ${name}?"`,
    '    options ["a", "b"]',
    '    decider "Reviewer B"',
    '    choice "a"',
    '    rationale "Clear choice."',
    '    constraints ["Bounded."]',
    '    effective-revision "v1"',
    '',
  ].join('\n');
}

describe('WIR-9 KB 3-tier selection precedence and work-kind derivation', () => {
  it('accepts optional workKind across all five KB_OPERATIONS and rejects malformed values', () => {
    for (const op of KB_OPERATIONS) {
      expect(op.inputSchema.properties).toHaveProperty('workKind');
    }
    expect(parseKnowledgeRequest('check', { workKind: 'demo#decision-draft' })).toEqual({
      workKind: 'demo#decision-draft',
    });
    expect(parseKnowledgeRequest('search', { query: 'needle', workKind: 'demo#decision-draft' })).toEqual({
      query: 'needle',
      workKind: 'demo#decision-draft',
    });
    expect(() => parseKnowledgeRequest('check', { workKind: '' })).toThrow();
    expect(() => parseKnowledgeRequest('check', { workKind: 'x'.repeat(1025) })).toThrow();
  });

  it('derives work-kind selection on a >100-file workspace (Tier 2) while Tier 3 refuses and Tier 1 overrides', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Draft architectural decisions."
    answers "How are decisions authored?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Decision is ratified."
`,
    );
    // Create 105 unrelated @spec files (> LIMITS.captureFiles = 100) plus 2 @decision files.
    for (let i = 0; i < 105; i++) {
      const id = `extra-${String(i).padStart(3, '0')}`;
      put(
        root,
        `.ia/src/specs/${id}.ia`,
        `#! ia 1.0\n\n@spec ${id}\n  meaning\n    says "Unrelated spec ${id}."\n  work\n    title "${id}"\n    status draft\n    source "docs/${id}.md"\n`,
      );
      put(root, `docs/${id}.md`, `Unrelated body needle ${id}`);
    }
    put(root, '.ia/src/decisions/dec-ratified.ia', decisionRecord('dec-ratified', 'made', 'docs/dec-ratified.md'));
    put(root, 'docs/dec-ratified.md', 'Ratified decision body needle.');
    put(
      root,
      '.ia/src/decisions/dec-provisional.ia',
      decisionRecord('dec-provisional', 'open', 'docs/dec-provisional.md'),
    );
    put(root, 'docs/dec-provisional.md', 'Provisional decision body needle.');

    // Tier 3 (no selection, no workKind): whole workspace exceeds 100 native files -> refuses capture budget.
    expect(() => captureKnowledge(root)).toThrow('Knowledge selection exceeds capture budget');

    // Tier 2 (workKind supplied, no .ia/knowledge.json): derives only the 2 decisions + workspace/work-kind metadata!
    vi.mocked(readWorkspaceBytes).mockClear();
    const snapshot = captureKnowledge(root, { workKind: 'demo#decision-draft' });
    expect(snapshot.selectionOrigin).toBe('work-kind');
    expect(snapshot.workKind).toBe('workspace-system/definition/work-kind/decision-draft');

    // Unrelated spec bodies were NEVER read from disk.
    const readPaths = vi.mocked(readWorkspaceBytes).mock.calls.map(([, path]) => path);
    expect(readPaths).toContain('docs/dec-ratified.md');
    expect(readPaths).toContain('docs/dec-provisional.md');
    expect(readPaths.some((p) => p.includes('extra-000'))).toBe(false);

    const view = openKnowledgeView(snapshot);
    try {
      const checked = view.check();
      expect(checked).toMatchObject({
        ok: true,
        selectionOrigin: 'work-kind',
        workKind: 'workspace-system/definition/work-kind/decision-draft',
        unavailable: [],
      });

      const search = view.search('decision body needle');
      expect(search.results).toHaveLength(2);
      expect(search.selectionOrigin).toBe('work-kind');
      const byId = new Map(search.results.map((r) => [r.identity, r]));
      expect(byId.get('work-system/definition/decision/dec-ratified')?.maturity).toBe('ratified');
      expect(byId.get('work-system/definition/decision/dec-ratified')?.basisProvisional).toBe(false);
      expect(byId.get('work-system/definition/decision/dec-provisional')?.maturity).toBe('provisional');
      expect(byId.get('work-system/definition/decision/dec-provisional')?.basisProvisional).toBe(true);

      // Searching for unrelated spec body returns empty, reading it refuses IA-KB-UNAVAILABLE.
      expect(view.search('Unrelated body needle').results).toEqual([]);
      expect(() => view.read('work-system/contract/spec/extra-000')).toThrow('Knowledge not available in this scope');

      const readRatified = view.read('work-system/definition/decision/dec-ratified');
      expect(readRatified.maturity).toBe('ratified');
      expect(readRatified.basisProvisional).toBe(false);
      expect(readRatified.selectionOrigin).toBe('work-kind');
      expect(view.resolveCitation(readRatified.citation).identity).toBe('work-system/definition/decision/dec-ratified');
      expect(executeKnowledge(view, 'check', { workKind: 'demo#decision-draft' }).ok).toBe(true);
    } finally {
      view.close();
    }

    // Tier 1 (.ia/knowledge.json) ALWAYS wins even when workKind is supplied!
    const spec0 = 'work-system/contract/spec/extra-000';
    put(
      root,
      '.ia/knowledge.json',
      JSON.stringify({
        format: 'ia.kb.selection.v1',
        sourceId: 'explicit-override',
        records: [spec0],
        resources: ['docs/extra-000.md'],
      }),
    );
    const tier1 = captureKnowledge(root, { workKind: 'demo#decision-draft' });
    expect(tier1.selectionOrigin).toBe('knowledge-json');
    expect(tier1.workKind).toBeUndefined();
    expect(tier1.workKindRequested).toBe(true);
    expect(tier1.records.map((r) => r.identity)).toEqual([spec0]);
    const tier1View = openKnowledgeView(tier1);
    try {
      expect(tier1View.check().selectionOrigin).toBe('knowledge-json');
    } finally {
      tier1View.close();
    }

    // Even when Tier 1 (.ia/knowledge.json) is present, an invalid workKind is refused (never silently ignored).
    expect(() => captureKnowledge(root, { workKind: 'demo#no-such-kind' })).toThrow(
      expect.objectContaining({ code: 'IA-KB-UNAVAILABLE' }),
    );
  });

  it('refuses fail-closed with IA-KB-BUDGET-EXCEEDED when a derived work-kind selection exceeds capture limits', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind huge-specs
  meaning
    says "Reads too many spec files."
    answers "What exceeds capture budget?"
  owner
    workspace @workspace demo
    local-id huge-specs
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Bounded."
`,
    );
    for (let i = 0; i < LIMITS.captureFiles + 2; i++) {
      const id = `spec-${String(i).padStart(3, '0')}`;
      put(
        root,
        `.ia/src/specs/${id}.ia`,
        `#! ia 1.0\n\n@spec ${id}\n  meaning\n    says "Spec ${id}."\n  work\n    title "${id}"\n    status draft\n`,
      );
    }

    let caught: unknown;
    try {
      captureKnowledge(root, { workKind: 'demo#huge-specs' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      code: 'IA-KB-BUDGET-EXCEEDED',
      message: expect.stringContaining('.ia/knowledge.json'),
    });
  });

  it('refuses IA-KB-BUDGET-EXCEEDED when derived native + bound body files exceed LIMITS.captureFiles', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind many-bodies
  meaning
    says "Reads specs with many distinct bound documents."
    answers "Does body count trigger budget refusal?"
  owner
    workspace @workspace demo
    local-id many-bodies
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Bounded."
`,
    );
    // 1 native specs file + workspace.ia + work-kinds.ia = 3 native files, plus 99 distinct body files = 102 > 100.
    const specs: string[] = [];
    for (let i = 0; i < 99; i++) {
      const id = `b-${String(i).padStart(3, '0')}`;
      specs.push(
        `@spec ${id}\n  meaning\n    says "Bound ${id}."\n  work\n    title "${id}"\n    status draft\n    source "docs/${id}.md"\n`,
      );
      put(root, `docs/${id}.md`, `Body ${id}`);
    }
    put(root, '.ia/src/all-specs.ia', `#! ia 1.0\n\n${specs.join('\n')}`);

    let caught: unknown;
    try {
      captureKnowledge(root, { workKind: 'demo#many-bodies' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      code: 'IA-KB-BUDGET-EXCEEDED',
      message: expect.stringContaining('capture file limit'),
    });
  });

  it('enforces fail-closed invalid-revision, PT5 narrowed-scope concealment, and unchanged Tier 3 default', () => {
    const root = makeWorkspace();
    const wkText = `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Draft decisions."
    answers "How?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Accepted."
`;
    put(root, '.ia/src/work-kinds.ia', wkText);
    put(root, '.ia/src/decisions/d1.ia', decisionRecord('d1', 'made'));
    put(root, '.ia/src/decisions/d2.ia', decisionRecord('d2', 'open'));

    // Tier 3 unchanged workspace default (response shapes omit selectionOrigin).
    const tier3 = captureKnowledge(root);
    expect(tier3.selectionOrigin).toBe('workspace-default');
    expect(tier3.workKind).toBeUndefined();
    const tier3View = openKnowledgeView(tier3);
    try {
      expect('selectionOrigin' in tier3View.check()).toBe(false);
    } finally {
      tier3View.close();
    }

    // Narrowed scope (identities) NEVER widens beyond caller's authorized set.
    const wsId = 'workspace-system/definition/workspace/demo';
    const wkId = 'workspace-system/definition/work-kind/decision-draft';
    const d1Id = 'work-system/definition/decision/d1';
    const narrow = captureKnowledge(root, {
      identities: [wsId, wkId, d1Id],
      workKind: 'demo#decision-draft',
    });
    expect(narrow.records.map((r) => r.identity).sort()).toEqual([d1Id, wkId, wsId].sort());

    // Citation captured under workKind fails resolveCitation on Tier 3 with a message mentioning --work-kind.
    const wkSnap = captureKnowledge(root, { workKind: 'demo#decision-draft' });
    const wkView = openKnowledgeView(wkSnap);
    const defaultView = openKnowledgeView(tier3);
    try {
      const cit = wkView.read(d1Id).citation;
      expect(() => defaultView.resolveCitation(cit)).toThrow(/--work-kind/);
    } finally {
      wkView.close();
      defaultView.close();
    }

    // Narrowed scope excluding the @work-kind refuses IA-KB-UNAVAILABLE (hidden === missing).
    expect(() => captureKnowledge(root, { identities: [d1Id], workKind: 'demo#decision-draft' })).toThrow(
      expect.objectContaining({ code: 'IA-KB-UNAVAILABLE' }),
    );

    // Broken sibling @work-kind triggers fail-closed refusal on complete scope.
    put(
      root,
      '.ia/src/work-kinds.ia',
      `${wkText}\n@work-kind bad-sibling\n  meaning\n    says "Bad."\n    answers "Why?"\n  owner\n    workspace @workspace demo\n    local-id Bad_Slug\n  knowledge\n    reads [decision]\n    keeps []\n  delivery\n    words [decision]\n    destination ".ia/src/"\n    acceptance "Never."\n`,
    );
    expect(() => captureKnowledge(root, { workKind: 'demo#decision-draft' })).toThrow(
      expect.objectContaining({ code: 'IA-KB-UNAVAILABLE', message: expect.stringContaining('invalid revision') }),
    );
  });

  it('passes check for valid work kinds with keep-refs, supersedes, and cross-word cites, and isolates nested workspaces', () => {
    const root = makeWorkspace();
    put(
      root,
      '.ia/src/work-kinds.ia',
      `#! ia 1.0

@work-kind legacy-draft
  meaning
    says "Old decision draft."
    answers "Old?"
  owner
    workspace @workspace demo
    local-id legacy-draft
  knowledge
    reads [decision]
    keeps []
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Old."

@work-kind decision-draft
  meaning
    says "Active decision draft superseding legacy and naming keep-refs."
    answers "How?"
  owner
    workspace @workspace demo
    local-id decision-draft
  knowledge
    reads [decision]
    keeps [decision]
    keep-refs [@spec kept-spec]
  delivery
    words [decision]
    destination ".ia/src/decisions/"
    acceptance "Accepted."
  relationships
    supersedes @work-kind legacy-draft
`,
    );
    put(
      root,
      '.ia/src/specs/kept-spec.ia',
      `#! ia 1.0\n\n@spec kept-spec\n  meaning\n    says "Spec cited by decision and keep-refs."\n  work\n    title "Kept spec"\n    status accepted\n`,
    );
    put(
      root,
      '.ia/src/decisions/dec-citing-spec.ia',
      `${decisionRecord('dec-citing-spec', 'made')}  relationships\n    cites @spec kept-spec\n`,
    );
    // Add nested workspace `beta` with 105 decisions under `.ia/src/beta` — must NOT pollute `demo#decision-draft`!
    put(
      root,
      '.ia/src/beta/workspace.ia',
      `#! ia 1.0\n\n@workspace beta\n  meaning\n    says "Nested beta workspace."\n    answers "What does beta own?"\n  purpose\n    says "Own nested beta records."\n  composition\n    systems [@system agent-system, @system work-system, @system workspace-system]\n    sources [".ia/src/beta @authored"]\n`,
    );
    for (let i = 0; i < 105; i++) {
      const slug = `beta-dec-${String(i).padStart(3, '0')}`;
      put(root, `.ia/src/beta/decisions/${slug}.ia`, decisionRecord(slug, 'made'));
    }

    const snap = captureKnowledge(root, { workKind: 'demo#decision-draft' });
    const view = openKnowledgeView(snap);
    try {
      const checked = view.check();
      expect(checked.ok).toBe(true);
      expect(checked.unavailable).toEqual([]);
      expect(snap.records.some((r) => r.identity.includes('beta-dec'))).toBe(false);
    } finally {
      view.close();
    }
  });
});
