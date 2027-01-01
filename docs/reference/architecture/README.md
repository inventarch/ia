# IA architecture and ownership

[![Public quality](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml/badge.svg?branch=main)](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-green)](../../../LICENSE)

> [!TIP]
> **In short**
>
> - IA keeps three things apart: **declarations** in `.ia` files, the **toolchain** that reads them, and **host implementations** that execute work.
> - Six library packages stack from `language` up to `workspace-runtime`; `kb` builds on them and `service-contracts` stands apart. The CLI, MCP server, runner and edit guard are built on top.
> - A record never installs or authorizes anything. Stewards own meaning; mandates and hooks are cooperative, and the host owns authentication.

```mermaid
flowchart LR
  D["📄 Declarations<br/>.ia records"]:::blue --> T["⚙️ Toolchain<br/>packages + ia CLI"]:::purple
  T --> H["🖥️ Host implementations<br/>execute work"]:::green
  T -. "reads, never executes" .-> D

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

A record's owning system comes from its word's registration. Its source folder decides capture and release membership. An npm package can carry native declarations, executable code, or both. Each package's colocated `SPEC.md` defines its behavior, and the [package reference](../packages/README.md) indexes every package's guide and contract.

| | Section | Read it to learn |
| :-: | --- | --- |
| 📦 | [Which package to use](#which-package-to-use) | The library packages, their entry points and how they stack |
| 🧬 | [Native systems and executable owners](#native-systems-and-executable-owners) | Which systems ship code and which are declarations only |
| 🪪 | [When to consult a steward](#when-to-consult-a-steward) | Who owns a word's meaning |
| 🛡️ | [Hooks, laws and actual enforcement](#hooks-laws-and-actual-enforcement) | What is enforced, by whom, and what is only declared |
| 🗂️ | [Source and release boundaries](#source-and-release-boundaries) | What a workspace captures and what a distribution ships |

## Which package to use

| Package | Use it for | Public entry points |
| --- | --- | --- |
| 🔤 [`@inventarch/language`](../../../packages/language/README.md) | Parse, scan, register, compile and format IA text; inspect identities and the language floor; edit one record in place. | Root; `./editor` |
| 🕸️ [`@inventarch/graph`](../../../packages/graph/README.md) | Resolve admitted identities and references; traverse relationships; inspect claims, conditions and record digests. | Root |
| ✅ [`@inventarch/compliance`](../../../packages/compliance/README.md) | Run structural checks; evaluate adopted contracts with supplied evaluators; resolve obligations and qualify evidence receipts. | Root |
| 🗄️ [`@inventarch/db`](../../../packages/db/README.md) | Discover source trees; open scoped read handles; inspect admission, membership and snapshots; preview changes; bind checks and read or write evidence. | Root; `./editor`, `./distribution`, `./descriptors` |
| 🧭 [`@inventarch/runtime`](../../../packages/runtime/README.md) | Read records, deliver position and plan views, resolve mandates, render host packets and serve the Door protocol. | Root; `./editor`, `./authoring`, `./authoring-execution`, `./entry`, `./method` |
| 🏗️ [`@inventarch/workspace-runtime`](../../../packages/workspace-runtime/README.md) | Capture and adopt workspaces; resolve teaching resources, lifecycle, templates and publication; join execution bindings with installed implementations. | Root and twenty subpaths, such as `./corpus`, `./bind`, `./projections` and `./templates`; its README lists each |
| 🌐 [`@inventarch/service-contracts`](../../../packages/service-contracts/README.md) | Validate service request and response shapes, including sources, tenancy, sessions, source application, marketplace and installation. | Root; `./sources`, `./tenancy`, `./session-lifecycle`, `./source-apply`, `./marketplace`, `./installation` |
| 📚 [`@inventarch/kb`](../../../packages/kb/README.md) | Select committed knowledge; validate graph/resource closure; read and search immutable document views with citations. | Root; `./legacy`, `./protocol` |

```mermaid
flowchart BT
  language["🔤 language"]:::gray
  graph_["🕸️ graph"]:::gray --> language
  compliance["✅ compliance"]:::gray --> graph_
  db["🗄️ db"]:::blue --> compliance
  runtime["🧭 runtime"]:::blue --> db
  wsr["🏗️ workspace-runtime"]:::blue --> runtime
  session["📜 session-system"]:::amber --> graph_
  agent["🪪 agent-system"]:::amber --> session
  authoring["✍️ authoring-system"]:::amber --> runtime
  template["🧩 template-system"]:::amber --> runtime
  wsr --> agent & authoring & template & session
  composition["🧠 agent-composition-system"]:::amber --> wsr
  kb["📚 kb"]:::blue --> wsr
  sc["🌐 service-contracts<br/>Zod only"]:::green

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

