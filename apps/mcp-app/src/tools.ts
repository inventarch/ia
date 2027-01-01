import { PHASES, PRIMITIVES, SHAPES } from '@inventarch/language';

export const APP_URI = 'ui://ia-explorer/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';

export const RESOURCE_META = Object.freeze({
  ui: {
    prefersBorder: false,
  },
  'com.google.antigravity/ui': {
    scrollable: true,
  },
});

const PANE_META = Object.freeze({
  ui: {
    resourceUri: APP_URI,
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'IA Context Explorer', hideFloatingComposer: true },
      { type: 'global', title: 'IA Context Explorer' },
    ],
  },
});

const INLINE_META = Object.freeze({
  ui: {
    resourceUri: APP_URI,
  },
});

const APP_ONLY_META = Object.freeze({
  ui: {
    visibility: ['app'],
  },
});

export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<{
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint: boolean;
  }>;
  readonly _meta: Readonly<Record<string, unknown>>;
}

const VIEWS = ['graph', 'overview', 'kb', 'systems', 'decisions', 'agents', 'playbooks', 'plans', 'records', 'documents'] as const;

export const TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: 'ia_open_explorer',
    title: 'IA Context Explorer',
    description:
      'Open or update the interactive InventArch Context Explorer UI showing systems, decisions, agents, playbooks, plans, tasks, IA records, documents, and live context graph construction and consultation. All parameters are optional; call with {} for the workspace overview and graph.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Optional absolute path to an IA workspace containing .ia/src.' },
        view: {
          type: 'string',
          enum: [...VIEWS],
          description: 'Initial tab to display (default: graph).',
        },
        workspaceScope: {
          type: 'string',
          description: 'Optional nested @workspace identity to scope the explorer closure to (for multi-workspace KBs).',
        },
        seat: { type: 'string', description: 'Optional record identity to seat an initial position consultation.' },
        shape: { type: 'string', enum: [...SHAPES], description: 'Optional intent shape for an initial consultation.' },
        phase: { type: 'string', enum: [...PHASES], description: 'Optional phase for an initial consultation.' },
        primitive: { type: 'string', enum: [...PRIMITIVES], description: 'Optional cognitive primitive.' },
        record: { type: 'string', description: 'Optional record identity to open immediately in the inspector.' },
        query: { type: 'string', description: 'Optional topical context query to consult on launch.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: PANE_META,
  },
  {
    name: 'ia_visualize_consultation',
    title: 'Visualize IA Consultation',
    description:
      'Run a live IA position (body(K)) or context (ia_context) consultation and visualize its step-by-step traversal, blocking governance reservation, playbook cells, omissions, and frontier in the IA Context Explorer.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['position', 'context'],
          description: 'Consultation mode: position (scope-key body(K)) or context (packet assembly). Default: position.',
        },
        root: { type: 'string', description: 'Optional absolute workspace path.' },
        seat: { type: 'string', description: 'Position seat identity or workspace-relative file path.' },
        shape: { type: 'string', enum: [...SHAPES], description: 'Position intent shape.' },
        phase: { type: 'string', enum: [...PHASES], description: 'Lifecycle phase.' },
        primitive: { type: 'string', enum: [...PRIMITIVES], description: 'Cognitive primitive.' },
        depth: { type: 'integer', minimum: 0, maximum: 2, description: 'Position hop depth (0..2).' },
        budget: { type: 'integer', minimum: 0, maximum: 64, description: 'Position loaded record budget (0..64).' },
        word: { type: 'string', description: 'Optional word filter for position consultation.' },
        text: { type: 'string', description: 'Context query text (supports @word name mentions).' },
        subject: { type: 'string', description: 'Optional context subject identity.' },
        ranking: { type: 'string', enum: ['native', 'topical'], description: 'Context ranking mode.' },
        tokens: { type: 'integer', minimum: 0, description: 'Context token budget.' },
        records: { type: 'integer', minimum: 0, description: 'Context record budget.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: INLINE_META,
  },
  {
    name: 'ia_app_overview',
    title: 'App: Workspace Overview',
    description: 'Fetch complete workspace overview, counts, admission health, laws, kits, sessions, and workspace switcher list.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_graph',
    title: 'App: Workspace Context Graph',
    description: 'Fetch all admitted graph nodes, directed edges, field references, location claims, dangling refs, and system topology.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_build_trace',
    title: 'App: Graph Build Pipeline Trace',
    description: 'Trace and time all 5 stages of IA context graph compilation, band resolution, wiring, and compliance admission.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_records',
    title: 'App: Records & Entity Catalog',
    description: 'Fetch filterable IA records plus enriched views of decisions, agents, playbooks, and governance rules.',
    inputSchema: {
      type: 'object',
      properties: {
        word: { type: 'string' },
        system: { type: 'string' },
        kind: { type: 'string' },
        band: { type: 'integer' },
        search: { type: 'string' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_record_detail',
    title: 'App: Record Detail',
    description: 'Fetch full structured sections, cognition cells, directed relationships, raw source lines, and linked document for one record.',
    inputSchema: {
      type: 'object',
      properties: {
        identity: { type: 'string' },
      },
      required: ['identity'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_consult_position',
    title: 'App: Consult Position',
    description: 'Execute a live position body(K) consultation and return step-by-step graph overlays and full PositionOutput.',
    inputSchema: {
      type: 'object',
      properties: {
        seat: { type: 'string' },
        seatPath: { type: 'string' },
        shape: { type: 'string', enum: [...SHAPES] },
        phase: { type: 'string', enum: [...PHASES] },
        primitive: { type: 'string', enum: [...PRIMITIVES] },
        depth: { type: 'integer', minimum: 0, maximum: 2 },
        budget: { type: 'integer', minimum: 0, maximum: 64 },
        word: { type: 'string' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_consult_context',
    title: 'App: Consult Context Packet',
    description: 'Execute a live ia_context consultation and return step-by-step graph overlays and full Packet.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        phase: { type: 'string', enum: [...PHASES] },
        primitive: { type: 'string', enum: [...PRIMITIVES] },
        category: { type: 'string' },
        move: { type: 'string' },
        subject: { type: 'string' },
        ranking: { type: 'string', enum: ['native', 'topical'] },
        tokens: { type: 'integer', minimum: 0 },
        records: { type: 'integer', minimum: 0 },
      },
      required: ['phase', 'primitive'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_delivery',
    title: 'App: Delivery Plans & Tasks',
    description: 'Fetch all workspace @plan records and the computed ia next delivery view (milestones, task DAG, verdicts, 5 state lines).',
    inputSchema: {
      type: 'object',
      properties: {
        seat: { type: 'string' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_documents',
    title: 'App: Workspace Documents',
    description: 'List cited and repository Markdown documents with bi-directional IA record citations and coverage claims.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_document_read',
    title: 'App: Read Document',
    description: 'Safely read one workspace document body with SHA-256 digest and citing IA records.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_methods',
    title: 'App: Kits, Lanes & Task Pins',
    description: 'Fetch installed kits, lane catalogues (work, knowledge, delivery), task pins, and recent sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_consultations',
    title: 'App: Live Consultation Feed',
    description: 'Fetch recent context graph consultations from this server and shared @inventarch/mcp-door telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        allWorkspaces: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_switch_workspace',
    title: 'App: Switch Workspace',
    description: 'Switch the active IA workspace root and return its fresh overview.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
      },
      required: ['root'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_refresh',
    title: 'App: Refresh Workspace',
    description: 'Reload .ia sources from disk and return the refreshed workspace overview.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_set_scope',
    title: 'App: Set Nested Workspace Scope',
    description: 'Scope the explorer views and graph to one nested @workspace closure (or null for the full repository).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceIdentity: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        includeSharedBands: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_kb_overview',
    title: 'App: Knowledge Base Overview & Check',
    description: 'Inspect .ia/knowledge.json selection, selected vs excluded records, and run @inventarch/kb check diagnostics.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_kb_search',
    title: 'App: Knowledge Base Full-Text Search',
    description: 'Search across KB-selected native records and linked markdown document bodies with exact snapshot citations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_kb_read',
    title: 'App: Knowledge Base Cited Body Read',
    description: 'Read a KB-selected record or fragment body with its exact kb-citation and SHA-256 digest.',
    inputSchema: {
      type: 'object',
      properties: {
        locator: { type: 'string' },
      },
      required: ['locator'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ia_app_kb_traverse',
    title: 'App: Knowledge Base Traversal',
    description: 'Traverse resolved outgoing edges inside the selected Knowledge Base snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        identity: { type: 'string' },
        steps: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['identity'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  },
]);

export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
