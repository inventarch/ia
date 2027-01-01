import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceEngine } from '../src/engine.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const LOOP_FIXTURE = resolve(REPO_ROOT, 'packages/compliance/fixtures/loop');
const DOOR_MAIN = resolve(REPO_ROOT, 'apps/mcp-door/dist/main.js');

const engines: WorkspaceEngine[] = [];
const tempDirs: string[] = [];

function createDeliveryWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ia-mcp-app-delivery-'));
  tempDirs.push(dir);
  for (const src of ['examples/conformance/native', 'packages/runtime/tests/fixtures/delivery/base']) {
    cpSync(resolve(REPO_ROOT, src), resolve(dir, '.ia/src'), { recursive: true });
  }
  return dir;
}

afterEach(() => {
  for (const e of engines.splice(0)) e.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('WorkspaceEngine & Consultation Trace Bridge', () => {
  it('inspects the real language-workspace: overview, graph, 5-stage build trace, records, detail, documents, and consultations', () => {
    const engine = new WorkspaceEngine({ root: REPO_ROOT, persistTraces: false });
    engines.push(engine);

    const overview = engine.overview();
    expect(overview.workspaceName).toBe('language-workspace');
    expect(overview.totals.records).toBeGreaterThan(50);
    expect(overview.totals.systems).toBeGreaterThanOrEqual(11);
    expect(overview.totals.agents).toBeGreaterThan(0);
    expect(overview.totals.documents).toBeGreaterThan(0);

    const graph = engine.graph();
    expect(graph.nodes.length).toBe(overview.totals.records);
    expect(graph.edges.length).toBeGreaterThan(0);
    expect(graph.systems.length).toBeGreaterThanOrEqual(11);

    const trace = engine.buildTrace();
    expect(trace.stages).toHaveLength(5);
    expect(trace.stages.map((s) => s.id)).toEqual(['inputs', 'registry', 'resolution', 'wiring', 'admission']);
    expect(trace.totalDurationMs).toBeGreaterThanOrEqual(0);

    const catalog = engine.records();
    expect(catalog.records.length).toBe(overview.totals.records);
    expect(catalog.agents.length).toBeGreaterThan(0);
    expect(catalog.governance.length).toBeGreaterThan(0);

    const wsId = overview.workspaceIdentity!;
    const detail = engine.recordDetail(wsId);
    expect(detail.node.identity).toBe(wsId);
    expect(detail.absoluteFileUri).toMatch(/^file:\/\/\//);
    expect(detail.rawSource?.text).toContain('@workspace language-workspace');

    const docs = engine.documents();
    expect(docs.length).toBeGreaterThan(0);
    const readDoc = engine.readDocument(docs[0]!.path);
    expect(readDoc.digest).toHaveLength(64);
    expect(readDoc.body.length).toBeGreaterThan(0);

    const pos = engine.consultPosition({ seat: wsId, shape: 'context', phase: 'orient', depth: 1, budget: 16 });
    expect(pos.error).toBeUndefined();
    expect(pos.event.ok).toBe(true);
    expect(pos.event.stages).toHaveLength(5);
    expect(pos.event.nodeRoles[wsId]).toBe('seat');
  });

  it('computes canonical delivery views (plans, milestones, task DAG, 5 state lines) and playbooks', () => {
    const deliveryRoot = createDeliveryWorkspace();
    const engine = new WorkspaceEngine({ root: deliveryRoot, persistTraces: false });
    engines.push(engine);

    const del = engine.delivery();
    expect(del.plans.length).toBeGreaterThanOrEqual(1);
    expect(del.refusal).toBeUndefined();
    expect(del.view).toBeDefined();
    expect(del.view!.milestones.length).toBeGreaterThanOrEqual(2);
    expect(del.view!.tasks.length).toBeGreaterThanOrEqual(5);
    expect(del.view!.tasks[0]!.states).toHaveLength(5);
    expect(del.dagEdges.length).toBeGreaterThan(0);

    // Switch workspace to loop fixture with playbooks & cells
    const switched = engine.switchWorkspace(LOOP_FIXTURE);
    expect(switched.root).toBe(LOOP_FIXTURE);
    const catalog = engine.records();
    expect(catalog.playbooks.length).toBeGreaterThan(0);
    expect(catalog.playbooks[0]!.cells.length).toBeGreaterThan(0);

    const ctx = engine.consultContext({
      text: 'sample procedure',
      phase: 'orient',
      primitive: 'Decision',
      ranking: 'topical',
    });
    expect(ctx.error).toBeUndefined();
    expect(ctx.event.ok).toBe(true);
    expect(ctx.event.stages).toHaveLength(5);
    expect(ctx.packet?.included.length).toBeGreaterThan(0);
  });

  it('streams live consultations from @inventarch/mcp-door when IA_TRACE_CONSULTATIONS=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ia-trace-bridge-'));
    tempDirs.push(dir);
    const traceFile = join(dir, 'consultations.jsonl');

    const input = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent', version: '1' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ia_position', arguments: { shape: 'governance', phase: 'plan' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'ia_context',
          arguments: { text: '', coordinate: { phase: 'orient', primitive: 'Decision', category: 'process' } },
        },
      }),
    ].join('\n') + '\n';

    const child = spawnSync(process.execPath, [DOOR_MAIN, '--root', LOOP_FIXTURE], {
      input,
      encoding: 'utf8',
      env: { ...process.env, IA_TRACE_CONSULTATIONS: '1', IA_TRACE_FILE: traceFile },
      timeout: 15_000,
    });
    expect(child.status).toBe(0);

    const engine = new WorkspaceEngine({ root: LOOP_FIXTURE, traceFile, persistTraces: true });
    engines.push(engine);
    const events = engine.consultations({ limit: 20 });
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.source === 'mcp-door' && e.operation === 'position')).toBe(true);
    expect(events.some((e) => e.source === 'mcp-door' && e.operation === 'context')).toBe(true);
  });

  it('supports @inventarch/kb selection, check, search, cited read, traverse, and nested @workspace closure scoping', () => {
    const dir = createDeliveryWorkspace();
    const engine = new WorkspaceEngine({ root: dir, persistTraces: false });
    engines.push(engine);

    // Without .ia/knowledge.json, all authored records under .ia/src/ (excluding floor/) are KB-selected
    const kbAll = engine.kbOverview();
    expect(kbAll.hasSelectionFile).toBe(false);
    expect(kbAll.counts.selected).toBeGreaterThan(0);
    expect(kbAll.counts.excludedBySelection).toBe(0);
    expect(kbAll.check).toBeDefined();

    // Search + read + traverse via @inventarch/kb
    const first = kbAll.selectedRecords[0]!;
    const searchRes = engine.kbSearch(first.name, 10);
    expect(searchRes.ok).toBe(true);
    expect(searchRes.results.some((r) => r.identity === first.identity)).toBe(true);

    const readRes = engine.kbRead(first.identity);
    expect(readRes.ok).toBe(true);
    expect(readRes.identity).toBe(first.identity);
    expect(readRes.bodySha256).toHaveLength(64);

    const travRes = engine.kbTraverse(first.identity, 10);
    expect(travRes.ok).toBe(true);
    expect(travRes.identities).toContain(first.identity);

    // Add a valid .ia/knowledge.json selecting only 1 specific record and verify selected vs excluded counts
    writeFileSync(
      join(dir, '.ia', 'knowledge.json'),
      JSON.stringify(
        { format: 'ia.kb.selection.v1', sourceId: 'test-kb', records: [first.identity], resources: [] },
        null,
        2,
      ),
      'utf8',
    );
    engine.refresh();
    const kbFiltered = engine.kbOverview();
    expect(kbFiltered.hasSelectionFile).toBe(true);
    expect(kbFiltered.checkError).toBeUndefined();
    expect(kbFiltered.counts.selected).toBe(1);
    expect(kbFiltered.counts.excludedBySelection).toBeGreaterThan(0);

    // Verify nested @workspace scoping API (set + reset)
    const ov = engine.overview();
    expect(ov.workspaceTree.length).toBeGreaterThanOrEqual(1);
    const targetWs = ov.workspaceTree[0]!.identity;
    const scoped = engine.setWorkspaceScope(targetWs, false);
    expect(scoped.activeScope.workspaceIdentity).toBe(targetWs);
    expect(scoped.activeScope.includeSharedBands).toBe(false);
    const reset = engine.setWorkspaceScope(null, true);
    expect(reset.activeScope.workspaceIdentity).toBeNull();
  });
});
