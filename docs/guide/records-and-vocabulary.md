# Records and vocabulary

> [!TIP]
> **In short**
>
> - A **record** is one `@word name` block in a `.ia` file under `.ia/src/`.
> - The **word** picks the record's schema and the **system** that owns it. There are 45 public words.
> - `ia validate` checks every field against the schema and resolves every `@word name` reference.

```mermaid
flowchart LR
  R["✍️ @decision api-response-format"]:::blue --> W["📖 word: decision"]:::purple
  W --> S["🏛️ owner: work-system<br/>schema: decision"]:::purple
  S --> I["🆔 work-system/definition/<br/>decision/api-response-format"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

## Anatomy of a record

```ia
#! ia 1.0

@decision api-response-format
  meaning
    says "Choose a response format for the public API."
  work
    title "API response format"
    status made
  decision
    question "Which response format will clients consume?"
    choice "JSON"
  relationships
    supersedes @decision older-format
```

| Part | Example | What it does |
| --- | --- | --- |
| File header | `#! ia 1.0` | The language version of the file |
| Word and name | `@decision api-response-format` | The record type and its name. Other records refer to it as `@decision api-response-format`. |
| Section | `meaning`, `work`, `decision` | Groups of fields. The schema says which sections are required. |
| Field | `status made` | A value checked against the schema, here one of `open`, `made`, `superseded`, `withdrawn` |
| Relationship | `supersedes @decision older-format` | A typed link both systems consent to. `ia preview <word>` lists the ones a word may hold; `ia validate` refuses any other. |

A record's full identity is `<owner>/<kind>/<facet>/<name>`. For most words the facet is the word itself, so `@decision api-response-format` becomes `work-system/definition/decision/api-response-format` and `@mandate my-project-mandate` becomes `agent-system/policy/mandate/my-project-mandate`.

<sub>📎 Source: identity patterns and kinds per word in `docs/reference/language/vocabulary.json`; the decision schema in `.ia/src/systems/work-system/schemas/`.</sub>

## The 45 words

The language **floor** defines 16 words: `@system` and `@schema` (owner `floor`) and 14 taxonomy words such as `@kind`, `@phase` and `@move` (owner `taxonomy`). Eleven **systems** own the other 29.

| | System | Words | What it is for |
| :-: | --- | --- | --- |
| 🪪 | [agent-system](../../.ia/src/systems/agent-system/SPEC.md) | `agent`, `mandate` | Participants and what they may do |
| 🧠 | [agent-composition-system](../../.ia/src/systems/agent-composition-system/SPEC.md) | `agent-profile`, `capability`, `execution-binding`, `harness`, `voice` | Composing agents and binding them to implementations |
| ✍️ | [authoring-system](../../.ia/src/systems/authoring-system/SPEC.md) | `authoring-guide`, `operation` | Authoring operations and guides |
| ✅ | [compliance-system](../../.ia/src/systems/compliance-system/SPEC.md) | `case`, `check`, `contract` | Requirements, checks and test cases |
| ⚖️ | [governance-system](../../.ia/src/systems/governance-system/SPEC.md) | `convention`, `law`, `playbook`, `principle` | Rules and procedures |
| 🪝 | [hook-authoring-system](../../.ia/src/systems/hook-authoring-system/SPEC.md) | `hook` | Hook declarations and event bindings |
| 🌱 | [learning-system](../../.ia/src/systems/learning-system/SPEC.md) | `improvement`, `observation` | Evidence and proposed improvements |
| 📜 | [session-system](../../.ia/src/systems/session-system/SPEC.md) | `run` | Runs, the session journal and replay |
| 🧩 | [template-system](../../.ia/src/systems/template-system/SPEC.md) | `template` | Templates and bounded rendering |
| 📋 | [work-system](../../.ia/src/systems/work-system/SPEC.md) | `decision`, `milestone`, `plan`, `spec`, `task` | Project work and decisions |
| 🗂️ | [workspace-system](../../.ia/src/systems/workspace-system/SPEC.md) | `distribution`, `work-kind`, `workspace` | Workspaces, their work kinds and distributions |

The [vocabulary catalogue](../reference/language/vocabulary.md) lists every word's fields, and `ia preview <word>` prints the same in your terminal.

<details>
<summary>🔍 Show which systems build on which</summary>

A system may use only the words of the systems it `requires`, and nothing requires a system above it. Read the picture bottom up: each layer builds only on layers below it.

