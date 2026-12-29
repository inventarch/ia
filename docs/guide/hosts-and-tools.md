# Hosts and the MCP server

> [!TIP]
> **In short**
>
> - `ia host <host>` registers IA's MCP server and writes a **position packet** and the `ia-authoring` skill for Claude Code, Codex, Gemini CLI or Antigravity.
> - Those files are machine-local. To share IA with a team or a cloud agent, commit what `ia host <host> --commit` writes instead.
> - The MCP server, `ia-mcp-door`, gives any MCP client 21 tools over stdio. VS Code gets an extension; `ia-runner` runs agent profiles locally.

```mermaid
flowchart LR
  R["📋 Your records"]:::blue --> H["🔌 ia host claude"]:::purple
  H --> M["🛰️ MCP server<br/>ia-mcp-door"]:::green
  H --> K["📄 Position packet<br/>+ ia-authoring skill"]:::green
  M --> A["🤖 Agent host"]:::blue
  K --> A

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

A **position packet** is the generated brief an agent starts from: its seat, mandates, systems and the commands it may run. The `ia-authoring` skill teaches the agent how to write records.

## What each host gets

Every `ia host` and `ia project` command previews first. Rerun it with `--apply --yes` to write.

| Host | Command | MCP server registered in | Position packet and skill |
| --- | --- | --- | --- |
| **Claude Code** | `ia host claude` | `.mcp.json` | `.claude/rules/ia-workspace.md`, `.claude/skills/ia-authoring/`; edit guards in `.claude/settings.local.json` |
| **Codex** | `ia host codex` | `.codex/config.toml` | `AGENTS.md`, `.agents/skills/ia-authoring/` |
| **Gemini CLI** | `ia host gemini` | `.gemini/settings.json` | `GEMINI.md`, `.gemini/skills/ia-authoring/` |
| **Google Antigravity** | `ia host antigravity` | `.agents/mcp_config.json` | `AGENTS.md`, `.agents/skills/ia-authoring/` |
| **Packet only** | `ia project <claude\|codex\|gemini\|antigravity>` | none | the same packet and skill |

GitHub Copilot has no local registration; use `ia host copilot --commit` ([below](#local-files-or-the-committed-bootstrap)). Claude Code asks you to approve the project MCP server the first time it starts.

`ia host` also writes the agents, skills and edit guards generated from your authored `@agent-profile`, playbook and `@hook` records. On Claude Code it registers one guard group per authored `@hook`. Cursor is planned; `ia host cursor` refuses with `IA-DIST-HOST-UNSUPPORTED` and writes nothing.

<sub>📎 Source: `ia host <host>` and `ia host copilot --commit` previews in IA 3.11.1; host values in `apps/cli/src/commands.ts`. Run `ia host --help` for the current list.</sub>

## Local files or the committed bootstrap?

```mermaid
flowchart TD
  Q{"Who needs IA<br/>in this repository?"}:::amber
  Q -- "only me, on this machine" --> L["🖥️ ia host claude --apply --yes<br/>machine-local files,<br/>do not commit them"]:::blue
  Q -- "my team, a fresh clone,<br/>or a cloud agent" --> C["📦 ia host claude --commit --apply --yes<br/>commit CLAUDE.md and .mcp.json"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

The **local** registration points the host at the copy of the MCP server in the host payload under `~/.ia/hosts/` (or `$IA_HOME/hosts/`), with your Node binary and the project's absolute path. The **committed** bootstrap holds no machine-local path: an instruction block that names `ia_session` and the lanes `ia:work`, `ia:knowledge` and `ia:delivery`, and an `ia` MCP server that runs `npx -y @inventarch/mcp-door@<this CLI's version>` from the project folder.

<details>
<summary>🔍 Show the committed files for each host</summary>

| Host | `--commit` writes |
| --- | --- |
| Claude Code | `CLAUDE.md`, `.mcp.json` |
| Codex | `AGENTS.md`, `.codex/config.toml` |
| Gemini CLI | `GEMINI.md`, `.gemini/settings.json` |
| Google Antigravity | `AGENTS.md`, `.agents/mcp_config.json` |
| GitHub Copilot | `.github/copilot-instructions.md`, `AGENTS.md`, `.vscode/mcp.json`, `.github/mcp.json` |

<sub>📎 Source: `ia host <host> --commit` previews in IA 3.11.1. On native Windows, a host that cannot start `npx` directly needs it wrapped in `cmd /c`.</sub>

</details>

`ia doctor` compares the installed projection with a fresh render, so an edited record shows up as an outdated projection. `ia host <host> --remove --apply` undoes a registration. `ia host claude --user --apply` installs the user-level `ia` plugin, which needs no workspace.

## The MCP server: `ia-mcp-door`

[`@inventarch/mcp-door`](../../apps/mcp-door/README.md) is a local stdio MCP server for one workspace. `ia host` registers it for you; any other MCP client can run `ia-mcp-door --root path/to/your-project`.

```mermaid
flowchart LR
  D["🛰️ ia-mcp-door<br/>21 tools"]:::purple
  D --> R["🔎 11 workspace reads<br/>ia_scope, ia_context, ia_select,<br/>ia_get, ia_records, ia_resolve,<br/>ia_search, ia_traverse, ia_read,<br/>ia_next, ia_position"]:::blue
  D --> V["📖 ia_vocabulary & ia_resolve_intent<br/>public words and intent routing"]:::blue
  D --> K["📚 5 knowledge reads<br/>ia_kb_check, ia_kb_search,<br/>ia_kb_read, ia_kb_resolve,<br/>ia_kb_traverse"]:::blue
  D --> M["🛣️ 3 method tools<br/>ia_session, ia_catalogue,<br/>ia_method"]:::amber

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

The method tools carry a method kit's procedure to any host. Every tool is read-only except two: `ia_session` appends a session log line under the IA home and, to keep the logs within their budget, removes the oldest ones not written in the last 24 hours (a session whose start does not fit, or that finds the logs' lock held, still opens, unlogged); `ia_method` keeps a task pin there.

<sub>📎 Source: `tools/list` from `apps/mcp-door` built from this repository (21 tools, with `readOnlyHint` false only for `ia_session` and `ia_method`). The [MCP server guide](../../apps/mcp-door/README.md#-what-it-does) describes each tool.</sub>

## VS Code extension

Download `inventarch-ia-<version>.vsix` from the [latest release](https://github.com/inventarch/ia/releases/latest) and install it in VS Code 1.138.0 or later with **Extensions: Install from VSIX…**. It gives `.ia` files completion, hover, navigation, references, formatting and diagnostics, all computed locally. See the [extension guide](../../apps/vscode/README.md).

## The runner: `ia-runner`

[`@inventarch/runner`](../../apps/runner/README.md) runs one admitted `@agent-profile` with bounded local execution and a durable journal under `.ia/work/runs/`. It selects no model provider and creates no credentials.

<sub>📎 Source: `apps/runner/SPEC.md`.</sub>
