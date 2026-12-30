# Authoring the IA language

[![Public quality](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml/badge.svg?branch=main)](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-green)](../../../LICENSE) [![Vocabulary](https://img.shields.io/badge/vocabulary-45%20words-blue)](vocabulary.md)

> [!TIP]
> **In short**
>
> - A `.ia` file starts with `#! ia 1.0` and holds records: `@word name`, then indented sections and fields.
> - The word picks the schema. `ia validate` checks fields against it, and checks that both systems consent to each relationship.
> - You can add your own words: a `@system` registers them, a `@schema` shapes them, and a steward owns them.

```mermaid
flowchart LR
  F["📄 .ia file<br/>#! ia 1.0"]:::blue --> R["🧱 Record<br/>@decision storage-engine"]:::blue
  R --> S["📐 Schema<br/>sections and fields"]:::purple
  R --> E["🔗 Relationships<br/>consented by both systems"]:::purple
  S & E --> V["✅ ia validate<br/>Admitted or Refused"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

This page is the full reference for writing `.ia` records. New to IA? Start with the [getting started guide](../../guide/getting-started.md) and [records and vocabulary](../../guide/records-and-vocabulary.md). The [vocabulary catalogue](vocabulary.md) lists every public word's owner, schema, fields and relationship rules; [vocabulary.json](vocabulary.json) has the same data for tools.

| | Section | What it covers |
| :-: | --- | --- |
| ✍️ | [Syntax and identity](#syntax-and-identity) | File layout, value types and how a record gets its identity |
| 📐 | [Fields and allowed values](#fields-and-allowed-values) | What a schema requires and the findings it raises |
| 🔗 | [Relationships](#relationships) | Predicates, consent, resolution and cardinality |
| 🏛️ | [Defining vocabulary](#defining-vocabulary) | Adding a word of your own |
| 🧠 | [Composition and execution](#composition-and-execution) | Agents, capabilities, harnesses and bindings |
| ✅ | [Quality, architecture and evidence](#quality-architecture-and-evidence) | Contracts, checks, cases and observations |
| 🩺 | [Reading validation results](#reading-validation-results) | Status, finding codes and check outcomes |

**Ask the CLI first.** `ia vocabulary decision --schema` prints a word's sections, fields, allowed values and relationships, and works anywhere. `ia preview decision` runs inside a workspace and adds the file a new record goes to and the consent rows that let it relate to others.

Write records by hand and run `ia validate`, or preview one with `ia preview` and write it with `ia author --digest`, as the [getting started guide](../../guide/getting-started.md#3-author-your-first-record) shows. If the file changed since the preview, `ia author` refuses with `IA-CLI-EDIT-STALE`; preview again.

## Syntax and identity

```ia
#! ia 1.0

# A line that starts with a hash is a comment.
@decision storage-engine
  meaning
    says """
      Choose a storage engine for the event log.
      Prose may span several lines.
      """
  work
    title "Storage engine"
    status open
    due "2026-11-01"
  decision
    question "Which storage engine do we use?"
    options ["SQLite", "PostgreSQL"]
```

| Rule | Refused with |
| --- | --- |
| 📄 The first line is the pragma `#! ia 1.0` | `IA-LANG-PRAGMA-MISSING` |
| 🧱 `@decision storage-engine` starts a record: the word, then a name that starts with an ASCII letter | `IA-LANG-HEADER-MALFORMED`, for example for a name such as `1abc` |
| ↔️ Indent two spaces per level | `IA-LANG-INDENT-TAB` for a tab |
| 🗂️ Sections such as `meaning` and `work` hold fields. Head fields, such as a contract's `version`, come before the first section. | |

Every value has one of the kernel's six value types, or is a list of one:

| Type or form | Write it as | Example |
| --- | --- | --- |
| `text` | A quoted string, or triple quotes for prose over several lines | `title "Storage engine"` |
| `id` | A bare identifier: a letter, then letters, digits and hyphens | `status open` |
| `number` | A decimal number | `limit-model-calls 1` |
| `flag` | `true` or `false` unquoted, or the bare field key | `required true` |
| `ref` | `@word name`, plus `#REQ-NAME` to name one requirement of a contract | `@contract storage-rules#REQ-STORAGE-BACKUP` |
| `qname` | A canonical four-slot identity | `work-system/definition/decision/storage-engine` |
| `list of T` (list form) | Items of type T, comma-separated in brackets | `options ["SQLite", "PostgreSQL"]` |

### How a record gets its identity

```mermaid
flowchart LR
  W["@decision"]:::blue --> SYS["system: work-system<br/>kind: definition"]:::purple
  W --> FAC["facet: decision<br/>(the word's first facet)"]:::purple
  N["Storage-Engine"]:::blue --> NM["name: storage-engine<br/>(lowercased)"]:::purple
  SYS & FAC & NM --> ID["🆔 work-system/definition/<br/>decision/storage-engine"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

- Every record has a four-slot identity, `system/kind/facet/name`. The word's registration supplies the system and kind.
- The facet is the word's first registered facet unless a `facet` head field selects another; each public word registers one.
- The name is lowercased for identity and keeps its authored spelling for display.
- Two records with one identity at the same authority band both fail with `IA-GRAPH-IDENTITY-TIE`; within one file the language layer reports `IA-LANG-IDENTITY-COLLISION`.
- Moving a record to another file does not change its identity.

### Where records go

- Keep your records under `.ia/src/`, outside `.ia/src/floor/`, which replaces the language floor.
- A record outside every system folder is owned by its word's system.
- A record inside a system folder may use only that system's own words, `@system` and `@schema`, and the words of systems its `@system` lists in `requires`. Any other word is refused with `IA-COMP-DISCRIMINATOR-FOREIGN`.

## Fields and allowed values

Each word's schema says which sections and fields a record needs.

- 1️⃣ `must have` means exactly once and `may have` at most once. Only a `list of T` field may be written more than once.
- 🔒 Every public schema except `@system` is closed: it refuses a body section or field it does not declare. Head fields are not checked against the schema, so a misspelled optional head field is kept without a finding.
- 🎯 A field type may carry one narrowing. `id in [open, made]` admits only those ids, `ref to plan` requires a reference to a `@plan`, and `text form iso-date` requires a `YYYY-MM-DD` date.
- ⚖️ `governance.severity`, on `@law`, `@principle` and `@convention`, is read as a kernel dimension and takes `blocking`, `advisory` or `informational`; any other value is `IA-GRAPH-DIMENSION-UNKNOWN`.
- 🔗 Relationship rows and contract `REQ-*` clauses follow shared language rules, not schema field rows.

| Finding | Severity | Cause |
| --- | --- | --- |
| `IA-COMP-SECTION-MISSING` | error | A required section is absent; its field rows are not reported separately |
| `IA-COMP-FIELD-MISSING` | error | A required field is absent |
| `IA-COMP-FIELD-TYPE` | error | A value of another type than the field declares, such as a bare string where a list is required |
| `IA-COMP-FIELD-DUPLICATE` | error | A field that is not a list is written twice |
| `IA-COMP-SECTION-UNKNOWN`, `IA-COMP-FIELD-UNKNOWN` | error | The closed schema declares no such section or field |
| `IA-COMP-FIELD-VALUE` | error | A value outside an `id in [...]` set |
| `IA-COMP-FIELD-FORM` | error | A value that does not match its text form, such as a date not written `YYYY-MM-DD` |
| `IA-COMP-FIELD-REF-TARGET` | error | A reference to another word than a `ref to <word>` field requires |
| `IA-COMP-FIELD-REF-MISSING` | warning | A typed reference that no admitted record declares |

## Relationships

A `relationships` section holds one row per relation: a predicate spelling, then a reference.

```ia
  relationships
    supersedes @decision api-response-format
```

The kernel defines eighteen predicates: `cite`, `constrain`, `consume`, `enforce`, `forbid`, `govern`, `grant-access-to`, `ground`, `implement`, `land`, `produce`, `record-lineage-from`, `require`, `route`, `run-before`, `supersede`, `trigger` and `use`. Each has an inverse and a present phrase. `supersede` and `supersedes` both state that this record supersedes the target; the inverse, `superseded-by`, states the same relation from the other side. The authored spelling is kept. `ia inspect` shows an edge on the record that states it, and `ia inspect --edges both` also shows it on the other record as a derived inverse.

```mermaid
flowchart TD
  ROW["🔗 relationship row"]:::blue --> T{"Target record<br/>admitted?"}:::amber
  T -- "several match" --> AMB["⛔ IA-GRAPH-TARGET-AMBIGUOUS"]:::red
  T -- "no, and no edges rule" --> TM["⚠️ IA-GRAPH-TARGET-MISSING<br/>edge stays unresolved"]:::amber
  T -- "no, and a rule needs it" --> UR["⚠️ IA-COMP-EDGE-UNRESOLVED<br/>record withheld"]:::amber
  T -- yes --> C{"Both systems'<br/>edges rows consent?"}:::amber
  C -- no --> UC["⛔ IA-GRAPH-EDGE-UNCONSENTED<br/>(IA-LANG-… in one file)"]:::red
  C -- yes --> OK["✅ edge resolved"]:::green
  OK --> K{"Across the record's rows,<br/>each edges rule's count fits?"}:::amber
  K -- no --> CARD["⛔ IA-COMP-EDGE-CARDINALITY"]:::red

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef red fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

- 🤝 **Consent.** Both systems must consent to a relation, through the `edges` rows of their `@system` records. `ia preview <word>` lists the rows that apply. Consent is judged once the target resolves, because it depends on the target's word: a row to a missing target only warns until the target exists, and can then be refused.
- 🎯 **Resolution.** A target that no admitted record declares is a warning. When the word's schema has no `edges` rule for the relation, the finding is `IA-GRAPH-TARGET-MISSING`. When a rule limits the relation to one target, such as `may supersede decision one`, or requires a target that does not resolve, the finding is `IA-COMP-EDGE-UNRESOLVED`, and the record is withheld from admission until the target exists. The example above does this until `@decision api-response-format` exists, so write the target first. A `#REQ-NAME` fragment that the contract does not declare is an error, `IA-COMP-FRAGMENT-MISSING`.
- 🔢 **Cardinality.** A schema's `edges` rules state how many of a relation a record may or must hold. More than a rule allows, or fewer than it requires, is `IA-COMP-EDGE-CARDINALITY`.
- 📜 **Adoption and coverage.** A `requires @contract` relation adopts the contract's requirements. A `@case` that `implements` a requirement and a `@check` that `enforces` it declare coverage, not a passing run.

## Defining vocabulary

A system registers words, gives each a schema and names a steward accountable for them.

```mermaid
flowchart LR
  I["🏗️ ia init --system"]:::blue --> SY["🏛️ @system my-project<br/>+ discriminators entry"]:::purple
  SY --> SC["📐 @schema risk<br/>sections and fields"]:::purple
  SY --> ST["🪪 steward @agent<br/>governance.applies [risk]"]:::purple
  SC & ST --> PV["👀 ia preview risk"]:::green
  PV --> PK["🗜️ ia pack"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

**1. Create the system.** `ia init . --id local/my-project --system --host none --apply --yes` writes `.ia/src/systems/my-project/system.ia`, holding an `@system`, its steward `@agent` and the steward's `@mandate`, and a release `@distribution` in `records/distribution.ia` beside it. It also writes the starter records in `.ia/src/workspace.ia` and the release descriptor `.ia/release.json` that `ia pack` reads.

**2. Register the word.** To add a `@risk` word, add a `discriminators` entry and consent rows to `system.ia`, and extend the steward's `governance.applies`. Only the `@system` and steward records are shown; keep the `@mandate` record below them:

```ia
#! ia 1.0

@system my-project
  provider "local"
  version "0.1.0"
  describes "The authored records of the my-project workspace."
  steward @agent my-project-steward
  requires
    - agent-system
    - work-system
    - workspace-system
  discriminators
    risk lowers to definition
      category state
      facets [risk]
      schema @schema risk
  edges
    cite * using *

@agent my-project-steward
  meaning
    says "Owns the my-project system and its records."
    answers "Who owns this system?"
  governance
    applies [risk]
```

**3. Declare its schema** in `.ia/src/systems/my-project/schemas/risk.schema.ia`:

```ia
#! ia 1.0

@schema risk
  lowers to definition
  sections
    must have meaning
    must have risk
    may have relationships
    closed
  fields
    must have meaning.says as text
    must have risk.likelihood as id in [low, medium, high]
    may have risk.mitigation as text
```

**4. Use it.** `ia preview risk` now prints the new word's schema, its default file `.ia/src/risk.ia` and its consent row. `ia preview risk vendor-lock-in "meaning.says=The storage API ties us to one vendor." "risk.likelihood=medium"` previews a record, and `ia author` with the same arguments and `--digest` writes it as `my-project/definition/risk/vendor-lock-in`. `ia pack --descriptor .ia/release.json` builds a digest-named archive of the system folder under `.ia/work/dist/`; records outside the folder stay in the workspace.

<details>
<summary>📏 Rules for new words</summary>

- **Lowering.** `lowers to` names a kernel kind, and `category`, `facets` and `schema` are required. An entry may add `artifact-set`, `primitive` and `move` rows, each a closed kernel value. A new word extends the vocabulary, never the closed kernel.
- **One owner per word.** The steward's `governance.applies` must cover every word the system registers (`IA-COMP-STEWARD-MISSING`), and a word whose schema no visible file declares is refused with `IA-LANG-SCHEMA-MISSING`. Prefer an existing word when it represents the concept.
- **Consent rows.** Each `edges` row reads `<predicate> <target words> using <source words>`. A side may be `*`, or `any-adopter` for the words of every system that requires this one. A system with no rows admits no relation, and a registered word that no row names is reported with the warning `IA-COMP-CONSENT-EMPTY`.
- **Owner edits.** `ia author` refuses to write `@system` and `@schema` records (`IA-CLI-EDIT-AUTHORITY`), as it refuses the other administrative words `workspace`, `agent`, `mandate`, `agent-profile` and `hook`. Edit them in source and run `ia validate`.

The [language package contract](../../../packages/language/SPEC.md) defines the declaration grammar (L14–L20). The catalogue's `@system` entry lists its head fields only.

</details>

## Composition and execution

These words describe agents and how a host runs them. Declaring them installs and runs nothing.

```mermaid
flowchart LR
  AG["🪪 @agent"]:::blue --> PR["🧠 @agent-profile"]:::purple
  CAP["🧰 @capability"]:::blue --> PR
  MA["🔐 @mandate"]:::blue -.-> PR
  VO["🗣️ @voice"]:::blue -.-> PR
  PR --> HA["🧩 @harness<br/>under a host contract"]:::purple
  EB["🔌 @execution-binding<br/>to a host-installed entry"]:::amber --> HA

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

| Word | What it declares |
| --- | --- |
| 🪪 `@agent` | A participant. It grants no host permission. |
| 🔐 `@mandate` | The participant's bounded authority: the moves it allows, the workspaces it scopes, the words it excludes and the paths it covers. |
| 🧰 `@capability` | Operations, procedures, templates, checks and included capabilities, with execution bounds, and optionally how a host invokes it (`invocation`: by the model, by the user, delegated or not at all). |
| 🧠 `@agent-profile` | An agent with its capabilities and an optional mandate, voice and delegates, and optionally its invocation and presentation. |
| 🧩 `@harness` | Profiles and execution bindings composed in a workspace under a host contract. |
| 🔌 `@execution-binding` | A native target connected to a host-installed entry or operation. |
| 🗣️ `@voice` | Communication attributes, separate from authority and procedure. |

- `ia validate` reports each `@execution-binding` as bound, unavailable or revoked against the installed implementation catalog a host has joined.
- `compileHarness` from `@inventarch/agent-composition-system` compiles a harness without calling a model, and refuses a missing profile, a recursive capability or an unavailable host implementation. The [composition package contract](../../../.ia/src/systems/agent-composition-system/SPEC.md) names the compiler's exports.
- A `@playbook` holds procedure cells at kernel phase and primitive coordinates; `ia position` delivers the cells that apply within its budget and executes none.
- A `@template` describes rendering, a `@hook` describes an event binding that a host adapter registers, and a `@run` describes execution state without starting it.
- A `@distribution` with a `product` section describes a host plugin: `ia init --from` writes these records when it lowers a plugin, and `ia project claude --product plugin --out <directory>` renders them back.

## Quality, architecture and evidence

```mermaid
flowchart LR
  CT["📜 @contract<br/>REQ-* clauses"]:::purple -- governs --> R["🧱 a record"]:::blue
  R -- "requires @contract" --> CT
  CS["🧪 @case"]:::green -- implements --> CT
  CK["📏 @check"]:::green -- enforces --> CT
  OB["🌱 @observation<br/>evidence"]:::amber -. records .-> CK

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

- 📜 A `@contract` has a `version` head field and states `REQ-*` clauses in sections such as `outputs` or `invariants`. It needs a `governs` relationship to the record it governs (`IA-LANG-CONTRACT-UNBOUND`).
- 🧱 A record adopts the contract with `requires @contract <name>`.
- 📏 A `@check` names its evaluator in `check.runs`, selects verdicts with `check.scope` (`*` selects every verdict its evaluator reports) and `enforces` a requirement.
- 🧪 A `@case` declares a scenario, names its evaluator and `implements` a requirement. Every requirement needs an unconditional implementing case (`IA-COMP-COVERAGE-MISSING`), and across the contract, its cases must include a success case and a failure or refusal case (`IA-COMP-COVERAGE-KIND`).
- 🌱 An `@observation` records evidence: origin, actor, locator, revision and availability, and optionally the subject, evaluator, move and a `success`, `refusal` or `inconclusive` verdict. Field typing does not verify a digest, a timestamp or a retention transition.

Architecture uses the same words: workspaces for boundaries, relationship edges such as `uses` for dependencies, and adopted contract requirements for constraints. The [quality](../../../examples/public-language/records/quality.ia), [architecture](../../../examples/public-language/records/architecture.ia) and [evidence](../../../examples/public-language/records/evidence.ia) examples show each pattern; they are toy requirements, not a prescribed standard.

## Reading validation results

```mermaid
flowchart LR
  V["✅ ia validate"]:::blue --> S{"Any error?"}:::amber
  S -- no --> A["🟢 Admitted · exit 0"]:::green
  S -- yes --> RF["🔴 Refused · exit 1"]:::red
  A & RF --> N["→ the next command to run"]:::purple

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef red fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

- `ia validate` prints one status line, the errors and warnings, then the checks, bindings and evidence when the workspace has any, and ends with the next command to run.
- Warnings never refuse the workspace, but one can withhold a single record, as `IA-COMP-EDGE-UNRESOLVED` does. The summary does not name a withheld record: `ia inspect <identity>` shows it as not admitted, and its other relationship warnings are not reported until the target exists.
- Each finding names its code, source path and line, and the record identity when there is one. `--json` returns them as `findings` beside `status`, `reportOutcome` and `counts`.

The code's prefix names the layer that raised it:

| Prefix | Layer | Codes you may see |
| --- | --- | --- |
| 📄 `IA-LANG-` | Reading the source and registering vocabulary | `IA-LANG-PRAGMA-MISSING`, `IA-LANG-INDENT-TAB`, `IA-LANG-STRING-UNTERMINATED`, `IA-LANG-DISCRIMINATOR-UNREGISTERED`, `IA-LANG-SCHEMA-MISSING`, `IA-LANG-IDENTITY-COLLISION` |
| 🕸️ `IA-GRAPH-` | Identity and relationship resolution | `IA-GRAPH-IDENTITY-TIE`, `IA-GRAPH-EDGE-UNCONSENTED`, `IA-GRAPH-DIMENSION-UNKNOWN`, `IA-GRAPH-TARGET-AMBIGUOUS`, `IA-GRAPH-TARGET-MISSING` (warning) |
| ✅ `IA-COMP-` | Schemas, ownership, coverage and checks | `IA-COMP-FIELD-VALUE`, `IA-COMP-DISCRIMINATOR-FOREIGN`, `IA-COMP-STEWARD-MISSING`, `IA-COMP-COVERAGE-KIND`, `IA-COMP-WORK-KIND`, `IA-COMP-EDGE-UNRESOLVED` (warning), `IA-COMP-NOT-EVALUATED` (warning); `IA-COMP-CANON-*` for canon laws such as work placement or kit scripts, each an error or warning as the enforcing `@law` sets it; `IA-COMP-WORKSPACE-STRUCTURE` and `IA-COMP-WORKSPACE-PURPOSE` (warning only) |

Fix the source the finding names, or supply the missing record, then validate again.

**Check outcomes.** A requirement or check has three outcomes:

| Outcome | Means |
| --- | --- |
| ✅ `pass` | Its evaluator observed the requirement satisfied |
| ❌ `fail` | Its evaluator observed a violation |
| ⚪ `not-evaluated` | No supported observation was made. A missing or throwing evaluator gives this, and admission never turns it into a pass. |

A new workspace reports two `IA-COMP-NOT-EVALUATED` warnings, `COMP-KERNEL` and `COMP-FIXTURES`, because no verification evidence was supplied, so its run outcome is `not-evaluated`. `ia validate` binds each `@check` to a built-in or installed-catalog evaluator and records each check that passed or failed as `@observation` evidence under `.ia/work/evidence/`; it records nothing when admission was refused. A failing built-in verdict refuses admission, so in this release only passes are written. [What a result means](../../guide/results-and-evidence.md) has the picture.

## Workspace purpose and work-kind migration

Language base `3.5.0` adds the optional `purpose` section on `@workspace` and the `@work-kind` word (`workspace-system`). Adoption is incremental and warning-compatible:

1. **Upgrading from `<= 3.4.0`.**
   - Before upgrading, commit or copy `.ia/src/`, `.ia/distributions.lock.json`, and `.ia/release.json` to version control or a backup folder so you have a clean rollback point (note: `.ia/work/snapshot/` holds the runtime capture, not a source backup).
   - Workspaces pinned to `<= 3.4.0` emit no new warnings because their `@schema workspace` does not declare `purpose`. Run `ia update inventarch/language --apply --yes` to move the lock to `3.5.0+`.
   - Once you author `purpose` or any `@work-kind`, raise the `inventarch/language` dependency range in `.ia/release.json` to `^3.5.0` so `ia floor` and `ia pack` record the `3.5.0` requirement.
   - `IA-COMP-WORKSPACE-PURPOSE` reports six advisory warnings (none block admission): `purpose-missing` (no `purpose` block on `@workspace`), `purpose-blank` (blank `purpose.says`), `purpose-blank-field` (blank optional `purpose.select-when` or `purpose.avoid-when`), `purpose-placeholder` (fresh `ia init` seeds `purpose.says "__IA_PURPOSE_UNSET__"` and stays excluded from semantic routing until replaced), `work-kinds-missing` (`purpose` is authored but no `@work-kind` is declared yet), and `kinds-without-purpose` (`@work-kind` records exist without a genuine `purpose.says`). All six warnings clear once the workspace has a non-placeholder, non-blank `purpose` (with no blank optional fields) and at least one admitted `@work-kind`.
2. **Authoring `@work-kind` records.** Author `@work-kind` records inside the owning workspace's band-100 authored closure (for example `.ia/src/work-kinds.ia`). Blocking `COMP-WORK-KIND` (`IA-COMP-WORK-KIND`) enforces:
   - At most one `purpose` section on `@workspace` (duplicate `purpose` blocks refuse admission; blank `purpose` fields emit advisory `IA-COMP-WORKSPACE-PURPOSE` warnings rather than refusing admission).
   - Valid `owner.local-id` slug (`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`), unique per owner workspace (colliding siblings are both refused and excluded from admission).
   - Explicit `knowledge` read and keep declarations (`reads []` / `keeps []` permitted for none), restricted to words registered by systems the owner composes plus admitted floor dialect words `{schema, system}`, resolved in-scope `read-refs` / `keep-refs`, and declared `composition.sources` selectors (or paths inside them) for `read-sources` / `keep-sources`.
   - Exclusive v1 delivery: either nonempty `delivery.words` **or** both `delivery.artifact-type` and an admitted closed floor `delivery.artifact-set`, never mixed.
   - Linear same-owner, distinct-`local-id`, acyclic `supersedes @work-kind <prior>` chains; never silently rename an active `local-id` in place when external bindings or records cite it.
   - Fail-closed runtime readers (`ia position`, `ia read`, MCP `ia_position` / `ia_read`): if any band-100 `@workspace`, `@work-kind`, or unidentified record in a workspace's authored closure fails admission, the workspace's work-kind discovery is withheld (`status: invalid-revision`) until repaired.
3. **Rollback and downgrade procedure.** Do **not** roll back from `3.5.0+` to `<= 3.4.0` by deleting unknown `purpose` or `@work-kind` fields in place inside a live working tree. Instead:
   - Copy **all** files added or edited since the upgrade — `.ia/src/work-kinds.ia`, the `purpose` block in `.ia/src/workspace.ia`, and any other records authored after the upgrade — outside `.ia/src/` so no authored work is lost.
   - Delete `.ia/src/`, then restore the pre-upgrade `.ia/src/`, `.ia/distributions.lock.json` (`<= 3.4.0`), **and** `.ia/release.json` together from version control or your pre-upgrade backup so no stray `3.5.0` files remain.
   - Run `ia restore --apply --yes` followed by `ia validate` to confirm clean admission against the restored `<= 3.4.0` base.
   - For each registered host (for example `claude` or `codex`), run `ia host <host> --apply --yes` so generated host projection files drop `3.5.0` entries and `ia doctor` reports no drift.
   - Workspaces initialized directly on `3.5.0+` have no pre-upgrade `<= 3.4.0` backup, and `ia update` never moves the language base downward; targeting `<= 3.4.0` requires initializing on a `<= 3.4.0` base and carrying compatible records over.

## Compatibility guidance for floor vocabulary

<details>
<summary>📜 Notes for schema authors on older spellings and artifact sets</summary>

- **Optional singleton relationships.** Write `may cite <word> one` (or the needed predicate). Both `may … optional` and `must … optional` remain valid compatibility spellings for zero or one target; `must … optional` does not require presence. No existing schema needs rewriting.
- **The `projection` artifact set** includes an authored rendering or packaging specification, such as a template or distribution, as well as its generated output. The authored sources remain authoritative over the output. A registration's artifact-set describes its role; it does not assert that the record was generated or that rendering or packaging ran.
- **Explicit primitives.** A position may select any kernel primitive with `--primitive`, including Memory and Escalation. Without it, shape supplies the primitive; an omitted phase follows the selected primitive's anchor. Legacy coordinate-based context and select requests still declare the primitive themselves.

</details>

## Learn more

- 📖 [Vocabulary catalogue](vocabulary.md) and [language reference contract](SPEC.md)
- 📦 [Language](../../../packages/language/SPEC.md), [graph](../../../packages/graph/SPEC.md) and [compliance](../../../packages/compliance/SPEC.md) package contracts
- 🧪 [Public-language examples](../../../examples/public-language/README.md), the [architecture reference](../architecture/README.md) and the [package reference](../packages/README.md)
- 🗺️ [The guide](../../guide/README.md) and the [CLI guide](../../../apps/cli/README.md)
