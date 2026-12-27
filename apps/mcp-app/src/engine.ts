import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BAND_OF,
  buildRegistry,
  compile,
  KERNEL_DIGEST,
  LANGUAGE_VERSION,
  parse,
  PHASES,
  PRIMITIVES,
  SHAPES,
} from '@inventarch/language';
import type {
  Band,
  CompiledChild,
  CompiledField,
  CompiledRecord,
  CompiledValue,
  Phase,
  Primitive,
  Shape,
  Term,
} from '@inventarch/language';
import { effectiveSeverity, laneOf, load } from '@inventarch/graph';
import type { Node } from '@inventarch/graph';
import {
  adoptedBindings,
  ANALYSIS_LIMITS,
  open as openDb,
  readInputs,
  readWorkspaceBytes,
} from '@inventarch/db';
import type { Handle } from '@inventarch/db';
import {
  context,
  deliveryView,
  position,
  readBody,
} from '@inventarch/runtime';
import type { DeliveryView, Packet } from '@inventarch/runtime';
import {
  ENTRIES,
  iaHome,
  laneCatalogue,
  readBindings,
  readRegistry,
  workspaceKits,
} from '@inventarch/runtime/method';
import {
  captureKnowledge,
  LIMITS as KB_LIMITS,
  openKnowledgeView,
  readKnowledgeSelection,
  selectableKnowledgeRecord,
} from '@inventarch/kb';
import type { KnowledgeSelection } from '@inventarch/kb';
import { ConsultationStore } from './trace.js';
import type {
  AdmissionFindingView,
  AgentRowView,
  BandSummary,
  BuildPipelineStage,
  BuildTraceResult,
  ConsultationEvent,
  ConsultationStageView,
  ContextConsultationResult,
  CountItem,
  DecisionRowView,
  DeliveryPlansView,
  DocumentBodyView,
  DocumentEntryView,
  ExplorerLaunchPayload,
  GovernanceRowView,
  GraphClaimView,
  GraphDanglingView,
  GraphEdgeView,
  GraphNodeView,
  InstalledKitSummary,
  KbOverviewResult,
  KbReadResult,
  KbSearchResult,
  KbTraverseResult,
  KbUnavailableItem,
  LawStatusView,
  MethodCatalogueLaneView,
  MethodsSummaryView,
  PlaybookRowView,
  PositionConsultationResult,
  RecentSessionView,
  RecordCellView,
  RecordDetailView,
  RecordFieldView,
  RecordRelationView,
  RecordsCatalogView,
  RecordSectionView,
  SystemTopologyView,
  TaskPinView,
  WorkspaceCandidate,
  WorkspaceGraphData,
  WorkspaceOverview,
  WorkspaceScopeNode,
  WorkspaceScopeState,
} from './types.js';

const BAND_LABELS: Readonly<Record<Band, string>> = {
  0: 'Runtime (0)',
  10: 'Floor (10)',
  50: 'Installed (50)',
  90: 'Adopted (90)',
  100: 'Authored (100)',
};

const DOC_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.nx',
  '.scratch',
  '.worktrees',
  '.claude',
  '.playwright-mcp',
  'dist',
  'build',
  'artifacts',
  'vendor',
  '.pnpm-store',
]);

const MAX_DISCOVERED_DOCS = 180;
const MAX_DOC_BYTES = 512 * 1024;

function normalizePath(p: string): string {
  return p.replaceAll('\\', '/');
}

function toFileUri(root: string, relPath: string): string {
  return pathToFileURL(resolve(root, relPath)).href;
}

function formatTerms(terms: readonly Term[] | undefined): string | undefined {
  if (!terms || terms.length === 0) return undefined;
  return terms.map((t) => `${t.axis} is ${t.value}`).join(' and ');
}

function formatCompiledValue(value: CompiledValue): string {
  switch (value.kind) {
    case 'scalar':
    case 'string':
    case 'prose':
      return value.text;
    case 'ref':
      return `@${value.discriminator} ${value.name}${value.fragment ? `#${value.fragment}` : ''}`;
    case 'list':
      return value.items.map(formatCompiledValue).join(', ');
    case 'block':
      return '(block)';
    case 'none':
      return '';
  }
}

function extractValueRefs(
  value: CompiledValue,
  resolveRef: (discriminator: string, name: string) => string | undefined,
): { readonly discriminator: string; readonly name: string; readonly identity?: string }[] {
  if (value.kind === 'ref') {
    const identity = resolveRef(value.discriminator, value.name);
    return [{ discriminator: value.discriminator, name: value.name, ...(identity ? { identity } : {}) }];
  }
  if (value.kind === 'list') {
    return value.items.flatMap((item) => extractValueRefs(item, resolveRef));
  }
  return [];
}

function convertChild(
  child: CompiledChild,
  resolveRef: (discriminator: string, name: string) => string | undefined,
): RecordFieldView {
  if ('item' in child) {
    return {
      key: '-',
      value: formatCompiledValue(child.item),
      refs: extractValueRefs(child.item, resolveRef),
      line: child.span.line,
    };
  }
  const field: CompiledField = child;
  return {
    key: field.key,
    value: formatCompiledValue(field.value),
    refs: extractValueRefs(field.value, resolveRef),
    ...(field.when && field.when.length > 0 ? { when: field.when } : {}),
    line: field.span.line,
    ...(field.fields && field.fields.length > 0
      ? { children: field.fields.map((c) => convertChild(c, resolveRef)) }
      : {}),
  };
}

function findField(node: CompiledRecord, sectionName: string, keyName: string): CompiledField | undefined {
  if (sectionName === 'head') {
    return node.head.find((f) => f.key === keyName);
  }
  const section = node.sections.find((s) => s.name === sectionName);
  if (!section) return undefined;
  for (const child of section.fields) {
    if ('key' in child && child.key === keyName) return child;
  }
  return undefined;
}

function fieldString(node: CompiledRecord, sectionName: string, keyName: string): string | undefined {
  const field = findField(node, sectionName, keyName);
  if (!field) return undefined;
  const text = formatCompiledValue(field.value).trim();
  return text.length > 0 ? text : undefined;
}

function fieldStrings(node: CompiledRecord, sectionName: string, keyName: string): string[] {
  const field = findField(node, sectionName, keyName);
  if (!field) return [];
  if (field.value.kind === 'list') {
    return field.value.items.map(formatCompiledValue).filter((s) => s.length > 0);
  }
  const single = formatCompiledValue(field.value).trim();
  return single.length > 0 ? [single] : [];
}

function sourceLocatorOf(node: CompiledRecord): string | undefined {
  for (const section of node.sections) {
    for (const child of section.fields) {
      if ('key' in child && child.key === 'source') {
        const text = formatCompiledValue(child.value).trim();
        if (text.length > 0) return text;
      }
    }
  }
  return undefined;
}

function sortedCounts(map: Map<string, number>): CountItem[] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, count]) => ({ key, count }));
}

function hasIaWorkspace(dir: string): boolean {
  try {
    return existsSync(join(dir, '.ia', 'src'));
  } catch {
    return false;
  }
}

function mapCells(node: Node): RecordCellView[] {
  return node.cells.map((c) => {
    const cond = formatTerms(c.condition);
    return {
      phase: c.phase,
      primitive: c.primitive,
      primary: c.primary,
      text: c.text,
      ...(cond ? { condition: cond } : {}),
      line: c.span.line,
      endLine: c.span.endLine,
    };
  });
}

export interface EngineOptions {
  readonly root: string;
  readonly kits?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly traceFile?: string;
  readonly persistTraces?: boolean;
}

