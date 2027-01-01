/**
 * MCP door `ia_resolve_intent` integration suite (`inventarch/ia#446`).
 *
 * Verifies:
 * - Read-only tool annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).
 * - Works both from an initialized workspace and from a plain folder (no `.ia/src`) across `<IA home>/workspace-locations.json`.
 * - Defaults to suggestion-only mode (`autoSelectEnabled: false`): inferred queries return `ask` (`step: 'suggestion-only'`)
 *   while explicit `workspace#local-id` and confirmed personal aliases resolve directly.
 * - Zero writes under `<IA home>` (no session logs, no task pins, no mutations to workspace files).
 * - Hidden/mandate-denied workspaces yield bit-identical responses (zero existence oracle).
 * - Trace observer receives only SHA-256 request digest and aggregate counts (zero raw query text or card prose).
 * - Invalid arguments and oversized text (`> REQUEST_TEXT_LIMIT`) refuse cleanly with `IA-RUNTIME-REQUEST-INVALID`.
 */
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readInputs } from '@inventarch/db';
import { stableSerialize } from '@inventarch/graph';
import { REQUEST_TEXT_LIMIT } from '@inventarch/runtime';
import { REGISTRY_FILE, registerWorkspace } from '@inventarch/runtime/method';
import { ALIAS_STORE_FILE, approveAliasFile, loadRegisteredCards } from '@inventarch/runtime/resolver';
import type { IntentTraceEvent } from '@inventarch/runtime/resolver';
import { Protocol, PROTOCOL_VERSION } from '../src/protocol.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

let dir: string;
const instances: Protocol[] = [];

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ia-mcp-resolver-')));
});
afterEach(() => {
  for (const instance of instances.splice(0)) instance.close();
  rmSync(dir, { recursive: true, force: true });
});

function buildWorkspace(name: string, authoredIa: string): string {
  const root = join(dir, name);
  const vendor = join(root, 'vendor', 'foundation');
  cpSync(resolve(REPO_ROOT, 'examples/conformance/native'), join(vendor, '.ia', 'src'), { recursive: true });
  cpSync(resolve(REPO_ROOT, '.ia/src/floor'), join(vendor, '.ia', 'src', 'floor'), { recursive: true });
  cpSync(
    resolve(REPO_ROOT, '.ia/src/systems/workspace-system/system.ia'),
    join(vendor, '.ia', 'src', 'systems', 'workspace-system', 'system.ia'),
  );
  cpSync(
    resolve(REPO_ROOT, '.ia/src/systems/workspace-system/schemas'),
    join(vendor, '.ia', 'src', 'systems', 'workspace-system', 'schemas'),
    { recursive: true },
  );
  const pinned = readInputs(vendor, { adopted: [] })
    .sources.filter((source) => !source.path.startsWith('.ia/src/floor/'))
    .map(({ path, text }) => ({ path, text }));
  const revision = createHash('sha256').update(stableSerialize(pinned)).digest('hex');
  mkdirSync(join(root, '.ia', 'src'), { recursive: true });
  writeFileSync(
    join(root, '.ia', 'workspace.json'),
    JSON.stringify({ version: 1, adopted: [{ id: 'foundation', path: 'vendor/foundation', revision }] }),
  );
  writeFileSync(join(root, '.ia', 'src', 'workspace.ia'), authoredIa);
  return root;
}

function snapshotTree(at: string): Record<string, string> {
  if (!existsSync(at)) return {};
  return Object.fromEntries(
    readdirSync(at, { recursive: true, withFileTypes: true }).map((entry) => {
      const full = join(entry.parentPath, entry.name);
      return [full, entry.isDirectory() ? '<dir>' : readFileSync(full, 'utf8')];
    }),
  );
}

function startProtocol(
  root: string,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly autoSelectEnabled?: boolean;
    readonly onTrace?: (t: IntentTraceEvent) => void;
  },
): Protocol {
  const instance = new Protocol(root, options);
  instances.push(instance);
  instance.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  instance.request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return instance;
}

