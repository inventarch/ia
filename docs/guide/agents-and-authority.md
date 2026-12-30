# Agents and authority

> [!TIP]
> **In short**
>
> - An agent starts from **`ia position`**: the records, rules and mandates for one seat, with a digest.
> - **`ia next`** orders a plan's tasks from declared prerequisites and evidence, not from self-reported status.
> - A **`@mandate`** says which moves an agent may make. IA's commands refuse a move it does not grant, and `ia author` writes only if the file is unchanged since `ia preview`.

```mermaid
flowchart LR
  P["🧭 ia position<br/>where am I?"]:::blue --> N["🗓️ ia next<br/>what is next?"]:::blue
  N --> V["👀 ia preview<br/>what would change?"]:::purple
  V --> A["✍️ ia author --digest<br/>write if unchanged"]:::green
  A --> C["✅ ia validate"]:::green
  M["🔐 @mandate<br/>allowed moves"]:::amber -. checks .-> N & V & A & C

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

## Rules for coding agents

In any IA workspace:

1. **Start with `ia position`.** If a command refuses, run the one command the refusal names. `ia position` is never mandate-checked, so the position a refusal points to always runs.
2. **State intent as a scope key, not free text:** a shape, plus an optional phase, seat (the record you stand at) and word. When a word belongs to another system, run `ia position --seat <that system>` to find its steward.
3. **Write through the governed path:** `ia preview`, then `ia author --digest`, or edit the source and run `ia validate`.
4. **Report what actually ran.** Name each check and where it ran. `not-evaluated` is not a pass, and a declared test is not an executed one.

## `ia position`: where an agent starts

`ia position` returns a **body** for a **scope key**. The body depends only on the key and the admitted records, and comes with a digest, so two agents asking the same question read the same context.

| Key part | Values | Default |
| --- | --- | --- |
| `--seat` | A record identity or a path | The repository's `@workspace` |
| `--shape` | `context`, `governance`, `execution`, `sequence`, `learning` | `context` |
| `--phase` | `orient`, `plan`, `act`, `learn` | From the shape: context → orient, governance and sequence → plan, execution → act, learning → learn |
| `--depth` | 0 to 2 hops | 1, or 0 when no key part is given |
| `--budget` | 0 to 64 records beyond the seat | 16, or 0 when no key part is given |
| `--word` | A word such as `decision` | none |
| `--primitive` | Optional; otherwise derived from the shape | |

<details>
<summary>🔍 Show which shape belongs to which phase</summary>

```mermaid
flowchart LR
  O["🧭 orient<br/><b>context</b><br/>definitions and contracts"]:::blue --> P["🗺️ plan<br/><b>governance</b>: laws, conventions,<br/>checks, mandates<br/><b>sequence</b>: contracts and bindings"]:::purple
  P --> A["⚙️ act<br/><b>execution</b><br/>bindings and templates"]:::green
  A --> L["🌱 learn<br/><b>learning</b><br/>evidence and lineage"]:::amber

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

<sub>📎 Source: the intent-shape table in this repository's generated position packet, `CLAUDE.md` (shape, category, primitive, phase); defaults and ranges from `ia position --help` in IA 3.11.1.</sub>

</details>

## `ia next`: what to do next

`ia next` shows one plan's milestones and tasks in prerequisite order. Each task gets one of three verdicts, **evidenced**, **unblocked** or **blocked**, from its exit evidence and its declared prerequisites (such as a required task or decision). Qualifying exit evidence is a passing `@observation` of the task at its current digest whose `evidence.evaluator` is nonblank and independent of the task's `work.owner` and `work.owner-agent` (close first, then record independent evidence at the closed revision so the digest stays current and the task becomes `ratified`). A required decision counts once it states `decision.choice` (marked `(provisional)` while open); a required task counts once it has qualifying independent exit evidence. The view shows `work.status` as self-declared and never uses it as the basis.