export class WorkspaceEngine {
  readonly #launchRoot: string;
  readonly #kitsDir: string | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #traces: ConsultationStore;
  readonly #customRoots = new Set<string>();
  #activeRoot: string;
  #handle: Handle | undefined;
  #token: string | undefined;
  #openError: string | undefined;
  #buildTraceCache: BuildTraceResult | undefined;
  #activeWorkspaceScope: string | null = null;
  #includeSharedBands = true;
  #kbCache: {
    readonly key: string;
    readonly view: ReturnType<typeof openKnowledgeView>;
  } | undefined;

  constructor(options: EngineOptions) {
    this.#launchRoot = resolve(options.root);
    this.#kitsDir = options.kits ?? options.env?.['IA_KITS_DIR'] ?? process.env['IA_KITS_DIR'];
    this.#env = options.env ?? process.env;
    this.#traces = new ConsultationStore({
      ...(options.traceFile ? { filePath: options.traceFile } : {}),
      ...(options.persistTraces !== undefined ? { persist: options.persistTraces } : {}),
      env: this.#env,
    });

    const initial = this.#pickInitialRoot(this.#launchRoot);
    this.#activeRoot = initial;
    this.#openWorkspace(initial);
  }

  get activeRoot(): string {
    return this.#activeRoot;
  }

  get traceStore(): ConsultationStore {
    return this.#traces;
  }

  close(): void {
    this.#closeKbCache();
    this.#handle?.close();
    this.#handle = undefined;
    this.#token = undefined;
  }

  #closeKbCache(): void {
    if (this.#kbCache) {
      try {
        this.#kbCache.view.close();
      } catch {
        // Ignore close errors
      }
      this.#kbCache = undefined;
    }
  }

  #pickInitialRoot(requested: string): string {
    if (hasIaWorkspace(requested)) return requested;
    const candidates = this.discoverWorkspaces();
    if (candidates.length > 0) return candidates[0]!.root;
    return requested;
  }

  #openWorkspace(root: string): void {
    this.#closeKbCache();
    this.#handle?.close();
    this.#handle = undefined;
    this.#token = undefined;
    this.#openError = undefined;
    this.#buildTraceCache = undefined;
    this.#activeWorkspaceScope = null;
    this.#includeSharedBands = true;
    this.#activeRoot = resolve(root);
    if (!hasIaWorkspace(this.#activeRoot)) {
      this.#openError = `No .ia/src directory found at ${this.#activeRoot}`;
      return;
    }
    try {
      const handle = openDb(this.#activeRoot, { cache: false, limits: ANALYSIS_LIMITS });
      const scope = handle.resolveScope({ pinned: true });
      this.#handle = handle;
      this.#token = scope.token;
    } catch (error) {
      this.#openError = error instanceof Error ? error.message : String(error);
    }
  }

  #requireOpen(): { readonly handle: Handle; readonly token: string } {
    if (!this.#handle || !this.#token) {
      throw new Error(this.#openError ?? `Workspace at ${this.#activeRoot} is not open`);
    }
    return { handle: this.#handle, token: this.#token };
  }

  discoverWorkspaces(): WorkspaceCandidate[] {
    const seen = new Map<string, WorkspaceCandidate>();
    const add = (dir: string, source: WorkspaceCandidate['source']): void => {
      try {
        const abs = resolve(dir);
        const key = normalizePath(abs).toLowerCase();
        if (seen.has(key) || !hasIaWorkspace(abs)) return;
        seen.set(key, {
          root: abs,
          name: basename(abs) || abs,
          source,
          active: normalizePath(abs).toLowerCase() === normalizePath(this.#activeRoot ?? '').toLowerCase(),
        });
      } catch {
        // Ignore invalid path
      }
    };

    add(this.#launchRoot, 'launch');
    for (const custom of this.#customRoots) add(custom, 'custom');

    const extraEnv = this.#env['IA_WORKSPACES'];
    if (extraEnv) {
      const sep = process.platform === 'win32' ? ';' : ':';
      for (const entry of extraEnv.split(sep).map((s) => s.trim()).filter(Boolean)) {
        add(entry, 'custom');
      }
    }

    // Scan sibling directories of launchRoot (e.g. g:\inventarch\{ia, marketplace, ia-apps, ia-kb})
    try {
      const parent = dirname(this.#launchRoot);
      if (parent !== this.#launchRoot && existsSync(parent)) {
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            add(join(parent, entry.name), 'sibling');
          }
        }
      }
    } catch {
      // Non-fatal
    }

    // Registered workspaces from IA home
    try {
      const home = iaHome(this.#env);
      const reg = readRegistry(home);
      for (const row of reg.workspaces) add(row.root, 'registry');
      const runtimeWs = join(home, 'workspace-runtime-v1', 'registry', 'workspaces.json');
      if (existsSync(runtimeWs)) {
        const parsed = JSON.parse(readFileSync(runtimeWs, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object') {
          const list = Array.isArray(parsed)
            ? parsed
            : Array.isArray((parsed as Record<string, unknown>)['workspaces'])
              ? ((parsed as Record<string, unknown>)['workspaces'] as unknown[])
              : Object.values(parsed as Record<string, unknown>);
          for (const item of list) {
            if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['root'] === 'string') {
              add((item as Record<string, unknown>)['root'] as string, 'registry');
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }

    return [...seen.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  }

  switchWorkspace(root: string): WorkspaceOverview {
    if (!isAbsolute(root)) throw new Error(`Workspace root must be an absolute path: ${root}`);
    const abs = resolve(root);
    if (!hasIaWorkspace(abs)) throw new Error(`No .ia/src workspace found at ${abs}`);
    this.#customRoots.add(abs);
    this.#openWorkspace(abs);
    return this.overview();
  }

  refresh(): WorkspaceOverview {
    this.#closeKbCache();
    this.#buildTraceCache = undefined;
    if (this.#handle) {
      try {
        this.#handle.refresh();
        const scope = this.#handle.resolveScope({ pinned: true });
        this.#token = scope.token;
        this.#openError = undefined;
      } catch {
        this.#openWorkspace(this.#activeRoot);
      }
    } else {
      this.#openWorkspace(this.#activeRoot);
    }
    return this.overview();
  }

  setWorkspaceScope(workspaceIdentity: string | null, includeSharedBands = true): WorkspaceOverview {
    const { handle, token } = this.#requireOpen();
    if (workspaceIdentity !== null && workspaceIdentity.trim().length > 0) {
      const node = handle.get(workspaceIdentity.trim(), { within: token });
      if (!node || node.discriminator !== 'workspace') {
        throw new Error(`Not an admitted @workspace record: ${workspaceIdentity}`);
      }
      this.#activeWorkspaceScope = node.identity;
    } else {
      this.#activeWorkspaceScope = null;
    }
    this.#includeSharedBands = includeSharedBands;
    this.#closeKbCache();
    return this.overview();
  }

  #readSelectionSafe(): { readonly selection?: KnowledgeSelection; readonly hasFile: boolean; readonly error?: string } {
    const hasFile = existsSync(join(this.#activeRoot, '.ia', 'knowledge.json'));
    if (!hasFile) return { hasFile: false };
    try {
      const selection = readKnowledgeSelection(this.#activeRoot);
      return { hasFile: true, ...(selection ? { selection } : {}) };
    } catch (error) {
      return { hasFile: true, error: error instanceof Error ? error.message : String(error) };
    }
  }

  #computeClosureIds(handle: Handle, token: string, workspaceId: string, includeSharedBands: boolean): ReadonlySet<string> {
    const snapshot = handle.snapshot({ within: token });
    const roots = handle.roots({ within: token });
    const allDeclared = new Set(roots.map((r) => r.root));
    const own = new Set(roots.filter((r) => r.workspace === workspaceId).map((r) => r.root));
    const rootOf = new Map(snapshot.membership.map((m) => [m.identity, m.root]));
    const allowed = new Set<string>([workspaceId]);
    for (const node of snapshot.records) {
      if (node.identity === workspaceId) {
        allowed.add(node.identity);
        continue;
      }
      const isShared = node.band === 10 || node.band === 90;
      if (isShared) {
        if (includeSharedBands) allowed.add(node.identity);
        continue;
      }
      const r = rootOf.get(node.identity);
      const inOwn = r !== undefined && (own.size > 0 ? own.has(r) : !allDeclared.has(r));
      if (inOwn) allowed.add(node.identity);
    }
    return allowed;
  }

  #buildWorkspaceTree(handle: Handle, token: string): WorkspaceScopeNode[] {
    const snapshot = handle.snapshot({ within: token });
    const roots = handle.roots({ within: token });
    const wsRecords = snapshot.records.filter((r) => r.discriminator === 'workspace');
    if (wsRecords.length === 0) return [];

    const wsIds = new Set(wsRecords.map((r) => r.identity));
    const repoWs = handle.repositoryWorkspace({ within: token });

    // Determine parent workspace by `govern` in (i.e. governed-by @workspace) or folder ancestry
    const parentOf = new Map<string, string>();
    const dirOf = (p: string): string => {
      const norm = normalizePath(p);
      const idx = norm.lastIndexOf('/');
      return idx >= 0 ? norm.slice(0, idx) : '';
    };
    const byDir = new Map<string, string>();
    for (const ws of wsRecords) {
      if (ws.band === 100 && ws.source.path.startsWith('.ia/src/')) {
        byDir.set(dirOf(ws.source.path), ws.identity);
      }
    }

    for (const ws of wsRecords) {
      if (ws.identity === repoWs) continue;
      // Check path ancestry first for nested .ia/src/org/... workspaces
      const wsDir = dirOf(ws.source.path);
      let cursor = wsDir;
      let ancestor: string | undefined;
      while (cursor.includes('/')) {
        cursor = cursor.slice(0, cursor.lastIndexOf('/'));
        const hit = byDir.get(cursor);
        if (hit && hit !== ws.identity) {
          ancestor = hit;
          break;
        }
      }
      if (ancestor) {
        parentOf.set(ws.identity, ancestor);
        continue;
      }
      // Fallback: governed-by @workspace edge
      const rows = handle.directedView(ws.identity, { within: token });
      const gov = rows.find((r) => r.kind === 'edge' && r.predicate === 'govern' && r.direction === 'in' && wsIds.has(r.counterpart));
      if (gov && gov.counterpart !== ws.identity) {
        parentOf.set(ws.identity, gov.counterpart);
      } else if (repoWs && ws.identity !== repoWs) {
        parentOf.set(ws.identity, repoWs);
      }
    }

    // Break any cycle safely
    const safeDepth = (id: string): number => {
      const seen = new Set<string>([id]);
      let cur = parentOf.get(id);
      let depth = 0;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        depth++;
        cur = parentOf.get(cur);
      }
      return depth;
    };

    const items = new Map<string, WorkspaceScopeNode>();
    for (const ws of wsRecords) {
      const ownRoots = [...new Set(roots.filter((r) => r.workspace === ws.identity).map((r) => r.root || '.'))].sort();
      const authoredClosure = this.#computeClosureIds(handle, token, ws.identity, false);
      const fullClosure = this.#computeClosureIds(handle, token, ws.identity, true);
      const says = fieldString(ws, 'meaning', 'says');
      const parent = parentOf.get(ws.identity);
      items.set(ws.identity, {
        identity: ws.identity,
        name: ws.name,
        band: ws.band,
        sourcePath: ws.source.path,
        ...(says ? { says } : {}),
        ...(parent ? { parent } : {}),
        depth: safeDepth(ws.identity),
        declaredRoots: ownRoots,
        authoredCount: authoredClosure.size,
        closureCount: fullClosure.size,
      });
    }

    // Pre-order DFS traversal for clean tree ordering
    const children = new Map<string, string[]>();
    const topLevel: string[] = [];
    for (const ws of wsRecords) {
      const p = parentOf.get(ws.identity);
      if (!p || !items.has(p) || p === ws.identity) {
        topLevel.push(ws.identity);
      } else {
        const list = children.get(p) ?? [];
        list.push(ws.identity);
        children.set(p, list);
      }
    }
    const sortIds = (ids: string[]) =>
      ids.sort((a, b) => {
        if (a === repoWs) return -1;
        if (b === repoWs) return 1;
        const na = items.get(a)!;
        const nb = items.get(b)!;
        return nb.band - na.band || nb.authoredCount - na.authoredCount || na.name.localeCompare(nb.name);
      });

    const ordered: WorkspaceScopeNode[] = [];
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const item = items.get(id);
      if (item) ordered.push(item);
      for (const child of sortIds(children.get(id) ?? [])) visit(child);
    };
    for (const id of sortIds(topLevel)) visit(id);
    for (const ws of wsRecords) visit(ws.identity);
    return ordered;
  }

  #buildNodeViews(
    handle: Handle,
    token: string,
    options: { readonly ignoreScope?: boolean } = {},
  ): {
    readonly nodes: GraphNodeView[];
    readonly nodeMap: Map<string, GraphNodeView>;
    readonly rawMap: Map<string, Node>;
    readonly stewardBySystem: Map<string, string>;
    readonly edges: GraphEdgeView[];
    readonly claims: GraphClaimView[];
    readonly dangling: GraphDanglingView[];
  } {
    const snapshot = handle.snapshot({ within: token });
    const allowedIds =
      !options.ignoreScope && this.#activeWorkspaceScope !== null
        ? this.#computeClosureIds(handle, token, this.#activeWorkspaceScope, this.#includeSharedBands)
        : null;
    const records = allowedIds ? snapshot.records.filter((r) => allowedIds.has(r.identity)) : snapshot.records;
    const rawMap = new Map<string, Node>(snapshot.records.map((r) => [r.identity, r]));
    const { selection } = this.#readSelectionSafe();

    const stewardBySystem = new Map<string, string>();
    for (const r of snapshot.records) {
      if (r.discriminator === 'system') {
        const stewardField = findField(r, 'head', 'steward');
        if (stewardField) {
          const refText = formatCompiledValue(stewardField.value);
          const resolved = this.#resolveFirstRef(rawMap, stewardField.value);
          stewardBySystem.set(r.name, resolved ?? refText);
        }
      }
    }

    const edgeSet = new Map<string, GraphEdgeView>();
    const edgeCountByNode = new Map<string, number>();
    const bump = (id: string) => edgeCountByNode.set(id, (edgeCountByNode.get(id) ?? 0) + 1);

    for (const r of records) {
      const rows = handle.directedView(r.identity, { within: token });
      for (const row of rows) {
        if (allowedIds && !allowedIds.has(row.counterpart)) continue;
        if (row.kind === 'field-ref') {
          if (row.direction !== 'out') continue;
          const id = `ref|${r.identity}|${row.field}|${row.counterpart}`;
          if (!edgeSet.has(id)) {
            edgeSet.set(id, {
              id,
              from: r.identity,
              to: row.counterpart,
              kind: 'field-ref',
              spelling: row.field,
              field: row.field,
              sourcePath: row.source.path,
              sourceLine: row.source.line,
            });
            bump(r.identity);
            bump(row.counterpart);
          }
        } else {
          if (row.direction !== 'out') continue;
          const cond = formatTerms(row.condition);
          const id = `edge|${r.identity}|${row.predicate}|${row.counterpart}|${cond ?? ''}`;
          if (!edgeSet.has(id)) {
            edgeSet.set(id, {
              id,
              from: r.identity,
              to: row.counterpart,
              kind: 'edge',
              predicate: row.predicate,
              spelling: row.spelling,
              ...(cond ? { condition: cond } : {}),
              declaredBy: row.declaredBy,
              sourcePath: row.source.path,
              sourceLine: row.source.line,
            });
            bump(r.identity);
            bump(row.counterpart);
          }
        }
      }
    }

    // Collect claims declared on admitted records
    const claims: GraphClaimView[] = [];
    const CLAIM_KEYS: readonly [string, string][] = [
      ['authority', 'covers'],
      ['subject', 'covers'],
      ['work', 'covers'],
      ['hook', 'paths'],
      ['check', 'covers'],
    ];
    for (const r of records) {
      for (const [sec, key] of CLAIM_KEYS) {
        const field = findField(r, sec, key);
        if (!field) continue;
        const vals =
          field.value.kind === 'list'
            ? field.value.items.map(formatCompiledValue)
            : [formatCompiledValue(field.value)];
        for (const selection of vals) {
          if (!selection) continue;
          claims.push({
            from: r.identity,
            field: `${sec}.${key}`,
            selection,
            path: r.source.path,
            line: field.span.line,
          });
        }
      }
    }

    // Dangling edges via traverse depth 1 over scoped identities
    const dangling: GraphDanglingView[] = [];
    if (records.length > 0) {
      const walk = handle.traverse({
        within: token,
        start: records.map((r) => r.identity),
        depth: 1,
      });
      const seenDangling = new Set<string>();
      for (const d of walk.dangling) {
        if (!d.from) continue;
        const target =
          d.reference.kind === 'identity'
            ? d.reference.identity
            : `@${d.reference.discriminator} ${d.reference.name}`;
        const key = `${d.from}|${d.predicate}|${target}`;
        if (seenDangling.has(key)) continue;
        seenDangling.add(key);
        dangling.push({
          from: d.from,
          predicate: d.predicate,
          target,
          path: d.source.path,
          line: d.source.line,
        });
      }
    }

    const nodes: GraphNodeView[] = records.map((r) => {
      const says = fieldString(r, 'meaning', 'says');
      const title = fieldString(r, 'work', 'title') ?? fieldString(r, 'head', 'title');
      const status = fieldString(r, 'work', 'status') ?? fieldString(r, 'decision', 'status');
      const severity = effectiveSeverity(r.dimensions, {});
      const sourceLocator = sourceLocatorOf(r);
      const steward = stewardBySystem.get(r.system);
      const isAuthoredCandidate =
        r.placement.kind === 'authored' && r.source.path.startsWith('.ia/src/') && !r.source.path.startsWith('.ia/src/floor/');
      const kbStatus: GraphNodeView['kbStatus'] = !isAuthoredCandidate
        ? 'non-authored'
        : selectableKnowledgeRecord(r, selection)
          ? 'selected'
          : 'excluded';
      return {
        identity: r.identity,
        name: r.name,
        displayName: r.displayName,
        word: r.discriminator,
        kind: r.kind,
        lane: laneOf(r),
        system: r.system,
        ...(steward ? { steward } : {}),
        band: r.band,
        placement: r.placement.kind,
        reach: r.reach,
        digest: r.digest,
        source: r.source,
        ...(says ? { says } : {}),
        ...(title ? { title } : {}),
        ...(status ? { status } : {}),
        ...(severity ? { severity } : {}),
        ...(sourceLocator ? { sourceLocator } : {}),
        cellCount: r.cells.length,
        sectionCount: r.sections.length,
        edgeCount: edgeCountByNode.get(r.identity) ?? 0,
        kbStatus,
        dimensions: r.dimensions as unknown as Readonly<Record<string, unknown>>,
      };
    });

    const nodeMap = new Map(nodes.map((n) => [n.identity, n]));
    return {
      nodes,
      nodeMap,
      rawMap,
      stewardBySystem,
      edges: [...edgeSet.values()],
      claims,
      dangling,
    };
  }

  #resolveFirstRef(rawMap: ReadonlyMap<string, Node>, value: CompiledValue): string | undefined {
    const find = (disc: string, name: string): string | undefined => {
      const lower = name.toLowerCase();
      for (const n of rawMap.values()) {
        if (n.discriminator === disc && n.name.toLowerCase() === lower) return n.identity;
      }
      return undefined;
    };
    if (value.kind === 'ref') return find(value.discriminator, value.name);
    if (value.kind === 'list') {
      for (const item of value.items) {
        if (item.kind === 'ref') {
          const hit = find(item.discriminator, item.name);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  }

  #readKitsAndBindings(root: string): { readonly kits: InstalledKitSummary[]; readonly bindingsCount: number } {
    const kits: InstalledKitSummary[] = [];
    let bindingsCount = 0;
    try {
      const home = iaHome(this.#env);
      const sources = {
        ...(this.#kitsDir ? { bundled: resolve(this.#kitsDir) } : {}),
        home: join(home, 'kits'),
      };
      const found = workspaceKits(sources, hasIaWorkspace(root) ? root : null, this.#env);
      for (const k of found.kits) {
        kits.push({
          id: k.id,
          version: k.latest?.version ?? k.version ?? 'unreleased',
          source: k.origin,
          path: k.dir,
        });
      }
      for (const m of found.missing) {
        kits.push({
          id: m.id,
          version: m.version,
          source: m.package,
        });
      }
    } catch {
      // Non-fatal
    }
    try {
      const bindings = readBindings(root);
      if (bindings) {
        bindingsCount = Object.keys(bindings.bindings).length;
      }
    } catch {
      // Non-fatal
    }
    return { kits, bindingsCount };
  }

  #readRecentSessions(limit = 15): RecentSessionView[] {
    const out: RecentSessionView[] = [];
    try {
      const dir = join(iaHome(this.#env), 'sessions-v1');
      if (!existsSync(dir)) return [];
      const files = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
        .map((e) => {
          const full = join(dir, e.name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, limit);
      for (const file of files) {
        const lines = readFileSync(file.full, 'utf8').split(/\r?\n/).filter(Boolean);
        const last = lines.at(-1);
        if (!last) continue;
        try {
          const parsed = JSON.parse(last) as Record<string, unknown>;
          const sessionId = typeof parsed['sessionId'] === 'string' ? parsed['sessionId'] : basename(file.full, '.jsonl');
          const timestamp =
            typeof parsed['timestamp'] === 'string'
              ? parsed['timestamp']
              : typeof parsed['startedAt'] === 'string'
                ? parsed['startedAt']
                : new Date(file.mtime).toISOString();
          const root = typeof parsed['root'] === 'string' ? parsed['root'] : '';
          const workspace = typeof parsed['workspace'] === 'string' ? parsed['workspace'] : null;
          const claim =
            parsed['claim'] && typeof parsed['claim'] === 'object'
              ? {
                  path: String((parsed['claim'] as Record<string, unknown>)['path'] ?? ''),
                  mode: String((parsed['claim'] as Record<string, unknown>)['mode'] ?? ''),
                }
              : undefined;
          out.push({ sessionId, timestamp, root, workspace, ...(claim ? { claim } : {}) });
        } catch {
          // Ignore malformed log
        }
      }
    } catch {
      // Non-fatal
    }
    return out;
  }

  #readTaskPins(limit = 20): TaskPinView[] {
    const pins: TaskPinView[] = [];
    try {
      const workDir = join(iaHome(this.#env), 'work-v1');
      if (!existsSync(workDir)) return [];
      for (const proj of readdirSync(workDir, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const projPath = join(workDir, proj.name);
        for (const taskDir of readdirSync(projPath, { withFileTypes: true })) {
          if (!taskDir.isDirectory()) continue;
          const pinPath = join(projPath, taskDir.name, 'pin.json');
          if (!existsSync(pinPath)) continue;
          try {
            const raw = JSON.parse(readFileSync(pinPath, 'utf8')) as Record<string, unknown>;
            const mtime = statSync(pinPath).mtime.toISOString();
            const ws = raw['workspace'] as Record<string, unknown> | undefined;
            const intent = raw['intent'] as Record<string, unknown> | undefined;
            const kit = raw['kit'] as Record<string, unknown> | undefined;
            const key =
              typeof intent?.['key'] === 'string'
                ? intent['key']
                : typeof raw['key'] === 'string'
                  ? raw['key']
                  : 'pinned';
            const kitId = typeof kit?.['id'] === 'string' ? `${kit['id']}@${String(kit['version'] ?? '')}` : undefined;
            const wsRoot = typeof ws?.['root'] === 'string' ? ws['root'] : undefined;
            pins.push({
              project: proj.name,
              task: taskDir.name,
              key,
              ...(kitId ? { kit: kitId } : {}),
              updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : mtime,
              ...(wsRoot ? { workspaceRoot: wsRoot } : {}),
            });
          } catch {
            // Skip unreadable pin
          }
        }
      }
    } catch {
      // Non-fatal
    }
    return pins
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, limit);
  }

  overview(): WorkspaceOverview {
    const { handle, token } = this.#requireOpen();
    const built = this.#buildNodeViews(handle, token);
    const snapshot = handle.snapshot({ within: token });
    const repoWsId = handle.repositoryWorkspace({ within: token }) ?? null;
    const repoWsNode = repoWsId ? built.nodeMap.get(repoWsId) : undefined;
    const report = handle.report;

    const bandCounts = new Map<Band, number>([
      [100, 0],
      [90, 0],
      [50, 0],
      [10, 0],
      [0, 0],
    ]);
    const kindCounts = new Map<string, number>();
    const wordCounts = new Map<string, number>();
    const sysCounts = new Map<string, number>();
    for (const n of built.nodes) {
      bandCounts.set(n.band, (bandCounts.get(n.band) ?? 0) + 1);
      kindCounts.set(n.kind, (kindCounts.get(n.kind) ?? 0) + 1);
      wordCounts.set(n.word, (wordCounts.get(n.word) ?? 0) + 1);
      sysCounts.set(n.system, (sysCounts.get(n.system) ?? 0) + 1);
    }

    const byBand: BandSummary[] = ([100, 90, 50, 10, 0] as const).map((band) => ({
      band,
      label: BAND_LABELS[band],
      count: bandCounts.get(band) ?? 0,
    }));

    const findings: AdmissionFindingView[] = [];
    const verdicts = report.verdicts.map((v) => {
      for (const f of v.findings) {
        findings.push({
          check: v.check,
          severity: f.severity,
          code: f.code,
          path: f.path,
          line: f.line,
          message: f.message,
        });
      }
      return { check: v.check, outcome: v.outcome, count: v.findings.length };
    });

    const laws: LawStatusView[] = handle.laws().map((l) => {
      const node = built.nodeMap.get(l.identity);
      const detail =
        l.suspendedBy !== null
          ? `Suspended by ${l.suspendedBy}`
          : l.checks.length > 0
            ? `Enforced by ${l.checks.join(', ')}`
            : undefined;
      return {
        identity: l.identity,
        name: node?.name ?? l.identity.split('/').at(-1) ?? l.identity,
        state: l.state,
        severity: l.severity,
        ...(detail ? { message: detail } : {}),
      };
    });

    const captured = handle.capturedAuthoredRevision;
    const freshness: WorkspaceOverview['freshness'] =
      captured === undefined ? 'no-capture' : captured === snapshot.authoredRevision ? 'current' : 'stale';

    const docs = this.documents();
    const { kits, bindingsCount } = this.#readKitsAndBindings(this.#activeRoot);
    const workspaceTree = this.#buildWorkspaceTree(handle, token);
    const activeScopeNode = this.#activeWorkspaceScope
      ? workspaceTree.find((w) => w.identity === this.#activeWorkspaceScope)
      : undefined;
    const activeScope: WorkspaceScopeState = {
      workspaceIdentity: this.#activeWorkspaceScope,
      workspaceName: activeScopeNode?.name ?? null,
      includeSharedBands: this.#includeSharedBands,
    };
    const { hasFile: hasSelectionFile } = this.#readSelectionSafe();
    const selectedCount = built.nodes.filter((n) => n.kbStatus === 'selected').length;
    const excludedCount = built.nodes.filter((n) => n.kbStatus === 'excluded').length;
    const nonAuthoredCount = built.nodes.filter((n) => n.kbStatus === 'non-authored').length;

    return {
      root: this.#activeRoot,
      workspaceIdentity: repoWsId,
      workspaceName: repoWsNode?.name ?? basename(this.#activeRoot),
      ...(repoWsNode?.says ? { workspaceSays: repoWsNode.says } : {}),
      activeScope,
      workspaceTree,
      kbSummary: {
        hasSelectionFile,
        selectedCount,
        excludedCount,
        nonAuthoredCount,
      },
      revision: snapshot.revision,
      authoredRevision: snapshot.authoredRevision,
      ...(captured ? { capturedRevision: captured } : {}),
      freshness,
      workspaces: this.discoverWorkspaces(),
      totals: {
        records: built.nodes.length,
        systems: snapshot.systems.length,
        edges: built.edges.filter((e) => e.kind === 'edge').length,
        fieldRefs: built.edges.filter((e) => e.kind === 'field-ref').length,
        claims: built.claims.length,
        dangling: built.dangling.length,
        documents: docs.length,
        playbooks: built.nodes.filter((n) => n.word === 'playbook').length,
        decisions: built.nodes.filter((n) => n.word === 'decision').length,
        agents: built.nodes.filter((n) => n.word === 'agent' || n.word === 'agent-profile').length,
        plans: built.nodes.filter((n) => n.word === 'plan').length,
        tasks: built.nodes.filter((n) => n.word === 'task').length,
        unadmitted: handle.unadmitted.length,
        shadows: report.shadows.length,
      },
      byBand,
      byKind: sortedCounts(kindCounts),
      byWord: sortedCounts(wordCounts),
      bySystem: sortedCounts(sysCounts),
      admission: {
        outcome: report.outcome,
        verdicts,
        findings: findings.slice(0, 200),
        shadows: report.shadows.slice(0, 100),
        unadmitted: handle.unadmitted.slice(0, 100).map((u) => ({
          ...(u.identity ? { identity: u.identity } : {}),
          ...(u.word ? { word: u.word } : {}),
          ...(u.name ? { name: u.name } : {}),
          band: u.band,
          path: u.path,
          line: u.line,
          code: u.finding.code,
          message: u.finding.message,
        })),
        laws,
      },
      declaredRoots: handle.roots({ within: token }).map((r) => ({ workspace: r.workspace, root: r.root })),
      words: [...handle.words({ within: token })],
      kits,
      bindingsCount,
      recentSessions: this.#readRecentSessions(10),
      taskPins: this.#readTaskPins(12),
      consultationsCount: this.#traces.list({ root: this.#activeRoot, limit: 200 }).length,
    };
  }

  graph(): WorkspaceGraphData {
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const built = this.#buildNodeViews(handle, token);
    const repoWsId = handle.repositoryWorkspace({ within: token }) ?? null;

    const wordsBySystem = new Map<string, Set<string>>();
    const recordsBySystem = new Map<string, number>();
    const edgesBySystem = new Map<string, number>();
    for (const n of built.nodes) {
      recordsBySystem.set(n.system, (recordsBySystem.get(n.system) ?? 0) + 1);
      let ws = wordsBySystem.get(n.system);
      if (!ws) {
        ws = new Set();
        wordsBySystem.set(n.system, ws);
      }
      ws.add(n.word);
    }
    for (const e of built.edges) {
      const fromSys = built.nodeMap.get(e.from)?.system;
      const toSys = built.nodeMap.get(e.to)?.system;
      if (fromSys) edgesBySystem.set(fromSys, (edgesBySystem.get(fromSys) ?? 0) + 1);
      if (toSys && toSys !== fromSys) edgesBySystem.set(toSys, (edgesBySystem.get(toSys) ?? 0) + 1);
    }

    const systemNodes = built.nodes.filter((n) => n.word === 'system');
    const seenSys = new Set<string>();
    const systems: SystemTopologyView[] = [];
    for (const sn of systemNodes) {
      seenSys.add(sn.name);
      const steward = built.stewardBySystem.get(sn.name);
      systems.push({
        identity: sn.identity,
        name: sn.name,
        band: sn.band,
        ...(steward ? { steward } : {}),
        ...(sn.says ? { says: sn.says } : {}),
        words: [...(wordsBySystem.get(sn.name) ?? [])].sort(),
        recordCount: recordsBySystem.get(sn.name) ?? 0,
        edgeCount: edgesBySystem.get(sn.name) ?? 0,
        sourcePath: sn.source.path,
        sourceLine: sn.source.line,
      });
    }
    for (const sysName of snapshot.systems) {
      if (seenSys.has(sysName)) continue;
      systems.push({
        identity: `floor/definition/system/${sysName}`,
        name: sysName,
        band: 10,
        words: [...(wordsBySystem.get(sysName) ?? [])].sort(),
        recordCount: recordsBySystem.get(sysName) ?? 0,
        edgeCount: edgesBySystem.get(sysName) ?? 0,
        sourcePath: '.ia/src',
        sourceLine: 1,
      });
    }

    return {
      root: this.#activeRoot,
      revision: snapshot.revision,
      authoredRevision: snapshot.authoredRevision,
      workspaceIdentity: repoWsId,
      nodes: built.nodes,
      edges: built.edges,
      claims: built.claims,
      dangling: built.dangling,
      systems: systems.sort((a, b) => b.recordCount - a.recordCount || a.name.localeCompare(b.name)),
    };
  }

  buildTrace(): BuildTraceResult {
    if (this.#buildTraceCache) return this.#buildTraceCache;
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const built = this.#buildNodeViews(handle, token);
    const report = handle.report;

    const stages: BuildPipelineStage[] = [];
    let totalMs = 0;

    // Stage 1: Source Discovery (readInputs)
    const t0 = performance.now();
    const inputs = readInputs(this.#activeRoot, { limits: ANALYSIS_LIMITS });
    const d1 = Math.round((performance.now() - t0) * 100) / 100;
    totalMs += d1;

    const srcByBand = new Map<Band, number>([
      [10, 0],
      [50, 0],
      [90, 0],
      [100, 0],
      [0, 0],
    ]);
    let totalSourceBytes = 0;
    for (const s of inputs.sources) {
      const band = BAND_OF[s.location.placement.kind];
      srcByBand.set(band, (srcByBand.get(band) ?? 0) + 1);
      totalSourceBytes += Buffer.byteLength(s.text, 'utf8');
    }
    stages.push({
      stage: 1,
      id: 'inputs',
      title: '1. Source Discovery & Placement Bands',
      subtitle: 'Discovers .ia sources across floor (10), adopted (90), authored (100), and runtime (0) placements.',
      durationMs: d1,
      metrics: [
        { label: 'Source Files', value: inputs.sources.length },
        { label: 'Source Size', value: `${(totalSourceBytes / 1024).toFixed(1)} KiB` },
        { label: 'Floor / Adopted / Authored', value: `${srcByBand.get(10) ?? 0} / ${srcByBand.get(90) ?? 0} / ${srcByBand.get(100) ?? 0}` },
        { label: 'Declared Roots', value: handle.roots({ within: token }).length },
      ],
      highlightNodes: built.nodes.filter((n) => n.band === 10).map((n) => n.identity),
      highlightBands: [10],
      items: inputs.sources.slice(0, 24).map((s) => ({
        label: s.path,
        detail: `${s.location.placement.kind} placement · reach "${s.location.placement.reach || '/'}" · ${(Buffer.byteLength(s.text, 'utf8') / 1024).toFixed(1)} KiB`,
        badge: `band ${BAND_OF[s.location.placement.kind]}`,
        tone: BAND_OF[s.location.placement.kind] === 100 ? 'info' : 'neutral',
      })),
    });

    // Stage 2: Parse & Vocabulary Registry
    const t1 = performance.now();
    const parsedSources = inputs.sources.map((s) => ({
      ...parse(s.text, s.path),
      location: s.location,
    }));
    const regResult = buildRegistry(parsedSources);
    const d2 = Math.round((performance.now() - t1) * 100) / 100;
    totalMs += d2;
    const parseErrors = parsedSources.reduce((acc, p) => acc + p.diagnostics.filter((d) => d.severity === 'error').length, 0);

    stages.push({
      stage: 2,
      id: 'registry',
      title: '2. Parse AST & Vocabulary Registry',
      subtitle: 'Parses every .ia file and registers @system & @schema words into the frozen vocabulary registry.',
      durationMs: d2,
      metrics: [
        { label: 'Systems Admitted', value: snapshot.systems.length },
        { label: 'Registered Words', value: regResult.registry.registrations.size },
        { label: 'Schemas', value: regResult.registry.schemas.size },
        { label: 'Parse Errors', value: parseErrors },
      ],
      highlightNodes: built.nodes.filter((n) => n.word === 'system' || n.word === 'schema' || n.band === 10).map((n) => n.identity),
      highlightBands: [10, 90],
      items: [...snapshot.systems].map((sys) => {
        const regWords = [...regResult.registry.registrations.values()]
          .filter((r) => r.system === sys)
          .map((r) => `@${r.keyword}`);
        return {
          label: sys,
          detail: regWords.length > 0 ? regWords.join(', ') : 'Floor / built-in system',
          badge: `${regWords.length} words`,
          tone: 'info' as const,
        };
      }),
    });

    // Stage 3: Compilation & Occurrence Band Precedence
    const t2 = performance.now();
    const compileResults = parsedSources.map((s) => compile(s.ast, regResult.registry, s.location, []));
    const compiledRecords = compileResults.flatMap((r) => r.records);
    const loadedGraph = load(compiledRecords, regResult.registry, {
      location: '',
      sources: inputs.sources.map((s) => ({ path: s.path, text: s.text, location: s.location })),
      languageVersion: LANGUAGE_VERSION,
      kernelDigest: KERNEL_DIGEST,
    });
    const d3 = Math.round((performance.now() - t2) * 100) / 100;
    totalMs += d3;

    stages.push({
      stage: 3,
      id: 'resolution',
      title: '3. Record Compilation & Band Precedence',
      subtitle: 'Resolves duplicate occurrences across placement bands (100 > 90 > 50 > 10 > 0) into winners, shadows, and ties.',
      durationMs: d3,
      metrics: [
        { label: 'Compiled Records', value: compiledRecords.length },
        { label: 'Admitted Winners', value: built.nodes.length },
        { label: 'Shadows', value: loadedGraph.shadows.length },
        { label: 'Unadmitted / Ties', value: `${handle.unadmitted.length} / ${loadedGraph.ties.length}` },
      ],
      highlightNodes: built.nodes.map((n) => n.identity),
      highlightBands: [10, 90, 100],
      items: [
        ...loadedGraph.shadows.slice(0, 12).map((sh) => ({
          label: `Shadowed: ${sh.identity}`,
          detail: `Winner ${sh.winner} shadows ${sh.shadowed}`,
          badge: 'shadow',
          tone: 'warning' as const,
        })),
        ...handle.unadmitted.slice(0, 12).map((u) => ({
          label: `Refused: ${u.identity ?? `${u.path}:${u.line}`}`,
          detail: `${u.finding.code}: ${u.finding.message}`,
          badge: `band ${u.band}`,
          tone: 'danger' as const,
        })),
        ...(loadedGraph.shadows.length === 0 && handle.unadmitted.length === 0
          ? [
              {
                label: 'Clean Occurrence Resolution',
                detail: `All ${built.nodes.length} records resolved cleanly with zero ties or shadows.`,
                badge: 'clean',
                tone: 'success' as const,
              },
            ]
          : []),
      ],
    });

    // Stage 4: Typed Graph Wiring
    const edgeCount = built.edges.filter((e) => e.kind === 'edge').length;
    const refCount = built.edges.filter((e) => e.kind === 'field-ref').length;
    const conditionalEdges = built.edges.filter((e) => e.condition !== undefined).length;
    const predCounts = new Map<string, number>();
    for (const e of built.edges) {
      const k = e.predicate ?? e.field ?? 'ref';
      predCounts.set(k, (predCounts.get(k) ?? 0) + 1);
    }

    stages.push({
      stage: 4,
      id: 'wiring',
      title: '4. Typed Graph Wiring (Edges, Field Refs & Claims)',
      subtitle: 'Connects consent-checked predicate edges, conditional rows, typed field references, and path claims.',
      durationMs: 0.4,
      metrics: [
        { label: 'Predicate Edges', value: edgeCount },
        { label: 'Typed Field Refs', value: refCount },
        { label: 'Conditional Rows', value: conditionalEdges },
        { label: 'Path Claims / Dangling', value: `${built.claims.length} / ${built.dangling.length}` },
      ],
      highlightNodes: built.nodes.map((n) => n.identity),
      highlightBands: [10, 90, 100],
      highlightEdgeKinds: ['edge', 'field-ref'],
      items: sortedCounts(predCounts).slice(0, 18).map((c) => ({
        label: c.key,
        detail: `${c.count} connections wired across the admitted graph`,
        badge: String(c.count),
        tone: 'info' as const,
      })),
    });

    // Stage 5: Compliance Admission & Laws
    const laws = handle.laws();
    stages.push({
      stage: 5,
      id: 'admission',
      title: '5. Compliance Admission & Revision Seal',
      subtitle: 'Evaluates compliance checks, law enforcement states, and seals the immutable authored revision digest.',
      durationMs: 0.3,
      metrics: [
        { label: 'Admission Outcome', value: report.outcome.toUpperCase() },
        { label: 'Checks Run', value: report.verdicts.length },
        { label: 'Laws Tracked', value: laws.length },
        { label: 'Authored Revision', value: snapshot.authoredRevision.slice(0, 12) },
      ],
      highlightNodes: built.nodes.map((n) => n.identity),
      highlightBands: [10, 90, 100, 0],
      highlightEdgeKinds: ['edge', 'field-ref'],
      items: report.verdicts.slice(0, 20).map((v) => ({
        label: v.check,
        detail: v.findings.length === 0 ? 'All records conform' : `${v.findings.length} finding(s): ${v.findings[0]?.message ?? ''}`,
        badge: v.outcome,
        tone: v.outcome === 'pass' ? 'success' : v.outcome === 'not-evaluated' ? 'warning' : 'danger',
      })),
    });

    const result: BuildTraceResult = {
      root: this.#activeRoot,
      revision: snapshot.revision,
      authoredRevision: snapshot.authoredRevision,
      totalDurationMs: Math.round(totalMs * 100) / 100,
      stages,
    };
    this.#buildTraceCache = result;
    return result;
  }

  records(filters: {
    readonly word?: string;
    readonly system?: string;
    readonly kind?: string;
    readonly band?: number;
    readonly search?: string;
  } = {}): RecordsCatalogView {
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const built = this.#buildNodeViews(handle, token);
    const lawMap = new Map(handle.laws().map((l) => [l.identity, l]));

    const query = filters.search?.trim().toLowerCase();
    const filtered = built.nodes.filter((n) => {
      if (filters.word && n.word !== filters.word) return false;
      if (filters.system && n.system !== filters.system) return false;
      if (filters.kind && n.kind !== filters.kind) return false;
      if (filters.band !== undefined && n.band !== filters.band) return false;
      if (query) {
        const hay = `${n.identity} ${n.name} ${n.word} ${n.system} ${n.title ?? ''} ${n.says ?? ''} ${n.source.path}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    // Build enriched entity projections
    const decisions: DecisionRowView[] = [];
    const agents: AgentRowView[] = [];
    const playbooks: PlaybookRowView[] = [];
    const governance: GovernanceRowView[] = [];

    // Pre-index mandates by participant
    const mandatesByAgent = new Map<
      string,
      {
        readonly identity: string;
        readonly name: string;
        readonly moves: readonly string[];
        readonly scope?: string;
        readonly covers: readonly string[];
      }[]
    >();
    for (const raw of snapshot.records) {
      if (raw.discriminator !== 'mandate') continue;
      const rows = handle.directedView(raw.identity, { within: token });
      const participantField = findField(raw, 'authority', 'participant') ?? findField(raw, 'head', 'participant');
      const participantIds = new Set<string>();
      for (const row of rows) {
        if (row.kind === 'field-ref' && row.direction === 'out' && row.field.includes('participant')) {
          participantIds.add(row.counterpart);
        }
      }
      if (participantField) {
        const resolved = this.#resolveFirstRef(built.rawMap, participantField.value);
        if (resolved) participantIds.add(resolved);
      }
      const scope = fieldString(raw, 'authority', 'scope');
      const entry = {
        identity: raw.identity,
        name: raw.name,
        moves: fieldStrings(raw, 'authority', 'moves'),
        ...(scope ? { scope } : {}),
        covers: fieldStrings(raw, 'authority', 'covers'),
      };
      for (const pid of participantIds) {
        const list = mandatesByAgent.get(pid) ?? [];
        list.push(entry);
        mandatesByAgent.set(pid, list);
      }
    }

    const stewardedByAgent = new Map<string, string[]>();
    for (const [sysName, agentId] of built.stewardBySystem) {
      const list = stewardedByAgent.get(agentId) ?? [];
      list.push(sysName);
      stewardedByAgent.set(agentId, list);
    }

    for (const n of built.nodes) {
      const raw = built.rawMap.get(n.identity)!;
      const rows = handle.directedView(n.identity, { within: token });

      if (n.word === 'decision') {
        const choice = fieldString(raw, 'decision', 'choice');
        const rationale = fieldString(raw, 'decision', 'rationale') ?? fieldString(raw, 'meaning', 'says');
        const question = fieldString(raw, 'decision', 'question') ?? fieldString(raw, 'meaning', 'answers');
        decisions.push({
          node: n,
          ...(choice ? { choice } : {}),
          ...(rationale ? { rationale } : {}),
          ...(question ? { question } : {}),
          decided: choice !== undefined,
          grounds: rows.filter((r) => r.kind === 'edge' && r.predicate === 'ground' && r.direction === 'out').map((r) => r.counterpart),
          supersedes: rows.filter((r) => r.kind === 'edge' && r.predicate === 'supersede' && r.direction === 'out').map((r) => r.counterpart),
          supersededBy: rows.filter((r) => r.kind === 'edge' && r.predicate === 'supersede' && r.direction === 'in').map((r) => r.counterpart),
        });
      }

      if (n.word === 'agent' || n.word === 'agent-profile') {
        const role = fieldString(raw, 'agent', 'role') ?? fieldString(raw, 'profile', 'role');
        const desc = fieldString(raw, 'meaning', 'says') ?? fieldString(raw, 'agent', 'description');
        agents.push({
          node: n,
          ...(role ? { role } : {}),
          ...(desc ? { description: desc } : {}),
          mandates: mandatesByAgent.get(n.identity) ?? [],
          stewardedSystems: stewardedByAgent.get(n.identity) ?? [],
        });
      }

      if (n.word === 'playbook' || n.cellCount > 0) {
        playbooks.push({
          node: n,
          subjectWords: fieldStrings(raw, 'subject', 'subject-word'),
          subjectKinds: fieldStrings(raw, 'subject', 'subject-kind'),
          cells: mapCells(raw),
        });
      }

      if (n.kind === 'governance' || n.kind === 'policy' || ['law', 'convention', 'principle', 'mandate'].includes(n.word)) {
        const lawStatus = lawMap.get(n.identity);
        governance.push({
          node: n,
          severity: n.severity ?? 'advisory',
          ...(lawStatus ? { lawState: lawStatus.state } : {}),
          subjectWords: fieldStrings(raw, 'subject', 'subject-word'),
          subjectKinds: fieldStrings(raw, 'subject', 'subject-kind'),
          governs: rows
            .filter((r) => r.kind === 'edge' && ['govern', 'constrain', 'forbid'].includes(r.predicate) && r.direction === 'out')
            .map((r) => r.counterpart),
          enforces: rows
            .filter((r) => r.kind === 'edge' && r.predicate === 'enforce' && r.direction === 'in')
            .map((r) => r.counterpart),
        });
      }
    }

    return {
      root: this.#activeRoot,
      revision: snapshot.revision,
      total: built.nodes.length,
      records: filtered,
      decisions,
      agents,
      playbooks,
      governance,
    };
  }

  recordDetail(identity: string): RecordDetailView {
    const { handle, token } = this.#requireOpen();
    const built = this.#buildNodeViews(handle, token, { ignoreScope: true });
    const node = built.nodeMap.get(identity);
    const raw = built.rawMap.get(identity);
    if (!node || !raw) {
      throw new Error(`Record not found in admitted workspace: ${identity}`);
    }

    const resolveRef = (disc: string, name: string): string | undefined => {
      const lower = name.toLowerCase();
      for (const candidate of built.rawMap.values()) {
        if (candidate.discriminator === disc && candidate.name.toLowerCase() === lower) {
          return candidate.identity;
        }
      }
      return undefined;
    };

    const head: RecordFieldView[] = raw.head.map((f) => convertChild(f, resolveRef));
    const sections: RecordSectionView[] = raw.sections.map((s) => ({
      name: s.name,
      line: s.span.line,
      fields: s.fields.map((c) => convertChild(c, resolveRef)),
    }));
    const cells = mapCells(raw);

    const rows = handle.directedView(identity, { within: token });
    const relations: RecordRelationView[] = rows.map((r) => {
      const other = built.nodeMap.get(r.counterpart);
      if (r.kind === 'field-ref') {
        return {
          direction: r.direction,
          kind: 'field-ref',
          label: r.field,
          counterpart: r.counterpart,
          ...(other ? { counterpartWord: other.word, counterpartName: other.name } : {}),
          line: r.source.line,
        };
      }
      const cond = formatTerms(r.condition);
      return {
        direction: r.direction,
        kind: 'edge',
        label: r.spelling,
        predicate: r.predicate,
        counterpart: r.counterpart,
        ...(other ? { counterpartWord: other.word, counterpartName: other.name } : {}),
        ...(cond ? { condition: cond } : {}),
        declaredBy: r.declaredBy,
        line: r.source.line,
      };
    });

    const claims = built.claims.filter((c) => c.from === identity);
    const selectors = raw.selectors.map((sel) => sel.map((t) => `${t.axis} is ${t.value}`).join(' and '));
    const requirements = raw.requirements.map((req) => ({ id: req.id, text: req.text }));

    // Read raw .ia source snippet safely
    let rawSource: RecordDetailView['rawSource'];
    try {
      const bytes = readWorkspaceBytes(handle.root, raw.source.path, MAX_DOC_BYTES);
      const lines = new TextDecoder('utf-8').decode(bytes).split(/\r?\n/);
      const start = Math.max(1, raw.source.line);
      const end = Math.min(lines.length, Math.max(start, raw.source.endLine));
      rawSource = {
        path: raw.source.path,
        startLine: start,
        endLine: end,
        text: lines.slice(start - 1, end).join('\n'),
      };
    } catch {
      // Source may live in a bundled floor archive rather than on disk
    }

    // Read linked document if record declares a source locator
    let linkedDocument: RecordDetailView['linkedDocument'];
    if (node.sourceLocator) {
      const mounts = new Map(adoptedBindings(handle.root).map((b) => [b.tree, b.path]));
      const got = readBody(handle, identity, {
        within: token,
        read: (path) => readWorkspaceBytes(handle.root, path, MAX_DOC_BYTES),
        mounts,
        includeRuntime: true,
      });
      if (got.ok && got.body.kind === 'document') {
        linkedDocument = {
          locator: node.sourceLocator,
          ...(got.body.path ? { path: got.body.path, fileUri: toFileUri(handle.root, got.body.path) } : {}),
          digest: got.body.digest,
          body: got.body.body.slice(0, 64_000),
        };
      } else if (!got.ok) {
        linkedDocument = {
          locator: node.sourceLocator,
          error: `${got.code}: ${got.message}`,
        };
      }
    }

    const findings: AdmissionFindingView[] = [];
    for (const v of handle.report.verdicts) {
      for (const f of v.findings) {
        if (normalizePath(f.path) === normalizePath(raw.source.path) && f.line >= raw.source.line && f.line <= raw.source.endLine) {
          findings.push({
            check: v.check,
            severity: f.severity,
            code: f.code,
            path: f.path,
            line: f.line,
            message: f.message,
          });
        }
      }
    }

    return {
      node,
      absoluteFileUri: toFileUri(handle.root, raw.source.path),
      head,
      sections,
      cells,
      relations,
      claims,
      selectors,
      requirements,
      ...(rawSource ? { rawSource } : {}),
      ...(linkedDocument ? { linkedDocument } : {}),
      findings,
    };
  }

  consultPosition(
    params: {
      readonly seat?: string | { readonly path: string };
      readonly shape?: Shape;
      readonly phase?: Phase;
      readonly primitive?: Primitive;
      readonly depth?: number;
      readonly budget?: number;
      readonly word?: string;
    },
    source: ConsultationEvent['source'] = 'mcp-app',
  ): PositionConsultationResult {
    const { handle, token } = this.#requireOpen();
    const started = performance.now();
    const partial: Record<string, unknown> = {};
    if (params.seat !== undefined && params.seat !== '') partial['seat'] = params.seat;
    else if (this.#activeWorkspaceScope) partial['seat'] = this.#activeWorkspaceScope;
    if (params.shape !== undefined) partial['shape'] = params.shape;
    if (params.phase !== undefined) partial['phase'] = params.phase;
    if (params.primitive !== undefined) partial['primitive'] = params.primitive;
    if (params.depth !== undefined) partial['depth'] = params.depth;
    if (params.budget !== undefined) partial['budget'] = params.budget;
    if (params.word !== undefined && params.word !== '') partial['word'] = params.word;

    try {
      const output = position(handle, token, partial);
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      const body = output.body;
      const seatId = body.seat.identity;

      const nodeRoles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      const activeEdges: { from: string; to: string; label: string }[] = [];

      // Stage 1: Seat & Closure
      const s1Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      if (seatId) {
        s1Roles[seatId] = 'seat';
        nodeRoles[seatId] = 'seat';
      }

      // Stage 2: Composition & Seeds (hop 0)
      const s2Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s1Roles };
      const s2Edges: string[] = [];
      const s2Items: ConsultationStageView['items'][number][] = [];

      // Stage 3: Predicate-Focused Hops (hop >= 1)
      const s3Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      const s3Edges: string[] = [];
      const s3Items: ConsultationStageView['items'][number][] = [];

      for (const entry of body.loaded) {
        if (!('identity' in entry)) continue;
        if (entry.identity === seatId) continue;
        const via = entry.via;
        const viaLabel =
          via?.by === 'row'
            ? `${via.spelling} (${via.predicate})`
            : via?.by === 'field'
              ? `field ${via.field}`
              : via?.by === 'membership'
                ? `membership (${via.root || '/'})`
                : via?.by === 'word'
                  ? `system word (${via.system})`
                  : via?.by === 'claim'
                    ? 'path claim'
                    : via?.by === 'declared-at'
                      ? `declared-at (${via.rule})`
                      : 'composition';

        if (via && ('from' in via)) {
          activeEdges.push({ from: via.from, to: entry.identity, label: viaLabel });
        } else if (seatId) {
          activeEdges.push({ from: seatId, to: entry.identity, label: viaLabel });
        }

        if (entry.hop === 0) {
          s2Roles[entry.identity] = 'seed';
          nodeRoles[entry.identity] = 'seed';
          if (seatId) s2Edges.push(`${seatId}->${entry.identity}`);
          s2Items.push({
            identity: entry.identity,
            label: `@${entry.word} ${entry.identity.split('/').at(-1) ?? entry.identity}`,
            detail: `hop 0 · band ${entry.band} · via ${viaLabel}`,
            role: 'seed',
          });
        } else {
          s3Roles[entry.identity] = 'loaded';
          nodeRoles[entry.identity] = 'loaded';
          if (via && 'from' in via) s3Edges.push(`${via.from}->${entry.identity}`);
          s3Items.push({
            identity: entry.identity,
            label: `@${entry.word} ${entry.identity.split('/').at(-1) ?? entry.identity}`,
            detail: `hop ${entry.hop} · band ${entry.band} · via ${viaLabel}`,
            role: 'loaded',
          });
        }
      }

      // Stage 4: Reserved Blocking Governance, Applies-by-Word, Playbook Cells, Mandates
      const s4Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s2Roles, ...s3Roles };
      const s4Items: ConsultationStageView['items'][number][] = [];
      for (const rule of body.rules) {
        s4Roles[rule.identity] = 'rule';
        nodeRoles[rule.identity] = 'rule';
        s4Items.push({
          identity: rule.identity,
          label: `@${rule.word} ${rule.identity.split('/').at(-1) ?? rule.identity}`,
          detail: `Blocking rule reserved outside budget · band ${rule.band}${rule.activation ? ` · undecided: ${rule.activation}` : ''}`,
          role: 'rule',
        });
      }
      for (const app of body.appliesByWord) {
        if (!s4Roles[app.identity]) s4Roles[app.identity] = 'applies';
        if (!nodeRoles[app.identity]) nodeRoles[app.identity] = 'applies';
        for (const m of app.via.matches) {
          activeEdges.push({ from: app.identity, to: m.record, label: `${m.field}=${m.value}` });
        }
        s4Items.push({
          identity: app.identity,
          label: `@${app.word} ${app.identity.split('/').at(-1) ?? app.identity}`,
          detail: `Applies by ${app.via.matches.map((m) => `${m.field}=${m.value}`).join(', ')}`,
          role: 'applies',
        });
      }
      for (const mandate of body.mandates) {
        if (!s4Roles[mandate.identity]) s4Roles[mandate.identity] = 'rule';
        if (!nodeRoles[mandate.identity]) nodeRoles[mandate.identity] = 'rule';
        s4Items.push({
          identity: mandate.identity,
          label: `@mandate ${mandate.identity.split('/').at(-1) ?? mandate.identity}`,
          detail: `Governing mandate · band ${mandate.band}`,
          role: 'rule',
        });
      }
      for (const c of body.cells) {
        if ('text' in c) {
          s4Roles[c.playbook] = 'cell';
          nodeRoles[c.playbook] = 'cell';
          s4Items.push({
            identity: c.playbook,
            label: `Cell ${c.address}`,
            detail: c.text.slice(0, 140),
            role: 'cell',
          });
        }
      }

      // Stage 5: Omitted Rules, Pointers & 1-Hop Frontier
      const s5Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s4Roles };
      const s5Items: ConsultationStageView['items'][number][] = [];
      for (const om of body.omittedRules) {
        if (!s5Roles[om.identity]) s5Roles[om.identity] = 'omitted';
        if (!nodeRoles[om.identity]) nodeRoles[om.identity] = 'omitted';
        const omWord = 'word' in om && typeof (om as { word?: unknown }).word === 'string'
          ? (om as { word: string }).word
          : (om.identity.split('/')[2] ?? 'rule');
        s5Items.push({
          identity: om.identity,
          label: `@${omWord} ${om.identity.split('/').at(-1) ?? om.identity}`,
          detail: `Omitted: ${om.detail}`,
          role: 'omitted',
        });
      }
      for (const ptr of body.pointers) {
        if (!s5Roles[ptr.identity]) s5Roles[ptr.identity] = 'pointer';
        if (!nodeRoles[ptr.identity]) nodeRoles[ptr.identity] = 'pointer';
        s5Items.push({
          identity: ptr.identity,
          label: `@${ptr.word} ${ptr.identity.split('/').at(-1) ?? ptr.identity}`,
          detail: `Pointer (hop ${ptr.hop}, band ${ptr.band})${ptr.workspace ? ` · external ${ptr.workspace}` : ''}`,
          role: 'pointer',
        });
      }

      const stages: ConsultationStageView[] = [
        {
          stage: 1,
          title: '1. Seat & Workspace Closure',
          summary: `Seated at ${seatId ?? body.seat.path ?? 'workspace'} (${body.seat.kind}) with shape=${body.key.shape}, phase=${body.key.phase}${body.key.primitive ? `, primitive=${body.key.primitive}` : ''}.`,
          nodeRoles: s1Roles,
          activeEdgeIds: [],
          gatedEdgeIds: [],
          items: seatId
            ? [{ identity: seatId, label: seatId, detail: `Seat (${body.seat.kind}) · revision ${body.revision.slice(0, 12)}`, role: 'seat' }]
            : [],
        },
        {
          stage: 2,
          title: '2. Composition C0 & Seeds Σ',
          summary: `${body.counts.composition} composition record(s) at cost 0; ${body.counts.seeds} seed(s) match ${body.key.shape}'s kind/lane focus.`,
          nodeRoles: s2Roles,
          activeEdgeIds: s2Edges,
          gatedEdgeIds: [],
          items: s2Items.slice(0, 30),
        },
        {
          stage: 3,
          title: `3. Focused Graph Hops (depth ${body.key.depth})`,
          summary: `Walked up to ${body.key.depth} hop(s) along ${body.key.shape}'s focus predicates; ${s3Items.length} hop-reached record(s) loaded.`,
          nodeRoles: { ...s2Roles, ...s3Roles },
          activeEdgeIds: [...s2Edges, ...s3Edges],
          gatedEdgeIds: [],
          items: s3Items.slice(0, 30),
        },
        {
          stage: 4,
          title: '4. Blocking Governance, Applies-by-Word & Cells',
          summary: `${body.rules.length} blocking rule(s) reserved outside budget, ${body.appliesByWord.length} applies-by-word match(es), ${body.cells.length} playbook cell(s), ${body.mandates.length} mandate(s).`,
          nodeRoles: s4Roles,
          activeEdgeIds: [...s2Edges, ...s3Edges],
          gatedEdgeIds: [],
          items: s4Items.slice(0, 30),
        },
        {
          stage: 5,
          title: '5. Budget Cut, Omissions & Frontier',
          summary: `${body.counts.loaded} loaded (budget ${body.key.budget}), ${body.omittedRules.length} omitted, ${body.counts.pointers} pointer(s), ${body.counts.frontier} on 1-hop frontier.`,
          nodeRoles: s5Roles,
          activeEdgeIds: [...s2Edges, ...s3Edges],
          gatedEdgeIds: [],
          items: s5Items.slice(0, 30),
        },
      ];

      const event = this.#traces.record({
        source,
        operation: 'position',
        root: this.#activeRoot,
        revision: body.revision,
        durationMs,
        ok: true,
        summary: `position(${body.key.shape}/${body.key.phase}${body.key.primitive ? `/${body.key.primitive}` : ''}) @ ${seatId?.split('/').at(-1) ?? body.seat.path ?? 'workspace'} → ${body.counts.loaded} loaded, ${body.rules.length} rules, ${body.cells.length} cells`,
        params: partial,
        ...(seatId ? { seat: seatId } : {}),
        shape: body.key.shape,
        phase: body.key.phase,
        ...(body.key.primitive ? { primitive: body.key.primitive } : {}),
        digest: output.digest,
        nodeRoles,
        activeEdges: activeEdges.slice(0, 200),
        gatedEdges: [],
        counts: {
          loaded: body.counts.loaded,
          rules: body.counts.rules,
          appliesByWord: body.counts.appliesByWord,
          cells: body.cells.length,
          omitted: body.omittedRules.length,
          pointers: body.counts.pointers,
          frontier: body.counts.frontier,
        },
        stages,
      });

      return { event, output };
    } catch (error) {
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      const err = error as Error & { code?: string; next?: string };
      const code = err.code ?? 'IA-RUNTIME-REQUEST-INVALID';
      const message = err.message ?? String(error);
      const event = this.#traces.record({
        source,
        operation: 'position',
        root: this.#activeRoot,
        durationMs,
        ok: false,
        summary: `position refused (${code}): ${message.slice(0, 80)}`,
        params: partial,
        nodeRoles: {},
        activeEdges: [],
        gatedEdges: [],
        counts: { loaded: 0, rules: 0, appliesByWord: 0, cells: 0, omitted: 0, pointers: 0, frontier: 0 },
      });
      return {
        event,
        error: { code, message, ...(err.next ? { next: err.next } : {}) },
      };
    }
  }

  consultContext(
    params: {
      readonly text?: string;
      readonly phase: Phase;
      readonly primitive: Primitive;
      readonly category?: string;
      readonly move?: string;
      readonly subject?: string;
      readonly ranking?: 'native' | 'topical';
      readonly tokens?: number;
      readonly records?: number;
    },
    source: ConsultationEvent['source'] = 'mcp-app',
  ): ContextConsultationResult {
    const { handle, token } = this.#requireOpen();
    const started = performance.now();
    const coord: Record<string, string> = {
      phase: params.phase,
      primitive: params.primitive,
    };
    if (params.category) coord['category'] = params.category;
    if (params.move) coord['move'] = params.move;

    const budget = {
      tokens: params.tokens ?? 4000,
      records: params.records ?? 50,
    };
    const reqParams = {
      text: params.text ?? '',
      phase: params.phase,
      primitive: params.primitive,
      ...(params.category ? { category: params.category } : {}),
      ...(params.move ? { move: params.move } : {}),
      ...(params.subject ? { subject: params.subject } : {}),
      ranking: params.ranking ?? 'native',
      budget,
    };

    try {
      const got = context(
        handle,
        {
          within: token,
          text: params.text ?? '',
          coordinate: coord,
          ...(params.subject ? { subject: params.subject } : {}),
        },
        budget,
        {
          purpose: true,
          ...(params.ranking === 'topical' ? { ranking: 'topical' as const } : {}),
        },
      );
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      if (!got.ok) {
        const event = this.#traces.record({
          source,
          operation: 'context',
          root: this.#activeRoot,
          durationMs,
          ok: false,
          summary: `context(${params.phase}/${params.primitive}) refused: ${got.code}`,
          params: reqParams,
          phase: params.phase,
          primitive: params.primitive,
          nodeRoles: {},
          activeEdges: [],
          gatedEdges: [],
          counts: { loaded: 0, rules: 0, appliesByWord: 0, cells: 0, omitted: 0, pointers: 0, frontier: 0 },
        });
        return { event, error: { code: got.code, message: got.message } };
      }

      const packet: Packet = got.packet;
      const nodeRoles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      const activeEdges: { from: string; to: string; label: string }[] = [];
      const gatedEdges: { from: string; to: string; label: string; reason?: string }[] = [];

      const s1Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      if (params.subject) {
        s1Roles[params.subject] = 'seat';
        nodeRoles[params.subject] = 'seat';
      }

      const s2Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s1Roles };
      const s2Items: ConsultationStageView['items'][number][] = [];
      const s3Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s1Roles };
      const s3Items: ConsultationStageView['items'][number][] = [];
      const s4Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      const s4Items: ConsultationStageView['items'][number][] = [];

      let cellCount = 0;
      let ruleCount = 0;

      for (const entry of packet.included) {
        if (entry.step === 1 || entry.step === 2) {
          cellCount++;
          s2Roles[entry.identity] = 'cell';
          nodeRoles[entry.identity] = 'cell';
          s2Items.push({
            identity: entry.identity,
            label: entry.address,
            detail: `Step ${entry.step} (${entry.why}) · band ${entry.band}`,
            role: 'cell',
          });
        } else if (entry.step === 3) {
          ruleCount++;
          s3Roles[entry.identity] = 'rule';
          nodeRoles[entry.identity] = 'rule';
          s3Items.push({
            identity: entry.identity,
            label: entry.identity,
            detail: `Step 3 · ${entry.severity ?? 'advisory'} governance · band ${entry.band}`,
            role: 'rule',
          });
        } else {
          s4Roles[entry.identity] = 'loaded';
          if (!nodeRoles[entry.identity]) nodeRoles[entry.identity] = 'loaded';
          s4Items.push({
            identity: entry.identity,
            label: entry.identity,
            detail: `Step ${entry.step} · score ${entry.score.toFixed(2)} · ${entry.why}`,
            role: 'loaded',
          });
        }
      }

      const s5Roles: Record<string, ConsultationEvent['nodeRoles'][string]> = { ...s2Roles, ...s3Roles, ...s4Roles };
      const s5Items: ConsultationStageView['items'][number][] = [];
      for (const om of packet.omitted) {
        if (!s5Roles[om.address]) s5Roles[om.address] = 'omitted';
        if (!nodeRoles[om.address]) nodeRoles[om.address] = 'omitted';
        s5Items.push({
          identity: om.address,
          label: om.address,
          detail: `Omitted (${om.reason}): ${om.detail}`,
          role: 'omitted',
        });
      }

      for (const e of packet.followed) {
        if (e.from && e.to) activeEdges.push({ from: e.from, to: e.to, label: e.predicate });
      }
      for (const g of packet.gated) {
        if (g.from && g.to) {
          const cond = formatTerms(g.condition);
          gatedEdges.push({
            from: g.from,
            to: g.to,
            label: g.predicate,
            ...(cond ? { reason: cond } : {}),
          });
        }
      }

      const stages: ConsultationStageView[] = [
        {
          stage: 1,
          title: '1. Coordinate & Scope Binding',
          summary: `Coordinate phase=${params.phase}, primitive=${params.primitive}, ranking=${params.ranking ?? 'native'}, budget=${budget.tokens} tokens / ${budget.records} records.`,
          nodeRoles: s1Roles,
          activeEdgeIds: [],
          gatedEdgeIds: [],
          items: params.subject
            ? [{ identity: params.subject, label: params.subject, detail: 'Explicit request subject', role: 'seat' }]
            : [],
        },
        {
          stage: 2,
          title: '2. Procedure & Playbook Cells (Steps 1–2)',
          summary: `${cellCount} cell(s) matched at (${params.phase}/${params.primitive}) or primary fallback.`,
          nodeRoles: s2Roles,
          activeEdgeIds: [],
          gatedEdgeIds: [],
          items: s2Items.slice(0, 30),
        },
        {
          stage: 3,
          title: '3. Applicable & Blocking Governance (Step 3)',
          summary: `${ruleCount} governance record(s) evaluated; blocking obligations reserved outside budget.`,
          nodeRoles: { ...s2Roles, ...s3Roles },
          activeEdgeIds: [],
          gatedEdgeIds: [],
          items: s3Items.slice(0, 30),
        },
        {
          stage: 4,
          title: '4. Scored Candidates & Budget Packing (Steps 4–6)',
          summary: `${packet.limits.recordsUsed}/${packet.limits.records} record slots, ${packet.limits.tokensUsed}/${packet.limits.tokens} tokens used (${packet.limits.estimator}).`,
          nodeRoles: { ...s2Roles, ...s3Roles, ...s4Roles },
          activeEdgeIds: [],
          gatedEdgeIds: [],
          items: s4Items.slice(0, 30),
        },
        {
          stage: 5,
          title: '5. Predicate Walk, Gated Edges & Omissions',
          summary: `${activeEdges.length} followed edge(s), ${gatedEdges.length} gated conditional edge(s), ${packet.omitted.length} omitted record(s).`,
          nodeRoles: s5Roles,
          activeEdgeIds: activeEdges.map((e) => `${e.from}->${e.to}`),
          gatedEdgeIds: gatedEdges.map((e) => `${e.from}->${e.to}`),
          items: s5Items.slice(0, 30),
        },
      ];

      const event = this.#traces.record({
        source,
        operation: 'context',
        root: this.#activeRoot,
        revision: packet.revision,
        durationMs,
        ok: true,
        summary: `context(${params.phase}/${params.primitive}, ${params.ranking ?? 'native'}) → ${packet.included.length} included (${packet.limits.tokensUsed}/${packet.limits.tokens} tok), ${packet.omitted.length} omitted`,
        params: reqParams,
        ...(params.subject ? { seat: params.subject } : {}),
        phase: params.phase,
        primitive: params.primitive,
        nodeRoles,
        activeEdges: activeEdges.slice(0, 200),
        gatedEdges: gatedEdges.slice(0, 100),
        counts: {
          loaded: packet.included.length,
          rules: ruleCount,
          appliesByWord: 0,
          cells: cellCount,
          omitted: packet.omitted.length,
          pointers: 0,
          frontier: 0,
          tokensUsed: packet.limits.tokensUsed,
          tokensBudget: packet.limits.tokens,
        },
        stages,
      });

      return { event, packet };
    } catch (error) {
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      const err = error as Error & { code?: string };
      const code = err.code ?? 'IA-RUNTIME-REQUEST-INVALID';
      const message = err.message ?? String(error);
      const event = this.#traces.record({
        source,
        operation: 'context',
        root: this.#activeRoot,
        durationMs,
        ok: false,
        summary: `context refused (${code}): ${message.slice(0, 80)}`,
        params: reqParams,
        phase: params.phase,
        primitive: params.primitive,
        nodeRoles: {},
        activeEdges: [],
        gatedEdges: [],
        counts: { loaded: 0, rules: 0, appliesByWord: 0, cells: 0, omitted: 0, pointers: 0, frontier: 0 },
      });
      return { event, error: { code, message } };
    }
  }

  delivery(seat?: string): DeliveryPlansView {
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const built = this.#buildNodeViews(handle, token);

    const plans = built.nodes
      .filter((n) => n.word === 'plan')
      .map((n) => ({
        identity: n.identity,
        name: n.name,
        ...(n.title ? { title: n.title } : {}),
        ...(n.status ? { status: n.status } : {}),
        band: n.band,
      }))
      .sort((a, b) => b.band - a.band || a.identity.localeCompare(b.identity));

    const targetSeat = seat && seat.trim().length > 0 ? seat.trim() : plans.length > 0 ? plans[0]!.identity : undefined;
    const got = deliveryView(handle, token, targetSeat);

    if (!got.ok) {
      return {
        root: this.#activeRoot,
        revision: snapshot.revision,
        plans,
        ...(targetSeat ? { activePlan: targetSeat } : {}),
        refusal: {
          code: got.code,
          message: got.message,
          ...(got.next ? { next: got.next } : {}),
        },
        dagEdges: [],
      };
    }

    const view: DeliveryView = got.view;
    const dagEdges: { readonly from: string; readonly to: string; readonly satisfied: boolean; readonly via?: string }[] = [];
    for (const task of view.tasks) {
      for (const pre of task.prerequisites) {
        dagEdges.push({
          from: pre.target,
          to: task.identity,
          satisfied: pre.satisfied,
          ...(pre.via ? { via: pre.via } : {}),
        });
      }
    }

    return {
      root: this.#activeRoot,
      revision: snapshot.revision,
      plans,
      activePlan: view.plan,
      view,
      dagEdges,
    };
  }

  documents(): DocumentEntryView[] {
    const { handle, token } = this.#requireOpen();
    const built = this.#buildNodeViews(handle, token);

    const citedByPath = new Map<
      string,
      { readonly identity: string; readonly word: string; readonly name: string; readonly locator: string }[]
    >();

    for (const n of built.nodes) {
      if (!n.sourceLocator) continue;
      if (/^https?:\/\//i.test(n.sourceLocator)) continue;
      const cleanPath = normalizePath(n.sourceLocator.split('#')[0] ?? '').replace(/^\.\//, '');
      if (!cleanPath) continue;
      const list = citedByPath.get(cleanPath) ?? [];
      list.push({ identity: n.identity, word: n.word, name: n.name, locator: n.sourceLocator });
      citedByPath.set(cleanPath, list);
    }

    const discovered = new Map<string, number>();
    const addFile = (rel: string, bytes: number) => {
      const norm = normalizePath(rel);
      if (!discovered.has(norm) && discovered.size < MAX_DISCOVERED_DOCS) {
        discovered.set(norm, bytes);
      }
    };

    // Always include every cited workspace document first
    for (const rel of citedByPath.keys()) {
      try {
        const full = resolve(handle.root, rel);
        if (existsSync(full) && statSync(full).isFile()) {
          addFile(rel, statSync(full).size);
        }
      } catch {
        // Skip unreachable
      }
    }

    // Walk workspace markdown files (top-level + docs/ + .ia/)
    const walk = (dir: string, depth: number) => {
      if (depth > 4 || discovered.size >= MAX_DISCOVERED_DOCS) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (discovered.size >= MAX_DISCOVERED_DOCS) return;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (DOC_SKIP_DIRS.has(entry.name)) continue;
          if (depth === 0 && !['docs', '.ia', 'apps', 'packages', 'plugins', 'kits', 'releases'].includes(entry.name)) {
            continue;
          }
          walk(full, depth + 1);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          try {
            const rel = normalizePath(relative(handle.root, full));
            addFile(rel, statSync(full).size);
          } catch {
            // Skip
          }
        }
      }
    };
    walk(handle.root, 0);

    const out: DocumentEntryView[] = [];
    for (const [rel, bytes] of discovered) {
      const seatInfo = handle.resolveSeat(rel, { within: token });
      const coveredBy = seatInfo.claimants.slice(0, 16).map((c) => {
        const node = built.nodeMap.get(c.identity);
        return {
          identity: c.identity,
          word: node?.word ?? 'record',
          name: node?.name ?? c.identity.split('/').at(-1) ?? c.identity,
          field: c.matches[0]?.field ?? 'covers',
        };
      });
      out.push({
        path: rel,
        title: basename(rel),
        bytes,
        absoluteFileUri: toFileUri(handle.root, rel),
        citedBy: citedByPath.get(rel) ?? [],
        coveredBy,
      });
    }

    return out.sort(
      (a, b) =>
        b.citedBy.length - a.citedBy.length ||
        b.coveredBy.length - a.coveredBy.length ||
        a.path.localeCompare(b.path),
    );
  }

  readDocument(relPath: string): DocumentBodyView {
    const { handle, token } = this.#requireOpen();
    const clean = normalizePath(relPath).replace(/^\.\//, '');
    const bytes = readWorkspaceBytes(handle.root, clean, MAX_DOC_BYTES);
    const body = new TextDecoder('utf-8').decode(bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const built = this.#buildNodeViews(handle, token);
    const citedBy = built.nodes
      .filter((n) => n.sourceLocator && normalizePath(n.sourceLocator.split('#')[0] ?? '').replace(/^\.\//, '') === clean)
      .map((n) => ({
        identity: n.identity,
        word: n.word,
        name: n.name,
        locator: n.sourceLocator!,
      }));

    return {
      path: clean,
      absoluteFileUri: toFileUri(handle.root, clean),
      digest,
      bytes: bytes.length,
      body: body.slice(0, 128_000),
      citedBy,
    };
  }

  methods(): MethodsSummaryView {
    const { kits } = this.#readKitsAndBindings(this.#activeRoot);
    const lanes: MethodCatalogueLaneView[] = [];
    try {
      const home = iaHome(this.#env);
      const sources = {
        ...(this.#kitsDir ? { bundled: resolve(this.#kitsDir) } : {}),
        home: join(home, 'kits'),
      };
      const found = workspaceKits(sources, hasIaWorkspace(this.#activeRoot) ? this.#activeRoot : null, this.#env);
      for (const lane of ENTRIES) {
        try {
          const cat = laneCatalogue(
            { lane },
            { root: hasIaWorkspace(this.#activeRoot) ? this.#activeRoot : null, kits: found.kits },
          );
          lanes.push({
            lane,
            items: cat.items.map((item) => ({
              key: item.key,
              ...(item.display ? { displayName: item.display } : {}),
              kit: item.kit,
              version: item.version ?? 'unpinned',
              ...(item.capability ? { capability: item.capability } : {}),
              ...(item.profile ? { profile: item.profile } : {}),
              description: item.description,
              state: item.state,
            })),
          });
        } catch {
          lanes.push({ lane, items: [] });
        }
      }
    } catch {
      // Non-fatal
    }

    return {
      root: this.#activeRoot,
      kits,
      lanes,
      pins: this.#readTaskPins(20),
      recentSessions: this.#readRecentSessions(15),
    };
  }

  #getKnowledgeView(): ReturnType<typeof openKnowledgeView> {
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const cacheKey = `${this.#activeRoot}|${snapshot.revision}|${this.#activeWorkspaceScope ?? ''}|${this.#includeSharedBands}`;
    if (this.#kbCache && this.#kbCache.key === cacheKey) return this.#kbCache.view;
    this.#closeKbCache();

    const built = this.#buildNodeViews(handle, token);
    const { selection, error } = this.#readSelectionSafe();
    if (error) throw new Error(error);

    const selectedIds = built.nodes
      .filter((n) => n.kbStatus === 'selected')
      .map((n) => n.identity)
      .slice(0, KB_LIMITS.captureRecords);

    const captured = captureKnowledge(handle.root, {
      identities: selectedIds,
      expectedRevision: snapshot.revision,
      selection: selection ?? null,
      input: { limits: ANALYSIS_LIMITS },
    });
    const view = openKnowledgeView(captured);
    this.#kbCache = { key: cacheKey, view };
    return view;
  }

  kbOverview(): KbOverviewResult {
    const { handle, token } = this.#requireOpen();
    const snapshot = handle.snapshot({ within: token });
    const built = this.#buildNodeViews(handle, token);
    const tree = this.#buildWorkspaceTree(handle, token);
    const scopeNode = this.#activeWorkspaceScope
      ? tree.find((w) => w.identity === this.#activeWorkspaceScope)
      : undefined;
    const activeScope: WorkspaceScopeState = {
      workspaceIdentity: this.#activeWorkspaceScope,
      workspaceName: scopeNode?.name ?? null,
      includeSharedBands: this.#includeSharedBands,
    };

    const { selection, hasFile, error: selectionError } = this.#readSelectionSafe();
    const selectedRecords = built.nodes.filter((n) => n.kbStatus === 'selected');
    const excludedRecords = built.nodes.filter((n) => n.kbStatus === 'excluded');
    const nonAuthoredCount = built.nodes.filter((n) => n.kbStatus === 'non-authored').length;

    let check: KbOverviewResult['check'];
    let checkError: string | undefined = selectionError;
    if (!selectionError) {
      try {
        const view = this.#getKnowledgeView();
        const res = view.check();
        const unavailable: KbUnavailableItem[] = (res.unavailable ?? []).map((u) => {
          const obj = u as unknown as Record<string, unknown>;
          return {
            identity: String(obj['identity'] ?? ''),
            ...(typeof obj['path'] === 'string' ? { path: obj['path'] } : {}),
            ...(typeof obj['code'] === 'string' ? { code: obj['code'] } : {}),
            message: String(obj['message'] ?? obj['reason'] ?? 'Unavailable body'),
          };
        });
        check = {
          ok: res.ok,
          sourceId: res.sourceId,
          snapshot: res.snapshot,
          records: res.records,
          unavailable,
          admission: {
            ok: res.admission.ok,
            meaning: res.admission.meaning,
            ...(Array.isArray(res.admission.unavailableChecks)
              ? { unavailableChecks: res.admission.unavailableChecks.map(String) }
              : {}),
          },
        };
      } catch (err) {
        checkError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      root: this.#activeRoot,
      revision: snapshot.revision,
      activeScope,
      hasSelectionFile: hasFile,
      ...(selection !== undefined ? { selectionJson: selection } : {}),
      counts: {
        totalAdmitted: built.nodes.length,
        selected: selectedRecords.length,
        excludedBySelection: excludedRecords.length,
        nonAuthored: nonAuthoredCount,
        unavailableBodies: check?.unavailable.length ?? 0,
      },
      ...(check ? { check } : {}),
      ...(checkError ? { checkError } : {}),
      selectedRecords: selectedRecords.slice(0, 400),
      excludedRecords: excludedRecords.slice(0, 200),
    };
  }

  kbSearch(query: string, limit = 25): KbSearchResult {
    const clean = query.trim();
    if (!clean) return { query, ok: true, results: [] };
    const started = performance.now();
    try {
      const { handle, token } = this.#requireOpen();
      const built = this.#buildNodeViews(handle, token, { ignoreScope: true });
      const view = this.#getKnowledgeView();
      const boundedLimit = Math.max(1, Math.min(limit, KB_LIMITS.results));
      const res = view.search(clean, boundedLimit);
      const hits = res.results.map((hit) => {
        const node = built.nodeMap.get(hit.identity);
        return {
          identity: hit.identity,
          ...(node ? { word: node.word, name: node.name, system: node.system } : {}),
          excerpt: hit.excerpt,
          citation: hit.citation as unknown as Readonly<Record<string, unknown>>,
        };
      });

      const nodeRoles: Record<string, ConsultationEvent['nodeRoles'][string]> = {};
      for (const hit of hits) nodeRoles[hit.identity] = 'loaded';
      this.#traces.record({
        source: 'mcp-app',
        operation: 'kb:search',
        root: this.#activeRoot,
        revision: view.nativeGraphRevision,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        ok: true,
        summary: `kb:search("${clean.slice(0, 48)}") → ${hits.length} hit(s)${res.truncated ? ' (truncated)' : ''}`,
        params: { query: clean, limit: boundedLimit, workspaceScope: this.#activeWorkspaceScope },
        nodeRoles,
        activeEdges: [],
        gatedEdges: [],
        counts: { loaded: hits.length, rules: 0, appliesByWord: 0, cells: 0, omitted: 0, pointers: 0, frontier: 0 },
      });

      return {
        query: clean,
        ok: true,
        sourceId: res.sourceId,
        snapshot: res.snapshot,
        truncated: res.truncated,
        incomplete: res.incomplete,
        results: hits,
      };
    } catch (err) {
      return {
        query: clean,
        ok: false,
        results: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  kbRead(locator: string): KbReadResult {
    try {
      const view = this.#getKnowledgeView();
      const res = view.read(locator);
      return {
        ok: true,
        locator,
        identity: res.identity,
        body: res.body,
        bodySha256: res.bodySha256,
        sourcePath: res.sourcePath,
        bodyPath: res.bodyPath,
        citation: res.citation as unknown as Readonly<Record<string, unknown>>,
      };
    } catch (err) {
      return {
        ok: false,
        locator,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  kbTraverse(identity: string, steps = 20): KbTraverseResult {
    const started = performance.now();
    const bounded = Math.max(1, Math.min(steps, KB_LIMITS.steps));
    try {
      const view = this.#getKnowledgeView();
      const res = view.traverse(identity, bounded);
      const edges = res.edges.map((e) => ({
        from: e.from,
        to: e.to,
        predicate: e.predicate,
      }));
      const nodeRoles: Record<string, ConsultationEvent['nodeRoles'][string]> = { [identity]: 'seat' };
      for (const id of res.identities) {
        if (id !== identity) nodeRoles[id] = 'loaded';
      }
      this.#traces.record({
        source: 'mcp-app',
        operation: 'kb:traverse',
        root: this.#activeRoot,
        revision: view.nativeGraphRevision,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        ok: true,
        summary: `kb:traverse(${identity.split('/').at(-1) ?? identity}, ${bounded}) → ${res.identities.length} nodes, ${edges.length} edges`,
        params: { identity, steps: bounded },
        seat: identity,
        nodeRoles,
        activeEdges: edges.map((e) => ({ from: e.from, to: e.to, label: e.predicate })),
        gatedEdges: [],
        counts: { loaded: res.identities.length, rules: 0, appliesByWord: 0, cells: 0, omitted: 0, pointers: 0, frontier: 0 },
      });

      return {
        ok: true,
        identity,
        steps: bounded,
        identities: res.identities,
        edges,
        truncated: res.truncated,
      };
    } catch (err) {
      return {
        ok: false,
        identity,
        steps: bounded,
        identities: [],
        edges: [],
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  consultations(options: { readonly allWorkspaces?: boolean; readonly limit?: number } = {}): readonly ConsultationEvent[] {
    return this.#traces.list({
      ...(options.allWorkspaces ? {} : { root: this.#activeRoot }),
      limit: options.limit ?? 60,
    });
  }

  launchExplorer(args: {
    readonly root?: string;
    readonly view?: ExplorerLaunchPayload['view'];
    readonly workspaceScope?: string;
    readonly seat?: string;
    readonly shape?: Shape;
    readonly phase?: Phase;
    readonly primitive?: Primitive;
    readonly record?: string;
    readonly query?: string;
  } = {}): ExplorerLaunchPayload {
    if (args.root && isAbsolute(args.root) && hasIaWorkspace(args.root)) {
      if (normalizePath(resolve(args.root)).toLowerCase() !== normalizePath(this.#activeRoot).toLowerCase()) {
        this.switchWorkspace(args.root);
      }
    }
    if (args.workspaceScope) {
      this.setWorkspaceScope(args.workspaceScope, true);
    }
    const ov = this.overview();
    let initialConsultation: ConsultationEvent | undefined;
    if (args.seat || args.shape || args.phase || args.primitive) {
      const res = this.consultPosition(
        {
          ...(args.seat ? { seat: args.seat } : {}),
          ...(args.shape ? { shape: args.shape } : {}),
          ...(args.phase ? { phase: args.phase } : {}),
          ...(args.primitive ? { primitive: args.primitive } : {}),
        },
        'agent',
      );
      initialConsultation = res.event;
    } else if (args.query) {
      const res = this.consultContext(
        {
          text: args.query,
          phase: 'orient',
          primitive: 'Attention',
          ranking: 'topical',
        },
        'agent',
      );
      initialConsultation = res.event;
    }

    const view = args.view ?? 'graph';
    const summaryText =
      `Opened IA Context Explorer for ${ov.workspaceName} (${ov.root})\n` +
      `Revision: ${ov.authoredRevision.slice(0, 12)} (${ov.freshness}) · Admission: ${ov.admission.outcome}\n` +
      `Graph: ${ov.totals.records} records across ${ov.totals.systems} systems, ${ov.totals.edges} edges, ${ov.totals.fieldRefs} field refs, ${ov.totals.decisions} decisions, ${ov.totals.agents} agents, ${ov.totals.playbooks} playbooks, ${ov.totals.plans} plans, ${ov.totals.tasks} tasks, ${ov.totals.documents} documents.` +
      (initialConsultation ? `\nActive consultation: ${initialConsultation.summary}` : '');

    return {
      view,
      root: ov.root,
      workspaceName: ov.workspaceName,
      workspaceIdentity: ov.workspaceIdentity,
      revision: ov.revision,
      authoredRevision: ov.authoredRevision,
      ...(args.record ? { focusRecord: args.record } : {}),
      ...(initialConsultation ? { initialConsultation } : {}),
      summaryText,
    };
  }
}

export const TAXONOMY_CONSTANTS = Object.freeze({
  SHAPES,
  PHASES,
  PRIMITIVES,
});