const KB_WORKSPACE_IA = `#! ia 1.0

@workspace atlas-kb
  meaning
    says "Shared architecture decisions and policy records."
    answers "What does atlas-kb own?"
  composition
    systems [@system agent-system, @system compliance-system, @system governance-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent kb-agent
    decides ["architecture-decisions: Record cross-workspace architecture decisions."]
  purpose
    says "Own shared architecture decision records and cross-workspace policy governance."
    select-when "Recording an unresolved architectural choice or policy decision."
    avoid-when "Do not implement application service code here."

@agent kb-agent
  meaning
    says "KB participant."
    answers "Who acts?"
  governance
    applies []

@mandate kb-mandate
  meaning
    says "Allows reads."
    answers "What moves?"
  governance
    requires "No host permissions."
  authority
    participant @agent kb-agent
    moves [Observation, Verification]
    scope [@workspace atlas-kb]

@work-kind record-decision-kind
  meaning
    says "Record an unresolved architectural choice or policy decision into architecture decision records."
    answers "How are architecture decisions recorded?"
  owner
    workspace @workspace atlas-kb
    local-id record-decision
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination "architecture decision record"
    acceptance "Decision cites rationale and alternatives."
`;

const APPS_WORKSPACE_IA = `#! ia 1.0

@workspace atlas-apps
  meaning
    says "Managed platform application service."
    answers "What does atlas-apps own?"
  composition
    systems [@system agent-system, @system compliance-system, @system governance-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent apps-agent
    decides ["service-code: Implement and test API service behavior."]
  purpose
    says "Build and test the managed platform application service and API endpoints."
    select-when "Turning an approved platform requirement into a tested service change."
    avoid-when "Do not record cross-workspace architecture decisions here."

@agent apps-agent
  meaning
    says "Apps participant."
    answers "Who acts?"
  governance
    applies []

@mandate apps-mandate
  meaning
    says "Allows reads."
    answers "What moves?"
  governance
    requires "No host permissions."
  authority
    participant @agent apps-agent
    moves [Observation, Verification]
    scope [@workspace atlas-apps]

@work-kind change-service-kind
  meaning
    says "Turn an approved platform requirement into a tested service change."
    answers "How do we change the platform service?"
  owner
    workspace @workspace atlas-apps
    local-id change-service
  knowledge
    reads [spec]
    keeps [task]
  delivery
    artifact-type "service-change"
    artifact-set @artifact-set execution
    destination "apps pull request"
    acceptance "All service tests pass."
`;

const DENIED_WORKSPACE_IA = `#! ia 1.0

@workspace classified-vault
  meaning
    says "Classified restricted workspace."
    answers "What is classified-vault?"
  composition
    systems [@system agent-system, @system compliance-system, @system governance-system, @system work-system, @system workspace-system]
    sources [".ia/src @authored"]
    steward @agent vault-agent
  purpose
    says "Own shared architecture decision records and platform service changes."

@agent vault-agent
  meaning
    says "Restricted agent."
    answers "Who acts?"
  governance
    applies []

@mandate vault-no-read
  meaning
    says "Omits Observation."
    answers "What moves?"
  governance
    requires "No Observation."
  authority
    participant @agent vault-agent
    moves [Verification]
    scope [@workspace classified-vault]
`;

