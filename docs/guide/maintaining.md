# Maintaining this repository

> [!TIP]
> **In short**
>
> - Code lives in `packages/` (libraries) and `apps/` (the CLI, MCP server, runner, edit guard, distribution tool and VS Code extension). The vocabulary lives in `.ia/src/`.
> - Every package, app and native system has a colocated `SPEC.md`. Read the nearest one before changing behavior.
> - `pnpm platform:qualify` is the full gate. A change to a public package needs a release note; docs, tooling and workflows do not.

```mermaid
flowchart LR
  E["✏️ Edit source<br/>.ia/src, packages, apps"]:::blue --> G["🔄 Regenerate<br/>pnpm *:generate"]:::purple
  G --> Q["✅ Check<br/>focused checks, then<br/>pnpm platform:qualify"]:::green
  Q --> N["📝 Release note<br/>pnpm release:note<br/>(public packages only)"]:::amber
  N --> PR["🔀 Pull request to main"]:::blue

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

Start with [CONTRIBUTING.md](../../CONTRIBUTING.md) and the [repository contract](../../SPEC.md).

## Repository layout

| Folder | Holds | Start at |
| --- | --- | --- |
| `packages/` | Compiler, graph, compliance, database, knowledge, runtimes and service contracts | [Packages](#packages) |
| `apps/` | CLI, MCP server, runner, edit guard, distribution tooling and VS Code extension | [Apps](#apps) |
| `.ia/src/floor/` | The closed language kernel: domains, predicate pairs and routing vocabulary | [Kernel README](../../.ia/src/floor/README.md) · [contract](../../.ia/src/floor/SPEC.md) |
| `.ia/src/systems/` | The eleven public systems, their schemas and implementations | [Records and vocabulary](records-and-vocabulary.md#the-44-words) |
| `docs/` | This guide, the language and architecture references, and implemented specifications | [Documentation index](../README.md) |
| `examples/` | Authoring examples and executable conformance fixtures | [Public-language examples](../../examples/public-language/README.md) |
| `distributions/` | The optional product-structure distribution | [Distribution README](../../distributions/product-structure/README.md) |
| `releases/`, `tools/` | Release inputs, and the build, generation, documentation and qualification tools | [Release process](../../releases/README.md) |

## Packages

| Package | Role |
| --- | --- |
| [`@inventarch/language`](../../packages/language/SPEC.md) | Parsing, registration, compilation, kernel generation, formatting and single-record editing |
| [`@inventarch/graph`](../../packages/graph/SPEC.md) | Typed graph, identity resolution, queries, revisions and the canonical digest codec |
| [`@inventarch/compliance`](../../packages/compliance/SPEC.md) | Schema checks, contract assessment with supplied evaluators, and explicit refusals |
| [`@inventarch/db`](../../packages/db/SPEC.md) | Workspace readers, scoped views, cache, preview, adoption, check bindings and evidence |
| [`@inventarch/kb`](../../packages/kb/SPEC.md) | Selected knowledge packages, bounded record and document reads, search, relationships and citations |
| [`@inventarch/runtime`](../../packages/runtime/SPEC.md) | Position and delivery views, mandate resolution, host packets and the Door machine protocol |
| [`@inventarch/workspace-runtime`](../../packages/workspace-runtime/SPEC.md) | Capture, adoption, teaching resources, lifecycle, templates, publication, operation binding and host-artifact generation |
| [`@inventarch/service-contracts`](../../packages/service-contracts/SPEC.md) | Browser-safe service wire contracts and structural validation |

Each of the eleven native systems also publishes its own package. Five carry executable implementations: [agent](../../.ia/src/systems/agent-system/SPEC.md), [agent-composition](../../.ia/src/systems/agent-composition-system/SPEC.md), [authoring](../../.ia/src/systems/authoring-system/SPEC.md), [session](../../.ia/src/systems/session-system/SPEC.md) and [template](../../.ia/src/systems/template-system/SPEC.md). In all, 24 npm packages plus the VS Code extension, all Apache-2.0. The [architecture reference](../reference/architecture/README.md) explains which package to use for what.

## Apps

| App | Binary | Role |
| --- | --- | --- |
| [`cli`](../../apps/cli/SPEC.md) | `ia` | Workspace, authoring, position, distribution and host commands, and the machine protocol |
| [`mcp-door`](../../apps/mcp-door/SPEC.md) | `ia-mcp-door` | Local stdio MCP server for one workspace |
| [`runner`](../../apps/runner/SPEC.md) | `ia-runner` | Bounded local execution of an admitted agent profile with a durable journal |
| [`steward-hook`](../../apps/steward-hook/SPEC.md) | | The host edit guard, keyed to the `@mandate` that governs each path, and projection protection |
| [`distribution`](../../apps/distribution/SPEC.md) | `ia-distribution` | Packing, installation, adoption, recovery and host registration |
| [`vscode`](../../apps/vscode/SPEC.md) | | Diagnostics, completion, navigation, highlighting and formatting for `.ia` files |

<details>
<summary>🔍 Show how the packages and apps depend on each other</summary>

```mermaid
flowchart BT
  language["language"]:::gray
  graph_["graph"]:::gray --> language
  compliance["compliance"]:::gray --> graph_
  db["db"]:::blue --> compliance
  runtime["runtime"]:::blue --> db
  wsr["workspace-runtime"]:::blue --> runtime
  kb["kb"]:::blue --> wsr
  hook["steward-hook"]:::purple --> wsr
  dist["distribution<br/>ia-distribution"]:::purple --> wsr & hook
  door["mcp-door<br/>ia-mcp-door"]:::green --> dist & kb
  runner["runner<br/>ia-runner"]:::green --> wsr
  cli["cli<br/>ia"]:::green --> dist & kb
  vscode["vscode<br/>extension"]:::green --> runtime

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

