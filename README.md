<div align="center">

# 🌳 IA

**Keep your project's decisions, plans and rules as checked records that people and coding agents both read.**

[![Release](https://img.shields.io/npm/v/@inventarch/cli?label=release)](https://github.com/inventarch/ia/releases/latest) [![Public quality](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml/badge.svg?branch=main)](https://github.com/inventarch/ia/actions/workflows/platform-quality.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-green)](LICENSE) [![Node](https://img.shields.io/badge/node-22.x-brightgreen)](package.json) [![Vocabulary](https://img.shields.io/badge/vocabulary-44%20words-blue)](docs/reference/language/vocabulary.md)

[Get started](#-quick-start) · [How it works](#-how-it-works) · [Guide](docs/guide/README.md) · [Changelog](CHANGELOG.md)

</div>

---

This is the public IA repository: the `.ia` language, its vocabulary, the `ia` CLI, an MCP server, host adapters, a VS Code extension and examples. Free and open source (Apache-2.0). It runs locally and needs no account.

## 💡 How it works

You write small typed records in `.ia` files beside your code. The `ia` CLI checks them, and your coding agent starts from them.

```mermaid
flowchart LR
  A["✍️ You write records<br/>.ia/src/*.ia"]:::you --> B["✅ ia validate<br/>checks every record"]:::cli
  B --> C["🧭 ia position · ia next<br/>context and task order"]:::cli
  C --> D["🤖 Your agent<br/>starts from the same records"]:::agent
  D -- "ia preview → ia author" --> A

  classDef you fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef cli fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef agent fill:#dcfce7,stroke:#16a34a,color:#14532d
```

- 📋 **One source.** The same records drive validation, editor diagnostics, the MCP server and the context Claude Code or Codex reads.
- 🔐 **Bounded authority.** A `@mandate` says which moves an agent may make. IA's commands refuse a move it does not grant.
- 🙅 **Honest results.** A check nobody evaluated reports `not-evaluated`, which is never a pass.

## ⚡ Quick start

**1. Install the CLI** (Node.js `>=22.22.0 <23`)

```sh
npm install --global @inventarch/cli
ia --version
```

**2. Set up your project.** The first command only previews. The second writes `.ia/` with three starter records.

```sh
cd path/to/your-project
ia init . --id local/my-project --host none
ia init . --id local/my-project --host none --apply --yes
```

**3. Write your first record and check it.**

```sh
ia preview decision api-response-format \
  "meaning.says=Choose a response format for the public API." \
  "work.title=API response format" \
  "work.status=made" \
  "decision.question=Which response format will clients consume?" \
  "decision.choice=JSON" \
  "decision.rationale=Our clients already use JSON."
```

The preview writes nothing and prints the target file's `sha256`. Write the record with the same arguments plus that digest, then check it:

```sh
ia author decision api-response-format \
  "meaning.says=Choose a response format for the public API." \
  "work.title=API response format" \
  "work.status=made" \
  "decision.question=Which response format will clients consume?" \
  "decision.choice=JSON" \
  "decision.rationale=Our clients already use JSON." \
  --digest <sha256 from the preview>
ia validate
```

Look for **Admitted** and **0 errors**.

> [!TIP]
> The [getting started guide](docs/guide/getting-started.md) continues from here: planning work with `ia next`, connecting Claude Code or Codex, and the VS Code extension.

## 📖 The guide

| | Page | Read it to learn |
| :-: | --- | --- |
| 🗺️ | [Overview](docs/guide/README.md) | The whole system on one page, and a glossary |
| ⚡ | [Getting started](docs/guide/getting-started.md) | The full walkthrough, from install to `ia next` and your editor |
| ✍️ | [Records and vocabulary](docs/guide/records-and-vocabulary.md) | What a record is, the 44 words and the 11 systems that own them |
| 🔐 | [Agents and authority](docs/guide/agents-and-authority.md) | `ia position`, `ia next`, mandates and the governed write path |
| 🔌 | [Hosts and the MCP server](docs/guide/hosts-and-tools.md) | Claude Code, Codex, Gemini CLI, Antigravity, Copilot, the MCP server, VS Code and the runner |
| ⚖️ | [What a result means](docs/guide/results-and-evidence.md) | Admission, checks, evidence and what IA does not prove |
| 📦 | [Distributions and kits](docs/guide/distributions-and-kits.md) | Packing and installing vocabulary and methods, and where contributions go |
| ⌨️ | [Commands](docs/guide/commands.md) | Every `ia` command on one page |
| 🛠️ | [Maintaining this repository](docs/guide/maintaining.md) | For contributors: layout, packages, build, checks and releases |

Deeper references: [language guide](docs/reference/language/README.md) · [vocabulary catalogue](docs/reference/language/vocabulary.md) · [architecture](docs/reference/architecture/README.md) · [CLI guide](apps/cli/README.md) · [implemented specifications](docs/specs/README.md).

> [!IMPORTANT]
> **Upgrading from 2.x?** `ia compile` is gone (use `ia capture`). `read`, `next`, `validate`, `preview`, `author`, `capture`, `project` and a workspace `host --apply` now refuse a move the acting participant's mandates do not grant. `ia validate` can write evidence, so CI needs a writable `.ia/work`. The first applied `init`, `install` or `update` moves the lock to a format 2.x cannot read: commit or back up `.ia/` first, and read the [3.0.0 changelog](CHANGELOG.md#300).

## ✅ Contributing and verification

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [repository contract](SPEC.md). You need Node.js `>=22.22.0 <23` and pnpm `12.23.0`.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm platform:qualify   # the full gate CI runs
```

[Maintaining this repository](docs/guide/maintaining.md) lists what each check does. Ask questions as [SUPPORT.md](SUPPORT.md) describes, and report security problems privately ([SECURITY.md](SECURITY.md)).

## 📄 License

[Apache-2.0](LICENSE). Copyright 2026 InventArch contributors; see [NOTICE](NOTICE). Package-local and third-party licenses apply to their own material.