<sub>📎 Source: `@inventarch/*` dependencies in each `packages/*/package.json` and `.ia/src/systems/*/package.json`. Each arrow points at the closest dependency; many packages also import earlier layers directly. Amber boxes are the executable native system packages.</sub>

- ➡️ The main direction is `language → graph → compliance → db → runtime → workspace-runtime`: each package consumes the mechanisms to its left.
- 🧬 The executable native packages sit inside this stack: `session-system` builds on `graph`, `agent-system` on `session-system`, `authoring-system` and `template-system` on `runtime`; `workspace-runtime` imports those four, and `agent-composition-system` builds on `workspace-runtime`.
- 🌐 `service-contracts` stands apart: it depends only on Zod and is browser-safe. Its schemas validate message shape; an application host supplies authentication, authorization, disclosure and native execution.

### The apps

| App | Built on | Role |
| --- | --- | --- |
| ⌨️ `ia` ([`@inventarch/cli`](../../../apps/cli/README.md)) | `db`, `runtime`, `workspace-runtime`, `compliance`, `distribution`, `kb` | Authors, validates, reads and positions; plans and applies workspace, distribution and host effects; serves the machine protocol |
| 🛰️ `ia-mcp-door` ([`@inventarch/mcp-door`](../../../apps/mcp-door/README.md)) | `runtime`, `kb`, `distribution` | Serves scoped runtime and knowledge reads over stdio, plus three method tools |
| 🧩 [VS Code extension](../../../apps/vscode/README.md) | `runtime` | Uses the runtime editor surface |
| 📦 `ia-distribution` ([`@inventarch/distribution`](../../../apps/distribution/README.md)) | `db`, `graph`, `language`, `workspace-runtime`, `authoring-system` and the steward hook | Packs, installs, adopts, restores and recovers archives with the `db` distribution contracts, and registers hosts and their edit-guard groups |
| 🏃 `ia-runner` ([`@inventarch/runner`](../../../apps/runner/README.md)) | `db`, `runtime`, `workspace-runtime` and the executable systems | Runs one admitted agent profile with a durable journal |
| 🛡️ [Steward hook](../../../apps/steward-hook/README.md) | `db`, `runtime`, `workspace-runtime` | The host edit guard |

- The CLI's frozen machine-protocol operations (`ia scope`, `context`, `select`, `get`, `records`, `resolve`, `search`, `traverse` and `report`) and the read tools `ia-mcp-door` serves are the same runtime `Door` operations, which `MACHINE_PROTOCOL` in `@inventarch/runtime` describes once.
- Use package entry points rather than the `./internal/*` subpaths. Those are published for specific toolchain consumers, such as the CLI's use of `@inventarch/workspace-runtime/internal/generate`.

### Read a workspace

This script reads the [getting started](../../guide/getting-started.md) project: the position for one task and the delivery view of its plan. Save it as `read-workspace.mjs` and run it from the project root with `@inventarch/db` and `@inventarch/runtime` installed:

```js
import { open } from '@inventarch/db';
import { deliveryView, position } from '@inventarch/runtime';

const workspace = open('.', { cache: false });
try {
  const scope = workspace.resolveScope();
  const context = position(workspace, scope.token, {
    seat: 'work-system/definition/task/write-schema',
    shape: 'sequence',
  });
  const delivery = deliveryView(workspace, scope.token, 'work-system/definition/plan/public-api');
  console.log(context.digest, delivery.ok);
} finally {
  workspace.close();
}
```

- `position` returns the body, its digest and the host note; `deliveryView` returns the plan's milestones and tasks with their verdicts. Both are reads: they execute no task.
- With `cache: false` the script writes nothing. Without it, `open` keeps a disposable graph cache at `.ia/.iadb/graph.json`.
- `open` admits checks strictly by default. `ia validate`, `ia-distribution validate`, `ia preview`, `ia author` and the source-protection row of `ia doctor` admit them structurally, so a `@check` naming an evaluator that is not built in stays readable; pass `checks: 'structural'` to read as they do.
- For syntax only, use `parse`, `scan` or `format` from `@inventarch/language`. For admission, open a database handle: parsing one file cannot resolve references across files.