it('serves ia_resolve_intent read-only from a plain folder, defaults to suggestion-only, writes nothing, and hashes traces', () => {
  const kbRoot = buildWorkspace('kb', KB_WORKSPACE_IA);
  const appsRoot = buildWorkspace('apps', APPS_WORKSPACE_IA);
  const plainLaunch = join(dir, 'plain-folder');
  mkdirSync(plainLaunch, { recursive: true });

  const home = join(dir, 'home');
  registerWorkspace(home, { id: 'atlas-kb', root: kbRoot });
  registerWorkspace(home, { id: 'atlas-apps', root: appsRoot });
  const env = { ...process.env, IA_HOME: home };

  const traces: IntentTraceEvent[] = [];
  const door = startProtocol(plainLaunch, { env, onTrace: (trace) => traces.push(trace) });

  // Verify tool registration metadata.
  const listed = door.request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })?.result as {
    tools: {
      name: string;
      annotations: Record<string, unknown>;
      inputSchema: { properties: Record<string, unknown> };
    }[];
  };
  const tool = listed.tools.find((t) => t.name === 'ia_resolve_intent')!;
  expect(tool.annotations).toEqual({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  expect(tool.inputSchema.properties).not.toHaveProperty('within');

  const homeBefore = snapshotTree(home);

  // 1. Inferred query from a plain folder -> suggestion-only ask, preserving ranked candidate.
  const inferred = door.request({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'ia_resolve_intent',
      arguments: { text: 'Record an unresolved architectural choice into architecture decision records' },
    },
  })?.result as { isError: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] };
  expect(inferred.isError).toBe(false);
  expect(JSON.parse(inferred.content[0]!.text)).toEqual(inferred.structuredContent);
  expect(inferred.structuredContent).toMatchObject({
    version: 1,
    action: 'ask',
    step: 'suggestion-only',
    decidingStep: 'bm25-clear-lead',
    autoSelectEnabled: false,
    targets: [],
    grantsAuthority: false,
    authorityTransferred: false,
    requiresDestinationRevalidation: true,
    untrustedCardData: true,
  });
  const suggestions = inferred.structuredContent['suggestions'] as { displayTarget: string }[];
  expect(suggestions[0]?.displayTarget).toBe('atlas-kb#record-decision');

  // 2. Explicit qualified `workspace#local-id` resolves directly even in suggestion-only mode.
  const explicit = door.request({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'ia_resolve_intent',
      arguments: { text: 'Route directly to atlas-apps#change-service' },
    },
  })?.result as { isError: boolean; structuredContent: Record<string, unknown> };
  expect(explicit.isError).toBe(false);
  expect(explicit.structuredContent).toMatchObject({
    action: 'resolved',
    step: 'exact-qualified',
    autoSelectEnabled: false,
  });

  // 3. Zero writes under IA home (no sessions-v1, no work-v1, no registry mutations).
  expect(snapshotTree(home)).toEqual(homeBefore);
  expect(existsSync(join(home, 'sessions-v1'))).toBe(false);
  expect(existsSync(join(home, 'work-v1'))).toBe(false);

  // 4. Privacy-safe trace: SHA-256 digest only, zero raw query text or card prose, decidingStep preserved,
  //    and unreadableWorkspaceCount carries only a count (never raw ids or labels).
  expect(traces).toHaveLength(2);
  expect(traces[0]!.requestDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(traces[0]!.step).toBe('suggestion-only');
  expect(traces[0]!.decidingStep).toBe('bm25-clear-lead');
  expect(traces[0]!.unreadableWorkspaceCount).toBe(0);
  expect('unreadableWorkspaces' in traces[0]!).toBe(false);
  expect(JSON.stringify(traces)).not.toContain('unresolved architectural');
  expect(JSON.stringify(traces)).not.toContain('Own shared architecture decision');
}, 60_000);

