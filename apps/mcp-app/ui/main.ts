import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  BuildTraceResult,
  ConsultationEvent,
  ContextConsultationResult,
  DeliveryPlansView,
  DocumentBodyView,
  DocumentEntryView,
  ExplorerLaunchPayload,
  KbOverviewResult,
  KbReadResult,
  KbSearchResult,
  KbTraverseResult,
  MethodsSummaryView,
  PositionConsultationResult,
  RecordDetailView,
  RecordsCatalogView,
  WorkspaceGraphData,
  WorkspaceOverview,
} from '../src/types.js';
import {
  ContextGraphCanvas,
  ROLE_COLORS,
  type GraphColorMode,
  type GraphLayoutMode,
  type GraphOverlay,
} from './graph-canvas.js';
import { escapeHtml } from './markdown.js';
import {
  renderAgentsAndGovernance,
  renderDecisions,
  renderDocuments,
  renderInspectorContent,
  renderKnowledgeBase,
  renderOverview,
  renderPlansAndTasks,
  renderPlaybooks,
  renderRecordsTable,
  renderSystems,
  type HostActionsState,
} from './views.js';

type TabId = 'graph' | 'overview' | 'kb' | 'systems' | 'decisions' | 'agents' | 'playbooks' | 'plans' | 'records' | 'documents';
type SidebarMode = 'consult' | 'build' | 'live';
type ConsultFormMode = 'position' | 'context';

const TABS: readonly { readonly id: TabId; readonly label: string }[] = [
  { id: 'graph', label: 'Graph & Consult' },
  { id: 'overview', label: 'Overview' },
  { id: 'kb', label: 'Knowledge Base' },
  { id: 'systems', label: 'Systems' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'agents', label: 'Agents & Gov' },
  { id: 'playbooks', label: 'Playbooks' },
  { id: 'plans', label: 'Plans & Tasks' },
  { id: 'records', label: 'Records' },
  { id: 'documents', label: 'Documents' },
];

const SHAPES = ['context', 'governance', 'execution', 'sequence', 'learning'] as const;
const PHASES = ['orient', 'plan', 'act', 'learn'] as const;
const PRIMITIVES = ['Memory', 'Attention', 'Inference', 'Decision', 'Escalation', 'Learning'] as const;

const LOGO_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m5 6 7 6 7-6M12 12v8M5 6v12M19 6v12M5 18l7-6 7 6"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/></svg>`;

const app = new App({ name: 'IA Context Explorer', version: '3.13.0' }, {});

const state = {
  connected: false,
  loading: true,
  error: null as string | null,
  dark: false,
  host: { canMessage: false, canUpdateContext: false, canOpenLink: false } as HostActionsState,

  activeTab: 'graph' as TabId,
  globalSearch: '',

  overview: null as WorkspaceOverview | null,
  graph: null as WorkspaceGraphData | null,
  catalog: null as RecordsCatalogView | null,
  delivery: null as DeliveryPlansView | null,
  documents: null as readonly DocumentEntryView[] | null,
  activeDocPath: null as string | null,
  activeDoc: null as DocumentBodyView | null,
  docRawMode: false,
  docSearch: '',
  methods: null as MethodsSummaryView | null,

  // Knowledge Base (@inventarch/kb)
  kbOverview: null as KbOverviewResult | null,
  kbQuery: '',
  kbSearch: null as KbSearchResult | null,
  kbRead: null as KbReadResult | null,
  kbTraverse: null as KbTraverseResult | null,
  kbListMode: 'selected' as 'selected' | 'excluded',

  // Record filters
  recFilters: { system: '', word: '', kind: '', band: '', search: '' },
  selectedPlaybookId: null as string | null,

  // Graph & Consult workbench
  sidebarOpen: true,
  sidebarMode: 'consult' as SidebarMode,
  consultMode: 'position' as ConsultFormMode,
  graphLayout: 'force' as GraphLayoutMode,
  graphColor: 'system' as GraphColorMode,
  showEdges: true,
  showFieldRefs: true,
  showLabels: true,
  graphFilterSystem: '',
  graphFilterKind: '',
  graphFilterBand: '',

  // Position form
  posSeat: '',
  posSeatPath: '',
  posShape: 'context',
  posPhase: 'orient',
  posPrimitive: '',
  posDepth: 1,
  posBudget: 16,
  posWord: '',

  // Context form
  ctxText: '',
  ctxPhase: 'orient',
  ctxPrimitive: 'Attention',
  ctxRanking: 'native' as 'native' | 'topical',
  ctxTokens: 4000,
  ctxRecords: 50,

  // Active Consultation & Playback
  activeConsultation: null as ConsultationEvent | null,
  activePositionOutput: null as PositionConsultationResult['output'] | null,
  activeContextPacket: null as ContextConsultationResult['packet'] | null,
  consultStage: 5, // 1..5
  consultPlaying: false,

  // Build Pipeline Trace & Playback
  buildTrace: null as BuildTraceResult | null,
  buildStage: 5, // 1..5
  buildPlaying: false,

  // Live Feed
  consultations: [] as readonly ConsultationEvent[],
  liveTail: true,
  liveAllWorkspaces: false,
  liveAutoFocus: false,
  lastSeenEventId: null as string | null,

  // Inspector Drawer
  inspectorOpen: false,
  inspectorLoading: false,
  inspectorDetail: null as RecordDetailView | null,
  inspectorError: null as string | null,
};

let canvasCtrl: ContextGraphCanvas | null = null;
let playTimer: number | null = null;
let pollTimer: number | null = null;
let toastTimer: number | null = null;

function showToast(msg: string): void {
  const el = document.getElementById('ia-toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2400);
}

function applyTheme(theme: 'light' | 'dark' | undefined): void {
  if (!theme) return;
  state.dark = theme === 'dark';
  applyDocumentTheme(theme);
  document.documentElement.dataset['theme'] = theme;
  canvasCtrl?.setTheme(state.dark);
}

async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const sc = res.structuredContent as { error?: string; message?: string } | undefined;
    const text = res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text;
    throw new Error(sc?.error ?? sc?.message ?? text ?? `Tool ${name} failed`);
  }
  if (res.structuredContent !== undefined) return res.structuredContent as T;
  const text = res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text;
  if (text) return JSON.parse(text) as T;
  return {} as T;
}

async function openFileInHost(fileUri: string): Promise<void> {
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: fileUri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res.isError) {
      showToast('File preview unavailable in this view (try side pane)');
    } else {
      showToast('Opened file in Antigravity');
    }
  } catch {
    showToast('Host does not support opening local files in-pane');
  }
}

async function attachRecordToContext(detail: RecordDetailView): Promise<void> {
  if (!state.host.canUpdateContext) return;
  const n = detail.node;
  const summary = [
    `IA Record: ${n.identity}`,
    `Word: @${n.word} (${n.kind}, ${n.lane}, band ${n.band}) · System: ${n.system}`,
    `Source: ${n.source.path}:${n.source.line} · Digest: ${n.digest}`,
    n.says ? `Meaning: ${n.says}` : '',
    detail.rawSource ? `\n\`\`\`ia\n${detail.rawSource.text}\n\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: summary,
          _meta: { 'com.google.antigravity/ui': { label: `@${n.word} ${n.name}` } },
        },
      ],
    });
    showToast(`Attached @${n.word} ${n.name} to next message`);
  } catch {
    showToast('Could not attach context on this surface');
  }
}

async function attachConsultationToContext(ev: ConsultationEvent): Promise<void> {
  if (!state.host.canUpdateContext) return;
  const text = [
    `IA Consultation (${ev.operation}): ${ev.summary}`,
    `Workspace: ${ev.root} · Revision: ${ev.revision ?? 'unknown'}`,
    `Counts: loaded=${ev.counts.loaded}, blocking rules=${ev.counts.rules}, appliesByWord=${ev.counts.appliesByWord}, cells=${ev.counts.cells}, omitted=${ev.counts.omitted}, frontier=${ev.counts.frontier}`,
    `Nodes: ${Object.entries(ev.nodeRoles)
      .slice(0, 30)
      .map(([id, r]) => `${r}:${id}`)
      .join(', ')}`,
  ].join('\n');
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text,
          _meta: { 'com.google.antigravity/ui': { label: `IA ${ev.operation} (${ev.counts.loaded} loaded)` } },
        },
      ],
    });
    showToast('Attached consultation trace to next message');
  } catch {
    showToast('Could not attach consultation context');
  }
}

async function askAgentAboutRecord(detail: RecordDetailView): Promise<void> {
  if (!state.host.canMessage) return;
  const n = detail.node;
  try {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `Explain IA record \`${n.identity}\` (@${n.word} ${n.name} at ${n.source.path}:${n.source.line}), its governing constraints, and how it connects to the rest of the workspace.`,
        },
      ],
    });
    showToast(`Sent prompt for @${n.word} ${n.name}`);
  } catch {
    showToast('Unable to message conversation from this surface');
  }
}