## Native systems and executable owners

Five systems ship executable code. The other six are declarations only, and another package reads them.

| Native system | Owned words | Executable package behavior |
| --- | --- | --- |
| 🪪 agent-system | agent, mandate | `Engine`, action parsing and validation, execution manifest digests |
| 📜 session-system | run | Journal store, replay and reducer, in-memory and SQLite backends |
| ✍️ authoring-system | authoring-guide, operation | Validate and format drafts |
| 🧠 agent-composition-system | voice, capability, agent-profile, harness, execution-binding | `compileHarness` and `executionManifest`; captured-source read and draft tool adapters; the task-capture contract |
| 🧩 template-system | template | Validate and render scalar and structured templates |
| ✅ compliance-system | contract, check, case | Declarations only; `@inventarch/compliance` evaluates them |
| ⚖️ governance-system | law, principle, convention, playbook | Declarations only; position delivery selects them |
| 🪝 hook-authoring-system | hook | Declarations only; `ia host claude` registers edit guards from them |
| 🌱 learning-system | observation, improvement | Declarations only; `ia validate` writes check evidence as `@observation` records |
| 📋 work-system | plan, milestone, task, decision, spec | Declarations only; `ia next` and the runtime delivery view read them |
| 🗂️ workspace-system | workspace, distribution, work-kind | Declarations only; capture and packing read workspaces and distributions |

- 📁 Each system's `README.md` and `SPEC.md` live in its folder under `.ia/src/systems/`, and the [language floor](../../../.ia/src/floor/README.md) supplies the closed kernel every system builds on.
- 📦 The six declaration-only packages export `./native.ia.tgz` and `./system-package.json`. The five executable owners export JavaScript APIs and ship their native payload beside them.
- 🔀 Native dependencies (`requires` in `system.ia`) and npm dependencies are separate graphs. Release packaging adds the npm dependency that each native requirement implies, so a source package manifest alone does not determine the published dependency graph.

<details>
<summary>🏗️ What workspace-runtime also owns</summary>

- **Host artifacts.** `ia project`, `ia host` and `ia doctor` render agents and skills through its generation subpath, and `ia host` also registers the hook groups it generates; once it has, `ia project` keeps those groups in step with the authored `@hook` records.
- **Plugins.** It renders the host plugin a product `@distribution` describes for `ia project --product plugin`, and lowers an existing plugin into records for `ia init --from`.
- **The execution-binding join.** `ia validate` and `ia-runner` join each `@execution-binding` with the installed implementation catalog through `./bind`, which loads and executes nothing: a bound result says an implementation is installed, not that it ran.

</details>

> [!NOTE]
> Importing `Engine` from `@inventarch/agent-system` or `compileHarness` from `@inventarch/agent-composition-system` gives you implementations, not authority. An `Engine` runs only with a host-supplied manifest, session store, model and operation adapters, context and evaluation callbacks, manifest verification, and an `authorize` callback for the acting principal. A record naming an implementation never installs it or grants its effects.

## When to consult a steward

Every system names a local steward accountable for its vocabulary, canonical schemas, relationship consent and direct system dependencies. Reach a system and its steward with:

```sh
ia position --seat floor/definition/system/work-system
```

```mermaid
flowchart TD
  Q{"What are you changing?"}:::amber
  Q -- "a word's meaning, fields,<br/>registration, relationships<br/>or dependencies" --> S["🪪 Consult the system's steward"]:::purple
  Q -- "an ordinary record<br/>such as a task or decision" --> N["✍️ Just write it<br/>no steward needed"]:::green

  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

- A task may name a steward as its owner; that is the task author's choice. Stewardship does not make the steward the writer of every record of its words.
- The steward identity is readable ownership metadata. It spawns no agent, authenticates no writer and grants no host permission.
- Admission requires exactly one local steward per system whose `governance.applies` covers every word the system registers (`IA-COMP-STEWARD-MISSING`). A host that enforces writer identity must bind and authenticate that identity itself.

## Hooks, laws and actual enforcement

```mermaid
flowchart LR
  subgraph Declared["📝 Declared only"]
    L["⚖️ @law · @principle<br/>@convention · @playbook"]:::amber
    HK["🪝 @hook"]:::amber
    MA["🔐 @mandate"]:::amber
  end
  subgraph Enforced["🛡️ Enforced"]
    CLI["⌨️ CLI mandate checks"]:::green
    G["🛡️ Generated edit guard"]:::green
    EV["🧪 Bound evaluators"]:::green
  end
  HK -- "ia host claude registers" --> G
  MA -- "read, next, validate,<br/>preview, author, capture ..." --> CLI
  MA -- "judged per path" --> G
  L -- "only through an evaluator<br/>or a host boundary" --> EV

  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

