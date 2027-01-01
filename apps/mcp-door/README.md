# @inventarch/mcp-door

[![npm](https://img.shields.io/npm/v/@inventarch/mcp-door?label=npm)](https://www.npmjs.com/package/@inventarch/mcp-door) [![Public quality](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml/badge.svg?branch=main)](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-green)](LICENSE) [![Node](https://img.shields.io/badge/node-22.x-brightgreen)](package.json)

> `ia-mcp-door` is a local MCP server that gives an agent host access to IA workspaces over stdio. It serves twenty-one tools: eleven read-only Door operations from [`@inventarch/runtime`](../../packages/runtime/README.md), the same reads the `ia` CLI performs, `ia_vocabulary`, five scoped `ia_kb_*` knowledge readers, `ia_resolve_intent` for read-only cross-workspace intent discovery, and three method tools, `ia_session`, `ia_catalogue` and `ia_method`, which carry a method kit's procedure to any host.
>
> `ia host claude` and `ia host codex` register it for you. Any other MCP client can launch it directly.

## ⚡ Quick start

**With Claude Code or Codex.** In an initialized project, preview the registration, then apply it:

```sh
ia host claude
ia host claude --apply --yes
```

Claude Code gets an `ia-workspace` server in `.mcp.json`; `ia host codex --apply --yes` adds `[mcp_servers."ia-workspace"]` to `.codex/config.toml`. Both entries start the copy of this server bundled in the host payload that `ia host` installs under `~/.ia/hosts/` (or `$IA_HOME/hosts/`), with your Node binary and the project's absolute path as `--root`. The files are machine-local; do not commit them. To commit a door entry instead, run `ia host claude --commit` (or `codex` or `copilot`): it adds an `ia` server that runs `npx -y @inventarch/mcp-door@<version>` from the project folder, with no local path, beside an instruction block that names `ia_session`. Claude Code asks for approval before it starts a project MCP server.

**With any MCP client.** Install the package and point the server at a workspace:

```sh
npm install --global @inventarch/mcp-door
ia-mcp-door --root path/to/your-project
```

Without `--root` it serves the current directory. `--kits <folder>` (or the `IA_KITS_DIR` environment variable) names a folder of method kits, such as the `ia` plugin's `config/kits`; the method tools also read the kits installed under `<IA home>/kits/<folder>/<version>/`. At a workspace whose `.ia/distributions.lock.json` installs kits from an npm package of kits (the `package` entry `ia install --package` writes), they read those kits from the workspace store, where the engine installed them as ordinary releases, and never from another copy. A fresh clone holds no store yet: `ia_session` says to run `ia restore`, which refetches them by digest. It speaks MCP `2025-11-25` as UTF-8 JSON-RPC, one message per line on stdin and stdout. A client sends `initialize` and `notifications/initialized` before `tools/list` or `tools/call`. In the project from the [root quick start](../../README.md#-quick-start), this session reads the authored `@decision`:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"demo","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ia_read","arguments":{"locator":"work-system/definition/decision/api-response-format"}}}' \
  | ia-mcp-door --root .
```

The second response line carries the result as `structuredContent` (shortened here):

```text
{"jsonrpc":"2.0","id":2,"result":{"content":[…],"structuredContent":{"ok":true,"result":{…,"kind":"record","digest":"dae12679…","body":"Choose a response format for the public API.","certified":false}},"isError":false}}
```

## 🧭 What it does

| Tool | Returns |
| --- | --- |
| `ia_scope` | A scope token, or one narrowed by `phase`, `identities` or `root`. Pass it as `within` to later calls. |
| `ia_context` | Cited procedure cells and applicable governance for a declared phase and primitive. `format: "compact"` summarizes omissions. |
| `ia_select` | Exactly one of the identities you supply; a tie or a missing coordinate refuses. |
| `ia_get` | One admitted record. |
| `ia_records` | The admitted record snapshot. It can be large; `ia_search`, `ia_get` and `ia_traverse` read less. |
| `ia_resolve` | The identity a typed reference resolves to; an unresolved reference says why. |
| `ia_search` | Ranked matches in decoded record text, with statistics computed inside the scope. |
| `ia_traverse` | Relationships followed from start records, with typed filters and optional condition gating. |
| `ia_read` | The body behind a locator (`<identity>`, `<identity>#<phase>/<Primitive>`, `<identity>#<REQ-ID>` or `<path>:<line>`), with the SHA-256 of its UTF-8 bytes and `certified: false`. `includeRuntime: true` reads a record at runtime placement. |
| `ia_next` | One plan's delivery view, as `ia next` prints it: milestones and tasks in prerequisite order, each task's verdict, and `next`, the command for the first task with no declared blocker. |
| `ia_position` | `{body, digest, hostNote}` for a scope key: `seat` (an identity or `{path}`), `shape`, `phase`, `depth` (0 to 2), `budget` (0 to 64) and `word`, plus optional `primitive`. Omitted, primitive is derived from shape; explicit primitive also supplies the default phase. No key part means the repository's `@workspace` at context, orient, depth 0, budget 0. |
| `ia_vocabulary` | The public words and their schemas, from the catalogue shipped with the server. It reads no workspace and takes no scope token. |
| `ia_resolve_intent` | Read-only intent discovery across registered workspaces in `<IA home>/workspace-locations.json` (plus an initialized launch root) and personal aliases in `<IA home>/intent-aliases.json`. Defaults to suggestion-only mode (`autoSelectEnabled: false`), returns `resolved`, `ask`, `none` or `multiple` with up to five visible candidates, grants no authority, and writes no session log or task pin. If `scopeComplete` is `false`, expect `ask` with `step: "scope-incomplete"` and no targets, even for an explicit request. Suggestions are navigation hints. Use `ia workspaces registered` locally, run `ia validate` in the affected workspace, repair it and retry. The door omits unreadable row details. |
| `ia_session` | `{sessionId, root, workspace, kits, lanes, pin?, restore?, unlogged?, briefing}`: the kits found (`bundled`, `installed`, `hosted` or `home`), `restore` with the kits the lock installs that the store lacks and a briefing line that says to run `ia restore`, the lanes `work`, `knowledge` and `delivery`, the task pin last written for the workspace, and a briefing of at most 2,500 characters. It appends a line to `<IA home>/sessions-v1/<sessionId>.jsonl`. `claim: {path, mode}` is recorded as advisory; nothing is fenced. The claim path is relative to the workspace root and stays inside it, at most 1,024 characters counted in Unicode code points as the schema's `maxLength` counts them, else `IA-CORE-USAGE`, checked before the root. Session logs have a storage budget: an event of at most 64 KiB; for one door (the client it serves) at most 256 sessions logged and 4 MiB; for the IA home at most 1,024 logs and 16 MiB, kept by removing the oldest logs not written in the last 24 hours, never one of this door's own sessions (another door's idle log is removed once past the window); the tool is listed with `destructiveHint: true` for that removal. A session whose start cannot fit, or that still finds the sessions folder's lock, `<current sessions folder>/.lock`, held after 5 seconds (another process holds it while it writes a session log), opens without logging its start: `unlogged` carries `IA-CORE-SESSION-LIMIT` or `IA-CORE-SESSION-LOCKED` and the reason (remove the lock if no IA process is running), and the briefing says so. A session log that is not a regular file of the IA home under one name, or that its volume reports no identity (inode) for, refuses `IA-CORE-SESSION-UNSAFE`; on any of these, the logs set aside to make room are put back where their names are still free, and nothing is written. |
| `ia_catalogue` | `{lane, items}` for `lane` (`work`, `knowledge` or `delivery`), optionally narrowed by `word` and `phase`. Each item has a `key` such as `work.brainstorm`, its `display` name (`ia-work:brainstorm`, or `ia-work` for `work.*`), its kit, version, capability and profile, a one-line description and its `state`, `bound` or `installed`. |
| `ia_method` | The method packet for one `key`, exactly as the `ia` plugin's `resolve.mjs` prints it, with the same digest; a refusal is `{error: {code, message, candidates?, key?}}`, such as `IA-CORE-NO-METHOD`. With `task`, it writes the task pin under `<IA home>/work-v1/<project>/<task>/`, `<project>` being `<folder name as a slug>-<key of the workspace's real path>`. An earlier pin under the folder's name alone is read, and carried over on its next update, when it and its history belong to this workspace; any other is left untouched and the packet says so. `subject` is kept only as its SHA-256. |

The first eight tools were introduced in machine-protocol version 1 and `ia_read`, `ia_next` and `ia_position` in version 2. The server uses the latest protocol, version 3, whose `ia_position` schema additionally accepts `primitive`. A runtime Door explicitly serving version 2 still refuses that parameter. The protocol's `report` operation has no tool; run `ia report` from the CLI.

Every result carries its JSON as `structuredContent` and as text. A refusal sets `isError: true`. Door tools return `ok: false` with a top-level `code`; knowledge tools return `{version: 1, ok: false, error: {code, message}}`. Refusals from the three version 2 tools can also carry `next`, the one command to run:

- `ia_read`: `IA-RUNTIME-READ-UNADMITTED` for a locator no admitted record in the scope answers. Through a narrowed token it names nothing outside the scope; through the whole workspace it says what the sources hold there, such as a record whose admission was refused.
- `ia_next`: `IA-RUNTIME-NEXT-SEAT`, `-NO-PLAN`, `-AMBIGUOUS` or `-CYCLE`, with the `plans` or the `cycle` concerned.
- `ia_position`: `IA-RUNTIME-REQUEST-INVALID` for an invalid key or an unknown parameter, such as free text.

The `ia_position` body is a pure function of the key and the admitted records. A scope bound to another phase than the key's is read at the key's, while `ia_read` through that scope reads at its own phase. So `ia_read` refuses a record that the key's phase admits and the scope's does not, with `IA-RUNTIME-READ-UNADMITTED`. For a record whose occurrence changes with the phase, such as an adopted record that an authored override replaces at the key's phase alone, it reads the occurrence in force at the scope's phase, not the one the body names. To read what the body names, call `ia_scope` with `within` set to that scope's token and `phase` set to `body.key.phase`, then pass the token it returns to `ia_read`: issued within the first token, it keeps that token's root and identity narrowing. A scope bound to no phase, such as the initial one when `within` is omitted, also gives the records a body loads after its seat, reserves and applies by word as the key's phase holds them, while `ia_read` through it reads the highest-band occurrence at any phase, which for such a record can be another one: read it the same way, with `within` omitted if you passed none. The `ia_position` description in `tools/list` says the same. The body names no root, token or time, so two agents asking the same key of the same records read the same body and digest. `hostNote` sits beside it and says how fresh the last `ia capture` is.

## ⚖️ What it does not do

- **It never writes a workspace.** The read tools are annotated `readOnlyHint: true`, and the workspace files are unchanged after a session. The method tools write only outside it (each `*-v1` home folder named here is the authoritative one unless its plain folder holds an `authoritative` marker; see the runtime SPEC): the session log and the task pin under the IA home, retained method bytes under its `method-closures-v1`, and a kit's restored read copy under its `kit-roots-v1`. Authoring, validation and capture stay with the CLI (`ia preview`, `ia author`, `ia validate`, `ia capture`).
- **It checks mandates for the method tools and `ia_resolve_intent`.** A method tool acts at the server's `--root` or at a root the IA home's `workspace-locations.json` lists, and only when that workspace's governing mandates admit Observation for its default actor. The read-only discovery tool `ia_resolve_intent` (`readOnlyHint: true`, zero writes, suggestion-only by default) also checks each registered workspace's governing read `@mandate` before indexing and drops unauthorized roots silently so hidden and missing workspaces produce identical answers. The other read tools check no `@mandate`; the CLI's mandate-checked commands, the edit guard and `ia-runner` do. Mandates are cooperative restrictions, not authentication or a sandbox.
- **It grants nothing.** `ia_select` and `ia_context` choose and deliver records; they execute nothing. A read certifies nothing: the digest identifies bytes, not whether they are true.
- **Scope tokens are process-local and can expire.** A token from `ia_scope` lasts at most as long as the server process. Once 4,096 newer scopes are issued or read before it is read again, it refuses with `IA-DB-STALE` (`IA-KB-SCOPE-UNAVAILABLE` from an `ia_kb` tool) and reads nothing. Call `ia_scope` for a new one, with the same narrowing. Calls that omit `within` read the initial boundary, which never expires. Narrowing a token limits what later calls read through it.
- **Bounded transport.** Stdio only, with no network listener. A line over 4 MiB or invalid UTF-8 ends the session, and `tools/list` issues no pagination cursor. `ia_context` and `ia_select` refuse request text over 262,144 UTF-16 code units, or with more than 4,096 mentions, as a tool error that states the limit, and their `text` parameter says so; the session goes on.
- **Bounded reading.** The door reads at most 16 MiB of IA sources, 1 MiB per file and 20,000 files, the editor's budget. A larger workspace does not open: the read tools answer `IA-DB-SOURCE-UNAVAILABLE` naming the file and what to do. When only the 16 MiB total is passed, `ia validate`, which reads up to 64 MiB, still reports the workspace; a file over 1 MiB is refused by `ia validate` too, so split it or move it out of `.ia/src`. A source of an installed distribution is split in that distribution's sources, which is then rebuilt and installed again.

## 📚 Learn more

Five additional read tools—`ia_kb_check`, `ia_kb_search`, `ia_kb_read`, `ia_kb_resolve`, and `ia_kb_traverse`—read selected native records and their bound documents through [the knowledge foundation](../../packages/kb/README.md). They accept an optional `within` issued by this server. The original Door validates membership, and a matching graph revision is required before any body read. A stale, foreign or unsupported narrowed scope refuses; there is no workspace fallback. The complete knowledge-tool result envelope, including both text and structured content, is bounded to 48 KiB; an oversized request id instead receives a JSON-RPC error. Local citations resolve only while current captured bytes still match. These tools create no index or `.kb` directory.

- [SPEC.md](SPEC.md): the package contract
- [LANGUAGE.md](LANGUAGE.md): the packaged summary of the words this release ships
- [`@inventarch/runtime`](../../packages/runtime/README.md): the Door, `MACHINE_PROTOCOL`, positions and delivery views behind these tools
- [CLI guide](../cli/README.md): `ia host`, `ia doctor` and the matching `ia position`, `ia next` and `ia read` commands
- [Architecture reference](../../docs/reference/architecture/README.md)
- [Root README](../../README.md)