function stopPlayback(): void {
  if (playTimer !== null) {
    window.clearInterval(playTimer);
    playTimer = null;
  }
  state.buildPlaying = false;
  state.consultPlaying = false;
}

function computeGraphOverlay(): GraphOverlay {
  if (state.sidebarMode === 'build' && state.buildTrace) {
    const st = state.buildTrace.stages[Math.min(state.buildStage - 1, state.buildTrace.stages.length - 1)];
    if (st) {
      return {
        mode: 'build',
        title: st.title,
        highlightNodes: new Set(st.highlightNodes),
        ...(st.highlightBands ? { highlightBands: new Set(st.highlightBands) } : {}),
        ...(st.highlightEdgeKinds ? { highlightEdgeKinds: new Set(st.highlightEdgeKinds) } : {}),
      };
    }
  }

  if ((state.sidebarMode === 'consult' || state.sidebarMode === 'live') && state.activeConsultation) {
    const ev = state.activeConsultation;
    const stageObj = ev.stages?.[Math.min(state.consultStage - 1, (ev.stages?.length ?? 1) - 1)];
    const roles = stageObj ? stageObj.nodeRoles : ev.nodeRoles;
    const activeEdgeSet = stageObj ? new Set(stageObj.activeEdgeIds) : null;
    const activeEdges = activeEdgeSet
      ? ev.activeEdges.filter((e) => activeEdgeSet.has(`${e.from}->${e.to}`))
      : ev.activeEdges;
    const gatedEdgeSet = stageObj ? new Set(stageObj.gatedEdgeIds) : null;
    const gatedEdges = gatedEdgeSet
      ? ev.gatedEdges.filter((e) => gatedEdgeSet.has(`${e.from}->${e.to}`))
      : ev.gatedEdges;
    return {
      mode: 'consult',
      title: stageObj?.title ?? ev.summary,
      nodeRoles: roles,
      activeEdges,
      gatedEdges,
    };
  }

  return { mode: 'none' };
}

function syncCanvas(): void {
  if (!canvasCtrl) return;
  canvasCtrl.setTheme(state.dark);
  canvasCtrl.setFilters({
    system: state.graphFilterSystem,
    kind: state.graphFilterKind,
    band: state.graphFilterBand,
    query: state.globalSearch,
  });
  canvasCtrl.setDisplay({
    layout: state.graphLayout,
    colorMode: state.graphColor,
    showEdges: state.showEdges,
    showFieldRefs: state.showFieldRefs,
    showLabels: state.showLabels,
  });
  canvasCtrl.setOverlay(computeGraphOverlay());
}

async function loadWorkspaceData(resetSelection = false): Promise<void> {
  state.loading = true;
  state.error = null;
  if (resetSelection) {
    state.activeConsultation = null;
    state.buildTrace = null;
    state.delivery = null;
    state.documents = null;
    state.activeDoc = null;
    state.activeDocPath = null;
    state.kbOverview = null;
    state.kbSearch = null;
    state.kbRead = null;
    state.kbTraverse = null;
    state.inspectorOpen = false;
    state.inspectorDetail = null;
  }
  renderShell();
  try {
    const [overview, graph, catalog, consultations] = await Promise.all([
      callTool<WorkspaceOverview>('ia_app_overview'),
      callTool<WorkspaceGraphData>('ia_app_graph'),
      callTool<RecordsCatalogView>('ia_app_records'),
      callTool<{ events: readonly ConsultationEvent[] }>('ia_app_consultations', { limit: 60 }),
    ]);
    state.overview = overview;
    state.graph = graph;
    state.catalog = catalog;
    state.consultations = consultations.events;
    state.lastSeenEventId = consultations.events[0]?.id ?? null;
    state.loading = false;
    renderShell();
    if (canvasCtrl && state.graph) {
      canvasCtrl.setData(state.graph);
      syncCanvas();
    }
    // Load secondary tab data eagerly in background
    void loadTabExtras(state.activeTab);
  } catch (err) {
    state.loading = false;
    state.error = err instanceof Error ? err.message : String(err);
    renderShell();
  }
}

async function loadTabExtras(tab: TabId): Promise<void> {
  try {
    if (tab === 'overview' && !state.methods) {
      state.methods = await callTool<MethodsSummaryView>('ia_app_methods');
      if (state.activeTab === 'overview') renderActiveView();
    } else if (tab === 'kb' && !state.kbOverview) {
      state.kbOverview = await callTool<KbOverviewResult>('ia_app_kb_overview');
      if (state.activeTab === 'kb') renderActiveView();
    } else if (tab === 'plans' && !state.delivery) {
      state.delivery = await callTool<DeliveryPlansView>('ia_app_delivery');
      if (state.activeTab === 'plans') renderActiveView();
    } else if (tab === 'documents' && !state.documents) {
      const res = await callTool<{ documents: readonly DocumentEntryView[] }>('ia_app_documents');
      state.documents = res.documents;
      if (state.activeTab === 'documents') {
        renderActiveView();
        if (res.documents.length > 0 && !state.activeDocPath) {
          void openDocument(res.documents[0]!.path);
        }
      }
    }
  } catch {
    // Secondary data failures handled gracefully in-view
  }
}

