import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { AppProtocol, PROTOCOL_VERSION } from '../src/protocol.js';
import { APP_MIME, APP_URI } from '../src/tools.js';
import type { ExplorerLaunchPayload } from '../src/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const LOOP_FIXTURE = resolve(REPO_ROOT, 'packages/compliance/fixtures/loop');
const BUILT_HTML = resolve(import.meta.dirname, '../dist/app.html');
const BUILT_MAIN = resolve(import.meta.dirname, '../dist/main.js');

const instances: AppProtocol[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createProtocol(root = REPO_ROOT, extra: { htmlPath?: string; traceFile?: string; persistTraces?: boolean } = {}): AppProtocol {
  const p = new AppProtocol({
    root,
    htmlPath: extra.htmlPath ?? BUILT_HTML,
    persistTraces: extra.persistTraces ?? false,
    ...(extra.traceFile ? { traceFile: extra.traceFile } : {}),
  });
  instances.push(p);
  return p;
}

function init(p: AppProtocol): void {
  const res = p.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' },
    },
  });
  expect(res?.result).toMatchObject({
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {}, resources: {} },
    serverInfo: { name: 'ia-mcp-app' },
  });
  expect(p.request({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
}

afterEach(() => {
  for (const p of instances.splice(0)) p.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SEP-1865 MCP App Protocol', () => {
  it('enforces handshake order and advertises tools, entrypoints, visibility, and UI resource', () => {
    const p = createProtocol();
    expect(p.request({ jsonrpc: '2.0', id: 0, method: 'tools/list' })?.error?.code).toBe(-32000);
    init(p);

    const toolsResp = p.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' })?.result as {
      tools: { name: string; _meta?: Record<string, unknown> }[];
    };
    expect(toolsResp.tools.length).toBeGreaterThanOrEqual(15);

    const openTool = toolsResp.tools.find((t) => t.name === 'ia_open_explorer');
    expect(openTool?._meta).toEqual({
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'IA Context Explorer', hideFloatingComposer: true },
          { type: 'global', title: 'IA Context Explorer' },
        ],
      },
    });

    const vizTool = toolsResp.tools.find((t) => t.name === 'ia_visualize_consultation');
    expect(vizTool?._meta).toEqual({ ui: { resourceUri: APP_URI } });

    const appOnly = toolsResp.tools.filter((t) => t.name.startsWith('ia_app_'));
    expect(appOnly.length).toBe(19);
    for (const tool of appOnly) {
      expect(tool._meta).toEqual({ ui: { visibility: ['app'] } });
    }

    const resList = p.request({ jsonrpc: '2.0', id: 3, method: 'resources/list' })?.result as {
      resources: { uri: string; mimeType: string; _meta?: Record<string, unknown> }[];
    };
    expect(resList.resources).toHaveLength(1);
    expect(resList.resources[0]).toMatchObject({
      uri: APP_URI,
      mimeType: APP_MIME,
      _meta: { ui: { prefersBorder: false }, 'com.google.antigravity/ui': { scrollable: true } },
    });

    expect(existsSync(BUILT_HTML)).toBe(true);
    const resRead = p.request({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: APP_URI } })?.result as {
      contents: { uri: string; mimeType: string; text: string }[];
    };
    expect(resRead.contents).toHaveLength(1);
    expect(resRead.contents[0]!.mimeType).toBe(APP_MIME);
    expect(resRead.contents[0]!.text).toContain('<!DOCTYPE html>');
    expect(Buffer.byteLength(resRead.contents[0]!.text, 'utf8')).toBeLessThan(10 * 1024 * 1024);

    // Unknown resource returns JSON-RPC error
    expect(
      p.request({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://unknown/app.html' } })?.error?.code,
    ).toBe(-32002);
  });

  it('supports empty {} entrypoint launch on ia_open_explorer under the 1 MiB trajectory cap', () => {
    const p = createProtocol(REPO_ROOT);
    init(p);

    const call = p.request({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'ia_open_explorer', arguments: {} },
    })?.result as { content: { text: string }[]; structuredContent: ExplorerLaunchPayload; isError: boolean };

    expect(call.isError).toBe(false);
    expect(call.structuredContent.workspaceName).toBe('language-workspace');
    expect(call.structuredContent.view).toBe('graph');
    expect(call.content[0]!.text).toContain('language-workspace');
    expect(Buffer.byteLength(JSON.stringify(call), 'utf8')).toBeLessThan(64 * 1024);
  });

  it('visualizes both position and context consultations via ia_visualize_consultation', () => {
    const p = createProtocol(LOOP_FIXTURE);
    init(p);

    const posCall = p.request({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'ia_visualize_consultation',
        arguments: { mode: 'position', shape: 'governance', phase: 'plan', depth: 1, budget: 16 },
      },
    })?.result as { structuredContent: ExplorerLaunchPayload; isError: boolean };
    expect(posCall.isError).toBe(false);
    expect(posCall.structuredContent.initialConsultation?.operation).toBe('position');
    expect(posCall.structuredContent.initialConsultation?.stages?.length).toBe(5);

    const ctxCall = p.request({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'ia_visualize_consultation',
        arguments: { mode: 'context', text: 'author a record', phase: 'orient', primitive: 'Decision', ranking: 'topical' },
      },
    })?.result as { structuredContent: ExplorerLaunchPayload; isError: boolean };
    expect(ctxCall.isError).toBe(false);
    expect(ctxCall.structuredContent.initialConsultation?.operation).toBe('context');
    expect(ctxCall.structuredContent.initialConsultation?.stages?.length).toBe(5);
  });

  it('supports IA_APP_HTML override for fast UI iteration', () => {
    const dir = makeTempDir('ia-mcp-app-html-');
    const customHtml = join(dir, 'custom.html');
    writeFileSync(customHtml, '<!DOCTYPE html><html><body>Custom Dev Build</body></html>', 'utf8');
    const p = createProtocol(REPO_ROOT, { htmlPath: customHtml });
    init(p);
    const read = p.request({ jsonrpc: '2.0', id: 20, method: 'resources/read', params: { uri: APP_URI } })?.result as {
      contents: { text: string }[];
    };
    expect(read.contents[0]!.text).toContain('Custom Dev Build');
  });

  it('serves live stdio JSON-RPC cleanly from built dist/main.js', () => {
    expect(existsSync(BUILT_MAIN)).toBe(true);
    const input = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ia_open_explorer', arguments: {} } }),
    ].join('\n') + '\n';

    const child = spawnSync(process.execPath, [BUILT_MAIN, '--root', REPO_ROOT], {
      input,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(child.status).toBe(0);
    const lines = child.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as { id: number; result?: unknown });
    expect(lines).toHaveLength(3);
    expect(lines[0]!.id).toBe(1);
    expect(lines[1]!.id).toBe(2);
    expect(lines[2]!.id).toBe(3);
  });
});
