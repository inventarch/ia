# @inventarch/mcp-app

Canonical MCP App server (`SEP-1865`) and self-contained HTML UI for inspecting InventArch workspaces and visualizing context graph construction and consultation.

## Contract

- **Transport & Protocol:** MCP `2025-11-25` over UTF-8 newline-delimited JSON-RPC on stdio (`tools`, `resources`), serving `ui://ia-explorer/app.html` with MIME type `text/html;profile=mcp-app`.
- **Model & Entrypoint Tools:**
  - `ia_open_explorer`: opens or updates the interactive explorer (`aux_pane` with `hideFloatingComposer: true` and `global` entrypoints). Every argument is optional so `{}` launches cleanly with a compact summary under 1 MiB.
  - `ia_visualize_consultation`: executes a `position` or `context` consultation and pushes its graph overlay and stage trace to the MCP App view.
- **App-Only Tools (`_meta.ui.visibility: ["app"]`):** `ia_app_overview`, `ia_app_graph`, `ia_app_build_trace`, `ia_app_records`, `ia_app_record_detail`, `ia_app_consult_position`, `ia_app_consult_context`, `ia_app_delivery`, `ia_app_documents`, `ia_app_document_read`, `ia_app_methods`, `ia_app_consultations`, `ia_app_switch_workspace`, `ia_app_refresh`, `ia_app_set_scope`, `ia_app_kb_overview`, `ia_app_kb_search`, `ia_app_kb_read`, and `ia_app_kb_traverse`.
- **Read-Only Workspace Safety:** All workspace reads go through `@inventarch/db`, `@inventarch/runtime`, `@inventarch/graph`, `@inventarch/language`, and `@inventarch/compliance` with `ANALYSIS_LIMITS` and safe workspace-bounded file reads (`readWorkspaceBytes` / `readBody`). Workspace files are never modified.
- **Consultation Telemetry:** Consultations are recorded in-process and appended (best-effort, bounded) to `<IA home>/traces/consultations.jsonl`, shared with `@inventarch/mcp-door` so external agent consultations appear live in the explorer.
- **UI Sandbox & CSP:** Bundled into a single self-contained HTML file (`dist/app.html`, < 10 MiB) using `@modelcontextprotocol/ext-apps` with zero external script, style, font, or network fetches (`default-src 'none'`).