### Hooks

- A `@hook` declares an event, tools, paths and a message; a host adapter registers it.
- `ia host claude` writes agents generated from `@agent-profile` records, skills generated from playbooks, and one PreToolUse guard group per authored `@hook` that selects `Write`, `Edit` or `MultiEdit` with at least one path and a message. The guard judges those edits against the `@mandate` that governs each path.
- A `@hook` with another event, no path or no message, or past the 64th, is listed as unsupported in the projection receipt.
- `ia host codex` writes skills and the position packet and reports generated agents and hooks as unsupported.
- `ia host` registers no per-system steward guard; applying the projection retires one that an earlier release registered.
- Before claiming a hook is active, check its host registration and receipt with `ia doctor`.

### Laws and guidance

`@law`, `@principle`, `@convention` and `@playbook` records carry guidance. Position delivery reserves applicable blocking guidance outside its budget and selects procedure cells. Admission checks shapes and relationships; it does not establish that a rule's prose is true or that a filesystem action obeyed it. Machine enforcement needs a selected evaluator or a host boundary with observable evidence, and a contract requirement with no available evaluator stays `not-evaluated`.

### Mandate checks in the CLI

| Commands | Move the mandate must grant |
| --- | --- |
| 👀 `ia read`, `ia next`, `ia kb search/read/resolve/traverse` | Observation |
| ✅ `ia validate`, `ia preview`, `ia kb check` and `ia kb pack` preview | Verification |
| ✍️ `ia author` | Synthesis |
| ⚙️ `ia capture`, `ia project`, `ia kb pack --apply`, and `ia host --apply` for a workspace | Execution |
| 🔀 (no CLI command today) | Delegation, reserved for re-seating |
| 🆓 Every other command, including `ia position`, `ia inspect`, `ia init`, an `ia host` plan, `--remove` or `--user`, and the machine protocol | None: never checked, so the command a refusal names always runs |

- `--actor <agent>` names the acting participant; by default it is the workspace steward or its one participant.
- `ia preview` and `ia author` also check the record's word and the target path. A refusal is `IA-RUNTIME-MANDATE-MOVE` or `IA-RUNTIME-MANDATE-WORD`.
- `ia author` also refuses the administrative words `workspace`, `agent`, `mandate`, `system`, `schema`, `agent-profile` and `hook` with `IA-CLI-EDIT-AUTHORITY`.

<details>
<summary>🛡️ What the generated edit guard judges</summary>

- It refuses an edit a `@hook` selects when a `@mandate` governs the path and none grants the acting agent Synthesis.
- For a `.ia` file under `.ia/src/`, it checks the resulting record headers (`@<word> <name>` lines) that an edit creates or rewrites against `authority.words` and `authority.excluded-words`. Replacing only `@task` with `@decision` checks `decision`. Changing just a field still requires Synthesis and leaves the header untouched. If a word limit applies and the guard cannot reconstruct the edit, it refuses with `IA-HOOK-INPUT-INVALID`.
- It does not judge execution limits; `ia preview` and `ia author` judge the word of the record they target.

</details>

> [!WARNING]
> Mandates are cooperative restrictions, not authentication or a sandbox. Naming an actor is a local declaration, and the host still owns authentication and filesystem permissions.

<details>
<summary>📋 This repository's own policy records</summary>

This repository's [policy records](../../../.ia/src/records/repository-policy.ia) declare a release-selection `@law` and an architecture `@contract` with its `@check` and success and refusal `@case` records. `pnpm native:check` runs the repository lints that enforce them: work and example placement (`IA-NATIVE-WORK-PLACEMENT`, `IA-NATIVE-EXAMPLE-PLACEMENT`, `IA-NATIVE-RELEASE-WORK-PLACEMENT`), and version and package-count literals in active release work (`IA-NATIVE-RELEASE-VERSION-LITERAL`, `IA-NATIVE-RELEASE-COUNT-LITERAL`). The `@check` binds the built-in `COMP-COVERAGE` evaluator, so `ia validate` establishes that the requirements have declared cases, not that the lints ran. A fixed version in an immutable historical record is evidence; current release inputs decide prospective releases. The repository participant holds all five moves.

