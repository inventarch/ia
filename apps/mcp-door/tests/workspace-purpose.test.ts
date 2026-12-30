/**
 * WIR-4 MCP Door parity tests: `ia_position` and `ia_read` over JSON-RPC match `@inventarch/runtime` `Door`
 * byte-for-byte, respect narrowed `ia_scope` tokens (PT5 concealment), and fail closed on invalid revisions.
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Door } from '@inventarch/runtime';
import { Protocol, PROTOCOL_VERSION } from '../src/protocol.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const repoRoot = resolve(import.meta.dirname, '../../..');
const instances: Protocol[] = [];
const temporary: string[] = [];

const message = (id: number | string, method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id, method, params });

function makeProtocol(root: string): Protocol {
  const value = new Protocol(root);
  instances.push(value);
  value.request(
    message(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'wir4-mcp-test', version: '1' },
    }),
  );
  value.request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return value;
}

function callTool(proto: Protocol, name: string, args: Record<string, unknown> = {}): Record<string, unknown> {
  const response = proto.request(message(2, 'tools/call', { name, arguments: args }));
  expect(response?.error).toBeUndefined();
  const result = response?.result as { structuredContent: Record<string, unknown> };
  return result.structuredContent;
}

function makeWorkspace(): string {
  const root = mkdtempSync(resolve(tmpdir(), 'ia-mcp-wir4-'));
  temporary.push(root);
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

afterEach(() => {
  for (const p of instances.splice(0)) p.close();
  for (const root of temporary.splice(0)) {
    const rel = relative(tmpdir(), root);
    if (rel.startsWith('..') || !rel.startsWith('ia-mcp-wir4-')) throw new Error('Unsafe test cleanup');
    rmSync(root, { recursive: true, force: true });
  }
});

const WS_ID = 'workspace-system/definition/workspace/demo';
const KIND_A_ID = 'workspace-system/definition/work-kind/demo-author-spec';
const KIND_B_ID = 'workspace-system/definition/work-kind/demo-design-note';

const DEMO_WS = `#! ia 1.0

@workspace demo
  meaning
    says "Demo workspace."
    answers "What does demo own?"
  purpose
    says "Own demo specifications and design reviews."
    select-when "A task alters demo specifications."
  composition
    systems [@system workspace-system, @system work-system, @system agent-system]
    sources [".ia/src @authored"]
`;

const DEMO_KINDS = `#! ia 1.0

@work-kind demo-author-spec
  meaning
    says "Author demo specification records."
    answers "How are specs authored?"
  owner
    workspace @workspace demo
    local-id author-spec
  knowledge
    reads [decision]
    keeps [spec]
  delivery
    words [spec]
    destination ".ia/src/specs/"
    acceptance "Spec links its grounding decision."

@work-kind demo-design-note
  meaning
    says "Write markdown design notes."
    answers "How are proposals shared?"
  owner
    workspace @workspace demo
    local-id design-note
  knowledge
    reads [spec]
    keeps []
  delivery
    artifact-type "markdown design note"
    artifact-set @artifact-set product-definition
    destination "docs/designs/"
    acceptance "Reviewed by steward."
`;

describe('WIR-4 MCP Door ia_position and ia_read parity', () => {
  it('matches Door position and read outputs and conceals out-of-scope sibling kinds under narrowed ia_scope', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', DEMO_WS);
    put(root, '.ia/src/work-kinds.ia', DEMO_KINDS);

    const proto = makeProtocol(root);
    const door = new Door(root, { cache: false });
    try {
      // Full-workspace ia_position parity with Door.
      const mcpPos = callTool(proto, 'ia_position', {});
      const doorPos = door.request({ operation: 'position', params: {} });
      expect(mcpPos).toEqual(doorPos);
      expect(mcpPos['ok']).toBe(true);
      const posResult = mcpPos['result'] as { body: { workspacePurpose: { workKinds: { localId: string }[] } } };
      expect(posResult.body.workspacePurpose.workKinds.map((k) => k.localId)).toEqual(['author-spec', 'design-note']);

      // Direct @work-kind seat parity.
      const mcpWkPos = callTool(proto, 'ia_position', { seat: KIND_A_ID });
      const doorWkPos = door.request({ operation: 'position', params: { seat: KIND_A_ID } });
      expect(mcpWkPos).toEqual(doorWkPos);

      // ia_read parity for @workspace, @work-kind, and path:line.
      for (const locator of [WS_ID, KIND_A_ID, '.ia/src/work-kinds.ia:4']) {
        const mcpRead = callTool(proto, 'ia_read', { locator });
        const doorRead = door.request({ operation: 'read', params: { locator } });
        expect(mcpRead).toEqual(doorRead);
        expect(mcpRead['ok']).toBe(true);
      }

      // Narrowed ia_scope hides out-of-scope sibling kind on BOTH ia_position and ia_read.
      const narrowed = callTool(proto, 'ia_scope', { identities: [WS_ID, KIND_A_ID] });
      expect(narrowed['ok']).toBe(true);
      const within = (narrowed['result'] as { token: string }).token;

      const narrowPos = callTool(proto, 'ia_position', { within });
      expect(narrowPos['ok']).toBe(true);
      const narrowWp = (
        narrowPos['result'] as {
          body: { workspacePurpose: { scopeComplete: boolean; workKinds: { localId: string }[] } };
        }
      ).body.workspacePurpose;
      expect(narrowWp.scopeComplete).toBe(false);
      expect(narrowWp.workKinds.map((k) => k.localId)).toEqual(['author-spec']);

      const hiddenRead = callTool(proto, 'ia_read', { within, locator: KIND_B_ID });
      expect(hiddenRead).toEqual({
        ok: false,
        code: 'IA-RUNTIME-READ-UNADMITTED',
        message: 'The locator is not in this scope',
      });

      // Narrowed ia_read qualifies status with fixed scope-only wording on both @workspace and @work-kind.
      const narrowWsRead = callTool(proto, 'ia_read', { within, locator: WS_ID });
      expect(narrowWsRead['ok']).toBe(true);
      expect((narrowWsRead['result'] as { body: string }).body).toContain(
        'status: ready (this scope only; not checked for errors)',
      );
      const narrowWkRead = callTool(proto, 'ia_read', { within, locator: KIND_A_ID });
      expect(narrowWkRead['ok']).toBe(true);
      expect((narrowWkRead['result'] as { body: string }).body).toContain(
        'status: active (this scope only; not checked for errors)',
      );
    } finally {
      door.close();
    }
  });

  it('withholds workspace work-kinds and marks direct sibling reads unknown on ia_position and ia_read when a sibling fails admission', () => {
    const root = makeWorkspace();
    put(root, '.ia/src/workspace.ia', DEMO_WS);
    put(
      root,
      '.ia/src/work-kinds.ia',
      `${DEMO_KINDS}\n@work-kind demo-broken\n  meaning\n    says "Broken."\n    answers "Why?"\n  owner\n    workspace @workspace demo\n    local-id broken-kind\n  knowledge\n    reads [decision]\n    keeps []\n  delivery\n    words []\n    destination ".ia/src/"\n    acceptance "Never."\n`,
    );

    const proto = makeProtocol(root);
    const pos = callTool(proto, 'ia_position', {});
    expect(pos['ok']).toBe(true);
    const wp = (
      pos['result'] as {
        body: { workspacePurpose: { status: string; workKinds: unknown[]; invalidFindings: unknown[] } };
      }
    ).body.workspacePurpose;
    expect(wp.status).toBe('invalid-revision');
    expect(wp.workKinds).toEqual([]);
    expect(wp.invalidFindings).toHaveLength(1);

    const wsRead = callTool(proto, 'ia_read', { locator: WS_ID });
    expect(wsRead['ok']).toBe(true);
    const body = (wsRead['result'] as { body: string }).body;
    expect(body).toContain('status: invalid-revision');
    expect(body).not.toContain('author-spec');

    // Direct ia_read and ia_position --seat on valid sibling report status unknown (invalid workspace revision).
    const siblingRead = callTool(proto, 'ia_read', { locator: KIND_A_ID });
    expect(siblingRead['ok']).toBe(true);
    const siblingBody = (siblingRead['result'] as { body: string }).body;
    expect(siblingBody).toContain('status: unknown (invalid workspace revision)');
    expect(siblingBody).not.toContain('status: active');

    const siblingPos = callTool(proto, 'ia_position', { seat: KIND_A_ID });
    expect(siblingPos['ok']).toBe(true);
    const siblingPosBody = (
      siblingPos['result'] as {
        body: {
          workKind: { status: string; revisionInvalid: boolean; retired: boolean };
          workspacePurpose: { status: string; workKinds: unknown[] };
        };
      }
    ).body;
    expect(siblingPosBody.workKind).toMatchObject({ status: 'unknown', revisionInvalid: true, retired: false });
    expect(siblingPosBody.workspacePurpose.status).toBe('invalid-revision');
    expect(siblingPosBody.workspacePurpose.workKinds).toEqual([]);
  });
});
