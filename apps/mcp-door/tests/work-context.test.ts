/**
 * WIR-9 MCP Door tests (`inventarch/ia#157`): `ia_position` `workKind` + `body.workContext` parity with runtime
 * `position()`, `ia_kb_{check,search,read,resolve,traverse}` `workKind` 3-tier precedence + >100-file workspace +
 * `IA-KB-BUDGET-EXCEEDED`, narrowed `ia_scope` PT5 concealment (never widening), fail-closed `invalid-revision`,
 * `initialize` instructions, and `readOnlyHint: true` preservation across all 17 read tools.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { Door, openDatabase, position } from '@inventarch/runtime';
import { knowledgeTool } from '../src/kb.js';
import { Protocol, PROTOCOL_VERSION } from '../src/protocol.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const repoRoot = resolve(import.meta.dirname, '../../..');
const roots: string[] = [];
const servers: Protocol[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function put(root: string, relPath: string, text: string): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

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
    says "Demo MCP workspace."
    answers "What does demo own?"
  purpose
    says "Own demo architecture decisions."
  composition
    systems [@system agent-composition-system, @system agent-system, @system authoring-system, @system compliance-system, @system governance-system, @system hook-authoring-system, @system learning-system, @system session-system, @system template-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent demo-agent

@agent demo-agent
  meaning
    says "Demo agent."
    answers "Who acts in demo?"
  governance
    applies []

@mandate demo-mandate
  meaning
    says "Demo mandate."
    answers "What moves are allowed?"
  governance
    requires "Never claim host permissions from this mandate."
  authority
    participant @agent demo-agent
    moves [Observation, Verification, Synthesis]
    scope [@workspace demo]
`;

function createInstalledWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ia-mcp-wir9-'));
  roots.push(root);
  cpSync(resolve(repoRoot, '.ia/src/floor'), join(root, '.ia/src/floor'), { recursive: true });
  installPublicBase(root);
  put(root, '.ia/src/workspace.ia', DEMO_WS);
  put(
    root,
    '.ia/src/work-kinds.ia',
    `#! ia 1.0

@work-kind decision-draft
  meaning
    says "Draft architectural decisions for demo."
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
    acceptance "Decision captures context, choice and trade-offs."

@work-kind all-specs
  meaning
    says "Reads all specs."
    answers "When does derived budget refuse?"
  owner
    workspace @workspace demo
    local-id all-specs
  knowledge
    reads [spec]
    keeps []
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Bounded."
`,
  );
  put(
    root,
    '.ia/src/decisions/dec-made.ia',
    `#! ia 1.0\n\n@decision dec-made\n  meaning\n    says "Ratified MCP decision."\n  work\n    title "Made"\n    status made\n    source "docs/dec-made.md"\n  decision\n    question "Which option?"\n    options ["a", "b"]\n    decider "Reviewer B"\n    choice "a"\n    rationale "Clear."\n    constraints ["Bounded."]\n    effective-revision "v1"\n`,
  );
  put(root, 'docs/dec-made.md', 'MCP ratified decision needle.');
  put(
    root,
    '.ia/src/decisions/dec-draft.ia',
    `#! ia 1.0\n\n@decision dec-draft\n  meaning\n    says "Provisional MCP decision."\n  work\n    title "Draft"\n    status open\n    source "docs/dec-draft.md"\n  decision\n    question "Which draft?"\n    options ["a", "b"]\n    decider "Reviewer B"\n    choice "pending"\n    rationale "Open."\n    constraints ["Bounded."]\n    effective-revision "pending"\n`,
  );
  put(root, 'docs/dec-draft.md', 'MCP provisional decision needle.');
  return root;
}

function startServer(root: string) {
  const server = new Protocol(root);
  servers.push(server);
  const init = server.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'wir9-test', version: '1' } },
  });
  server.request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  let id = 2;
  const call = (name: string, args: unknown = {}) =>
    server.request({
      jsonrpc: '2.0',
      id: id++,
      method: 'tools/call',
      params: { name, arguments: args },
    })?.result as {
      isError: boolean;
      structuredContent: Record<string, any>;
      content: { text: string }[];
    };
  const listTools = () =>
    (
      server.request({ jsonrpc: '2.0', id: id++, method: 'tools/list', params: {} })?.result as {
        tools: {
          name: string;
          annotations: { readOnlyHint: boolean };
          inputSchema: { properties: Record<string, unknown> };
        }[];
      }
    ).tools;
  return { server, init, call, listTools };
}

describe('WIR-9 MCP Door seated work-kind parity', () => {
  it('advertises workKind on ia_position and ia_kb_* while keeping readOnlyHint: true and updated instructions', () => {
    const root = createInstalledWorkspace();
    const { init, listTools } = startServer(root);
    const instructions = (init?.result as { instructions: string }).instructions;
    expect(instructions).toContain('work kind');
    expect(instructions).toContain('provisional vs ratified');

    const tools = listTools();
    expect(tools).toHaveLength(20);
    expect(tools.slice(0, 17).every((t) => t.annotations.readOnlyHint)).toBe(true);
    for (const name of [
      'ia_position',
      'ia_kb_check',
      'ia_kb_search',
      'ia_kb_read',
      'ia_kb_resolve',
      'ia_kb_traverse',
    ]) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.annotations.readOnlyHint, name).toBe(true);
      expect(tool.inputSchema.properties, name).toHaveProperty('workKind');
    }
  });

  it('serves ia_position with workKind byte-for-byte identical to runtime position() and respects narrowed ia_scope', () => {
    const root = createInstalledWorkspace();
    const { call } = startServer(root);
    const db = openDatabase(root, { cache: false });
    try {
      const posRes = call('ia_position', { workKind: 'demo#decision-draft' });
      expect(posRes.isError).toBe(false);
      expect(posRes.content[0]!.text).toBe(
        JSON.stringify({
          ok: true,
          result: position(db, db.resolveScope().token, {}, { workKind: 'demo#decision-draft' }),
        }),
      );
      expect(posRes.structuredContent['result'].body.workContext).toMatchObject({
        readOnlyNotice: 'packet-reads-only-no-delivery-recorded',
        capability: { availability: 'unbound', cells: [] },
      });

      // Narrowed ia_scope concealing dec-draft hides it from workContext; including wsId lets reads-word resolve dec-made.
      const wsId = 'workspace-system/definition/workspace/demo';
      const wkId = 'workspace-system/definition/work-kind/decision-draft';
      const decMade = 'work-system/definition/decision/dec-made';
      const within = call('ia_scope', { identities: [wsId, wkId, decMade] }).structuredContent['result'].token;
      const narrowPos = call('ia_position', { within, workKind: 'demo#decision-draft' });
      expect(narrowPos.isError).toBe(false);
      expect(
        narrowPos.structuredContent['result'].body.workContext.knowledge.resolved.map(
          (r: { identity: string }) => r.identity,
        ),
      ).toEqual([decMade]);
      expect(narrowPos.structuredContent['result'].body.workContext.authority.scopeComplete).toBe(false);
      expect(JSON.stringify(narrowPos.structuredContent)).not.toContain('dec-draft');

      // Omitting wsId from narrowed scope resolves zero reads-word records (no sibling-workspace leakage).
      const withinNoWs = call('ia_scope', { identities: [wkId, decMade] }).structuredContent['result'].token;
      const narrowNoWs = call('ia_position', { within: withinNoWs, workKind: 'demo#decision-draft' });
      expect(narrowNoWs.isError).toBe(false);
      expect(narrowNoWs.structuredContent['result'].body.workContext.knowledge.resolved).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('serves ia_kb_* with workKind on a >100-file workspace, enforces scope narrowing, budget refusal, and Tier 1 override', () => {
    const root = createInstalledWorkspace();
    for (let i = 0; i < 105; i++) {
      const id = `bulk-${String(i).padStart(3, '0')}`;
      put(
        root,
        `.ia/src/specs/${id}.ia`,
        `#! ia 1.0\n\n@spec ${id}\n  meaning\n    says "Bulk ${id}."\n  work\n    title "${id}"\n    status draft\n    source "docs/${id}.md"\n`,
      );
      put(root, `docs/${id}.md`, `Bulk doc ${id}`);
    }

    const { call } = startServer(root);
    const wkId = 'workspace-system/definition/work-kind/decision-draft';
    const decMade = 'work-system/definition/decision/dec-made';
    const decDraft = 'work-system/definition/decision/dec-draft';

    // Tier 2 succeeds on the 105+ file workspace.
    const checked = call('ia_kb_check', { workKind: 'demo#decision-draft' });
    expect(checked.isError).toBe(false);
    expect(checked.structuredContent['value']).toMatchObject({
      ok: true,
      selectionOrigin: 'work-kind',
      workKind: wkId,
    });

    const searched = call('ia_kb_search', { query: 'decision needle', workKind: 'demo#decision-draft' });
    expect(searched.isError).toBe(false);
    expect(searched.structuredContent['value'].results).toHaveLength(2);

    const readMade = call('ia_kb_read', { locator: decMade, workKind: 'demo#decision-draft' });
    expect(readMade.isError).toBe(false);
    expect(readMade.structuredContent['value'].maturity).toBe('ratified');

    const resolved = call('ia_kb_resolve', {
      citation: readMade.structuredContent['value'].citation,
      workKind: 'demo#decision-draft',
    });
    expect(resolved.isError).toBe(false);

    // Narrowed ia_scope token NEVER widens: excluding dec-draft hides it from ia_kb_search and ia_kb_read!
    const wsId = 'workspace-system/definition/workspace/demo';
    const within = call('ia_scope', { identities: [wsId, wkId, decMade] }).structuredContent['result'].token;
    const narrowSearch = call('ia_kb_search', {
      within,
      query: 'provisional decision needle',
      workKind: 'demo#decision-draft',
    });
    expect(narrowSearch.isError).toBe(false);
    expect(narrowSearch.structuredContent['value'].results).toEqual([]);
    const narrowDenied = call('ia_kb_read', { within, locator: decDraft, workKind: 'demo#decision-draft' });
    expect(narrowDenied.isError).toBe(true);
    expect(narrowDenied.structuredContent['error']).toMatchObject({ code: 'IA-KB-UNAVAILABLE' });

    // Narrowed scope excluding the @work-kind itself refuses IA-KB-UNAVAILABLE.
    const noWkToken = call('ia_scope', { identities: [decMade] }).structuredContent['result'].token;
    const noWk = call('ia_kb_check', { within: noWkToken, workKind: 'demo#decision-draft' });
    expect(noWk.isError).toBe(true);
    expect(noWk.structuredContent['error']).toMatchObject({ code: 'IA-KB-UNAVAILABLE' });

    // Derived work-kind exceeding 100 files refuses fail-closed with IA-KB-BUDGET-EXCEEDED.
    const over = call('ia_kb_check', { workKind: 'demo#all-specs' });
    expect(over.isError).toBe(true);
    expect(over.structuredContent['error']).toMatchObject({ code: 'IA-KB-BUDGET-EXCEEDED' });

    // Tier 1 (.ia/knowledge.json) overrides workKind on MCP Door too.
    const bulk0 = 'work-system/contract/spec/bulk-000';
    put(
      root,
      '.ia/knowledge.json',
      JSON.stringify({
        format: 'ia.kb.selection.v1',
        sourceId: 'mcp-override',
        records: [bulk0],
        resources: ['docs/bulk-000.md'],
      }),
    );
    const overridden = call('ia_kb_check', { workKind: 'demo#decision-draft' });
    expect(overridden.isError).toBe(false);
    expect(overridden.structuredContent['value']).toMatchObject({
      ok: true,
      selectionOrigin: 'knowledge-json',
      records: 1,
    });
    // Even with Tier 1 `.ia/knowledge.json`, an unknown workKind refuses cleanly (no double code prefix) and a
    // malformed workKind (`"bad sel"`) returns `IA-KB-INVALID` matching CLI and unconfigured mode (`5097191281`).
    const invalidWithOverride = call('ia_kb_check', { workKind: 'demo#no-such-kind' });
    expect(invalidWithOverride.isError).toBe(true);
    expect(invalidWithOverride.structuredContent['error']).toMatchObject({ code: 'IA-KB-UNAVAILABLE' });
    expect(invalidWithOverride.structuredContent['error'].message).not.toMatch(/^IA-RUNTIME-REQUEST-INVALID:/);

    const malformedWithOverride = call('ia_kb_check', { workKind: 'bad sel' });
    expect(malformedWithOverride.isError).toBe(true);
    expect(malformedWithOverride.structuredContent['error']).toMatchObject({ code: 'IA-KB-INVALID' });
    expect(malformedWithOverride.structuredContent['error'].message).not.toMatch(/^IA-RUNTIME-REQUEST-INVALID:/);
    expect(existsSync(join(root, '.kb'))).toBe(false);
  });

  it('fails closed on whole-workspace ia_kb_* when a sibling @work-kind breaks workspace admission', () => {
    const root = createInstalledWorkspace();
    const wkPath = join(root, '.ia/src/work-kinds.ia');
    writeFileSync(
      wkPath,
      `${readFileSync(wkPath, 'utf8')}\n@work-kind bad-one\n  meaning\n    says "Bad."\n    answers "Why?"\n  owner\n    workspace @workspace demo\n    local-id Bad_Slug\n  knowledge\n    reads [decision]\n    keeps []\n  delivery\n    words [decision]\n    destination ".ia/src/"\n    acceptance "Never."\n`,
      'utf8',
    );
    const { call } = startServer(root);
    const res = call('ia_kb_check', { workKind: 'demo#decision-draft' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent['error']).toMatchObject({
      code: 'IA-KB-UNAVAILABLE',
      message: expect.stringContaining('invalid revision'),
    });

    // Explicit whole-workspace token from ia_scope {} ALSO enforces fail-closed invalid-revision!
    const wholeToken = call('ia_scope', {}).structuredContent['result'].token;
    const resWithWholeToken = call('ia_kb_check', { within: wholeToken, workKind: 'demo#decision-draft' });
    expect(resWithWholeToken.isError).toBe(true);
    expect(resWithWholeToken.structuredContent['error']).toMatchObject({
      code: 'IA-KB-UNAVAILABLE',
      message: expect.stringContaining('invalid revision'),
    });
  });

  it('defers membership record-count budget check to workKind narrowing when no explicit selection exists', () => {
    const root = createInstalledWorkspace();
    for (let i = 0; i < 6; i++) {
      const id = `extra-${i}`;
      put(
        root,
        `.ia/src/specs/${id}.ia`,
        `#! ia 1.0\n\n@spec ${id}\n  meaning\n    says "Extra ${id}."\n  work\n    title "${id}"\n    status draft\n`,
      );
    }
    const door = new Door(root, { cache: false });
    try {
      // Without workKind, a small membership budget (records: 5) refuses IA-KB-SCOPE-LIMIT.
      const refused = knowledgeTool(root, door, 'check', {}, { records: 5, bytes: 20 * 1024 * 1024 });
      expect(refused).toMatchObject({ ok: false, error: { code: 'IA-KB-SCOPE-LIMIT' } });

      // With workKind, narrowing defers to captureKnowledge and succeeds!
      const narrowed = knowledgeTool(
        root,
        door,
        'check',
        { workKind: 'demo#decision-draft' },
        { records: 5, bytes: 20 * 1024 * 1024 },
      );
      expect(narrowed.ok).toBe(true);
    } finally {
      door.close();
    }
  });
});