```mermaid
flowchart TD
  T["📝 a @task"]:::blue --> E{"Has current<br/>independent exit evidence?"}:::amber
  E -- yes --> D["✅ evidenced"]:::green
  E -- no --> Q{"Every declared<br/>prerequisite satisfied?"}:::amber
  Q -- yes --> X["▶️ unblocked<br/>no declared blocker"]:::green
  Q -- no --> B["⏳ blocked<br/>names what is missing"]:::red

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef red fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

The view ends with the `ia position` command for the first task with no declared blocker. An `@observation` is a record too, and `ia next` names it and its evaluator when one was recorded. Self-attributed or unverified evidence is still reported, but never satisfies a task verdict, prerequisite, milestone satisfaction or ratification. With several `@plan` records, pass `--seat <plan>`.

<sub>📎 Source: the verdict rule in `packages/runtime/src/next.ts` (`evidenced`, `unblocked`, `blocked`); `ia next` output in IA 3.11.1 for the [getting started](getting-started.md#5-plan-work-and-ask-what-comes-next) plan.</sub>

## Mandates: who may do what

An `@agent` is a participant. A `@mandate` binds one participant to a set of **moves** in a set of workspaces. The starter mandate `ia init` writes grants all five moves in your workspace.

| Command | Move it needs |
| --- | --- |
| `ia read`, `ia next` | Observation |
| `ia validate`, `ia preview` | Verification |
| `ia author` | Synthesis |
| `ia capture`, `ia project`, a workspace `ia host --apply` | Execution |
| `ia kb` subcommands | Observation, Verification or Execution, by subcommand |
| `ia position` | none, never checked |
| (no CLI command today) | Delegation, reserved for re-seating |

`--actor <agent>` names which authored participant is acting; the default is the workspace's steward, or its one participant. A `@mandate` that fails admission, including one with `authority.moves []`, closes every checked command.

<details>
<summary>🔍 Show what a mandate can say</summary>

```mermaid
flowchart LR
  MA["🔐 @mandate"]:::amber --> P["authority.participant<br/>the @agent it binds"]
  MA --> MV["authority.moves<br/>Observation, Verification,<br/>Synthesis, Delegation, Execution"]
  MA --> SC["authority.scope<br/>the @workspace records it applies in"]
  MA --> WD["authority.words / excluded-words<br/>what it may or may not author"]
  MA --> CV["authority.covers<br/>path selections"]
  MA --> LIM["execution.limit-*<br/>steps, model calls, tokens,<br/>bytes, duration, depth ..."]

  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

Every authority field is optional, and leaving one out removes that limit: a mandate with no `authority.moves` grants all five moves. An empty list, `authority.moves []`, closes every checked command.

<sub>📎 Source: "absent, it allows every move" in `packages/runtime/src/mandate-modes.ts`; the mandate schema, `.ia/src/systems/agent-system/schemas/mandate.schema.ia`; command-to-move mapping from `GATED_MODES` in `apps/cli/src/profile.ts` and `MODE_MOVES` in `packages/runtime/src/mandate-modes.ts`; `host --apply` gating from `hostMode` in the same file (a plan, `--remove` and `--user` are not checked).</sub>

</details>

> [!WARNING]
> Mandates are cooperative rules for IA's tools and the generated edit guard. They are **not** authentication or a sandbox: anyone who can edit `.ia/src` can change them, and a mandate never grants a host permission.

## The governed write path

```mermaid
sequenceDiagram
  participant Agent
  participant CLI as ia
  participant File as .ia/src/decision.ia

  Agent->>CLI: ia preview decision api-response-format ...
  CLI->>File: read current bytes
  CLI-->>Agent: candidate, findings, sha256 of the file
  Note over Agent: writes nothing yet
  Agent->>CLI: ia author ... --digest sha256
  CLI->>File: digest still matches?
  alt unchanged
    CLI->>File: write record with an authored-by line
    CLI-->>Agent: run ia validate
  else changed since the preview
    CLI-->>Agent: refuse with IA-CLI-EDIT-STALE, preview again
  end
```

<sub>📎 Source: `apps/cli/src/preview.ts` and `apps/cli/src/author.ts`; `IA-CLI-EDIT-STALE` is raised in `author.ts`.</sub>

`ia author` refuses changes to authority-bearing words: `workspace`, `agent`, `mandate`, `system`, `schema`, `agent-profile` and `hook`. Change those by editing the source as an owner, then run `ia validate`.

<sub>📎 Source: `ADMINISTRATIVE_WORDS` in `apps/cli/src/profile.ts`.</sub>
