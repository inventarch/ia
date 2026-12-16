# Distributions and kits

> [!TIP]
> **In short**
>
> - A **system** defines vocabulary. A **kit** packages a method (playbooks, capabilities, checks, agent profiles) built on systems.
> - A **distribution** is a digest-named archive of pinned systems or method records. `ia pack` builds one; `ia install` and `ia adopt` bring one in.
> - Engine and toolchain changes belong here; reusable systems, starter kits and the host plugin belong in [`inventarch/marketplace`](https://github.com/inventarch/marketplace).

```mermaid
flowchart LR
  S["🏛️ Systems<br/>words + schemas"]:::purple --> K["📦 Kit<br/>a method on those words"]:::green
  S --> D["🗜️ Distribution<br/>ia pack"]:::blue
  K --> D
  D --> W["🗂️ Your workspace<br/>ia install · ia adopt"]:::blue

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
```

## Moving vocabulary and methods between workspaces

| Command | What it does |
| --- | --- |
| `ia pack --descriptor <file>` | Builds a digest-named distribution archive |
| `ia install <id>[@<range>]` | Plans or applies an installation; also `--package <name>` for an npm package of kits |
| `ia adopt <id>[@version]` | Plans or applies a source-only workspace adoption from a registry directory or URL (`--registry`) |
| `ia update`, `ia remove` | Changes or removes one direct request |
| `ia restore --apply` | Reinstalls the locked generation from its pinned archives, for example in a fresh clone |
| `ia recover` | Repairs an interrupted installation or host transaction |
| `ia kit check [<folder>...]` | Checks kit folders against the kit spec |
| `ia floor` | Reports the minimum language base the records need |

`install`, `adopt`, `update` and `remove` show a plan and act only with `--apply` (plus `--yes` without a terminal). `restore` needs `--apply` and has no preview yet.

<details>
<summary>🔍 Show where installed definitions live</summary>

```mermaid
flowchart TD
  REQ["📄 .ia/distributions.lock.json<br/>direct requests and resolved versions<br/>(committed)"]:::blue
  ST["🗄️ .ia/distributions/<br/>store, cache and generations<br/>(ignored, rebuilt per clone)"]:::gray
  SRC["✍️ .ia/src/<br/>your authored records"]:::green
  REQ -- "ia restore rebuilds" --> ST
  AD["🔗 ia adopt"]:::amber -- "mounts a pinned source-only<br/>workspace (band 50)" --> V
  ST --> V["✅ ia validate<br/>offline once pinned inputs are present"]:::purple
  SRC --> V

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

`ia install` writes both the lock and the store; `ia restore` rebuilds the store from the lock in a fresh clone. `ia adopt` does not use the store: it mounts a workspace's source at band 50.

<sub>📎 Source: the adoption summary in `apps/cli/src/adopt.ts`; the `ia init` plan in IA 3.11.1 (".ia/distributions/ install state, store and generations"; `.ia/.gitignore` ignores `work/` and `distributions/`); `ia install`, `ia adopt` and `ia restore` usage from `ia <command> --help`; the offline rule in [the architecture reference](../reference/architecture/README.md#source-and-release-boundaries).</sub>

</details>

A pin fixes the definition inputs. It does not reserve a word across accounts: for a registered word, a unique provider in the highest authority band wins ([registry rules](../../packages/language/SPEC.md#5-schema-dialect-and-registry-join)).

## Private registries

`ia` resolves a registry or archive host before it connects, and refuses one that resolves to a private, loopback or link-local address (`IA-DIST-DESTINATION-REFUSED`) unless you approved it. A repository cannot approve a host for you: a private registry named only in a committed `.ia/registries.json`, or only in the lock, needs your approval once per machine or CI job. Either set a variable:

```sh
export IA_PRIVATE_REGISTRIES=registry.corp.example
```

or write `destinations.json` in the IA configuration folder (`~/Library/Preferences/ia` on macOS, `~/.config/ia` on Linux, `%APPDATA%\ia` on Windows, or `IA_CONFIG_HOME`):

```json
{ "format": "ia.destinations.v1", "private": ["registry.corp.example"] }
```

An entry is a `host`, which approves every port, or a `host:port`. If a public registry is refused, a VPN or proxy client on your machine is probably answering DNS with placeholder addresses, often from `198.18.0.0/15`; approve that host the same way. A registry you name yourself, with `--registry`, `IA_REGISTRY` or your user `registries.json`, is approved already.

### Behind a proxy

A proxy resolves names itself, so `ia` cannot check the address it picks. When Node uses an environment proxy (`NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`), `ia` sends only approved hosts through it and contacts every other host directly; approving a host then means trusting the proxy's DNS for it. A machine that can leave its network only through the proxy must therefore approve each host it needs, the default registry included:

```sh
export IA_PRIVATE_REGISTRIES=api.inventarch.dev
```

A kits package's tarball host, `registry.npmjs.org` for the public registry, follows the same rules when `ia install --package` or `ia restore` downloads it. A machine with a proxy and direct access needs nothing. The [registry spec](../specs/registry/README.md#51-reads-and-bounds) has the full rules.

## Plugins and kits

`ia init <directory> --from <plugin-directory>` lowers a Claude, Codex or Grok plugin into a kit workspace. `ia project <host> --product plugin --out <directory>` renders a workspace or kit back into a plugin for Claude, Codex, Gemini or Antigravity, and `ia project <claude|codex> --product plugin --check` checks the round trip without writing.

The [kit runtime specification](../specs/kit-runtime/README.md) defines the kit format.

## Where a contribution goes

IA is method-neutral. It defines what records mean, how they compose and what a result does and does not establish. It ships no curated design method, expert agent team or quality rubric: you write those as words, playbooks, contracts, checks and agent profiles in your own systems.

```mermaid
flowchart TD
  Q{"What does your change need?"}:::amber
  Q -- "new compiler, validator, CLI,<br/>MCP or Engine behavior" --> IA["🌳 inventarch/ia<br/>this repository"]:::green
  Q -- "a reusable public system,<br/>a starter kit or the host plugin" --> MP["🧩 inventarch/marketplace"]:::purple
  Q -- "your own API, MCP server,<br/>auth or private method" --> OWN["🏠 your own repository<br/>or catalogue"]:::blue

  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

When a feature needs both, send the Engine lowering change here and the system and starter kit to `inventarch/marketplace`. For a proprietary hosted kit, the custody model keeps its method on the host service and calls for the vocabulary it needs to be pinned locally, with a small routing contract (when to call the kit, its inputs and outputs). That describes custody, not [whether any hosted service is available](../reference/hosted-service/README.md#status). [CONTRIBUTING.md](../../CONTRIBUTING.md) has the full rules.
