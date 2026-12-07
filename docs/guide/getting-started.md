# Getting started

> [!TIP]
> **In short**
>
> - Install the CLI, run `ia init` to create `.ia/`, then write records with `ia preview` and `ia author`.
> - `ia validate` checks them; `ia next` orders a plan's tasks from what they require.
> - Connecting an agent host and the VS Code extension are optional extras.

```mermaid
flowchart LR
  I["📥 Install<br/>npm i -g @inventarch/cli"]:::blue --> N["🏗️ ia init<br/>creates .ia/"]:::purple
  N --> W["✍️ ia preview → ia author<br/>first record"]:::purple
  W --> C["✅ ia validate<br/>Admitted, 0 errors"]:::green
  C --> P["🗓️ ia next<br/>task order"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

Every command and output on this page was run with IA 3.11.1. Output is shortened where marked.

## 1. Install the CLI

Use **Node.js `>=22.22.0 <23`**. A global install makes `ia` available in every project, including ones without a `package.json`:

```sh
npm install --global @inventarch/cli
ia --version
```

<details>
<summary>Prefer a project-local install for a JavaScript or TypeScript repository?</summary>

Install it as a pinned development dependency so your team shares one version:

```sh
npm install --save-dev --save-exact @inventarch/cli
npx ia --version
```

Use `npx ia` wherever this page uses `ia`, and commit `package.json` and the lockfile. With pnpm: `pnpm add --save-dev --save-exact @inventarch/cli` and `pnpm exec ia`.

</details>

To run IA from a source checkout instead, build it as [Maintaining this repository](maintaining.md#build-and-run-from-source) shows.

## 2. Initialize your project

Preview first, then apply:

```sh
cd path/to/your-project
ia init . --id local/my-project --host none
ia init . --id local/my-project --host none --apply --yes
```

Pick your own `local/my-project`; its last part names the workspace. The first command writes nothing. The second installs the language bundled with the CLI, writes three starter records and captures the workspace:

```text
.ia/
├── .gitignore               # keeps work/ and distributions/ out of version control
├── distributions.lock.json  # direct requests and the versions they resolved to
├── release.json             # the release descriptor
├── distributions/           # install state, store and generations (ignored)
├── work/snapshot/           # the capture (ignored)
└── src/
    └── workspace.ia         # @workspace my-project, @agent my-project, @mandate my-project-mandate
```

```mermaid
flowchart LR
  WS["🗂️ @workspace my-project<br/>composes the 11 public systems"]:::purple
  AG["🤖 @agent my-project<br/>the IDE agent, any vendor"]:::blue
  MA["🔐 @mandate my-project-mandate<br/>5 moves in this workspace"]:::green
  WS -- steward --> AG
  MA -- participant --> AG
  MA -- scope --> WS

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

The mandate grants Observation, Verification, Synthesis, Delegation and Execution, and claims no host permission. Commit `.ia/src/`, `.ia/.gitignore`, `.ia/release.json` and `.ia/distributions.lock.json`; each clone rebuilds the ignored folders. Keep your own `.ia` files anywhere under `.ia/src/` except `.ia/src/floor/` and `.ia/src/systems/`.

<details>
<summary>Other ways to initialize</summary>

- **New folder:** `ia init my-project --host none --apply --yes` from its parent.
- **Your own vocabulary:** add `--system` to also write a local `@system`, its steward and stewardship mandate, and a `@distribution`, so `ia pack` can release it.
- **From a plugin:** `ia init <directory> --from <plugin-directory>` lowers a Claude, Codex or Grok plugin into a kit workspace.
- **Old starter layout:** `ia init . --migrate`, then `ia init . --migrate --apply --yes`, rewrites a 1.1.0 starter workspace.
- **Register a host at the same time:** `--host claude`, `codex`, `gemini` or `antigravity`.

<sub>📎 Source: `ia init` options in `apps/cli/src/commands.ts`.</sub>

</details>

## 3. Author your first record

Ask IA what a word needs, then preview a record:

```sh
ia preview decision

ia preview decision api-response-format \
  "meaning.says=Choose a response format for the public API." \
  "work.title=API response format" \
  "work.status=made" \
  "decision.question=Which response format will clients consume?" \
  "decision.choice=JSON" \
  "decision.rationale=Our clients already use JSON."
```

The first prints the word's sections, fields, allowed values and default file (`.ia/src/decision.ia`). The second writes nothing. It shows the record, any findings and the target file's current `sha256`. When it says **Clean candidate**, run `ia author` with the same arguments plus `--digest <sha256>`. `ia author` writes only if the file still has that digest, and adds one attribution line:

```ia
#! ia 1.0

# authored-by @agent my-project under @mandate my-project-mandate at 455ceec3…
@decision api-response-format
  meaning
    says "Choose a response format for the public API."
  work
    title "API response format"
    status made
  decision
    question "Which response format will clients consume?"
    choice "JSON"
    rationale "Our clients already use JSON."
```

You can also write `.ia` files by hand; `ia validate` checks them the same way. `ia preview --set` and `ia preview --relate` preview a change to one field or one relationship of an existing record. [Agents and authority](agents-and-authority.md#the-governed-write-path) shows the write path in detail.

## 4. Check it

```sh
ia validate
ia inspect --path .ia/src/decision.ia
ia read work-system/definition/decision/api-response-format
ia vocabulary decision --schema
```

`ia validate` should print **Admitted** with **0 errors**. A new workspace also shows two `IA-COMP-NOT-EVALUATED` warnings, `COMP-KERNEL` and `COMP-FIXTURES`, because no verification evidence was supplied. That is neither a pass nor a failure ([What a result means](results-and-evidence.md)).

Try a mistake: change `status made` to `status finished` and validate again. IA refuses with `IA-COMP-FIELD-VALUE` at `work.status`, because a decision's status is one of `open`, `made`, `superseded` or `withdrawn`. Put `made` back.

`inspect` shows the admitted record and its edges, `read` prints the record's body text (its `meaning.says`) with its digest, and `vocabulary` shows a word's fields and allowed values.

## 5. Plan work and ask what comes next

Add `.ia/src/work.ia`:

```ia
#! ia 1.0

@plan public-api
  meaning
    says "Ship the first version of the public API."
  work
    title "Public API v1"
    status open

@milestone api-contract
  meaning
    says "The API contract is agreed and documented."
  work
    title "API contract agreed"
    status open
    plan @plan public-api
    exit "The response schema is documented and reviewed."
  relationships
    requires @decision api-response-format

@task write-schema
  meaning
    says "Write the JSON response schema."
  work
    title "Write the response schema"
    status open
    milestone @milestone api-contract

@task review-schema
  meaning
    says "Review the response schema with a client team."
  work
    title "Review the response schema"
    status open
    milestone @milestone api-contract
  relationships
    requires @task write-schema
```

```mermaid
flowchart LR
  P["🗺️ @plan public-api"]:::purple -- contains --> M["🏁 @milestone api-contract"]:::purple
  M -- requires --> D["✅ @decision api-response-format<br/>choice made"]:::green
  M -- contains --> T1["📝 @task write-schema<br/>next: no blocker"]:::blue
  M -- contains --> T2["⏳ @task review-schema<br/>blocked"]:::amber
  T2 -- requires --> T1

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

Each task also inherits its milestone's requirements, so both tasks require the decision. Then run `ia next` (shortened; `…` marks omitted lines):

```text
Plan  work-system/definition/plan/public-api      revision …

  •  0 of 2 tasks have exit evidence; next:
     work-system/definition/task/write-schema, with no declared blocker

Milestones
  ▲  work-system/definition/milestone/api-contract
     not satisfied: exit evidence missing for 2 of 2 tasks
     status open (self-declared)

Tasks
  •  work-system/definition/task/write-schema
     no declared blocker
     status open (self-declared)
     …

  ▲  work-system/definition/task/review-schema
     blocked (task work-system/definition/task/write-schema: no exit evidence)
     …

→  Run
   "ia position --seat work-system/definition/task/write-schema --shape sequence"
   for the position of work-system/definition/task/write-schema, the next task
   with no declared blocker.
```

`ia next` works out each verdict from declared prerequisites and exit evidence. It shows `work.status` but never uses it. [Agents and authority](agents-and-authority.md#ia-next-what-to-do-next) explains how.

## 6. Connect your agent host (optional)

Preview, then rerun with `--apply --yes`:

```sh
ia host claude
ia host claude --apply --yes
```

`codex`, `gemini` and `antigravity` work the same way. These files are machine-local; to let a fresh clone or a cloud agent reach IA, commit what `ia host <host> --commit` writes instead. [Hosts and the MCP server](hosts-and-tools.md) lists what each host gets.

## 7. Add the VS Code extension (optional)

1. Download `inventarch-ia-<version>.vsix` from the [latest release](https://github.com/inventarch/ia/releases/latest).
2. In **VS Code 1.138.0 or later**, run **Extensions: Install from VSIX…** and pick the file.
3. Open `.ia/src/decision.ia`. You get completion, hover, navigation, references, formatting and diagnostics in the Problems panel.

It analyzes files locally, with no account or hosted service. See the [extension guide](../../apps/vscode/README.md).

## What next?

- [Records and vocabulary](records-and-vocabulary.md#what-can-i-write-next) lists which words capture which kind of project knowledge.
- [Commands](commands.md) lists every command.