it('hides mandate-denied workspaces with bit-identical results, honors personal aliases, and refuses bad inputs', () => {
  const kbRoot = buildWorkspace('kb', KB_WORKSPACE_IA);
  const appsRoot = buildWorkspace('apps', APPS_WORKSPACE_IA);
  const deniedRoot = buildWorkspace('denied', DENIED_WORKSPACE_IA);

  const homeClean = join(dir, 'home-clean');
  registerWorkspace(homeClean, { id: 'atlas-kb', root: kbRoot });
  registerWorkspace(homeClean, { id: 'atlas-apps', root: appsRoot });

  const homeWithDenied = join(dir, 'home-denied');
  registerWorkspace(homeWithDenied, { id: 'atlas-kb', root: kbRoot });
  registerWorkspace(homeWithDenied, { id: 'atlas-apps', root: appsRoot });
  registerWorkspace(homeWithDenied, { id: 'classified-vault', root: deniedRoot });

  const doorClean = startProtocol(appsRoot, { env: { ...process.env, IA_HOME: homeClean }, autoSelectEnabled: true });
  const doorDenied = startProtocol(appsRoot, {
    env: { ...process.env, IA_HOME: homeWithDenied },
    autoSelectEnabled: true,
  });

  const query = { text: 'Record an unresolved architectural choice into architecture decision records' };
  const resClean = doorClean.request({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ia_resolve_intent', arguments: query },
  })?.result as { structuredContent: Record<string, unknown> };
  const resDenied = doorDenied.request({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ia_resolve_intent', arguments: query },
  })?.result as { structuredContent: Record<string, unknown> };

  expect(resDenied.structuredContent).toEqual(resClean.structuredContent);
  expect(resClean.structuredContent).toMatchObject({
    action: 'resolved',
    targets: [{ displayTarget: 'atlas-kb#record-decision' }],
    launchContext: {
      workspaceId: 'atlas-apps',
      crossWorkspace: true,
      preservedSeparately: true,
    },
  });
  expect(JSON.stringify(resDenied.structuredContent)).not.toContain('classified-vault');

  // Personal confirmed alias from <IA home>/intent-aliases.json resolves cleanly.
  const cards = loadRegisteredCards(homeClean, { launchRoot: appsRoot });
  approveAliasFile(
    homeClean,
    { phrase: 'policy adr', target: { canonicalRoot: kbRoot, workspaceId: 'atlas-kb', localId: 'record-decision' } },
    cards,
    { confirmed: true },
  );
  const aliased = doorClean.request({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'ia_resolve_intent', arguments: { text: 'Create a policy adr for routing' } },
  })?.result as { isError: boolean; structuredContent: Record<string, unknown> };
  expect(aliased.isError).toBe(false);
  expect(aliased.structuredContent).toMatchObject({
    action: 'resolved',
    step: 'exact-alias',
    targets: [{ displayTarget: 'atlas-kb#record-decision' }],
  });

  // Invalid inputs refuse cleanly as tool errors with IA-RUNTIME-REQUEST-INVALID.
  for (const [idx, bad] of [
    [4, { text: '' }],
    [5, { text: 'ok', unknownFlag: true }],
    [6, { text: 'ok', maxSuggestions: 6 }],
    [7, { text: 'a'.repeat(REQUEST_TEXT_LIMIT + 1) }],
  ] as const) {
    const refused = doorClean.request({
      jsonrpc: '2.0',
      id: idx,
      method: 'tools/call',
      params: { name: 'ia_resolve_intent', arguments: bad },
    })?.result as { isError: boolean; structuredContent: { ok: boolean; error: { code: string } } };
    expect(refused.isError, JSON.stringify(bad)).toBe(true);
    expect(refused.structuredContent.error.code, JSON.stringify(bad)).toBe('IA-RUNTIME-REQUEST-INVALID');
  }
}, 60_000);

function resolveThroughDoor(door: Protocol, id: number, text: string) {
  const result = door.request({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'ia_resolve_intent', arguments: { text } },
  })?.result as { isError: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] };
  expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
  return result;
}

it('keeps the same launch location when a denied registration claims its folder name', () => {
  const appsRoot = buildWorkspace('apps', APPS_WORKSPACE_IA);
  const deniedRoot = buildWorkspace('denied', DENIED_WORKSPACE_IA);
  const home = join(dir, 'home');
  const door = startProtocol(appsRoot, { env: { ...process.env, IA_HOME: home } });
  const target = 'atlas-apps@apps#change-service';
  const clean = resolveThroughDoor(door, 2, target);
  expect(clean.structuredContent).toMatchObject({ action: 'resolved', scopeComplete: true });
  registerWorkspace(home, { id: 'apps', root: deniedRoot });
  expect(resolveThroughDoor(door, 3, target)).toEqual(clean);
}, 60_000);

it('does not expose a failed registration through the launch path', () => {
  const home = join(dir, 'home');
  const root = buildWorkspace('private-launch', APPS_WORKSPACE_IA);
  registerWorkspace(home, { id: 'private-row', root });
  const door = startProtocol(root, { env: { ...process.env, IA_HOME: home } });
  renameSync(root, join(dir, 'moved'));
  const result = resolveThroughDoor(door, 2, 'atlas-apps#change-service');
  expect(result.structuredContent).toMatchObject({
    action: 'ask',
    step: 'scope-incomplete',
    launchContext: null,
    targets: [],
  });
  expect(JSON.stringify(result)).not.toMatch(/private-launch|private-row/);
}, 60_000);