<sub>📎 Source: `@inventarch/*` entries in `dependencies` of each `packages/*/package.json` and `apps/*/package.json`. Only the closest dependency is drawn; for example `cli` also depends on `compliance`, `db`, `runtime` and `workspace-runtime` directly, and several packages also depend on native system packages such as `agent-system` and `session-system`. `service-contracts` has no internal dependencies. `pnpm dependencies:check` enforces the allowed direction.</sub>

</details>

## Build and run from source

Use Node.js `>=22.22.0 <23` and the pnpm version in `packageManager` (`12.23.0`):

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/main.js --version
```

To use that build in another project, put `node /path/to/ia/apps/cli/dist/main.js` where the [getting started guide](getting-started.md) uses `ia`. Workspace packages build with TypeScript 7; root tools and the Nx project graph use TypeScript 6.0.3 for its JavaScript compiler API.

## Checks

All of these are root [package.json](../../package.json) scripts. Run focused checks while you work and `pnpm platform:qualify` before you finish.

| Command | What it checks |
| --- | --- |
| `pnpm build` | Bundled language base, kernel and public vocabulary checks, package builds and host payload |
| `pnpm test` | Builds first, then runs package and repository-tool test suites |
| `pnpm typecheck` | Package and tool TypeScript |
| `pnpm lint` / `pnpm format:check` | Biome lint and formatting |
| `pnpm docs:audit` | Documentation structure, file links and owner `SPEC.md` coverage |
| `pnpm platform:qualify` | Tests, types, static checks, native validation, documentation and emitted-resource qualification |

<details>
<summary>More checks: native records, generated files, installed packages and releases</summary>

| Command | What it checks |
| --- | --- |
| `pnpm native:check` | Native source closure and repository lints |
| `pnpm native:release:check` | Native release selections against the prepared release |
| `pnpm kernel:check` / `pnpm kernel:generate` | Check or regenerate the language kernel |
| `pnpm kb:qualify` / `pnpm conformance:qualify` | Knowledge package and conformance qualification |
| `pnpm public-language:check` | Public schema and reference closure and harness compilation |
| `pnpm compliance:check` / `pnpm systems:check` | Compliance fixtures and local system scenarios |
| `pnpm dependencies:check` | Package dependency direction |
| `pnpm language-compat:check` / `pnpm language-compat:generate` | Check or regenerate the language compatibility index; `build` runs the check |
| `pnpm language:compat-gate` | Classify the language base against the last published one and require a native note bump that fits the class |
| `pnpm language-bases:fetch` | Add a published language base to the ledger from its npm tarball |
| `pnpm tests:inventory` | Test ownership and qualification task coverage |
| `pnpm docs:check --all` | Local link targets across tracked Markdown files |
| `pnpm vocabulary:check` / `pnpm vocabulary:generate` | Check or regenerate the vocabulary catalogue |
| `pnpm authoring:check` / `pnpm authoring:generate` | Check or regenerate authoring resources |
| `pnpm projections:check` / `pnpm projections:generate` | Check or regenerate `CLAUDE.md` (this repository's full position packet) and the `ia-authoring` skills |
| `pnpm public:qualify` | Public records, guides and host artifacts, plus package qualification |
| `pnpm packages:qualify` | Package exports, installed CLI consumers and VSIX packaging |
| `pnpm resources:qualify` / `pnpm projections:qualify` | Emitted resource and projection behavior |
| `pnpm release:note` / `pnpm release:check` / `pnpm release:version` | Add a pending release note, check that changed packages have notes, and compute the next coordinated version |
| `pnpm npm:setup` | Report, and with `--apply` fix, the npm names, trusted publishers and GitHub settings publication needs |
| `pnpm npm:prepare` / `pnpm npm:consumer` / `pnpm npm:plan` | Prepare and check npm release archives; see the [publishing guide](../../tools/distribution/NPM-PUBLISHING.md) |

</details>

## Generated files

[CLAUDE.md](../../CLAUDE.md) (this repository's full position packet, not the short bootstrap `ia host claude --commit` writes for other projects), the vocabulary pages, the authoring resources and the `ia-authoring` skills are generated. Edit the native source under `.ia/src/`, regenerate, and the matching `*:check` command detects drift.

## Release notes

A change to a public package needs a release note: `pnpm release:note --bump patch|minor|major --title "…" --summary "…"`. Repository docs, tooling and workflows do not. `pnpm release:check` runs in CI and names any changed package that still needs one. [releases/README.md](../../releases/README.md) describes the release flow.

## Pull requests

Branch from `main` and keep one concern per change. The `main` ruleset requires the **Emitted platform (ubuntu-latest)** check from the [Public quality](../../.github/workflows/platform-quality.yml) workflow and every review thread resolved. Tie every validation claim to the checks that ran and the environment they exercised.
