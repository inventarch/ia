# Commands

> [!TIP]
> **In short**
>
> - Commands that change things **preview first** and write only with `--apply` (plus `--yes` without a terminal).
> - Most workspace commands are **checked against the acting participant's mandates**; `ia position` never is.
> - Every refusal names the one command to run next. `ia --help` and `ia <command> --help` give the full syntax.

```mermaid
flowchart LR
  C["⌨️ ia command"]:::blue --> G{"Mandate-checked?"}:::amber
  G -- "no: position, inspect,<br/>vocabulary, doctor ..." --> P
  G -- yes --> M{"Mandate grants<br/>the move?"}:::amber
  M -- no --> R["⛔ refuse<br/>and name the next command"]:::red
  M -- yes --> P{"Writes something?"}:::amber
  P -- no --> O["📄 output"]:::green
  P -- yes --> A{"--apply given?"}:::amber
  A -- no --> PV["👀 plan only"]:::purple
  A -- yes --> W["✍️ write"]:::green

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef red fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

<sub>The picture is the common shape. Some commands that write use their own flag instead of `--apply`; see [How commands write](#how-commands-write).</sub>

## All commands

| Group | Commands |
| --- | --- |
| ✍️ **Write and check** | `init`, `preview`, `author`, `validate`, `capture`, `format` |
| 🧭 **Read and navigate** | `position`, `next`, `read`, `inspect`, `vocabulary`, `workspaces` |
| 📚 **Knowledge** | `kb check`, `kb search`, `kb read`, `kb resolve`, `kb traverse`, `kb pack` |
| 🔌 **Hosts** | `project`, `host`, `doctor` |
| 📦 **Distributions** | `pack`, `floor`, `install`, `adopt`, `update`, `remove`, `restore`, `recover`, `kit` |
| 🤖 **Machine protocol** | `scope`, `context`, `select`, `get`, `records`, `resolve`, `search`, `traverse`, `report`: frozen, JSON in through `--params`, one JSON line out |

Bare `ia` on an interactive terminal opens a console that shows the workspace's health and offers the commands that fix or set it up. `--json` returns one structured value. `--root <path>` picks the workspace; the default is the nearest ancestor with `.ia/src`.

<sub>📎 Source: the commands in `ia --help` in IA 3.11.1, grouped here by task; command definitions in `apps/cli/src/commands.ts`.</sub>

## How commands write

| Command | How it writes |
| --- | --- |
| `init`, `install`, `adopt`, `update`, `remove`, `project`, `host` | Plan by default; act with `--apply` |
| `restore` | Needs `--apply`; no preview yet |
| `author` | Writes after checking `--digest` |
| `capture` | Writes its snapshot unless given `--preview` |
| `format` | Rewrites files only with `--write` |
| `pack` | Writes an archive |
| `recover` | Repairs an interrupted transaction |
| `validate` | Can record check evidence under `.ia/work/evidence/` |
| `kb pack` | Plan by default; writes the package with `--apply` |
| `workspaces` | `add` and `remove` change the tracked list in the IA home; `find` acts with `--apply` |

## Mandate-checked commands

`read`, `next`, `validate`, `preview`, `author`, `capture`, `project`, every `kb` subcommand and a workspace `host --apply` (not `--remove` or `--user`) are checked against the acting participant's mandates. `--actor <agent>` names which authored participant is acting. [Agents and authority](agents-and-authority.md#mandates-who-may-do-what) shows which move each command needs.

<sub>📎 Source: `GATED_MODES` and `hostMode` in `apps/cli/src/profile.ts`.</sub>

## More detail

- [CLI guide](../../apps/cli/README.md)
- [Consumer CLI contract](../specs/consumer-cli-contract/README.md)