async function applyWorkspaceScope(workspaceIdentity: string | null, includeSharedBands: boolean): Promise<void> {
  try {
    await callTool<WorkspaceOverview>('ia_app_set_scope', {
      workspaceIdentity,
      includeSharedBands,
    });
    state.posSeat = workspaceIdentity ?? '';
    state.delivery = null;
    state.documents = null;
    state.activeDoc = null;
    state.activeDocPath = null;
    state.kbOverview = null;
    state.kbSearch = null;
    state.kbRead = null;
    state.kbTraverse = null;
    await loadWorkspaceData(false);
    showToast(workspaceIdentity ? `Scoped to ${state.overview?.activeScope.workspaceName ?? workspaceIdentity}` : 'Cleared workspace scope (all)');
  } catch (err) {
    showToast(`Scope change failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runKbSearch(): Promise<void> {
  const q = state.kbQuery.trim();
  if (!q) {
    state.kbSearch = null;
    renderActiveView();
    return;
  }
  try {
    state.kbSearch = await callTool<KbSearchResult>('ia_app_kb_search', { query: q, limit: 25 });
    renderActiveView();
  } catch (err) {
    showToast(`KB search failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runKbRead(locator: string): Promise<void> {
  try {
    state.kbRead = await callTool<KbReadResult>('ia_app_kb_read', { locator });
    renderActiveView();
  } catch (err) {
    showToast(`KB read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runKbTraverse(identity: string): Promise<void> {
  try {
    state.kbTraverse = await callTool<KbTraverseResult>('ia_app_kb_traverse', { identity, steps: 25 });
    const latest = await callTool<{ events: readonly ConsultationEvent[] }>('ia_app_consultations', { limit: 60 });
    state.consultations = latest.events;
    if (latest.events[0]) state.activeConsultation = latest.events[0];
    renderActiveView();
  } catch (err) {
    showToast(`KB traverse failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function openDocument(path: string): Promise<void> {
  state.activeDocPath = path;
  state.activeDoc = null;
  if (state.activeTab === 'documents') renderActiveView();
  try {
    state.activeDoc = await callTool<DocumentBodyView>('ia_app_document_read', { path });
    if (state.activeTab === 'documents') renderActiveView();
  } catch (err) {
    showToast(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function inspectRecord(identity: string): Promise<void> {
  state.inspectorOpen = true;
  state.inspectorLoading = true;
  state.inspectorError = null;
  canvasCtrl?.setSelected(identity);
  renderInspectorDrawer();
  try {
    state.inspectorDetail = await callTool<RecordDetailView>('ia_app_record_detail', { identity });
    state.inspectorLoading = false;
    renderInspectorDrawer();
  } catch (err) {
    state.inspectorLoading = false;
    state.inspectorError = err instanceof Error ? err.message : String(err);
    renderInspectorDrawer();
  }
}

async function runPositionConsult(overrides?: {
  seat?: string;
  shape?: string;
  phase?: string;
  primitive?: string;
}): Promise<void> {
  stopPlayback();
  if (overrides?.seat !== undefined) state.posSeat = overrides.seat;
  if (overrides?.shape !== undefined) state.posShape = overrides.shape;
  if (overrides?.phase !== undefined) state.posPhase = overrides.phase;
  if (overrides?.primitive !== undefined) state.posPrimitive = overrides.primitive;

  state.activeTab = 'graph';
  state.sidebarOpen = true;
  state.sidebarMode = 'consult';
  state.consultMode = 'position';

  try {
    const args: Record<string, unknown> = {
      shape: state.posShape,
      phase: state.posPhase,
      depth: state.posDepth,
      budget: state.posBudget,
    };
    if (state.posSeatPath.trim()) args['seatPath'] = state.posSeatPath.trim();
    else if (state.posSeat.trim()) args['seat'] = state.posSeat.trim();
    if (state.posPrimitive) args['primitive'] = state.posPrimitive;
    if (state.posWord.trim()) args['word'] = state.posWord.trim();

    const res = await callTool<PositionConsultationResult>('ia_app_consult_position', args);
    state.activeConsultation = res.event;
    state.activePositionOutput = res.output ?? null;
    state.activeContextPacket = null;
    state.consultStage = 1;
    state.graphColor = 'role';
    state.consultations = [res.event, ...state.consultations.filter((e) => e.id !== res.event.id)].slice(0, 60);
    renderShell();
    syncCanvas();
    startConsultPlayback();
  } catch (err) {
    showToast(`Position failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runContextConsult(): Promise<void> {
  stopPlayback();
  state.activeTab = 'graph';
  state.sidebarOpen = true;
  state.sidebarMode = 'consult';
  state.consultMode = 'context';

  try {
    const res = await callTool<ContextConsultationResult>('ia_app_consult_context', {
      text: state.ctxText,
      phase: state.ctxPhase,
      primitive: state.ctxPrimitive,
      ranking: state.ctxRanking,
      tokens: state.ctxTokens,
      records: state.ctxRecords,
    });
    state.activeConsultation = res.event;
    state.activeContextPacket = res.packet ?? null;
    state.activePositionOutput = null;
    state.consultStage = 1;
    state.graphColor = 'role';
    state.consultations = [res.event, ...state.consultations.filter((e) => e.id !== res.event.id)].slice(0, 60);
    renderShell();
    syncCanvas();
    startConsultPlayback();
  } catch (err) {
    showToast(`Context failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadBuildTraceAndPlay(): Promise<void> {
  stopPlayback();
  state.activeTab = 'graph';
  state.sidebarOpen = true;
  state.sidebarMode = 'build';
  try {
    state.buildTrace = await callTool<BuildTraceResult>('ia_app_build_trace');
    state.buildStage = 1;
    renderShell();
    syncCanvas();
    startBuildPlayback();
  } catch (err) {
    showToast(`Build trace failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function startBuildPlayback(): void {
  stopPlayback();
  if (!state.buildTrace) return;
  state.buildPlaying = true;
  if (state.buildStage >= state.buildTrace.stages.length) state.buildStage = 1;
  renderGraphSidebar();
  syncCanvas();
  playTimer = window.setInterval(() => {
    if (!state.buildTrace) {
      stopPlayback();
      return;
    }
    if (state.buildStage >= state.buildTrace.stages.length) {
      stopPlayback();
      renderGraphSidebar();
      return;
    }
    state.buildStage++;
    renderGraphSidebar();
    syncCanvas();
  }, 1500);
}

function startConsultPlayback(): void {
  stopPlayback();
  const total = state.activeConsultation?.stages?.length ?? 0;
  if (total === 0) return;
  state.consultPlaying = true;
  if (state.consultStage >= total) state.consultStage = 1;
  renderGraphSidebar();
  syncCanvas();
  playTimer = window.setInterval(() => {
    const max = state.activeConsultation?.stages?.length ?? 0;
    if (state.consultStage >= max) {
      stopPlayback();
      renderGraphSidebar();
      return;
    }
    state.consultStage++;
    renderGraphSidebar();
    syncCanvas();
  }, 1350);
}

async function pollConsultations(): Promise<void> {
  if (!state.connected || !state.liveTail) return;
  try {
    const res = await callTool<{ events: readonly ConsultationEvent[] }>('ia_app_consultations', {
      allWorkspaces: state.liveAllWorkspaces,
      limit: 60,
    });
    const newest = res.events[0];
    const changed = newest && newest.id !== state.lastSeenEventId;
    state.consultations = res.events;
    if (changed && newest) {
      state.lastSeenEventId = newest.id;
      if (state.liveAutoFocus) {
        state.activeConsultation = newest;
        state.consultStage = newest.stages?.length ?? 5;
        state.graphColor = 'role';
        syncCanvas();
      }
      if (state.activeTab === 'graph' && state.sidebarMode === 'live') {
        renderGraphSidebar();
      }
      const badge = document.getElementById('live-count-badge');
      if (badge) badge.textContent = String(res.events.length);
    }
  } catch {
    // Ignore transient poll error
  }
}

function renderGraphSidebar(): void {
  const box = document.getElementById('graph-sidebar-body');
  if (!box) return;

  if (state.sidebarMode === 'build') {
    const trace = state.buildTrace;
    if (!trace) {
      box.innerHTML = `
        <div class="empty-state" style="padding:20px 8px">
          <p style="margin:0 0 10px">Replay all 5 stages of how IA compiles <code>.ia</code> files into the admitted Context Graph.</p>
          <button class="btn btn-primary" data-action="run-build-trace">▶ Trace &amp; Animate Build</button>
        </div>`;
      return;
    }
    const stage = trace.stages[Math.min(state.buildStage - 1, trace.stages.length - 1)]!;
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px">
        <span class="badge badge-info">Build ${trace.totalDurationMs} ms</span>
        <div style="display:flex;gap:4px">
          <button class="btn btn-sm" data-action="build-prev" ${state.buildStage <= 1 ? 'disabled' : ''}>◀</button>
          <button class="btn btn-sm btn-primary" data-action="build-toggle-play">${state.buildPlaying ? '❚❚ Pause' : '▶ Play'}</button>
          <button class="btn btn-sm" data-action="build-next" ${state.buildStage >= trace.stages.length ? 'disabled' : ''}>▶</button>
        </div>
      </div>
      <div class="stage-pills">
        ${trace.stages
          .map(
            (s) =>
              `<button class="stage-pill${s.stage === state.buildStage ? ' current' : s.stage < state.buildStage ? ' done' : ''}" data-build-stage="${s.stage}">${s.stage}</button>`,
          )
          .join('')}
      </div>
      <div class="stepper-box">
        <div style="font-weight:700;font-size:12.5px">${escapeHtml(stage.title)}</div>
        <div class="muted" style="font-size:11px;margin:3px 0 8px">${escapeHtml(stage.subtitle)}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-bottom:8px">
          ${stage.metrics
            .map(
              (m) => `
            <div style="padding:5px 7px;background:var(--bg-2);border:1px solid var(--bd-2);border-radius:5px">
              <div class="subtle" style="font-size:10px">${escapeHtml(m.label)}</div>
              <div class="mono" style="font-weight:700;font-size:12px">${escapeHtml(String(m.value))}</div>
            </div>`,
            )
            .join('')}
        </div>
        <div class="subtle" style="font-size:10px;text-transform:uppercase;margin-bottom:3px">Stage Artifacts (${stage.durationMs} ms)</div>
        ${stage.items
          .map(
            (it) => `
          <div class="stage-item">
            <div class="truncate" style="min-width:0">
              <div class="mono truncate" style="font-weight:600">${escapeHtml(it.label)}</div>
              <div class="subtle" style="font-size:10.5px">${escapeHtml(it.detail)}</div>
            </div>
            ${it.badge ? `<span class="badge ${it.tone ? `badge-${it.tone}` : ''}">${escapeHtml(it.badge)}</span>` : ''}
          </div>`,
          )
          .join('')}
      </div>
    `;
    return;
  }

  if (state.sidebarMode === 'live') {
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px;flex-wrap:wrap">
        <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;cursor:pointer">
          <input type="checkbox" id="chk-live-tail" ${state.liveTail ? 'checked' : ''} />
          <span class="live-dot"></span> Live Tail
        </label>
        <label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer">
          <input type="checkbox" id="chk-live-autofocus" ${state.liveAutoFocus ? 'checked' : ''} />
          Auto-Focus
        </label>
        <label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer">
          <input type="checkbox" id="chk-live-all" ${state.liveAllWorkspaces ? 'checked' : ''} />
          All Repos
        </label>
      </div>
      <div class="subtle" style="font-size:11px;margin-bottom:8px">
        Captures live consultations from this Explorer, agent calls, and <code>@inventarch/mcp-door</code> (with <code>IA_TRACE_CONSULTATIONS=1</code>). Click any consultation to replay its graph footprint.
      </div>
      ${
        state.consultations.length === 0
          ? '<div class="empty-state" style="padding:20px 8px">No consultations logged yet. Run a Position or Context consultation to see it traced live!</div>'
          : state.consultations
              .map(
                (ev) => `
            <div class="stage-item" style="${state.activeConsultation?.id === ev.id ? 'border-color:var(--accent);background:var(--bg-info)' : ''}" data-select-event="${escapeHtml(ev.id)}">
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:4px;margin-bottom:2px">
                  <span class="badge ${ev.ok ? 'badge-info' : 'badge-danger'}">${escapeHtml(ev.operation)}</span>
                  <span class="badge">${escapeHtml(ev.source)}</span>
                  <span class="subtle mono" style="font-size:10px;margin-left:auto">${ev.durationMs}ms</span>
                </div>
                <div style="font-size:11.5px;font-weight:550">${escapeHtml(ev.summary)}</div>
                <div class="mono subtle" style="font-size:10px;margin-top:2px">${new Date(ev.timestamp).toLocaleTimeString()} · ${ev.counts.loaded} loaded · ${ev.counts.rules} rules · ${ev.counts.cells} cells</div>
              </div>
            </div>`,
              )
              .join('')
      }
    `;
    return;
  }

  // Consult Workbench Mode
  const priorityWord = (w: string): number => {
    const order = ['workspace', 'system', 'plan', 'milestone', 'decision', 'playbook', 'agent', 'mandate', 'law', 'task', 'spec'];
    const idx = order.indexOf(w);
    return idx >= 0 ? idx : order.length;
  };
  const nodes = [...(state.graph?.nodes ?? [])].sort(
    (a, b) => priorityWord(a.word) - priorityWord(b.word) || b.band - a.band || a.name.localeCompare(b.name),
  );
  const ev = state.activeConsultation;
  const stages = ev?.stages ?? [];
  const curStage = stages[Math.min(state.consultStage - 1, Math.max(0, stages.length - 1))];

  box.innerHTML = `
    <div style="display:flex;gap:4px;margin-bottom:8px">
      <button class="btn btn-sm${state.consultMode === 'position' ? ' btn-primary' : ''}" style="flex:1" data-consult-mode="position">Position body(K)</button>
      <button class="btn btn-sm${state.consultMode === 'context' ? ' btn-primary' : ''}" style="flex:1" data-consult-mode="context">Context Packet</button>
    </div>

    ${
      state.consultMode === 'position'
        ? `
        <div class="form-grid">
          <div class="form-field full">
            <label>Seat Record (or empty for workspace)</label>
            <select id="f-pos-seat">
              <option value="">(Repository Workspace)</option>
              ${nodes
                .slice(0, 400)
                .map(
                  (n) =>
                    `<option value="${escapeHtml(n.identity)}"${state.posSeat === n.identity ? ' selected' : ''}>@${escapeHtml(n.word)} ${escapeHtml(n.name)} (${escapeHtml(n.system)})</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="form-field full">
            <label>Or Location Path Seat</label>
            <input id="f-pos-path" type="text" placeholder="e.g. .ia/src/workspace.ia" value="${escapeHtml(state.posSeatPath)}" />
          </div>
          <div class="form-field">
            <label>Shape</label>
            <select id="f-pos-shape">
              ${SHAPES.map((s) => `<option value="${s}"${state.posShape === s ? ' selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
          <div class="form-field">
            <label>Phase</label>
            <select id="f-pos-phase">
              ${PHASES.map((p) => `<option value="${p}"${state.posPhase === p ? ' selected' : ''}>${p}</option>`).join('')}
            </select>
          </div>
          <div class="form-field">
            <label>Primitive</label>
            <select id="f-pos-prim">
              <option value="">(from shape)</option>
              ${PRIMITIVES.map((p) => `<option value="${p}"${state.posPrimitive === p ? ' selected' : ''}>${p}</option>`).join('')}
            </select>
          </div>
          <div class="form-field">
            <label>Word Filter</label>
            <input id="f-pos-word" type="text" placeholder="any" value="${escapeHtml(state.posWord)}" />
          </div>
          <div class="form-field">
            <label>Depth (0..2)</label>
            <input id="f-pos-depth" type="number" min="0" max="2" value="${state.posDepth}" />
          </div>
          <div class="form-field">
            <label>Budget (0..64)</label>
            <input id="f-pos-budget" type="number" min="0" max="64" value="${state.posBudget}" />
          </div>
        </div>
        <div style="display:flex;gap:5px">
          <button class="btn btn-primary" style="flex:1" data-action="run-position">Consult Position</button>
          ${ev ? `<button class="btn" data-action="clear-overlay">Clear</button>` : ''}
        </div>
      `
        : `
        <div class="form-grid">
          <div class="form-field full">
            <label>Query / Mentions (supports @word name)</label>
            <textarea id="f-ctx-text" placeholder="e.g. author a decision record or @playbook ...">${escapeHtml(state.ctxText)}</textarea>
          </div>
          <div class="form-field">
            <label>Phase</label>
            <select id="f-ctx-phase">
              ${PHASES.map((p) => `<option value="${p}"${state.ctxPhase === p ? ' selected' : ''}>${p}</option>`).join('')}
            </select>
          </div>
          <div class="form-field">
            <label>Primitive</label>
            <select id="f-ctx-prim">
              ${PRIMITIVES.map((p) => `<option value="${p}"${state.ctxPrimitive === p ? ' selected' : ''}>${p}</option>`).join('')}
            </select>
          </div>
          <div class="form-field">
            <label>Ranking</label>
            <select id="f-ctx-rank">
              <option value="native"${state.ctxRanking === 'native' ? ' selected' : ''}>native</option>
              <option value="topical"${state.ctxRanking === 'topical' ? ' selected' : ''}>topical</option>
            </select>
          </div>
          <div class="form-field">
            <label>Token Budget</label>
            <input id="f-ctx-tokens" type="number" min="0" step="500" value="${state.ctxTokens}" />
          </div>
        </div>
        <div style="display:flex;gap:5px">
          <button class="btn btn-primary" style="flex:1" data-action="run-context">Consult Context</button>
          ${ev ? `<button class="btn" data-action="clear-overlay">Clear</button>` : ''}
        </div>
      `
    }

    ${
      ev
        ? `
        <div class="stepper-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:5px">
            <span class="badge ${ev.ok ? 'badge-success' : 'badge-danger'}">${escapeHtml(ev.operation)} · ${ev.durationMs}ms</span>
            <div style="display:flex;gap:4px">
              ${state.host.canUpdateContext ? `<button class="btn btn-sm" data-action="attach-consultation">+ Context</button>` : ''}
              ${
                stages.length > 0
                  ? `<button class="btn btn-sm" data-action="consult-toggle-play">${state.consultPlaying ? '❚❚' : '▶'}</button>`
                  : ''
              }
            </div>
          </div>
          <div style="font-size:11.5px;font-weight:600;margin-top:5px">${escapeHtml(ev.summary)}</div>
          <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:5px">
            <span class="badge badge-info">${ev.counts.loaded} loaded</span>
            <span class="badge badge-danger">${ev.counts.rules} rules</span>
            <span class="badge">${ev.counts.cells} cells</span>
            <span class="badge badge-warning">${ev.counts.omitted} omitted</span>
            ${ev.counts.tokensUsed !== undefined ? `<span class="badge mono">${ev.counts.tokensUsed}/${ev.counts.tokensBudget} tok</span>` : ''}
          </div>

          ${
            stages.length > 0
              ? `
              <div class="stage-pills">
                ${stages
                  .map(
                    (s) =>
                      `<button class="stage-pill${s.stage === state.consultStage ? ' current' : s.stage < state.consultStage ? ' done' : ''}" data-consult-stage="${s.stage}">${s.stage}</button>`,
                  )
                  .join('')}
              </div>
              ${
                curStage
                  ? `
                  <div style="font-weight:650;font-size:11.5px">${escapeHtml(curStage.title)}</div>
                  <div class="muted" style="font-size:11px;margin:2px 0 6px">${escapeHtml(curStage.summary)}</div>
                  ${curStage.items
                    .map(
                      (item) => `
                    <div class="stage-item" data-inspect="${escapeHtml(item.identity)}">
                      <div class="truncate" style="min-width:0">
                        <div class="mono truncate" style="font-weight:600">${escapeHtml(item.label)}</div>
                        <div class="subtle" style="font-size:10.5px">${escapeHtml(item.detail)}</div>
                      </div>
                      <span class="badge" style="border-color:${ROLE_COLORS[item.role as keyof typeof ROLE_COLORS] ?? 'var(--bd-1)'};color:${ROLE_COLORS[item.role as keyof typeof ROLE_COLORS] ?? 'var(--fg-2)'}">${escapeHtml(item.role)}</span>
                    </div>`,
                    )
                    .join('')}
                `
                  : ''
              }
            `
              : ''
          }
        </div>
      `
        : ''
    }
  `;
}

function renderActiveView(): void {
  const host = document.getElementById('view-container');
  if (!host) return;
  const activeEl = document.activeElement as HTMLInputElement | null;
  const restoreId =
    activeEl && (activeEl.id === 'rec-search' || activeEl.id === 'doc-search' || activeEl.id === 'kb-search-input')
      ? activeEl.id
      : null;
  const restorePos = restoreId && activeEl ? activeEl.selectionStart : null;
  const finish = () => {
    if (restoreId) {
      const next = document.getElementById(restoreId) as HTMLInputElement | null;
      if (next) {
        next.focus();
        if (restorePos !== null) next.setSelectionRange(restorePos, restorePos);
      }
    }
  };

  if (state.loading) {
    host.innerHTML = '<div class="empty-state">Loading InventArch workspace context graph…</div>';
    return;
  }
  if (state.error) {
    host.innerHTML = `<div class="empty-state"><div style="color:var(--fg-danger);font-weight:650;margin-bottom:6px">Workspace Error</div><div class="mono">${escapeHtml(state.error)}</div></div>`;
    return;
  }
  if (!state.overview || !state.graph || !state.catalog) return;

  if (state.activeTab === 'graph') {
    const existingCanvas = document.getElementById('ia-graph-canvas') as HTMLCanvasElement | null;
    if (!existingCanvas) {
      const systems = state.graph.systems.map((s) => s.name);
      host.innerHTML = `
        <div class="graph-workbench">
          <div class="graph-sidebar${state.sidebarOpen ? '' : ' collapsed'}" id="graph-sidebar">
            <div class="mode-switch">
              <button class="mode-btn${state.sidebarMode === 'consult' ? ' active' : ''}" data-sidebar-mode="consult">Consult</button>
              <button class="mode-btn${state.sidebarMode === 'build' ? ' active' : ''}" data-sidebar-mode="build">Build (5)</button>
              <button class="mode-btn${state.sidebarMode === 'live' ? ' active' : ''}" data-sidebar-mode="live">Live <span class="tab-count" id="live-count-badge">${state.consultations.length}</span></button>
            </div>
            <div class="sidebar-scroll" id="graph-sidebar-body"></div>
          </div>
          <div class="canvas-stage">
            <canvas id="ia-graph-canvas"></canvas>
            <div class="canvas-tooltip" id="ia-graph-tooltip"></div>
            <div class="canvas-toolbar">
              <div class="toolbar-group">
                <button class="btn btn-sm btn-ghost" data-action="toggle-sidebar" title="Toggle workbench sidebar">☰</button>
                <select id="g-layout" class="ws-select" style="padding:2px 6px;font-size:11px">
                  <option value="force"${state.graphLayout === 'force' ? ' selected' : ''}>Clustered Force</option>
                  <option value="layers"${state.graphLayout === 'layers' ? ' selected' : ''}>Semantic Layers</option>
                  <option value="concentric"${state.graphLayout === 'concentric' ? ' selected' : ''}>Consult Rings</option>
                </select>
                <select id="g-color" class="ws-select" style="padding:2px 6px;font-size:11px">
                  <option value="system"${state.graphColor === 'system' ? ' selected' : ''}>Color: System</option>
                  <option value="kind"${state.graphColor === 'kind' ? ' selected' : ''}>Color: Kind</option>
                  <option value="band"${state.graphColor === 'band' ? ' selected' : ''}>Color: Band</option>
                  <option value="kb"${state.graphColor === 'kb' ? ' selected' : ''}>Color: KB Selection</option>
                  <option value="role"${state.graphColor === 'role' ? ' selected' : ''}>Color: Consult Role</option>
                </select>
                <select id="g-sys" class="ws-select" style="padding:2px 6px;font-size:11px;max-width:130px">
                  <option value="">All systems</option>
                  ${systems.map((s) => `<option value="${escapeHtml(s)}"${state.graphFilterSystem === s ? ' selected' : ''}>${escapeHtml(s)}</option>`).join('')}
                </select>
              </div>
              <div class="toolbar-group">
                <button class="btn btn-sm${state.showEdges ? ' btn-primary' : ''}" data-action="toggle-edges" title="Predicate edges">Edges</button>
                <button class="btn btn-sm${state.showFieldRefs ? ' btn-primary' : ''}" data-action="toggle-refs" title="Typed field references">Refs</button>
                <button class="btn btn-sm" data-action="zoom-in" title="Zoom in">+</button>
                <button class="btn btn-sm" data-action="zoom-out" title="Zoom out">−</button>
                <button class="btn btn-sm" data-action="fit-graph" title="Fit to view">Fit</button>
              </div>
            </div>
            <div class="canvas-legend" id="canvas-legend"></div>
          </div>
        </div>
      `;
      const canvas = document.getElementById('ia-graph-canvas') as HTMLCanvasElement;
      const tooltip = document.getElementById('ia-graph-tooltip') as HTMLElement;
      canvasCtrl?.destroy();
      canvasCtrl = new ContextGraphCanvas({
        canvas,
        tooltip,
        onSelectNode: (id) => void inspectRecord(id),
        onSeatNode: (id) => void runPositionConsult({ seat: id }),
      });
      canvasCtrl.setTheme(state.dark);
      canvasCtrl.setData(state.graph);
    } else {
      const sb = document.getElementById('graph-sidebar');
      if (sb) sb.classList.toggle('collapsed', !state.sidebarOpen);
      document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset['sidebarMode'] === state.sidebarMode);
      });
      const colorSel = document.getElementById('g-color') as HTMLSelectElement | null;
      if (colorSel && colorSel.value !== state.graphColor) colorSel.value = state.graphColor;
      const layoutSel = document.getElementById('g-layout') as HTMLSelectElement | null;
      if (layoutSel && layoutSel.value !== state.graphLayout) layoutSel.value = state.graphLayout;
    }
    renderGraphSidebar();
    renderCanvasLegend();
    syncCanvas();
    return;
  }

  // Non-graph views cleanly detach the canvas controller until returning to graph
  if (canvasCtrl) {
    canvasCtrl.destroy();
    canvasCtrl = null;
  }

  switch (state.activeTab) {
    case 'overview':
      host.innerHTML = renderOverview(state.overview, state.methods);
      break;
    case 'kb':
      host.innerHTML = renderKnowledgeBase(
        state.overview,
        state.kbOverview,
        state.kbQuery,
        state.kbSearch,
        state.kbRead,
        state.kbTraverse,
        state.kbListMode,
      );
      break;
    case 'systems':
      host.innerHTML = renderSystems(state.graph);
      break;
    case 'decisions':
      host.innerHTML = renderDecisions(state.catalog, state.globalSearch);
      break;
    case 'agents':
      host.innerHTML = renderAgentsAndGovernance(state.catalog);
      break;
    case 'playbooks':
      host.innerHTML = renderPlaybooks(state.catalog, state.selectedPlaybookId);
      break;
    case 'plans':
      host.innerHTML = state.delivery
        ? renderPlansAndTasks(state.delivery)
        : '<div class="empty-state">Computing canonical delivery view (ia next)…</div>';
      break;
    case 'records':
      host.innerHTML = renderRecordsTable(
        state.catalog,
        { ...state.recFilters, search: state.recFilters.search || state.globalSearch },
        state.graph.systems.map((s) => s.name),
        state.overview.words,
      );
      break;
    case 'documents':
      host.innerHTML = state.documents
        ? renderDocuments(state.documents, state.activeDocPath, state.activeDoc, state.docRawMode, state.docSearch || state.globalSearch)
        : '<div class="empty-state">Indexing workspace documents &amp; IA record backlinks…</div>';
      break;
  }
  finish();
}

function renderCanvasLegend(): void {
  const el = document.getElementById('canvas-legend');
  if (!el) return;
  if (state.graphColor === 'kb' && !state.activeConsultation) {
    el.innerHTML = `
      <span class="legend-item"><span class="legend-dot" style="background:#10b981"></span>KB Selected</span>
      <span class="legend-item"><span class="legend-dot" style="background:#f43f5e"></span>Excluded by .ia/knowledge.json</span>
      <span class="legend-item"><span class="legend-dot" style="background:#64748b"></span>Floor / Adopted / Runtime</span>
    `;
    return;
  }
  if (state.sidebarMode === 'consult' || (state.sidebarMode === 'live' && state.activeConsultation)) {
    const items: [string, string][] = [
      ['Seat', ROLE_COLORS.seat],
      ['Seed', ROLE_COLORS.seed],
      ['Loaded', ROLE_COLORS.loaded],
      ['Blocking Rule', ROLE_COLORS.rule],
      ['Applies-by-Word', ROLE_COLORS.applies],
      ['Cell', ROLE_COLORS.cell],
      ['Pointer', ROLE_COLORS.pointer],
      ['Omitted', ROLE_COLORS.omitted],
    ];
    el.innerHTML = items
      .map(([label, col]) => `<span class="legend-item"><span class="legend-dot" style="background:${col}"></span>${label}</span>`)
      .join('');
  } else {
    el.innerHTML = `
      <span class="legend-item">⬡ System/Workspace</span>
      <span class="legend-item">◆ Decision</span>
      <span class="legend-item">■ Playbook</span>
      <span class="legend-item">● Record</span>
      <span class="legend-item" style="margin-left:6px">Double-click node to seat consultation</span>
    `;
  }
}

function renderInspectorDrawer(): void {
  const drawer = document.getElementById('inspector-drawer');
  if (!drawer) return;
  drawer.classList.toggle('open', state.inspectorOpen);
  if (!state.inspectorOpen) return;
  if (state.inspectorLoading) {
    drawer.innerHTML = `<div class="inspector-head"><div style="display:flex;justify-content:space-between"><strong>Loading record…</strong><button class="btn btn-sm btn-ghost" data-action="close-inspector">✕</button></div></div>`;
    return;
  }
  if (state.inspectorError) {
    drawer.innerHTML = `<div class="inspector-head"><div style="display:flex;justify-content:space-between"><strong style="color:var(--fg-danger)">Error</strong><button class="btn btn-sm btn-ghost" data-action="close-inspector">✕</button></div></div><div class="inspector-body"><div class="mono">${escapeHtml(state.inspectorError)}</div></div>`;
    return;
  }
  if (state.inspectorDetail) {
    drawer.innerHTML = renderInspectorContent(state.inspectorDetail, state.host);
  }
}

function tabCountFor(id: TabId): string {
  const ov = state.overview;
  if (!ov) return '';
  switch (id) {
    case 'kb': return String(ov.kbSummary.selectedCount);
    case 'systems': return String(ov.totals.systems);
    case 'decisions': return String(ov.totals.decisions);
    case 'agents': return String(ov.totals.agents);
    case 'playbooks': return String(ov.totals.playbooks);
    case 'plans': return String(ov.totals.tasks);
    case 'records': return String(ov.totals.records);
    case 'documents': return String(ov.totals.documents);
    default: return '';
  }
}

function renderShell(): void {
  const rootEl = document.getElementById('app');
  if (!rootEl) return;

  if (!document.getElementById('view-container')) {
    rootEl.innerHTML = `
      <header class="topbar" id="topbar"></header>
      <nav class="nav-tabs" id="nav-tabs"></nav>
      <main class="main-area">
        <div class="view-container" id="view-container"></div>
        <aside class="inspector-drawer" id="inspector-drawer"></aside>
      </main>
      <div class="toast" id="ia-toast"></div>
    `;
  }

  const ov = state.overview;
  const topbar = document.getElementById('topbar')!;
  topbar.innerHTML = `
    <div class="brand">${LOGO_SVG}<span>IA Explorer</span></div>
    ${
      ov
        ? `<select class="ws-select" id="ws-switcher" title="${escapeHtml(ov.root)}">
            ${ov.workspaces
              .map(
                (w) =>
                  `<option value="${escapeHtml(w.root)}"${w.active ? ' selected' : ''}>${escapeHtml(w.name)} (${escapeHtml(w.source)})</option>`,
              )
              .join('')}
          </select>`
        : ''
    }
    ${
      ov && ov.workspaceTree.length > 1
        ? `<select class="ws-select" id="scope-switcher" title="Nested @workspace closure scope" style="max-width:200px">
            <option value="">All @workspaces (${ov.workspaceTree.length})</option>
            ${ov.workspaceTree
              .map(
                (ws) =>
                  `<option value="${escapeHtml(ws.identity)}"${ov.activeScope.workspaceIdentity === ws.identity ? ' selected' : ''}>${'  '.repeat(ws.depth)}${ws.depth > 0 ? '└ ' : ''}${escapeHtml(ws.name)} (${ws.authoredCount})</option>`,
              )
              .join('')}
          </select>
          ${
            ov.activeScope.workspaceIdentity
              ? `<button class="btn btn-sm${!ov.activeScope.includeSharedBands ? ' btn-primary' : ''}" data-action="toggle-shared-bands" title="Toggle including floor/adopted bands 10 &amp; 90 in workspace closure">${ov.activeScope.includeSharedBands ? 'Closure +10/90' : 'Authored Only'}</button>`
              : ''
          }`
        : ''
    }
    <div class="search-box">
      <span class="search-icon">⌕</span>
      <input id="global-search" type="search" placeholder="Search records, decisions, docs…" value="${escapeHtml(state.globalSearch)}" />
    </div>
    <div class="topbar-meta">
      ${
        ov
          ? `<span class="badge ${ov.admission.outcome === 'pass' ? 'badge-success' : ov.admission.outcome === 'fail' ? 'badge-danger' : 'badge-info'}" style="cursor:pointer" data-nav="overview" title="Admission outcome">${escapeHtml(ov.admission.outcome)}</span>
             <span class="badge mono" title="Authored revision">${escapeHtml(ov.authoredRevision.slice(0, 8))}</span>`
          : ''
      }
      <button class="btn btn-sm" data-action="goto-live" title="Open Live Consultation Stream">
        <span class="live-dot"></span> Live (${state.consultations.length})
      </button>
      <button class="btn btn-sm" data-action="refresh" title="Reload .ia sources from disk">↻</button>
    </div>
  `;

  const nav = document.getElementById('nav-tabs')!;
  nav.innerHTML = TABS.map((t) => {
    const count = tabCountFor(t.id);
    return `<button class="nav-tab${state.activeTab === t.id ? ' active' : ''}" data-tab="${t.id}">${t.label}${count ? ` <span class="tab-count">${count}</span>` : ''}</button>`;
  }).join('');

  renderActiveView();
  renderInspectorDrawer();
}

function bindGlobalDelegation(): void {
  const rootEl = document.getElementById('app');
  if (!rootEl) return;

  rootEl.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const btn = target.closest<HTMLElement>('[data-action],[data-tab],[data-nav],[data-inspect],[data-seat],[data-seat-seq],[data-filter-word],[data-open-doc],[data-open-file],[data-sidebar-mode],[data-consult-mode],[data-build-stage],[data-consult-stage],[data-select-event],[data-consult-cell],[data-attach-record],[data-ask-record],[data-ext-link],[data-scope-ws],[data-kb-list],[data-kb-read],[data-kb-traverse]');
    if (!btn) return;

    if (btn.dataset['scopeWs'] !== undefined) {
      ev.stopPropagation();
      const targetWs = btn.dataset['scopeWs'] || null;
      const includeShared = state.overview?.activeScope.includeSharedBands ?? true;
      void applyWorkspaceScope(targetWs, includeShared);
      return;
    }
    if (btn.dataset['kbList']) {
      state.kbListMode = btn.dataset['kbList'] === 'excluded' ? 'excluded' : 'selected';
      renderActiveView();
      return;
    }
    if (btn.dataset['kbRead']) {
      ev.stopPropagation();
      void runKbRead(btn.dataset['kbRead']);
      return;
    }
    if (btn.dataset['kbTraverse']) {
      ev.stopPropagation();
      void runKbTraverse(btn.dataset['kbTraverse']);
      return;
    }

    if (btn.dataset['extLink']) {
      ev.preventDefault();
      const url = btn.dataset['extLink'];
      if (state.host.canOpenLink && /^https?:\/\//i.test(url)) void app.openLink({ url });
      return;
    }

    if (btn.dataset['tab']) {
      state.activeTab = btn.dataset['tab'] as TabId;
      renderShell();
      void loadTabExtras(state.activeTab);
      return;
    }
    if (btn.dataset['nav']) {
      state.activeTab = btn.dataset['nav'] as TabId;
      renderShell();
      void loadTabExtras(state.activeTab);
      return;
    }
    if (btn.dataset['sidebarMode']) {
      stopPlayback();
      state.sidebarMode = btn.dataset['sidebarMode'] as SidebarMode;
      renderActiveView();
      if (state.sidebarMode === 'build' && !state.buildTrace) {
        void loadBuildTraceAndPlay();
      }
      return;
    }
    if (btn.dataset['consultMode']) {
      state.consultMode = btn.dataset['consultMode'] as ConsultFormMode;
      renderGraphSidebar();
      return;
    }
    if (btn.dataset['buildStage']) {
      stopPlayback();
      state.buildStage = Number(btn.dataset['buildStage']);
      renderGraphSidebar();
      syncCanvas();
      return;
    }
    if (btn.dataset['consultStage']) {
      stopPlayback();
      state.consultStage = Number(btn.dataset['consultStage']);
      renderGraphSidebar();
      syncCanvas();
      return;
    }
    if (btn.dataset['selectEvent']) {
      stopPlayback();
      const found = state.consultations.find((e) => e.id === btn.dataset['selectEvent']);
      if (found) {
        state.activeConsultation = found;
        state.consultStage = found.stages?.length ?? 5;
        state.graphColor = 'role';
        renderGraphSidebar();
        syncCanvas();
      }
      return;
    }
    if (btn.dataset['consultCell']) {
      const [id, phase, prim] = btn.dataset['consultCell'].split('|');
      if (id && phase && prim) {
        void runPositionConsult({ seat: id, phase, primitive: prim });
      }
      return;
    }
    if (btn.dataset['seat']) {
      ev.stopPropagation();
      void runPositionConsult({ seat: btn.dataset['seat'] });
      return;
    }
    if (btn.dataset['seatSeq']) {
      ev.stopPropagation();
      void runPositionConsult({ seat: btn.dataset['seatSeq'], shape: 'sequence', phase: 'plan' });
      return;
    }
    if (btn.dataset['inspect']) {
      ev.stopPropagation();
      void inspectRecord(btn.dataset['inspect']);
      return;
    }
    if (btn.dataset['filterWord']) {
      state.recFilters.word = btn.dataset['filterWord'];
      state.activeTab = 'records';
      renderShell();
      return;
    }
    if (btn.dataset['openDoc']) {
      void openDocument(btn.dataset['openDoc']);
      return;
    }
    if (btn.dataset['openFile']) {
      void openFileInHost(btn.dataset['openFile']);
      return;
    }
    if (btn.dataset['attachRecord'] && state.inspectorDetail) {
      void attachRecordToContext(state.inspectorDetail);
      return;
    }
    if (btn.dataset['askRecord'] && state.inspectorDetail) {
      void askAgentAboutRecord(state.inspectorDetail);
      return;
    }

    switch (btn.dataset['action']) {
      case 'close-inspector':
        state.inspectorOpen = false;
        renderInspectorDrawer();
        break;
      case 'toggle-sidebar':
        state.sidebarOpen = !state.sidebarOpen;
        renderActiveView();
        break;
      case 'toggle-edges':
        state.showEdges = !state.showEdges;
        btn.classList.toggle('btn-primary', state.showEdges);
        syncCanvas();
        break;
      case 'toggle-refs':
        state.showFieldRefs = !state.showFieldRefs;
        btn.classList.toggle('btn-primary', state.showFieldRefs);
        syncCanvas();
        break;
      case 'zoom-in':
        canvasCtrl?.zoomBy(1.25);
        break;
      case 'zoom-out':
        canvasCtrl?.zoomBy(0.8);
        break;
      case 'fit-graph':
        canvasCtrl?.fitToView();
        break;
      case 'run-position':
        void runPositionConsult();
        break;
      case 'run-context':
        void runContextConsult();
        break;
      case 'clear-overlay':
        stopPlayback();
        state.activeConsultation = null;
        state.graphColor = 'system';
        renderGraphSidebar();
        renderCanvasLegend();
        syncCanvas();
        break;
      case 'run-build-trace':
      case 'goto-build':
        void loadBuildTraceAndPlay();
        break;
      case 'build-prev':
        stopPlayback();
        state.buildStage = Math.max(1, state.buildStage - 1);
        renderGraphSidebar();
        syncCanvas();
        break;
      case 'build-next':
        stopPlayback();
        state.buildStage = Math.min(state.buildTrace?.stages.length ?? 5, state.buildStage + 1);
        renderGraphSidebar();
        syncCanvas();
        break;
      case 'build-toggle-play':
        if (state.buildPlaying) {
          stopPlayback();
          renderGraphSidebar();
        } else {
          startBuildPlayback();
        }
        break;
      case 'consult-toggle-play':
        if (state.consultPlaying) {
          stopPlayback();
          renderGraphSidebar();
        } else {
          startConsultPlayback();
        }
        break;
      case 'attach-consultation':
        if (state.activeConsultation) void attachConsultationToContext(state.activeConsultation);
        break;
      case 'goto-live':
        state.activeTab = 'graph';
        state.sidebarOpen = true;
        state.sidebarMode = 'live';
        renderShell();
        break;
      case 'toggle-doc-raw':
        state.docRawMode = !state.docRawMode;
        renderActiveView();
        break;
      case 'toggle-shared-bands': {
        const curWs = state.overview?.activeScope.workspaceIdentity ?? null;
        const nextShared = !(state.overview?.activeScope.includeSharedBands ?? true);
        void applyWorkspaceScope(curWs, nextShared);
        break;
      }
      case 'highlight-kb-graph':
        stopPlayback();
        state.activeConsultation = null;
        state.activeTab = 'graph';
        state.graphColor = 'kb';
        renderShell();
        break;
      case 'reload-kb':
        state.kbOverview = null;
        renderActiveView();
        void loadTabExtras('kb');
        break;
      case 'run-kb-search':
        void runKbSearch();
        break;
      case 'close-kb-read':
        state.kbRead = null;
        renderActiveView();
        break;
      case 'close-kb-traverse':
        state.kbTraverse = null;
        renderActiveView();
        break;
      case 'refresh':
        void (async () => {
          try {
            await callTool('ia_app_refresh');
            showToast('Workspace reloaded from disk');
            await loadWorkspaceData(false);
          } catch (err) {
            showToast(`Refresh error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        break;
    }
  });

  rootEl.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return;
    switch (el.id) {
      case 'ws-switcher':
        void (async () => {
          try {
            await callTool('ia_app_switch_workspace', { root: el.value });
            await loadWorkspaceData(true);
            showToast(`Switched workspace`);
          } catch (err) {
            showToast(`Switch failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        break;
      case 'scope-switcher': {
        const nextWs = el.value || null;
        const includeShared = state.overview?.activeScope.includeSharedBands ?? true;
        void applyWorkspaceScope(nextWs, includeShared);
        break;
      }
      case 'g-layout':
        state.graphLayout = el.value as GraphLayoutMode;
        syncCanvas();
        break;
      case 'g-color':
        state.graphColor = el.value as GraphColorMode;
        renderCanvasLegend();
        syncCanvas();
        break;
      case 'g-sys':
        state.graphFilterSystem = el.value;
        syncCanvas();
        break;
      case 'f-pos-seat':
        state.posSeat = el.value;
        state.posSeatPath = '';
        break;
      case 'f-pos-shape':
        state.posShape = el.value;
        break;
      case 'f-pos-phase':
        state.posPhase = el.value;
        break;
      case 'f-pos-prim':
        state.posPrimitive = el.value;
        break;
      case 'f-pos-depth':
        state.posDepth = Math.max(0, Math.min(2, Number(el.value) || 0));
        break;
      case 'f-pos-budget':
        state.posBudget = Math.max(0, Math.min(64, Number(el.value) || 16));
        break;
      case 'f-ctx-phase':
        state.ctxPhase = el.value;
        break;
      case 'f-ctx-prim':
        state.ctxPrimitive = el.value;
        break;
      case 'f-ctx-rank':
        state.ctxRanking = el.value === 'topical' ? 'topical' : 'native';
        break;
      case 'f-ctx-tokens':
        state.ctxTokens = Math.max(0, Number(el.value) || 4000);
        break;
      case 'chk-live-tail':
        state.liveTail = (el as HTMLInputElement).checked;
        break;
      case 'chk-live-autofocus':
        state.liveAutoFocus = (el as HTMLInputElement).checked;
        break;
      case 'chk-live-all':
        state.liveAllWorkspaces = (el as HTMLInputElement).checked;
        void pollConsultations();
        break;
      case 'playbook-picker':
        state.selectedPlaybookId = el.value;
        renderActiveView();
        break;
      case 'plan-picker':
        void (async () => {
          state.delivery = await callTool<DeliveryPlansView>('ia_app_delivery', { seat: el.value });
          renderActiveView();
        })();
        break;
      case 'rec-system':
        state.recFilters.system = el.value;
        renderActiveView();
        break;
      case 'rec-word':
        state.recFilters.word = el.value;
        renderActiveView();
        break;
      case 'rec-band':
        state.recFilters.band = el.value;
        renderActiveView();
        break;
    }
  });

  rootEl.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) return;
    if (el.id === 'global-search') {
      state.globalSearch = el.value;
      if (state.activeTab === 'graph') syncCanvas();
      else renderActiveView();
    } else if (el.id === 'rec-search') {
      state.recFilters.search = el.value;
      renderActiveView();
    } else if (el.id === 'doc-search') {
      state.docSearch = el.value;
      renderActiveView();
    } else if (el.id === 'kb-search-input') {
      state.kbQuery = el.value;
    } else if (el.id === 'f-pos-path') {
      state.posSeatPath = el.value;
    } else if (el.id === 'f-pos-word') {
      state.posWord = el.value;
    } else if (el.id === 'f-ctx-text') {
      state.ctxText = el.value;
    }
  });

  rootEl.addEventListener('keydown', (ev) => {
    const el = ev.target as HTMLInputElement | null;
    if (el?.id === 'kb-search-input' && ev.key === 'Enter') {
      ev.preventDefault();
      void runKbSearch();
    }
  });
}

function applyLaunchPayload(payload: ExplorerLaunchPayload | undefined): void {
  if (!payload) return;
  if (payload.view) state.activeTab = payload.view;
  if (payload.initialConsultation) {
    state.activeConsultation = payload.initialConsultation;
    state.sidebarMode = 'consult';
    state.consultStage = 1;
    state.graphColor = 'role';
    state.consultations = [
      payload.initialConsultation,
      ...state.consultations.filter((e) => e.id !== payload.initialConsultation!.id),
    ].slice(0, 60);
  }
  void loadWorkspaceData(false).then(() => {
    if (payload.focusRecord) {
      canvasCtrl?.focusNode(payload.focusRecord);
      void inspectRecord(payload.focusRecord);
    }
    if (payload.initialConsultation) {
      startConsultPlayback();
    }
  });
}

// Register ALL MCP Apps SDK handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = () => {
  state.loading = true;
  renderShell();
};

app.ontoolresult = (result) => {
  const payload = result.structuredContent as ExplorerLaunchPayload | undefined;
  applyLaunchPayload(payload);
};

app.ontoolcancelled = () => {
  stopPlayback();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  renderShell();
  bindGlobalDelegation();

  await app.connect();
  state.connected = true;

  const ctx = app.getHostContext();
  if (ctx?.theme) applyTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.host = {
    canMessage: Boolean(caps?.message),
    canUpdateContext: Boolean(caps?.updateModelContext),
    canOpenLink: Boolean(caps?.openLinks),
  };

  // Initial load even if host launched directly without delivering an ontoolresult payload yet
  if (!state.overview) {
    await loadWorkspaceData(false);
  }

  // Live consultation tail interval
  pollTimer = window.setInterval(() => {
    void pollConsultations();
  }, 3500);
  window.addEventListener('beforeunload', () => {
    if (pollTimer !== null) window.clearInterval(pollTimer);
    stopPlayback();
    canvasCtrl?.destroy();
  });
}

void boot().catch((err) => {
  state.loading = false;
  state.error = err instanceof Error ? err.message : String(err);
  renderShell();
});