</details>

## Source and release boundaries

```mermaid
flowchart LR
  subgraph Src[".ia/src/"]
    SYSF["🏛️ systems/NAME/<br/>vocabulary, schemas, teaching"]:::purple
    RECF["📋 records/<br/>this repository's work"]:::blue
    RELF["🗜️ releases/NAME.ia<br/>release controls"]:::amber
  end
  EX["🧪 examples/public-language<br/>outside discovery"]:::gray
  SYSF -- "@distribution selects" --> PKG["📦 archive<br/>exact closure"]:::green
  RELF --> PKG

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

- 🏛️ **Systems.** `.ia/src/systems/<system>/` holds each public system's canonical vocabulary, schemas, teaching guidance and implemented operation contracts.
- 📋 **Repository work.** Plans, tasks and decisions live under `.ia/src/records/`, outside those trees; `pnpm native:check` refuses them inside (`IA-NATIVE-WORK-PLACEMENT`). A record keeps its identity when its file moves, because the word's registration owns it.
- 🧪 **Examples.** Neutral examples live under [`examples/public-language`](../../../examples/public-language/README.md), outside the live discovery tree. `publicLanguageInputs` in `tools/native/public-language.ts` selects them from the manifest and maps them to stable native paths for conformance and teaching; `tools/native/public-fixture.ts` materializes that corpus for tests. Fixture-only release selectors stay under `examples/public-language/fixtures`.
- 🗂️ **Workspaces.** `composition.sources` decides which source roots a workspace captures; `composition.systems` names its vocabulary owners. Composing a system does not capture every record that uses its words. By default, declare a source root in one `@workspace`. Several workspaces may declare the same root when its records are shared by design: each record under that root is a member of every declarer, and a path under it seats at none of them, so its location lists the declarers instead (D02b in [`packages/db/SPEC.md`](../../../packages/db/SPEC.md)).
- 🗜️ **Distributions.** A `@distribution` selects native release roots. Packing expands the selected system folders and resolves their dependencies; the archive's bytes and manifest carry the exact closure. Root release-control sources at `.ia/src/releases/<distribution-name>.ia` contain exactly their distribution declaration and its system roots, and archive verification enforces that profile. Keep repository work, examples and release controls outside vocabulary payloads, so adopters receive language definitions rather than this repository's tasks.

### Systems, kits and pins

- A **system** (`@system` and its `@schema` records) defines vocabulary: what a word represents, its required shape and how it binds to the Engine or application code.
- A **kit** can package systems and methods; a **workspace** composes systems and binds methods.
- Locally authored definitions need no external pin. An adopted distribution or source-only workspace records its exact version or revision and applicable digests. With those definitions, dependencies and a compatible local verifier present, the workspace can verify and validate them offline.
- The [language registry contract (L21–L22)](../../../packages/language/SPEC.md#5-schema-dialect-and-registry-join) reserves the floor words. For other registered words, a unique provider in the highest applicable authority band wins, lower-band providers may be shadowed, and a tie at the highest band blocks the word without falling back. Pins make inputs reproducible; they do not override this rule or ensure two accounts use the same spelling with the same meaning.
- Public starter methods can be installed locally. For a proprietary hosted kit, the custody model keeps method bodies on the service and calls for locally pinned required system definitions and a lightweight routing contract (when to call the kit and its expected inputs and outputs). That boundary is not proof that [a hosted path is available](../hosted-service/README.md#status).

### Upgrading from 2.x

The current CLI reads a compatible lock written by a 2.x CLI without rewriting it. Its first applied `init`, `install` or `update` moves the lock to a newer distribution engine that the 2.x CLI cannot read, and each archive's minimum engine requirement still applies; `ia remove` keeps the existing engine marker. The [distribution guide](../../../apps/distribution/README.md#distribution-engine-compatibility) covers the refusals, backups and the return to 2.x.

## Learn more

The [language guide](../language/README.md), [package reference](../packages/README.md), [public examples](../../../examples/public-language/README.md), [runtime contract](../../../packages/runtime/SPEC.md), [database contract](../../../packages/db/SPEC.md), [workspace runtime contract](../../../packages/workspace-runtime/SPEC.md) and [npm publishing guide](../../../tools/distribution/NPM-PUBLISHING.md) have the detailed contracts.
