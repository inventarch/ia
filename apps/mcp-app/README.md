# @inventarch/mcp-app

Canonical InventArch MCP App (SEP-1865) for exploring an IA workspace's systems, decisions, agents, playbooks, plans, tasks, records, documents, and live context graph construction and consultation.

## Capabilities

- **Context Graph & Build Pipeline Visualizer:** Inspect the full admitted IA graph (nodes, directed edges, conditional rows, typed field references, location claims, dangling references) and animate the 5-stage build pipeline (`readInputs` → `parse & registry` → `band & occurrence resolution` → `graph wiring` → `compliance admission`).
- **Live Consultation Workbench & Telemetry Stream:** Run real `position` (`body(K)`) and `context` (`ia_context`) consultations with step-by-step stage playback on the graph canvas, and live-tail real agent consultations streamed from `@inventarch/mcp-door` and the MCP App server.
- **Canonical Workspace Views:** Overview & admission health, Systems topology, Decisions & supersession/grounding chains, Agents & Governance (mandates, laws, enforcement verdicts), Playbooks with interactive 4×6 Cognition Matrix (`phase × primitive`), Plans & Tasks delivery view (`ia next` topological DAG + 5 independent state lines + exit evidence), full searchable IA Record Catalog, and workspace Documents with bi-directional record citations.
- **Antigravity Native Integration:** Declares `aux_pane` (`hideFloatingComposer: true`) and `global` entrypoints, dynamically tracks host theme variables via `@modelcontextprotocol/ext-apps`, supports attaching context pills (`updateModelContext`), sending prompts (`sendMessage`), and opening `.ia`/`.md` source files directly in Antigravity (`com.google.antigravity/toggle-aux-pane`).

## Usage

```bash
pnpm --filter @inventarch/mcp-app build
pnpm --filter @inventarch/mcp-app test
node apps/mcp-app/dist/main.js --root <workspace>
```

Set `IA_APP_HTML` to point at an alternate HTML file for live UI iteration without restarting the MCP server.