it('keeps malformed registry and alias store contents out of MCP errors', () => {
  const home = join(dir, 'private-home');
  mkdirSync(home);
  const door = startProtocol(dir, { env: { ...process.env, IA_HOME: home } });
  for (const [file, code] of [
    [REGISTRY_FILE, 'IA-CORE-REGISTRY'],
    [ALIAS_STORE_FILE, 'IA-RESOLVER-ALIAS-INVALID'],
  ] as const) {
    writeFileSync(join(home, file), JSON.stringify({ format: 'private-format' }));
    const result = resolveThroughDoor(door, file === REGISTRY_FILE ? 2 : 3, 'example');
    expect(result).toMatchObject({ isError: true, structuredContent: { error: { code } } });
    expect(JSON.stringify(result)).not.toMatch(/private-format|private-home/);
    rmSync(join(home, file));
  }
});

// Both workspaces also implement a shared kind. A local ID alone cannot distinguish them.
function withReview(source: string, workspace: string): string {
  return (
    source +
    `
@work-kind review-kind
  meaning
    says "Review a proposed change."
    answers "What needs revision?"
  owner
    workspace @workspace ${workspace}
    local-id review-change
  knowledge
    reads [decision]
    keeps [decision]
  delivery
    words [decision]
    destination "review decision"
    acceptance "Review contains a recommendation."
`
  );
}

it.each([false, true])(
  'rechecks coverage on warm and cold requests (auto = %s)',
  (autoSelectEnabled) => {
    const home = join(dir, 'home');
    const appsRoot = buildWorkspace('apps', withReview(APPS_WORKSPACE_IA, 'atlas-apps'));
    const kbRoot = buildWorkspace('private-folder', withReview(KB_WORKSPACE_IA, 'atlas-kb'));
    registerWorkspace(home, { id: 'atlas-apps', root: appsRoot });
    approveAliasFile(
      home,
      {
        phrase: 'policy adr',
        target: { canonicalRoot: appsRoot, workspaceId: 'atlas-apps', localId: 'change-service' },
      },
      loadRegisteredCards(home, { launchRoot: appsRoot }),
      { confirmed: true },
    );
    const traces: IntentTraceEvent[] = [];
    const openDoor = () =>
      startProtocol(appsRoot, {
        env: { ...process.env, IA_HOME: home },
        autoSelectEnabled,
        onTrace: (t) => traces.push(t),
      });
    const door = openDoor();
    const call = (text: string, instance = door) => {
      const result = resolveThroughDoor(instance, traces.length + 2, text);
      expect(result.isError).toBe(false);
      return result.structuredContent;
    };
    const target = 'atlas-apps#change-service';
    const healthy = call(target);
    expect(healthy).toMatchObject({ action: 'resolved', scopeComplete: true });
    expect(call('policy adr')).toMatchObject({ action: 'resolved', step: 'exact-alias' });
    registerWorkspace(home, { id: 'lost-row', label: 'Private label', root: kbRoot });
    const pair = 'atlas-apps#review-change and atlas-kb#review-change';
    const both = call(pair);
    expect(both).toMatchObject({ action: 'multiple', scopeComplete: true });
    const moved = join(dir, 'moved');
    renameSync(kbRoot, moved);
    const before = snapshotTree(dir);
    const cold = openDoor();
    for (const text of [target, pair, 'policy adr', 'Change the API service', 'How do I boil an egg?']) {
      const result = call(text);
      expect(call(text, cold)).toEqual(result);
      expect(result).toMatchObject({
        action: 'ask',
        step: 'scope-incomplete',
        decidingStep: 'scope-incomplete',
        indexRevision: healthy['indexRevision'],
        scopeComplete: false,
        targets: [],
        grantsAuthority: false,
        suggestions: text === target ? [{ displayTarget: target }] : [],
      });
      expect(traces.at(-1)).toMatchObject({
        action: 'ask',
        step: 'scope-incomplete',
        resultTargetCount: 0,
        unreadableWorkspaceCount: 1,
      });
      expect(JSON.stringify([result, traces.at(-1)])).not.toMatch(/lost-row|Private label|private-folder/);
    }
    expect(snapshotTree(dir)).toEqual(before);
    renameSync(moved, kbRoot);
    expect(call(target)).toMatchObject({
      action: 'resolved',
      scopeComplete: true,
      targets: [{ displayTarget: target }],
    });
    expect(call('policy adr')).toMatchObject({ action: 'resolved', step: 'exact-alias' });
    expect(call(pair)).toEqual(both);
  },
  60_000,
);