```mermaid
flowchart BT
  L0["🧱 floor"]:::gray
  L1["🪪 agent"]:::blue
  L2["✅ compliance"]:::blue
  L3["🗂️ workspace"]:::blue
  L4["⚖️ governance"]:::purple
  L5["✍️ authoring · 📋 work · 📜 session"]:::green
  L6["🪝 hook-authoring · 🌱 learning · 🧩 template"]:::amber
  L7["🧠 agent-composition"]:::amber
  L1 --> L0
  L2 --> L1
  L3 --> L2
  L4 --> L3
  L5 --> L4
  L6 --> L5
  L7 --> L6

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

| System | Requires |
| --- | --- |
| agent-system | floor |
| compliance-system | agent |
| workspace-system | agent, compliance |
| governance-system | agent, compliance, workspace |
| authoring-system | agent, governance, compliance |
| work-system | agent, governance, compliance |
| session-system | agent, workspace, governance |
| hook-authoring-system, learning-system, template-system | agent, governance, compliance, authoring |
| agent-composition-system | agent, workspace, governance, compliance, authoring, template |

<sub>📎 Source: the `requires` list in each `.ia/src/systems/*/system.ia`.</sub>

</details>

## What can I write next?

| Capture | Words | Start here |
| --- | --- | --- |
| Project work and decisions | `@plan`, `@milestone`, `@task`, `@decision`, `@spec` | [Work example](../../examples/public-language/records/work.ia) |
| Agents and their authority | `@agent`, `@mandate` | The records `ia init` writes; [agent](../reference/language/vocabulary.md#agent) and [mandate](../reference/language/vocabulary.md#mandate) fields |
| Project rules and procedures | `@principle`, `@law`, `@convention`, `@playbook` | [Governance vocabulary](../reference/language/vocabulary.md#convention) |
| Requirements, checks and evidence | `@contract`, `@check`, `@case`, `@observation` | [Quality example](../../examples/public-language/records/quality.ia) · [evidence example](../../examples/public-language/records/evidence.ia) |
| Agent composition and host behavior | `@capability`, `@agent-profile`, `@harness`, `@execution-binding`, `@hook` | [Composition example](../../examples/public-language/records/composition.ia) |
| Workspace purpose and kinds of work | `@workspace`, `@work-kind` | [Work kinds example](../../examples/public-language/records/work-kinds.ia) |
| Reusable output and learning | `@template`, `@improvement` | [Template fields](../reference/language/vocabulary.md#template) · [improvement fields](../reference/language/vocabulary.md#improvement) |

## Defining your own vocabulary

You can add words, systems and workspaces with the same public contracts IA uses for its own. Start with `ia init --system` (it writes a local `@system`, its steward and stewardship mandate, and a `@distribution`) and read the [language guide](../reference/language/README.md) for syntax, relationships and custom vocabulary. Records inside a `--system` folder may use only the words of the systems listed in that folder's `system.ia` `requires`.

## Adopting workspace purpose and `@work-kind`

Language base `3.5.0` adds the optional `purpose` section on `@workspace` (`purpose.says`, optional `purpose.select-when` and `purpose.avoid-when`) and the `@work-kind` word so a workspace can declare what it owns and which kinds of work it performs. Neither grants authority or executes code.

- **Existing workspaces (`<= 3.4.0`):** Upgrading the language base is warning-compatible. Existing `@workspace` records without `purpose` continue to admit and report one advisory `IA-COMP-WORKSPACE-PURPOSE` warning until a `purpose` block is authored.
- **Fresh `ia init` (`3.5.0+`):** `ia init` writes three starter records and seeds `purpose.says "__IA_PURPOSE_UNSET__"` on `@workspace`. Replace `__IA_PURPOSE_UNSET__` with a plain statement of what the workspace owns and author `@work-kind` records in a separate file (for example `.ia/src/work-kinds.ia`, keeping `.ia/src/workspace.ia` focused on the workspace declaration).
- **Rules enforced on `@work-kind` (`IA-COMP-WORK-KIND`):** Every `@work-kind` must sit in its owner workspace's band-100 authored closure, carry a unique lowercase hyphenated `owner.local-id`, state explicit `knowledge` read and keep fields (using `reads []` or `keeps []` for none), name only words from systems the owner composes plus admitted floor dialect words `{schema, system}`, match exact declared `composition.sources` selectors, and use exclusive delivery (`delivery.words` **or** `delivery.artifact-type` + closed floor `delivery.artifact-set`, never both). Replace a work kind with linear same-owner `supersedes @work-kind <old>` instead of silently renaming or reusing a retired `local-id`.
- **Rollback to `<= 3.4.0`:** Never downgrade by stripping `purpose` or `@work-kind` fields in place inside a broken checkout. Restore a compatible pre-upgrade authored snapshot **together with** its compatible `.ia/distributions.lock.json` pin (`ia restore`), and preserve any newly authored `@work-kind` source files separately outside `.ia/src/` until you re-upgrade. See the [language reference](../reference/language/README.md#workspace-purpose-and-work-kind-migration) for full detail.
