import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Phase, Primitive, Shape } from '@inventarch/language';
import { WorkspaceEngine } from './engine.js';
import type { EngineOptions } from './engine.js';
import { APP_MIME, APP_URI, RESOURCE_META, TOOL_NAMES, TOOLS } from './tools.js';
import type { ExplorerLaunchPayload } from './types.js';

export const PROTOCOL_VERSION = '2025-11-25';
const PACKAGE_VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

type Id = string | number | null;

export interface RpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: Id;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export const rpcError = (id: Id, code: number, message: string): RpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
const asInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

export interface ProtocolOptions extends EngineOptions {
  readonly htmlPath?: string;
}

export class AppProtocol {
  readonly #engine: WorkspaceEngine;
  readonly #htmlPath: string;
  readonly #env: NodeJS.ProcessEnv;
  #state: 'new' | 'negotiated' | 'ready' | 'closed' = 'new';

  constructor(options: ProtocolOptions) {
    this.#env = options.env ?? process.env;
    this.#engine = new WorkspaceEngine(options);
    this.#htmlPath =
      options.htmlPath ??
      this.#env['IA_APP_HTML'] ??
      fileURLToPath(new URL('./app.html', import.meta.url));
  }

  get engine(): WorkspaceEngine {
    return this.#engine;
  }

