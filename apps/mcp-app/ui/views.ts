import type {
  DeliveryPlansView,
  DocumentBodyView,
  DocumentEntryView,
  KbOverviewResult,
  KbReadResult,
  KbSearchResult,
  KbTraverseResult,
  MethodsSummaryView,
  RecordDetailView,
  RecordFieldView,
  RecordsCatalogView,
  WorkspaceGraphData,
  WorkspaceOverview,
} from '../src/types.js';
import { escapeHtml, renderMarkdown } from './markdown.js';

const PHASES = ['orient', 'plan', 'act', 'learn'] as const;
const PRIMITIVES = ['Memory', 'Attention', 'Inference', 'Decision', 'Escalation', 'Learning'] as const;

export interface HostActionsState {
  readonly canMessage: boolean;
  readonly canUpdateContext: boolean;
  readonly canOpenLink: boolean;
}

function bandTone(band: number): string {
  if (band === 100) return 'badge-info';
  if (band === 90) return 'badge-success';
  if (band === 50) return 'badge-info';
  if (band === 0) return 'badge-warning';
  return '';
}

function outcomeTone(outcome: string): string {
  if (outcome === 'pass' || outcome === 'enforced' || outcome === 'evidenced' || outcome === 'current') return 'badge-success';
  if (outcome === 'fail' || outcome === 'blocked' || outcome === 'suspended') return 'badge-danger';
  if (outcome === 'stale' || outcome === 'pending' || outcome === 'not-evaluated') return 'badge-warning';
  return 'badge-info';
}

export function renderOverview(overview: WorkspaceOverview, methods: MethodsSummaryView | null): string {
  const maxWord = Math.max(1, ...overview.byWord.map((w) => w.count));
  const maxBand = Math.max(1, ...overview.byBand.map((b) => b.count));

  return `
    <div class="view-pad">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px">
        <div>
          <h2 style="margin:0;font-size:17px">${escapeHtml(overview.workspaceName)}</h2>
          <div class="mono subtle" style="font-size:11.5px;margin-top:2px">
            ${escapeHtml(overview.workspaceIdentity ?? overview.root)}
          </div>
          ${overview.workspaceSays ? `<p class="muted" style="margin:6px 0 0;max-width:740px">${escapeHtml(overview.workspaceSays)}</p>` : ''}
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <span class="badge ${outcomeTone(overview.admission.outcome)}">Admission: ${escapeHtml(overview.admission.outcome)}</span>
          <span class="badge ${outcomeTone(overview.freshness)}">Capture: ${escapeHtml(overview.freshness)}</span>
          <span class="badge mono" title="Authored revision">rev ${escapeHtml(overview.authoredRevision.slice(0, 12))}</span>
          <button class="btn btn-primary btn-sm" data-action="goto-build">▶ Replay Graph Build</button>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card" data-nav="records"><div class="kpi-value">${overview.totals.records}</div><div class="kpi-label">Admitted Records</div></div>
        <div class="kpi-card" data-nav="systems"><div class="kpi-value">${overview.totals.systems}</div><div class="kpi-label">Systems</div></div>
        <div class="kpi-card" data-nav="graph"><div class="kpi-value">${overview.totals.edges}</div><div class="kpi-label">Predicate Edges</div></div>
        <div class="kpi-card" data-nav="graph"><div class="kpi-value">${overview.totals.fieldRefs}</div><div class="kpi-label">Typed Field Refs</div></div>
        <div class="kpi-card" data-nav="decisions"><div class="kpi-value">${overview.totals.decisions}</div><div class="kpi-label">Decisions</div></div>
        <div class="kpi-card" data-nav="agents"><div class="kpi-value">${overview.totals.agents}</div><div class="kpi-label">Agents</div></div>
        <div class="kpi-card" data-nav="playbooks"><div class="kpi-value">${overview.totals.playbooks}</div><div class="kpi-label">Playbooks</div></div>
        <div class="kpi-card" data-nav="plans"><div class="kpi-value">${overview.totals.plans} / ${overview.totals.tasks}</div><div class="kpi-label">Plans / Tasks</div></div>
        <div class="kpi-card" data-nav="documents"><div class="kpi-value">${overview.totals.documents}</div><div class="kpi-label">Documents</div></div>
        <div class="kpi-card" data-nav="graph"><div class="kpi-value">${overview.consultationsCount}</div><div class="kpi-label">Consultations</div></div>
      </div>

      ${
        overview.workspaceTree.length > 1
          ? `<div class="card" style="margin-bottom:14px">
              <div class="card-head">
                <span>Nested Workspaces &amp; Closure Scopes</span>
                <div style="display:flex;gap:5px;align-items:center">
                  ${
                    overview.activeScope.workspaceIdentity
                      ? `<span class="badge badge-info">Scoped: ${escapeHtml(overview.activeScope.workspaceName ?? '')}</span>
                         <button class="btn btn-sm" data-scope-ws="">Reset to All</button>`
                      : '<span class="badge">All Workspaces</span>'
                  }
                </div>
              </div>
              <div class="card-body" style="display:flex;flex-direction:column;gap:5px">
                ${overview.workspaceTree
                  .map((ws) => {
                    const active = overview.activeScope.workspaceIdentity === ws.identity;
                    return `
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;padding-left:${8 + ws.depth * 18}px;border-radius:5px;border:1px solid ${active ? 'var(--accent)' : 'var(--bd-2)'};background:${active ? 'var(--bg-info)' : 'var(--bg-1)'}">
                      <div style="min-width:0;flex:1">
                        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                          ${ws.depth > 0 ? '<span class="subtle mono">└</span>' : ''}
                          <strong class="mono" style="cursor:pointer" data-inspect="${escapeHtml(ws.identity)}">${escapeHtml(ws.name)}</strong>
                          <span class="badge ${bandTone(ws.band)}">band ${ws.band}</span>
                          <span class="badge">${ws.authoredCount} authored · ${ws.closureCount} closure</span>
                        </div>
                        <div class="mono subtle truncate" style="font-size:10.5px;margin-top:2px">
                          roots: ${escapeHtml(ws.declaredRoots.length > 0 ? ws.declaredRoots.join(', ') : '(unowned)')}
                        </div>
                      </div>
                      <div style="display:flex;gap:4px;flex-shrink:0">
                        <button class="btn btn-sm${active ? ' btn-primary' : ''}" data-scope-ws="${escapeHtml(ws.identity)}">${active ? 'Scoped' : 'Scope'}</button>
                        <button class="btn btn-sm" data-seat="${escapeHtml(ws.identity)}">Seat</button>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }

      <div class="panel-grid">
        <div class="card">
          <div class="card-head">
            <span>Placement Bands (Precedence)</span>
            <span class="subtle mono" style="font-size:10.5px">100 &gt; 90 &gt; 50 &gt; 10 &gt; 0</span>
          </div>
          <div class="card-body">
            ${overview.byBand
              .map(
                (b) => `
              <div class="bar-row">
                <div class="bar-label">${escapeHtml(b.label)}</div>
                <div class="bar-track"><div class="bar-fill" style="width:${Math.round((b.count / maxBand) * 100)}%"></div></div>
                <div class="bar-num">${b.count}</div>
              </div>`,
              )
              .join('')}
            <div class="subtle" style="font-size:11px;margin-top:8px">
              Shadows: <strong>${overview.totals.shadows}</strong> · Unadmitted: <strong>${overview.totals.unadmitted}</strong> · Claims: <strong>${overview.totals.claims}</strong> · Dangling: <strong>${overview.totals.dangling}</strong>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span>Records by Word</span>
            <span class="badge">${overview.byWord.length} words</span>
          </div>
          <div class="card-body" style="max-height:220px;overflow-y:auto">
            ${overview.byWord
              .slice(0, 14)
              .map(
                (w) => `
              <div class="bar-row" style="cursor:pointer" data-filter-word="${escapeHtml(w.key)}">
                <div class="bar-label mono">@${escapeHtml(w.key)}</div>
                <div class="bar-track"><div class="bar-fill" style="width:${Math.round((w.count / maxWord) * 100)}%"></div></div>
                <div class="bar-num">${w.count}</div>
              </div>`,
              )
              .join('')}
          </div>
        </div>
      </div>

      <div class="panel-grid">
        <div class="card">
          <div class="card-head">
            <span>Compliance Admission Verdicts</span>
            <span class="badge ${outcomeTone(overview.admission.outcome)}">${escapeHtml(overview.admission.outcome)}</span>
          </div>
          <div class="card-body" style="max-height:240px;overflow-y:auto">
            ${
              overview.admission.verdicts.length === 0
                ? '<div class="subtle">No verdicts recorded.</div>'
                : overview.admission.verdicts
                    .map(
                      (v) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--bd-2)">
                    <span class="mono" style="font-size:11.5px">${escapeHtml(v.check)}</span>
                    <span class="badge ${outcomeTone(v.outcome)}">${escapeHtml(v.outcome)}${v.count > 0 ? ` (${v.count})` : ''}</span>
                  </div>`,
                    )
                    .join('')
            }
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span>Law Enforcement Status</span>
            <span class="badge">${overview.admission.laws.length} laws</span>
          </div>
          <div class="card-body" style="max-height:240px;overflow-y:auto">
            ${
              overview.admission.laws.length === 0
                ? '<div class="subtle">No @law records admitted in this workspace.</div>'
                : overview.admission.laws
                    .map(
                      (l) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 0;border-bottom:1px solid var(--bd-2);cursor:pointer" data-inspect="${escapeHtml(l.identity)}">
                    <div class="truncate">
                      <div style="font-weight:600">${escapeHtml(l.name)}</div>
                      ${l.message ? `<div class="subtle truncate" style="font-size:10.5px">${escapeHtml(l.message)}</div>` : ''}
                    </div>
                    <div style="display:flex;gap:4px">
                      ${l.severity ? `<span class="badge ${l.severity === 'blocking' ? 'badge-danger' : ''}">${escapeHtml(l.severity)}</span>` : ''}
                      <span class="badge ${outcomeTone(l.state)}">${escapeHtml(l.state)}</span>
                    </div>
                  </div>`,
                    )
                    .join('')
            }
          </div>
        </div>
      </div>

      <div class="panel-grid">
        <div class="card">
          <div class="card-head">
            <span>Installed Kits & Method Lanes</span>
            <span class="badge">${overview.kits.length} kits · ${overview.bindingsCount} bindings</span>
          </div>
          <div class="card-body" style="max-height:220px;overflow-y:auto">
            ${
              overview.kits.length === 0
                ? '<div class="subtle">No method kits detected in IA home or workspace lock.</div>'
                : overview.kits
                    .map(
                      (k) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--bd-2)">
                    <span class="mono" style="font-size:11.5px">${escapeHtml(k.id)}</span>
                    <span class="badge">${escapeHtml(k.version)} · ${escapeHtml(k.source)}</span>
                  </div>`,
                    )
                    .join('')
            }
            ${
              methods && methods.lanes.some((l) => l.items.length > 0)
                ? `<div style="margin-top:8px;font-size:11px" class="muted">Lanes: ${methods.lanes.map((l) => `<strong>${escapeHtml(l.lane)}</strong> (${l.items.length})`).join(' · ')}</div>`
                : ''
            }
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span>Recent IA Sessions & Task Pins</span>
            <span class="badge">${overview.recentSessions.length} sessions · ${overview.taskPins.length} pins</span>
          </div>
          <div class="card-body" style="max-height:220px;overflow-y:auto">
            ${
              overview.taskPins.length > 0
                ? overview.taskPins
                    .slice(0, 6)
                    .map(
                      (p) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 0;border-bottom:1px solid var(--bd-2);font-size:11.5px">
                    <span class="truncate"><strong>${escapeHtml(p.task)}</strong> <span class="subtle">(${escapeHtml(p.project)})</span></span>
                    <span class="badge badge-info">${escapeHtml(p.key)}</span>
                  </div>`,
                    )
                    .join('')
                : '<div class="subtle">No active task pins found under IA home.</div>'
            }
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderSystems(graph: WorkspaceGraphData): string {
  return `
    <div class="view-pad">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
        <div>
          <h2 style="margin:0;font-size:16px">Systems & Vocabulary Ownership</h2>
          <div class="muted" style="font-size:12px">${graph.systems.length} admitted systems registering words, schemas, and stewards.</div>
        </div>
      </div>
      <div class="panel-grid">
        ${graph.systems
          .map(
            (sys) => `
          <div class="card">
            <div class="card-head">
              <span class="mono" style="cursor:pointer" data-inspect="${escapeHtml(sys.identity)}">${escapeHtml(sys.name)}</span>
              <div style="display:flex;gap:4px">
                <span class="badge ${bandTone(sys.band)}">band ${sys.band}</span>
                <span class="badge">${sys.recordCount} rec</span>
              </div>
            </div>
            <div class="card-body">
              ${sys.says ? `<div class="muted" style="margin-bottom:8px;font-size:12px">${escapeHtml(sys.says)}</div>` : ''}
              ${
                sys.steward
                  ? `<div style="font-size:11.5px;margin-bottom:8px">Steward: <button class="pill-link" data-inspect="${escapeHtml(sys.steward)}">${escapeHtml(sys.steward.split('/').at(-1) ?? sys.steward)}</button></div>`
                  : ''
              }
              <div style="margin-bottom:10px">
                ${
                  sys.words.length > 0
                    ? sys.words
                        .map((w) => `<button class="pill-link" data-filter-word="${escapeHtml(w)}">@${escapeHtml(w)}</button>`)
                        .join('')
                    : '<span class="subtle" style="font-size:11px">No instances in current scope</span>'
                }
              </div>
              <div style="display:flex;gap:6px;justify-content:flex-end">
                <button class="btn btn-sm" data-inspect="${escapeHtml(sys.identity)}">Inspect</button>
                <button class="btn btn-sm btn-primary" data-seat="${escapeHtml(sys.identity)}">Seat Graph</button>
              </div>
            </div>
          </div>`,
          )
          .join('')}
      </div>
    </div>
  `;
}

export function renderDecisions(catalog: RecordsCatalogView, filter: string): string {
  const q = filter.trim().toLowerCase();
  const list = catalog.decisions.filter((d) => {
    if (!q) return true;
    return `${d.node.name} ${d.node.identity} ${d.choice ?? ''} ${d.rationale ?? ''} ${d.question ?? ''}`.toLowerCase().includes(q);
  });

  return `
    <div class="view-pad">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <div>
          <h2 style="margin:0;font-size:16px">Decisions (${list.length})</h2>
          <div class="muted" style="font-size:12px">Architectural choices, rationales, grounded records, and supersession chains.</div>
        </div>
      </div>
      ${
        list.length === 0
          ? '<div class="empty-state">No @decision records match this workspace or filter. Try switching to <strong>marketplace</strong>, <strong>ia-apps</strong>, or <strong>ia-kb</strong> for rich decision ledgers!</div>'
          : `<div class="panel-grid">
              ${list
                .map(
                  (d) => `
                <div class="card">
                  <div class="card-head">
                    <span style="cursor:pointer" data-inspect="${escapeHtml(d.node.identity)}">${escapeHtml(d.node.title ?? d.node.name)}</span>
                    <span class="badge ${d.decided ? 'badge-success' : 'badge-warning'}">${d.decided ? 'decided' : 'open'}</span>
                  </div>
                  <div class="card-body">
                    <div class="mono subtle" style="font-size:10.5px;margin-bottom:6px">${escapeHtml(d.node.identity)}</div>
                    ${d.question ? `<div style="font-size:11.5px;margin-bottom:5px"><strong>Question:</strong> ${escapeHtml(d.question)}</div>` : ''}
                    ${d.choice ? `<div style="font-size:12px;margin-bottom:6px;padding:6px 8px;border-radius:5px;background:var(--bg-success);color:var(--fg-success)"><strong>Choice:</strong> ${escapeHtml(d.choice)}</div>` : ''}
                    ${d.rationale ? `<div class="muted" style="font-size:11.5px;margin-bottom:8px">${escapeHtml(d.rationale.slice(0, 260))}</div>` : ''}
                    ${
                      d.grounds.length > 0
                        ? `<div style="margin-bottom:6px"><span class="subtle" style="font-size:10.5px">Grounds:</span> ${d.grounds.map((g) => `<button class="pill-link" data-inspect="${escapeHtml(g)}">${escapeHtml(g.split('/').at(-1) ?? g)}</button>`).join('')}</div>`
                        : ''
                    }
                    ${
                      d.supersedes.length > 0
                        ? `<div style="margin-bottom:6px"><span class="subtle" style="font-size:10.5px">Supersedes:</span> ${d.supersedes.map((s) => `<button class="pill-link" data-inspect="${escapeHtml(s)}">${escapeHtml(s.split('/').at(-1) ?? s)}</button>`).join('')}</div>`
                        : ''
                    }
                    <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px">
                      <button class="btn btn-sm" data-inspect="${escapeHtml(d.node.identity)}">Inspect</button>
                      <button class="btn btn-sm" data-seat="${escapeHtml(d.node.identity)}">Seat Graph</button>
                    </div>
                  </div>
                </div>`,
                )
                .join('')}
            </div>`
      }
    </div>
  `;
}

export function renderAgentsAndGovernance(catalog: RecordsCatalogView): string {
  return `
    <div class="view-pad">
      <h2 style="margin:0 0 4px;font-size:16px">Agents & Mandates (${catalog.agents.length})</h2>
      <div class="muted" style="font-size:12px;margin-bottom:12px">Participants, system stewards, authority scopes, and permitted moves.</div>
      ${
        catalog.agents.length === 0
          ? '<div class="empty-state">No @agent records in this workspace.</div>'
          : `<div class="panel-grid" style="margin-bottom:18px">
              ${catalog.agents
                .map(
                  (a) => `
                <div class="card">
                  <div class="card-head">
                    <span style="cursor:pointer" data-inspect="${escapeHtml(a.node.identity)}">@${escapeHtml(a.node.word)} ${escapeHtml(a.node.name)}</span>
                    <span class="badge ${bandTone(a.node.band)}">band ${a.node.band}</span>
                  </div>
                  <div class="card-body">
                    ${a.description ? `<div class="muted" style="font-size:12px;margin-bottom:7px">${escapeHtml(a.description)}</div>` : ''}
                    ${
                      a.stewardedSystems.length > 0
                        ? `<div style="margin-bottom:6px;font-size:11.5px"><strong>Stewards:</strong> ${a.stewardedSystems.map((s) => `<span class="badge badge-info">${escapeHtml(s)}</span>`).join(' ')}</div>`
                        : ''
                    }
                    ${
                      a.mandates.length > 0
                        ? a.mandates
                            .map(
                              (m) => `
                            <div style="margin-top:6px;padding:6px 8px;background:var(--bg-1);border:1px solid var(--bd-1);border-radius:5px;font-size:11px">
                              <div style="font-weight:650;cursor:pointer" data-inspect="${escapeHtml(m.identity)}">Mandate: ${escapeHtml(m.name)}</div>
                              ${m.moves.length > 0 ? `<div class="muted">Moves: ${escapeHtml(m.moves.join(', '))}</div>` : ''}
                              ${m.covers.length > 0 ? `<div class="mono subtle">Covers: ${escapeHtml(m.covers.join(', '))}</div>` : ''}
                            </div>`,
                            )
                            .join('')
                        : ''
                    }
                    <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px">
                      <button class="btn btn-sm" data-inspect="${escapeHtml(a.node.identity)}">Inspect</button>
                      <button class="btn btn-sm" data-seat="${escapeHtml(a.node.identity)}">Seat Graph</button>
                    </div>
                  </div>
                </div>`,
                )
                .join('')}
            </div>`
      }

      <h2 style="margin:8px 0 4px;font-size:16px">Governance, Laws & Policies (${catalog.governance.length})</h2>
      <div class="muted" style="font-size:12px;margin-bottom:10px">Blocking and advisory rules reserved outside consultation budgets.</div>
      ${
        catalog.governance.length === 0
          ? '<div class="empty-state">No governance or policy records admitted in this workspace.</div>'
          : `<div class="card">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Record</th>
                    <th>Severity</th>
                    <th>Law State</th>
                    <th>Applies To / Governs</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${catalog.governance
                    .map(
                      (g) => `
                    <tr class="clickable" data-inspect="${escapeHtml(g.node.identity)}">
                      <td>
                        <div style="font-weight:600">@${escapeHtml(g.node.word)} ${escapeHtml(g.node.name)}</div>
                        <div class="subtle" style="font-size:11px">${escapeHtml(g.node.says ?? g.node.identity)}</div>
                      </td>
                      <td><span class="badge ${g.severity === 'blocking' ? 'badge-danger' : 'badge-warning'}">${escapeHtml(g.severity)}</span></td>
                      <td>${g.lawState ? `<span class="badge ${outcomeTone(g.lawState)}">${escapeHtml(g.lawState)}</span>` : '<span class="subtle">—</span>'}</td>
                      <td>
                        ${g.subjectWords.map((w) => `<span class="badge badge-info">word:${escapeHtml(w)}</span>`).join(' ')}
                        ${g.subjectKinds.map((k) => `<span class="badge">kind:${escapeHtml(k)}</span>`).join(' ')}
                        ${g.governs.slice(0, 3).map((t) => `<span class="badge">${escapeHtml(t.split('/').at(-1) ?? t)}</span>`).join(' ')}
                      </td>
                      <td>
                        <button class="btn btn-sm" data-seat="${escapeHtml(g.node.identity)}">Seat</button>
                      </td>
                    </tr>`,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
      }
    </div>
  `;
}

export function renderPlaybooks(catalog: RecordsCatalogView, selectedPlaybookId: string | null): string {
  const list = catalog.playbooks;
  if (list.length === 0) {
    return `<div class="view-pad"><div class="empty-state">No @playbook records (or records with cognition cells) in this workspace. Switch workspaces or inspect kits under Overview.</div></div>`;
  }
  const active = list.find((p) => p.node.identity === selectedPlaybookId) ?? list[0]!;
  const cellLookup = new Map<string, typeof active.cells[number]>();
  for (const c of active.cells) cellLookup.set(`${c.phase}:${c.primitive}`, c);

  return `
    <div class="view-pad">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <div>
          <h2 style="margin:0;font-size:16px">Playbooks & Cognition Matrix (${list.length})</h2>
          <div class="muted" style="font-size:12px">Inspect how IA delivers phase × primitive cells during position and context consultations.</div>
        </div>
        <select class="ws-select" id="playbook-picker" style="max-width:340px">
          ${list
            .map(
              (p) =>
                `<option value="${escapeHtml(p.node.identity)}"${p.node.identity === active.node.identity ? ' selected' : ''}>@${escapeHtml(p.node.word)} ${escapeHtml(p.node.name)} (${p.cells.length} cells)</option>`,
            )
            .join('')}
        </select>
      </div>

      <div class="card" style="margin-bottom:14px">
        <div class="card-head">
          <span>@${escapeHtml(active.node.word)} ${escapeHtml(active.node.name)}</span>
          <div style="display:flex;gap:5px;align-items:center">
            ${active.subjectWords.map((w) => `<span class="badge badge-info">subject-word: ${escapeHtml(w)}</span>`).join('')}
            ${active.subjectKinds.map((k) => `<span class="badge">subject-kind: ${escapeHtml(k)}</span>`).join('')}
            <button class="btn btn-sm" data-inspect="${escapeHtml(active.node.identity)}">Inspect</button>
            <button class="btn btn-sm btn-primary" data-seat="${escapeHtml(active.node.identity)}">Seat Graph</button>
          </div>
        </div>
        <div class="card-body">
          ${active.node.says ? `<p class="muted" style="margin:0 0 10px">${escapeHtml(active.node.says)}</p>` : ''}
          <div style="overflow-x:auto">
            <table class="matrix-table">
              <thead>
                <tr>
                  <th style="width:76px">Phase \\ Prim</th>
                  ${PRIMITIVES.map((p) => `<th>${p}</th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${PHASES.map(
                  (ph) => `
                  <tr>
                    <th class="mono">${ph}</th>
                    ${PRIMITIVES.map((pr) => {
                      const c = cellLookup.get(`${ph}:${pr}`);
                      if (!c) return `<td class="matrix-cell"><span class="subtle" style="font-size:10px">—</span></td>`;
                      return `
                        <td class="matrix-cell filled${c.primary ? ' primary' : ''}" data-consult-cell="${escapeHtml(active.node.identity)}|${ph}|${pr}" title="Click to run consultation at (${ph}, ${pr})">
                          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px">
                            ${c.primary ? '<span class="badge badge-info">primary</span>' : '<span class="subtle mono" style="font-size:9.5px">cell</span>'}
                            <span class="subtle mono" style="font-size:9.5px">L${c.line}</span>
                          </div>
                          <div style="font-size:11px;line-height:1.35">${escapeHtml(c.text.slice(0, 140))}${c.text.length > 140 ? '…' : ''}</div>
                          ${c.condition ? `<div class="badge badge-warning" style="margin-top:4px;font-size:9.5px">when ${escapeHtml(c.condition)}</div>` : ''}
                        </td>`;
                    }).join('')}
                  </tr>`,
                ).join('')}
              </tbody>
            </table>
          </div>
          <div class="subtle" style="font-size:11px;margin-top:8px">Tip: Click any populated cell to launch a live consultation at that exact (phase, primitive) coordinate!</div>
        </div>
      </div>
    </div>
  `;
}

export function renderPlansAndTasks(delivery: DeliveryPlansView): string {
  const view = delivery.view;
  return `
    <div class="view-pad">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <div>
          <h2 style="margin:0;font-size:16px">Delivery Plans, Milestones & Tasks (<span class="mono">ia next</span>)</h2>
          <div class="muted" style="font-size:12px">Computed topological prerequisite order, exit-evidence verdicts, and 5 independent state lines.</div>
        </div>
        ${
          delivery.plans.length > 0
            ? `<select class="ws-select" id="plan-picker" style="max-width:340px">
                ${delivery.plans
                  .map(
                    (p) =>
                      `<option value="${escapeHtml(p.identity)}"${p.identity === delivery.activePlan ? ' selected' : ''}>${escapeHtml(p.title ?? p.name)} (band ${p.band})</option>`,
                  )
                  .join('')}
              </select>`
            : ''
        }
      </div>

      ${
        delivery.refusal
          ? `<div class="card">
              <div class="card-head">
                <span>Delivery View Refusal</span>
                <span class="badge badge-warning">${escapeHtml(delivery.refusal.code)}</span>
              </div>
              <div class="card-body">
                <p style="margin:0 0 8px">${escapeHtml(delivery.refusal.message)}</p>
                ${delivery.refusal.next ? `<div class="code-block">${escapeHtml(delivery.refusal.next)}</div>` : ''}
              </div>
            </div>`
          : view
            ? `
            <div class="card" style="margin-bottom:12px">
              <div class="card-head">
                <span style="cursor:pointer" data-inspect="${escapeHtml(view.plan)}">Plan: ${escapeHtml(view.plan.split('/').at(-1) ?? view.plan)}</span>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-seat="${escapeHtml(view.plan)}">Seat Graph</button>
                </div>
              </div>
              <div class="card-body">
                <div style="font-weight:600;margin-bottom:6px">${escapeHtml(view.summary)}</div>
                ${view.next ? `<div class="code-block" style="font-size:11.5px">Next command: ${escapeHtml(view.next)}</div>` : ''}
              </div>
            </div>

            <div class="panel-grid" style="margin-bottom:14px">
              ${view.milestones
                .map(
                  (m) => `
                <div class="card">
                  <div class="card-head">
                    <span style="cursor:pointer" data-inspect="${escapeHtml(m.identity)}">@milestone ${escapeHtml(m.identity.split('/').at(-1) ?? m.identity)}</span>
                    <span class="badge ${m.satisfied ? 'badge-success' : 'badge-warning'}">${m.satisfied ? 'satisfied' : 'open'}</span>
                  </div>
                  <div class="card-body">
                    <div class="subtle" style="font-size:11.5px">${escapeHtml(m.status)}</div>
                    <div style="font-size:12px;margin-top:4px"><strong>Basis:</strong> ${escapeHtml(m.basis)}</div>
                    <div class="subtle" style="font-size:11px;margin-top:4px">${m.tasks.length} task(s)</div>
                  </div>
                </div>`,
                )
                .join('')}
            </div>

            ${renderTaskDagSvg(view, delivery.dagEdges)}

            <div style="display:flex;flex-direction:column;gap:9px;margin-top:12px">
              ${view.tasks
                .map(
                  (t, i) => `
                <div class="card">
                  <div class="card-head">
                    <span style="cursor:pointer" data-inspect="${escapeHtml(t.identity)}">
                      <span class="mono subtle">#${i + 1}</span> @task ${escapeHtml(t.identity.split('/').at(-1) ?? t.identity)}
                    </span>
                    <div style="display:flex;gap:5px;align-items:center">
                      <span class="badge ${outcomeTone(t.verdict)}">${escapeHtml(t.verdict)}</span>
                      <button class="btn btn-sm" data-seat-seq="${escapeHtml(t.identity)}">Consult Sequence</button>
                    </div>
                  </div>
                  <div class="card-body">
                    <div style="display:flex;gap:10px;flex-wrap:wrap;font-size:11.5px;margin-bottom:6px">
                      <span class="muted">Milestone: <strong class="mono">${escapeHtml(t.milestone.split('/').at(-1) ?? t.milestone)}</strong></span>
                      <span class="subtle">${escapeHtml(t.status)}</span>
                    </div>
                    <div style="font-size:12px;margin-bottom:6px"><strong>Verdict basis:</strong> ${escapeHtml(t.line)}</div>
                    ${
                      t.prerequisites.length > 0
                        ? `<div style="margin-bottom:6px">
                            ${t.prerequisites
                              .map(
                                (p) =>
                                  `<div style="font-size:11px;padding:2px 0"><span class="badge ${p.satisfied ? 'badge-success' : 'badge-danger'}">${p.satisfied ? '✓' : '✕'}</span> ${escapeHtml(p.basis)}</div>`,
                              )
                              .join('')}
                          </div>`
                        : ''
                    }
                    <div class="state-lines">
                      ${t.states
                        .map(
                          (s) => `
                        <div class="state-pill">
                          <strong>${escapeHtml(s.dimension)}</strong>
                          <div>${escapeHtml(s.value)}</div>
                          <div class="subtle" style="font-size:10px">${escapeHtml(s.basis)}</div>
                        </div>`,
                        )
                        .join('')}
                    </div>
                  </div>
                </div>`,
                )
                .join('')}
            </div>

            ${
              view.review.length > 0
                ? `<div class="card" style="margin-top:14px">
                    <div class="card-head"><span>Review Items</span><span class="badge badge-warning">${view.review.length}</span></div>
                    <div class="card-body">
                      ${view.review
                        .map(
                          (r) =>
                            `<div style="padding:5px 0;border-bottom:1px solid var(--bd-2);font-size:12px"><span class="badge badge-warning">${escapeHtml(r.kind)}</span> ${escapeHtml(r.message)}</div>`,
                        )
                        .join('')}
                    </div>
                  </div>`
                : ''
            }
          `
            : '<div class="empty-state">No plans found.</div>'
      }
    </div>
  `;
}

function renderTaskDagSvg(
  view: NonNullable<DeliveryPlansView['view']>,
  edges: DeliveryPlansView['dagEdges'],
): string {
  if (view.tasks.length === 0) return '';
  const colW = 190;
  const rowH = 54;
  const cols = Math.min(4, Math.max(1, view.tasks.length));
  const rows = Math.ceil(view.tasks.length / cols);
  const w = Math.max(420, cols * colW + 40);
  const h = Math.max(90, rows * rowH + 36);
  const coords = new Map<string, { x: number; y: number }>();
  view.tasks.forEach((t, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    coords.set(t.identity, { x: 24 + col * colW, y: 20 + row * rowH });
  });

  const edgePaths = edges
    .map((e) => {
      const from = coords.get(e.from);
      const to = coords.get(e.to);
      if (!from || !to) return '';
      const x1 = from.x + 156;
      const y1 = from.y + 16;
      const x2 = to.x;
      const y2 = to.y + 16;
      const mx = (x1 + x2) / 2;
      const stroke = e.satisfied ? '#10b981' : '#f59e0b';
      return `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" fill="none" stroke="${stroke}" stroke-width="1.7" stroke-dasharray="${e.satisfied ? '' : '4 3'}" />`;
    })
    .join('');

  const boxes = view.tasks
    .map((t) => {
      const p = coords.get(t.identity)!;
      const color = t.verdict === 'evidenced' ? '#10b981' : t.verdict === 'unblocked' ? '#3b82f6' : '#ef4444';
      const label = (t.identity.split('/').at(-1) ?? t.identity).slice(0, 20);
      return `
        <g data-inspect="${escapeHtml(t.identity)}" style="cursor:pointer">
          <rect x="${p.x}" y="${p.y}" width="156" height="32" rx="6" fill="var(--bg-1)" stroke="${color}" stroke-width="1.6" />
          <circle cx="${p.x + 12}" cy="${p.y + 16}" r="4.5" fill="${color}" />
          <text x="${p.x + 23}" y="${p.y + 20}" fill="var(--fg-1)" font-size="11" font-family="ui-monospace, monospace">${escapeHtml(label)}</text>
        </g>`;
    })
    .join('');

  return `
    <div class="card">
      <div class="card-head"><span>Prerequisite Task DAG</span><span class="subtle" style="font-size:11px">Click any node to inspect</span></div>
      <div class="card-body" style="overflow-x:auto;padding:8px">
        <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block">
          ${edgePaths}
          ${boxes}
        </svg>
      </div>
    </div>`;
}

export function renderRecordsTable(
  catalog: RecordsCatalogView,
  filters: { readonly system: string; readonly word: string; readonly kind: string; readonly band: string; readonly search: string },
  systems: readonly string[],
  words: readonly string[],
): string {
  const q = filters.search.trim().toLowerCase();
  const rows = catalog.records.filter((r) => {
    if (filters.system && r.system !== filters.system) return false;
    if (filters.word && r.word !== filters.word) return false;
    if (filters.kind && r.kind !== filters.kind) return false;
    if (filters.band && String(r.band) !== filters.band) return false;
    if (q) {
      const hay = `${r.identity} ${r.name} ${r.word} ${r.system} ${r.title ?? ''} ${r.says ?? ''} ${r.source.path}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return `
    <div class="view-pad">
      <div class="filter-bar">
        <input id="rec-search" type="search" placeholder="Filter records..." value="${escapeHtml(filters.search)}" style="min-width:180px;flex:1" />
        <select id="rec-system">
          <option value="">All systems</option>
          ${systems.map((s) => `<option value="${escapeHtml(s)}"${filters.system === s ? ' selected' : ''}>${escapeHtml(s)}</option>`).join('')}
        </select>
        <select id="rec-word">
          <option value="">All words</option>
          ${words.map((w) => `<option value="${escapeHtml(w)}"${filters.word === w ? ' selected' : ''}>@${escapeHtml(w)}</option>`).join('')}
        </select>
        <select id="rec-band">
          <option value="">All bands</option>
          <option value="100"${filters.band === '100' ? ' selected' : ''}>100 Authored</option>
          <option value="90"${filters.band === '90' ? ' selected' : ''}>90 Adopted</option>
          <option value="50"${filters.band === '50' ? ' selected' : ''}>50 Installed</option>
          <option value="10"${filters.band === '10' ? ' selected' : ''}>10 Floor</option>
          <option value="0"${filters.band === '0' ? ' selected' : ''}>0 Runtime</option>
        </select>
        <span class="badge">${rows.length} / ${catalog.total}</span>
      </div>
      <div class="card" style="overflow-x:auto">
        <table class="data-table">
          <thead>
            <tr>
              <th>Record</th>
              <th>Word / Kind</th>
              <th>System</th>
              <th>Band</th>
              <th>Links</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .slice(0, 350)
              .map(
                (r) => `
              <tr class="clickable" data-inspect="${escapeHtml(r.identity)}">
                <td>
                  <div style="font-weight:600">${escapeHtml(r.title ?? r.name)}</div>
                  <div class="subtle truncate" style="max-width:340px;font-size:11px">${escapeHtml(r.says ?? r.identity)}</div>
                </td>
                <td>
                  <span class="badge badge-info">@${escapeHtml(r.word)}</span>
                  <span class="subtle" style="font-size:10.5px">${escapeHtml(r.kind)}</span>
                </td>
                <td class="mono" style="font-size:11px">${escapeHtml(r.system)}</td>
                <td><span class="badge ${bandTone(r.band)}">${r.band}</span></td>
                <td class="mono subtle" style="font-size:11px">${r.edgeCount}e${r.cellCount > 0 ? ` · ${r.cellCount}c` : ''}</td>
                <td class="mono subtle" style="font-size:10.5px">${escapeHtml(r.source.path)}:${r.source.line}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

export function renderDocuments(
  docs: readonly DocumentEntryView[],
  activePath: string | null,
  activeDoc: DocumentBodyView | null,
  rawMode: boolean,
  filter: string,
): string {
  const q = filter.trim().toLowerCase();
  const list = docs.filter((d) => !q || d.path.toLowerCase().includes(q) || d.citedBy.some((c) => c.name.toLowerCase().includes(q)));

  return `
    <div class="docs-split">
      <div class="docs-list">
        <div style="margin-bottom:8px">
          <input id="doc-search" type="search" placeholder="Filter ${docs.length} documents..." value="${escapeHtml(filter)}" style="width:100%;background:var(--bg-1);color:var(--fg-1);border:1px solid var(--bd-1);border-radius:5px;padding:5px 8px;font-size:12px" />
        </div>
        ${
          list.length === 0
            ? '<div class="empty-state" style="padding:20px 8px">No documents match.</div>'
            : list
                .map(
                  (d) => `
              <div class="doc-item${d.path === activePath ? ' active' : ''}" data-open-doc="${escapeHtml(d.path)}">
                <div style="font-weight:600;font-size:12px" class="truncate">${escapeHtml(d.title)}</div>
                <div class="mono subtle truncate" style="font-size:10px">${escapeHtml(d.path)}</div>
                <div style="display:flex;gap:4px;margin-top:4px">
                  ${d.citedBy.length > 0 ? `<span class="badge badge-info">${d.citedBy.length} cited</span>` : ''}
                  ${d.coveredBy.length > 0 ? `<span class="badge">${d.coveredBy.length} claims</span>` : ''}
                  <span class="subtle mono" style="font-size:10px;margin-left:auto">${(d.bytes / 1024).toFixed(1)}K</span>
                </div>
              </div>`,
                )
                .join('')
        }
      </div>
      <div class="doc-reader">
        ${
          activeDoc
            ? `
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid var(--bd-1)">
              <div>
                <div class="mono" style="font-weight:650;font-size:13px">${escapeHtml(activeDoc.path)}</div>
                <div class="mono subtle" style="font-size:10.5px">sha256:${escapeHtml(activeDoc.digest.slice(0, 16))} · ${(activeDoc.bytes / 1024).toFixed(1)} KiB</div>
              </div>
              <div style="display:flex;gap:6px">
                <button class="btn btn-sm" data-action="toggle-doc-raw">${rawMode ? 'Rendered' : 'Raw Markdown'}</button>
                <button class="btn btn-sm btn-primary" data-open-file="${escapeHtml(activeDoc.absoluteFileUri)}">Open in Editor</button>
              </div>
            </div>
            ${
              activeDoc.citedBy.length > 0
                ? `<div style="margin-bottom:12px;padding:7px 9px;background:var(--bg-2);border:1px solid var(--bd-2);border-radius:6px">
                    <div class="subtle" style="font-size:10.5px;margin-bottom:4px">CITED BY IA RECORDS</div>
                    ${activeDoc.citedBy
                      .map(
                        (c) =>
                          `<button class="pill-link" data-inspect="${escapeHtml(c.identity)}">@${escapeHtml(c.word)} ${escapeHtml(c.name)}</button>`,
                      )
                      .join('')}
                  </div>`
                : ''
            }
            ${rawMode ? `<pre class="code-block">${escapeHtml(activeDoc.body)}</pre>` : `<div class="md-body">${renderMarkdown(activeDoc.body)}</div>`}
          `
            : '<div class="empty-state">Select a workspace document on the left to read its content and IA record backlinks.</div>'
        }
      </div>
    </div>
  `;
}

function renderFieldList(fields: readonly RecordFieldView[]): string {
  return fields
    .map(
      (f) => `
    <div style="padding:3px 0;font-size:11.5px;border-bottom:1px dashed var(--bd-2)">
      <span class="mono" style="font-weight:600;color:var(--fg-info)">${escapeHtml(f.key)}</span>:
      ${
        f.refs.length > 0
          ? f.refs
              .map((r) =>
                r.identity
                  ? `<button class="pill-link" data-inspect="${escapeHtml(r.identity)}">@${escapeHtml(r.discriminator)} ${escapeHtml(r.name)}</button>`
                  : `<span class="mono">@${escapeHtml(r.discriminator)} ${escapeHtml(r.name)}</span>`,
              )
              .join(' ')
          : `<span>${escapeHtml(f.value)}</span>`
      }
      ${f.when ? `<span class="badge badge-warning" style="margin-left:4px">when ${escapeHtml(f.when.join(' '))}</span>` : ''}
      ${f.children ? `<div style="padding-left:14px;margin-top:3px">${renderFieldList(f.children)}</div>` : ''}
    </div>`,
    )
    .join('');
}

export function renderInspectorContent(detail: RecordDetailView, host: HostActionsState): string {
  const n = detail.node;
  const outRels = detail.relations.filter((r) => r.direction === 'out');
  const inRels = detail.relations.filter((r) => r.direction === 'in');

  return `
    <div class="inspector-head">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
          <span class="badge badge-info">@${escapeHtml(n.word)}</span>
          <span class="badge ${bandTone(n.band)}">band ${n.band}</span>
          <span class="badge">${escapeHtml(n.kind)}</span>
          <span class="badge">${escapeHtml(n.lane)}</span>
        </div>
        <button class="btn btn-sm btn-ghost" data-action="close-inspector">✕</button>
      </div>
      <div style="font-weight:700;font-size:14.5px">${escapeHtml(n.title ?? n.name)}</div>
      <div class="mono subtle" style="font-size:10.5px;word-break:break-all">${escapeHtml(n.identity)}</div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:2px">
        <button class="btn btn-sm btn-primary" data-seat="${escapeHtml(n.identity)}">Seat Graph</button>
        <button class="btn btn-sm" data-open-file="${escapeHtml(detail.absoluteFileUri)}">Open .ia File</button>
        ${host.canUpdateContext ? `<button class="btn btn-sm" data-attach-record="${escapeHtml(n.identity)}">+ Attach Context</button>` : ''}
        ${host.canMessage ? `<button class="btn btn-sm" data-ask-record="${escapeHtml(n.identity)}">Ask Agent</button>` : ''}
      </div>
    </div>

    <div class="inspector-body">
      ${n.says ? `<p style="margin:0 0 10px;font-size:12.5px">${escapeHtml(n.says)}</p>` : ''}

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:12px;font-size:11px;padding:8px;background:var(--bg-2);border:1px solid var(--bd-2);border-radius:6px">
        <div><span class="subtle">System:</span> <strong class="mono">${escapeHtml(n.system)}</strong></div>
        <div><span class="subtle">Placement:</span> <strong>${escapeHtml(n.placement)}</strong></div>
        <div><span class="subtle">Source:</span> <span class="mono">${escapeHtml(n.source.path)}:${n.source.line}</span></div>
        <div><span class="subtle">Digest:</span> <span class="mono">${escapeHtml(n.digest.slice(0, 12))}</span></div>
      </div>

      ${
        detail.findings.length > 0
          ? `<div class="card" style="margin-bottom:10px;border-color:var(--bd-danger)">
              <div class="card-head" style="color:var(--fg-danger)">Admission Findings (${detail.findings.length})</div>
              <div class="card-body">
                ${detail.findings
                  .map(
                    (f) =>
                      `<div style="font-size:11.5px;margin-bottom:4px"><span class="badge badge-danger">${escapeHtml(f.code)}</span> ${escapeHtml(f.message)}</div>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        detail.head.length > 0
          ? `<div class="card" style="margin-bottom:10px">
              <div class="card-head">Head</div>
              <div class="card-body">${renderFieldList(detail.head)}</div>
            </div>`
          : ''
      }

      ${detail.sections
        .map(
          (sec) => `
        <div class="card" style="margin-bottom:10px">
          <div class="card-head"><span>${escapeHtml(sec.name)}</span><span class="mono subtle" style="font-size:10px">L${sec.line}</span></div>
          <div class="card-body">${renderFieldList(sec.fields)}</div>
        </div>`,
        )
        .join('')}

      ${
        detail.cells.length > 0
          ? `<div class="card" style="margin-bottom:10px">
              <div class="card-head">Cognition Cells (${detail.cells.length})</div>
              <div class="card-body">
                ${detail.cells
                  .map(
                    (c) => `
                  <div style="padding:6px 8px;border:1px solid var(--bd-2);border-radius:5px;margin-bottom:6px;background:var(--bg-1)">
                    <div style="display:flex;justify-content:space-between;margin-bottom:3px">
                      <span class="badge badge-info">${c.phase}/${c.primitive}${c.primary ? ' ★' : ''}</span>
                      <button class="btn btn-sm" data-consult-cell="${escapeHtml(n.identity)}|${c.phase}|${c.primitive}">Consult</button>
                    </div>
                    <div style="font-size:11.5px">${escapeHtml(c.text)}</div>
                  </div>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        outRels.length > 0 || inRels.length > 0
          ? `<div class="card" style="margin-bottom:10px">
              <div class="card-head">Directed Relationships (${outRels.length} out · ${inRels.length} in)</div>
              <div class="card-body">
                ${outRels
                  .map(
                    (r) => `
                  <div style="display:flex;align-items:center;gap:5px;padding:3px 0;font-size:11.5px;flex-wrap:wrap">
                    <span class="badge ${r.kind === 'edge' ? 'badge-info' : ''}">→ ${escapeHtml(r.label)}</span>
                    <button class="pill-link" data-inspect="${escapeHtml(r.counterpart)}">${escapeHtml(r.counterpartWord ? `@${r.counterpartWord} ${r.counterpartName}` : r.counterpart)}</button>
                    ${r.condition ? `<span class="badge badge-warning">when ${escapeHtml(r.condition)}</span>` : ''}
                  </div>`,
                  )
                  .join('')}
                ${inRels
                  .map(
                    (r) => `
                  <div style="display:flex;align-items:center;gap:5px;padding:3px 0;font-size:11.5px;flex-wrap:wrap">
                    <span class="badge">← ${escapeHtml(r.label)}</span>
                    <button class="pill-link" data-inspect="${escapeHtml(r.counterpart)}">${escapeHtml(r.counterpartWord ? `@${r.counterpartWord} ${r.counterpartName}` : r.counterpart)}</button>
                    ${r.condition ? `<span class="badge badge-warning">when ${escapeHtml(r.condition)}</span>` : ''}
                  </div>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        detail.claims.length > 0
          ? `<div class="card" style="margin-bottom:10px">
              <div class="card-head">Location Claims (${detail.claims.length})</div>
              <div class="card-body">
                ${detail.claims
                  .map(
                    (c) => `<div class="mono" style="font-size:11px;padding:2px 0">${escapeHtml(c.field)} → <strong>${escapeHtml(c.selection)}</strong></div>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        detail.linkedDocument
          ? `<div class="card" style="margin-bottom:10px">
              <div class="card-head">
                <span>Linked Document</span>
                ${detail.linkedDocument.fileUri ? `<button class="btn btn-sm" data-open-file="${escapeHtml(detail.linkedDocument.fileUri)}">Open</button>` : ''}
              </div>
              <div class="card-body">
                <div class="mono subtle" style="font-size:10.5px;margin-bottom:6px">${escapeHtml(detail.linkedDocument.path ?? detail.linkedDocument.locator)}</div>
                ${
                  detail.linkedDocument.error
                    ? `<div class="badge badge-warning">${escapeHtml(detail.linkedDocument.error)}</div>`
                    : `<div class="md-body" style="max-height:260px;overflow-y:auto">${renderMarkdown(detail.linkedDocument.body ?? '')}</div>`
                }
              </div>
            </div>`
          : ''
      }

      ${
        detail.rawSource
          ? `<div class="card">
              <div class="card-head"><span>Raw .ia Source</span><span class="mono subtle" style="font-size:10px">${escapeHtml(detail.rawSource.path)}:${detail.rawSource.startLine}-${detail.rawSource.endLine}</span></div>
              <div class="card-body" style="padding:0"><pre class="code-block" style="margin:0;border:none;border-radius:0">${escapeHtml(detail.rawSource.text)}</pre></div>
            </div>`
          : ''
      }
    </div>
  `;
}

export function renderKnowledgeBase(
  overview: WorkspaceOverview,
  kb: KbOverviewResult | null,
  kbQuery: string,
  kbSearch: KbSearchResult | null,
  kbRead: KbReadResult | null,
  kbTraverse: KbTraverseResult | null,
  listMode: 'selected' | 'excluded',
): string {
  if (!kb) {
    return '<div class="view-pad"><div class="empty-state">Capturing @inventarch/kb snapshot &amp; checking citations…</div></div>';
  }

  const checkOk = kb.check?.ok === true;
  const rows = listMode === 'excluded' ? kb.excludedRecords : kb.selectedRecords;

  return `
    <div class="view-pad">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px">
        <div>
          <h2 style="margin:0;font-size:16px">Knowledge Base (<span class="mono">@inventarch/kb</span>)</h2>
          <div class="muted" style="font-size:12px;margin-top:2px">
            ${
              kb.hasSelectionFile
                ? 'Active selector: <code>.ia/knowledge.json</code> narrows authored records into the KB snapshot.'
                : 'No <code>.ia/knowledge.json</code> selector — all authored <code>.ia/src/</code> records outside <code>floor/</code> are KB-selected.'
            }
            ${kb.activeScope.workspaceName ? ` · Scoped to <strong>${escapeHtml(kb.activeScope.workspaceName)}</strong>` : ''}
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          ${
            kb.check
              ? `<span class="badge ${checkOk ? 'badge-success' : 'badge-warning'}">kb:check ${checkOk ? 'ok' : `${kb.check.unavailable.length} unavailable`}</span>`
              : kb.checkError
                ? `<span class="badge badge-danger">kb:check error</span>`
                : ''
          }
          <button class="btn btn-sm btn-primary" data-action="highlight-kb-graph">Highlight KB on Graph</button>
          <button class="btn btn-sm" data-action="reload-kb">↻ Re-check KB</button>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card" data-kb-list="selected">
          <div class="kpi-value" style="color:var(--fg-success)">${kb.counts.selected}</div>
          <div class="kpi-label">KB Selected</div>
        </div>
        <div class="kpi-card" data-kb-list="excluded">
          <div class="kpi-value" style="color:${kb.counts.excludedBySelection > 0 ? 'var(--fg-danger)' : 'var(--fg-2)'}">${kb.counts.excludedBySelection}</div>
          <div class="kpi-label">Excluded by Selector</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-value">${kb.counts.nonAuthored}</div>
          <div class="kpi-label">Floor / Adopted / Runtime</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-value" style="color:${kb.counts.unavailableBodies > 0 ? 'var(--fg-warning)' : 'var(--fg-1)'}">${kb.counts.unavailableBodies}</div>
          <div class="kpi-label">Unavailable Bodies</div>
        </div>
      </div>

      ${
        kb.checkError
          ? `<div class="card" style="margin-bottom:12px;border-color:var(--bd-danger)">
              <div class="card-head" style="color:var(--fg-danger)">KB Capture / Check Refusal</div>
              <div class="card-body mono" style="font-size:11.5px">${escapeHtml(kb.checkError)}</div>
            </div>`
          : ''
      }

      ${
        overview.workspaceTree.length > 1
          ? `<div class="card" style="margin-bottom:12px">
              <div class="card-head">
                <span>Nested @workspace Hierarchy (${overview.workspaceTree.length})</span>
                ${
                  overview.activeScope.workspaceIdentity
                    ? `<button class="btn btn-sm" data-scope-ws="">Show Full KB</button>`
                    : '<span class="subtle" style="font-size:11px">Click Scope to focus one department closure</span>'
                }
              </div>
              <div class="card-body" style="display:flex;gap:6px;flex-wrap:wrap">
                ${overview.workspaceTree
                  .map((ws) => {
                    const active = overview.activeScope.workspaceIdentity === ws.identity;
                    return `<button class="btn btn-sm${active ? ' btn-primary' : ''}" data-scope-ws="${escapeHtml(ws.identity)}" title="Declared roots: ${escapeHtml(ws.declaredRoots.join(', '))}">
                      ${'· '.repeat(ws.depth)}${escapeHtml(ws.name)} <span class="tab-count">${ws.authoredCount}</span>
                    </button>`;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }

      <div class="card" style="margin-bottom:12px">
        <div class="card-head">
          <span>KB Full-Text Search (<span class="mono">ia_kb_search</span>)</span>
          <span class="subtle" style="font-size:11px">Searches selected records + bound Markdown document bodies</span>
        </div>
        <div class="card-body">
          <div style="display:flex;gap:6px;margin-bottom:10px">
            <input id="kb-search-input" type="search" placeholder="Search KB records &amp; linked document bodies…" value="${escapeHtml(kbQuery)}" style="flex:1;background:var(--bg-1);color:var(--fg-1);border:1px solid var(--bd-1);border-radius:5px;padding:6px 9px;font-size:12px" />
            <button class="btn btn-primary" data-action="run-kb-search">Search KB</button>
          </div>
          ${
            kbSearch
              ? kbSearch.error
                ? `<div class="badge badge-danger">${escapeHtml(kbSearch.error)}</div>`
                : kbSearch.results.length === 0
                  ? `<div class="subtle">No KB matches for "${escapeHtml(kbSearch.query)}".</div>`
                  : `<div style="display:flex;flex-direction:column;gap:7px">
                      <div class="subtle" style="font-size:11px">
                        ${kbSearch.results.length} result(s)${kbSearch.truncated ? ' (truncated)' : ''}${kbSearch.incomplete ? ' · some bodies unavailable' : ''}
                      </div>
                      ${kbSearch.results
                        .map(
                          (hit) => `
                        <div style="padding:8px 10px;background:var(--bg-1);border:1px solid var(--bd-1);border-radius:6px">
                          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
                            <div>
                              ${hit.word ? `<span class="badge badge-info">@${escapeHtml(hit.word)}</span> ` : ''}
                              <strong style="cursor:pointer" data-inspect="${escapeHtml(hit.identity)}">${escapeHtml(hit.name ?? hit.identity)}</strong>
                              ${hit.system ? `<span class="mono subtle" style="font-size:10.5px;margin-left:5px">${escapeHtml(hit.system)}</span>` : ''}
                            </div>
                            <div style="display:flex;gap:4px">
                              <button class="btn btn-sm" data-kb-read="${escapeHtml(hit.identity)}">Cited Body</button>
                              <button class="btn btn-sm" data-kb-traverse="${escapeHtml(hit.identity)}">Traverse</button>
                              <button class="btn btn-sm" data-inspect="${escapeHtml(hit.identity)}">Inspect</button>
                            </div>
                          </div>
                          <div class="muted" style="font-size:11.5px;margin-top:5px;white-space:pre-wrap">${escapeHtml(hit.excerpt)}</div>
                        </div>`,
                        )
                        .join('')}
                    </div>`
              : '<div class="subtle" style="font-size:11.5px">Enter any term (e.g. a policy, architecture keyword, decision, or topic) to search captured KB record + document bodies with pinned citations.</div>'
          }
        </div>
      </div>

      ${
        kbRead
          ? `<div class="card" style="margin-bottom:12px;border-color:var(--bd-info)">
              <div class="card-head">
                <span>KB Cited Body (<span class="mono">ia_kb_read</span>): ${escapeHtml(kbRead.locator)}</span>
                <button class="btn btn-sm btn-ghost" data-action="close-kb-read">✕</button>
              </div>
              <div class="card-body">
                ${
                  kbRead.error
                    ? `<div class="badge badge-danger">${escapeHtml(kbRead.error)}</div>`
                    : `
                    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;font-size:11px" class="mono subtle">
                      <span>source: ${escapeHtml(kbRead.sourcePath ?? '')}</span>
                      ${kbRead.bodyPath ? `<span>body: ${escapeHtml(kbRead.bodyPath)}</span>` : ''}
                      ${kbRead.bodySha256 ? `<span>sha256: ${escapeHtml(kbRead.bodySha256.slice(0, 16))}</span>` : ''}
                    </div>
                    <div class="md-body" style="max-height:320px;overflow-y:auto">${renderMarkdown(kbRead.body ?? '')}</div>
                  `
                }
              </div>
            </div>`
          : ''
      }

      ${
        kbTraverse
          ? `<div class="card" style="margin-bottom:12px;border-color:var(--bd-info)">
              <div class="card-head">
                <span>KB Traversal (<span class="mono">ia_kb_traverse</span>): ${escapeHtml(kbTraverse.identity.split('/').at(-1) ?? kbTraverse.identity)}</span>
                <div style="display:flex;gap:5px">
                  <button class="btn btn-sm btn-primary" data-action="goto-live">Show on Graph</button>
                  <button class="btn btn-sm btn-ghost" data-action="close-kb-traverse">✕</button>
                </div>
              </div>
              <div class="card-body">
                ${
                  kbTraverse.error
                    ? `<div class="badge badge-danger">${escapeHtml(kbTraverse.error)}</div>`
                    : `
                    <div class="subtle" style="font-size:11.5px;margin-bottom:6px">${kbTraverse.identities.length} node(s), ${kbTraverse.edges.length} outgoing KB edge(s)${kbTraverse.truncated ? ' (truncated)' : ''}</div>
                    ${
                      kbTraverse.edges.length === 0
                        ? '<div class="subtle">No outgoing edges within selected KB records.</div>'
                        : kbTraverse.edges
                            .map(
                              (e) =>
                                `<div style="font-size:11.5px;padding:3px 0;display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                                  <button class="pill-link" data-inspect="${escapeHtml(e.from)}">${escapeHtml(e.from.split('/').at(-1) ?? e.from)}</button>
                                  <span class="badge badge-info">→ ${escapeHtml(e.predicate)}</span>
                                  <button class="pill-link" data-inspect="${escapeHtml(e.to)}">${escapeHtml(e.to.split('/').at(-1) ?? e.to)}</button>
                                </div>`,
                            )
                            .join('')
                    }
                  `
                }
              </div>
            </div>`
          : ''
      }

      <div class="panel-grid" style="margin-bottom:12px">
        <div class="card">
          <div class="card-head">
            <span>KB Check &amp; Closure Diagnostics</span>
            ${kb.check ? `<span class="badge ${checkOk ? 'badge-success' : 'badge-warning'}">${kb.check.records} captured</span>` : ''}
          </div>
          <div class="card-body">
            ${
              kb.check
                ? `
                <div class="mono subtle" style="font-size:11px;margin-bottom:6px">
                  sourceId: ${escapeHtml(kb.check.sourceId)} · snapshot: ${escapeHtml(kb.check.snapshot.slice(0, 14))}
                </div>
                <div style="font-size:11.5px;margin-bottom:8px">${escapeHtml(kb.check.admission.meaning)}</div>
                ${
                  kb.check.unavailable.length === 0
                    ? '<div class="badge badge-success">All selected KB record bodies are readable</div>'
                    : kb.check.unavailable
                        .slice(0, 25)
                        .map(
                          (u) => `
                        <div style="padding:5px 0;border-bottom:1px solid var(--bd-2);font-size:11px">
                          <div class="mono" style="font-weight:600;cursor:pointer" data-inspect="${escapeHtml(u.identity)}">${escapeHtml(u.identity)}</div>
                          <div class="muted">${u.code ? `<span class="badge badge-warning">${escapeHtml(u.code)}</span> ` : ''}${escapeHtml(u.message)}${u.path ? ` (${escapeHtml(u.path)})` : ''}</div>
                        </div>`,
                        )
                        .join('')
                }
              `
                : '<div class="subtle">KB check unavailable.</div>'
            }
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <span>Selector Policy (<code>.ia/knowledge.json</code>)</span>
            <span class="badge ${kb.hasSelectionFile ? 'badge-info' : ''}">${kb.hasSelectionFile ? 'present' : 'default (all authored)'}</span>
          </div>
          <div class="card-body">
            ${
              kb.selectionJson
                ? `<pre class="code-block" style="max-height:200px;overflow:auto;margin:0">${escapeHtml(JSON.stringify(kb.selectionJson, null, 2))}</pre>`
                : '<div class="muted" style="font-size:12px">No <code>.ia/knowledge.json</code> file in this repository. By default, every authored record under <code>.ia/src/</code> (excluding <code>.ia/src/floor/</code>) is eligible for KB capture, search, and cited reads.</div>'
            }
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div style="display:flex;gap:6px;align-items:center">
            <button class="btn btn-sm${listMode === 'selected' ? ' btn-primary' : ''}" data-kb-list="selected">Selected (${kb.counts.selected})</button>
            <button class="btn btn-sm${listMode === 'excluded' ? ' btn-primary' : ''}" data-kb-list="excluded">Excluded (${kb.counts.excludedBySelection})</button>
          </div>
          <span class="subtle" style="font-size:11px">Showing ${rows.length} record(s)</span>
        </div>
        <div style="max-height:360px;overflow:auto">
          ${
            rows.length === 0
              ? `<div class="empty-state" style="padding:20px">No ${listMode} KB records in this scope.</div>`
              : `<table class="data-table">
                  <thead>
                    <tr><th>Record</th><th>Word</th><th>System</th><th>Source</th><th>KB Actions</th></tr>
                  </thead>
                  <tbody>
                    ${rows
                      .slice(0, 200)
                      .map(
                        (r) => `
                      <tr class="clickable" data-inspect="${escapeHtml(r.identity)}">
                        <td>
                          <div style="font-weight:600">${escapeHtml(r.title ?? r.name)}</div>
                          <div class="subtle truncate" style="max-width:300px;font-size:11px">${escapeHtml(r.says ?? r.identity)}</div>
                        </td>
                        <td><span class="badge badge-info">@${escapeHtml(r.word)}</span></td>
                        <td class="mono" style="font-size:11px">${escapeHtml(r.system)}</td>
                        <td class="mono subtle" style="font-size:10.5px">${escapeHtml(r.source.path)}:${r.source.line}</td>
                        <td>
                          <div style="display:flex;gap:4px">
                            ${listMode === 'selected' ? `<button class="btn btn-sm" data-kb-read="${escapeHtml(r.identity)}">Body</button><button class="btn btn-sm" data-kb-traverse="${escapeHtml(r.identity)}">Walk</button>` : ''}
                          </div>
                        </td>
                      </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>`
          }
        </div>
      </div>
    </div>
  `;
}