  line(text: string): RpcResponse | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    return this.request(parsed);
  }

  #readAppHtml(): string {
    const override = this.#env['IA_APP_HTML']?.trim();
    const target = override && override.length > 0 ? override : this.#htmlPath;
    if (!existsSync(target)) {
      throw new Error(`MCP App UI bundle missing at ${target}. Run pnpm --filter @inventarch/mcp-app build.`);
    }
    const html = readFileSync(target, 'utf8');
    if (html.trim().length === 0) {
      throw new Error(`MCP App UI bundle at ${target} is empty.`);
    }
    return html;
  }

  request(message: unknown): RpcResponse | undefined {
    if (!isObject(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
      return rpcError(null, -32600, 'Invalid JSON-RPC request');
    }
    const id = message['id'];
    if (id !== undefined && typeof id !== 'string' && !(typeof id === 'number' && Number.isSafeInteger(id))) {
      return rpcError(null, -32600, 'Request id must be a string or integer');
    }
    const method = message['method'];
    const params = message['params'] === undefined ? {} : message['params'];
    if (id === undefined) {
      if (method === 'notifications/initialized' && this.#state === 'negotiated' && isObject(params)) {
        this.#state = 'ready';
      }
      return undefined;
    }

    const requestId = id as string | number;
    const ok = (result: unknown): RpcResponse => ({ jsonrpc: '2.0', id: requestId, result });
    if (this.#state === 'closed') return rpcError(requestId, -32000, 'Server is closed');
    if (!isObject(params)) return rpcError(requestId, -32602, 'Parameters must be an object');

    try {
      if (method === 'ping') return ok({});
      if (method === 'initialize') {
        if (this.#state !== 'new') return rpcError(requestId, -32600, 'Server was already initialized');
        if (
          typeof params['protocolVersion'] !== 'string' ||
          params['protocolVersion'].length === 0 ||
          !isObject(params['capabilities']) ||
          !isObject(params['clientInfo']) ||
          typeof params['clientInfo']['name'] !== 'string' ||
          typeof params['clientInfo']['version'] !== 'string'
        ) {
          return rpcError(requestId, -32602, 'initialize requires protocolVersion, capabilities and clientInfo');
        }
        this.#state = 'negotiated';
        return ok({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'ia-mcp-app', version: PACKAGE_VERSION },
          instructions:
            'InventArch Context Explorer MCP App (SEP-1865). Call ia_open_explorer to open or focus the interactive workspace explorer in the side pane, or ia_visualize_consultation to run and animate a live position or context consultation on the context graph.',
        });
      }

      if (this.#state !== 'ready') {
        return rpcError(requestId, -32000, 'Initialize and send notifications/initialized first');
      }

      if (method === 'tools/list') {
        return ok({ tools: TOOLS });
      }

      if (method === 'resources/list') {
        return ok({
          resources: [
            {
              uri: APP_URI,
              name: 'IA Context Explorer',
              description:
                'Interactive InventArch workspace explorer and live context graph construction & consultation visualizer.',
              mimeType: APP_MIME,
              _meta: RESOURCE_META,
            },
          ],
        });
      }

      if (method === 'resources/templates/list') {
        return ok({ resourceTemplates: [] });
      }

      if (method === 'resources/read') {
        const uri = params['uri'];
        if (typeof uri !== 'string') return rpcError(requestId, -32602, 'resources/read requires a string uri');
        if (uri !== APP_URI) return rpcError(requestId, -32002, `Unknown resource URI: ${uri}`);
        const html = this.#readAppHtml();
        return ok({
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: RESOURCE_META,
            },
          ],
        });
      }

      if (method === 'tools/call') {
        const name = params['name'];
        if (typeof name !== 'string' || !TOOL_NAMES.has(name)) {
          return rpcError(requestId, -32602, `Unknown tool: ${String(name)}`);
        }
        if (params['arguments'] !== undefined && !isObject(params['arguments'])) {
          return rpcError(requestId, -32602, 'Tool arguments must be an object');
        }
        const args = (params['arguments'] as Record<string, unknown> | undefined) ?? {};
        return ok(this.#callTool(name, args));
      }

      return rpcError(requestId, -32601, `Unknown method '${method}'`);
    } catch (error) {
      return rpcError(requestId, -32603, error instanceof Error ? error.message : 'Internal error');
    }
  }

  #callTool(name: string, args: Record<string, unknown>): {
    readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    readonly structuredContent: unknown;
    readonly isError: boolean;
  } {
    try {
      switch (name) {
        case 'ia_open_explorer': {
          const payload = this.#engine.launchExplorer({
            ...(asString(args['root']) ? { root: asString(args['root'])! } : {}),
            ...(asString(args['view']) ? { view: asString(args['view']) as ExplorerLaunchPayload['view'] } : {}),
            ...(asString(args['workspaceScope']) ? { workspaceScope: asString(args['workspaceScope'])! } : {}),
            ...(asString(args['seat']) ? { seat: asString(args['seat'])! } : {}),
            ...(asString(args['shape']) ? { shape: asString(args['shape']) as Shape } : {}),
            ...(asString(args['phase']) ? { phase: asString(args['phase']) as Phase } : {}),
            ...(asString(args['primitive']) ? { primitive: asString(args['primitive']) as Primitive } : {}),
            ...(asString(args['record']) ? { record: asString(args['record'])! } : {}),
            ...(asString(args['query']) ? { query: asString(args['query'])! } : {}),
          });
          return {
            content: [{ type: 'text', text: payload.summaryText }],
            structuredContent: payload,
            isError: false,
          };
        }

        case 'ia_visualize_consultation': {
          const requestedRoot = asString(args['root']);
          if (requestedRoot) this.#engine.switchWorkspace(requestedRoot);
          const mode = args['mode'] === 'context' ? 'context' : 'position';
          const ov = this.#engine.overview();
          if (mode === 'context') {
            const phase = (asString(args['phase']) as Phase | undefined) ?? 'orient';
            const primitive = (asString(args['primitive']) as Primitive | undefined) ?? 'Attention';
            const result = this.#engine.consultContext(
              {
                text: typeof args['text'] === 'string' ? args['text'] : '',
                phase,
                primitive,
                ...(asString(args['subject']) ? { subject: asString(args['subject'])! } : {}),
                ...(args['ranking'] === 'topical' ? { ranking: 'topical' as const } : { ranking: 'native' as const }),
                ...(asInt(args['tokens']) !== undefined ? { tokens: asInt(args['tokens'])! } : {}),
                ...(asInt(args['records']) !== undefined ? { records: asInt(args['records'])! } : {}),
              },
              'agent',
            );
            const payload: ExplorerLaunchPayload = {
              view: 'graph',
              root: ov.root,
              workspaceName: ov.workspaceName,
              workspaceIdentity: ov.workspaceIdentity,
              revision: ov.revision,
              authoredRevision: ov.authoredRevision,
              initialConsultation: result.event,
              summaryText: result.error
                ? `Context consultation refused (${result.error.code}): ${result.error.message}`
                : `${result.event.summary}\nVisualized in IA Context Explorer.`,
            };
            return {
              content: [{ type: 'text', text: payload.summaryText }],
              structuredContent: payload,
              isError: Boolean(result.error),
            };
          } else {
            const result = this.#engine.consultPosition(
              {
                ...(asString(args['seat']) ? { seat: asString(args['seat'])! } : {}),
                ...(asString(args['shape']) ? { shape: asString(args['shape']) as Shape } : {}),
                ...(asString(args['phase']) ? { phase: asString(args['phase']) as Phase } : {}),
                ...(asString(args['primitive']) ? { primitive: asString(args['primitive']) as Primitive } : {}),
                ...(asInt(args['depth']) !== undefined ? { depth: asInt(args['depth'])! } : {}),
                ...(asInt(args['budget']) !== undefined ? { budget: asInt(args['budget'])! } : {}),
                ...(asString(args['word']) ? { word: asString(args['word'])! } : {}),
              },
              'agent',
            );
            const payload: ExplorerLaunchPayload = {
              view: 'graph',
              root: ov.root,
              workspaceName: ov.workspaceName,
              workspaceIdentity: ov.workspaceIdentity,
              revision: ov.revision,
              authoredRevision: ov.authoredRevision,
              initialConsultation: result.event,
              summaryText: result.error
                ? `Position consultation refused (${result.error.code}): ${result.error.message}`
                : `${result.event.summary}\nVisualized in IA Context Explorer.`,
            };
            return {
              content: [{ type: 'text', text: payload.summaryText }],
              structuredContent: payload,
              isError: Boolean(result.error),
            };
          }
        }

        case 'ia_app_overview': {
          const data = this.#engine.overview();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_graph': {
          const data = this.#engine.graph();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_build_trace': {
          const data = this.#engine.buildTrace();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_records': {
          const data = this.#engine.records({
            ...(asString(args['word']) ? { word: asString(args['word'])! } : {}),
            ...(asString(args['system']) ? { system: asString(args['system'])! } : {}),
            ...(asString(args['kind']) ? { kind: asString(args['kind'])! } : {}),
            ...(asInt(args['band']) !== undefined ? { band: asInt(args['band'])! } : {}),
            ...(asString(args['search']) ? { search: asString(args['search'])! } : {}),
          });
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_record_detail': {
          const identity = asString(args['identity']);
          if (!identity) throw new Error('identity is required');
          const data = this.#engine.recordDetail(identity);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_consult_position': {
          const seatPath = asString(args['seatPath']);
          const seatId = asString(args['seat']);
          const seat = seatPath ? { path: seatPath } : seatId;
          const data = this.#engine.consultPosition(
            {
              ...(seat !== undefined ? { seat } : {}),
              ...(asString(args['shape']) ? { shape: asString(args['shape']) as Shape } : {}),
              ...(asString(args['phase']) ? { phase: asString(args['phase']) as Phase } : {}),
              ...(asString(args['primitive']) ? { primitive: asString(args['primitive']) as Primitive } : {}),
              ...(asInt(args['depth']) !== undefined ? { depth: asInt(args['depth'])! } : {}),
              ...(asInt(args['budget']) !== undefined ? { budget: asInt(args['budget'])! } : {}),
              ...(asString(args['word']) ? { word: asString(args['word'])! } : {}),
            },
            'mcp-app',
          );
          return {
            content: [{ type: 'text', text: JSON.stringify(data) }],
            structuredContent: data,
            isError: Boolean(data.error),
          };
        }

        case 'ia_app_consult_context': {
          const phase = asString(args['phase']) as Phase | undefined;
          const primitive = asString(args['primitive']) as Primitive | undefined;
          if (!phase || !primitive) throw new Error('phase and primitive are required');
          const data = this.#engine.consultContext(
            {
              text: typeof args['text'] === 'string' ? args['text'] : '',
              phase,
              primitive,
              ...(asString(args['category']) ? { category: asString(args['category'])! } : {}),
              ...(asString(args['move']) ? { move: asString(args['move'])! } : {}),
              ...(asString(args['subject']) ? { subject: asString(args['subject'])! } : {}),
              ...(args['ranking'] === 'topical' ? { ranking: 'topical' as const } : { ranking: 'native' as const }),
              ...(asInt(args['tokens']) !== undefined ? { tokens: asInt(args['tokens'])! } : {}),
              ...(asInt(args['records']) !== undefined ? { records: asInt(args['records'])! } : {}),
            },
            'mcp-app',
          );
          return {
            content: [{ type: 'text', text: JSON.stringify(data) }],
            structuredContent: data,
            isError: Boolean(data.error),
          };
        }

        case 'ia_app_delivery': {
          const data = this.#engine.delivery(asString(args['seat']));
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_documents': {
          const data = { root: this.#engine.activeRoot, documents: this.#engine.documents() };
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_document_read': {
          const path = asString(args['path']);
          if (!path) throw new Error('path is required');
          const data = this.#engine.readDocument(path);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_methods': {
          const data = this.#engine.methods();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_consultations': {
          const data = {
            root: this.#engine.activeRoot,
            events: this.#engine.consultations({
              allWorkspaces: args['allWorkspaces'] === true,
              ...(asInt(args['limit']) !== undefined ? { limit: asInt(args['limit'])! } : {}),
            }),
          };
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_switch_workspace': {
          const root = asString(args['root']);
          if (!root) throw new Error('root is required');
          const data = this.#engine.switchWorkspace(root);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_refresh': {
          const data = this.#engine.refresh();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_set_scope': {
          const wsId =
            args['workspaceIdentity'] === null || args['workspaceIdentity'] === undefined || args['workspaceIdentity'] === ''
              ? null
              : asString(args['workspaceIdentity']) ?? null;
          const includeShared = args['includeSharedBands'] !== false;
          const data = this.#engine.setWorkspaceScope(wsId, includeShared);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_kb_overview': {
          const data = this.#engine.kbOverview();
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
        }

        case 'ia_app_kb_search': {
          const query = typeof args['query'] === 'string' ? args['query'] : '';
          const limit = asInt(args['limit']);
          const data = this.#engine.kbSearch(query, limit);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: !data.ok };
        }

        case 'ia_app_kb_read': {
          const locator = asString(args['locator']);
          if (!locator) throw new Error('locator is required');
          const data = this.#engine.kbRead(locator);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: !data.ok };
        }

        case 'ia_app_kb_traverse': {
          const identity = asString(args['identity']);
          if (!identity) throw new Error('identity is required');
          const steps = asInt(args['steps']);
          const data = this.#engine.kbTraverse(identity, steps);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: !data.ok };
        }

        default:
          throw new Error(`Unhandled tool: ${name}`);
      }
    } catch (error) {
      const payload = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: true,
      };
    }
  }

  close(): void {
    this.#state = 'closed';
    this.#engine.close();
  }
}
