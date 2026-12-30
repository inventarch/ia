---
id: spec-kit-runtime
genre: spec
title: Kit runtime
status: implemented
created: "2026-11-08"
last-reviewed: "2026-11-08"
owners: [inventarch]
---

# Kit runtime

This specification is normative. It states how a method kit is laid out on disk, how a repository binds a kit's capability to an activity, what the kit's sidecar files declare, how lanes map to bindings, and what the MCP door returns for a lane. [`packages/runtime/SPEC.md`](../../../packages/runtime/SPEC.md) and [`apps/mcp-door/SPEC.md`](../../../apps/mcp-door/SPEC.md) defer to it and keep their package-specific detail. A kit is a folder of text sources. The language base it depends on is distributed separately (see the [registry](../registry/README.md)), and curated methods are supplied independently of the language (see [the hosted-service relationship](../../reference/hosted-service/README.md)).

The conformance reference is the `ia` plugin's resolver in the public marketplace repository: [`binding.mjs`](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/lib/binding.mjs), [`kit.mjs`](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/lib/kit.mjs), [`resolve.mjs`](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/resolve.mjs), [`check.mjs`](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/check.mjs) and [`on-write.mjs`](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/on-write.mjs). The runtime's `resolveMethod` follows `resolve.mjs` step for step, and the goldens in `apps/mcp-door/tests/fixtures/method` record the marketplace commits they were made from. Where this text and the reference disagree on an observable result, the disagreement is a defect to be settled in one of the two.

## 1 Kit layout

A kit is one folder. These parts are read:

| Path | Holds |
| --- | --- |
| `.ia/release.json` | The kit's id and version, its dependencies (a dependency other than `inventarch/language` names a kit id and a range) and its declared `assets` |
| `.ia/src` | The kit's records |
| `.ia/distributions.lock.json` | The language base the kit pins |
| `releases.json` | The recorded releases, with their archive and sources digests. Format 1 is one file; format 2 adds `releases/<version>.json` |
| `checks.json`, `delivery.json`, `bindings.json`, `onwrite.json` | The sidecars of sections 3 to 6 |

The recorded `sources` digest covers the files under `.ia/` other than `distributions*` and `work*`, the assets `.ia/release.json` declares and the five sidecars when present, with CRLF normalised to LF in text files ([`lib/kit.mjs` lines 94 to 109](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/lib/kit.mjs#L94-L109)). The reference also reads a fifth sidecar, `handlers.json` (session, prompt, tool and stop handlers). The runtime does not read it, and this specification does not define it.

Kits are found in an ordered list of sources:

1. a bundled folder of kit folders, named by `--kits` or `IA_KITS_DIR`;
2. the workspace's installed kits. The `package` entries of the workspace lock name kit releases that the engine installs as ordinary releases into `.ia/distributions/store/<archive>/`. The runtime verifies each against the lock (the `distribution.json` must hash to the pinned manifest digest and name the release, and each pinned file is checked against its SHA-256) and copies it to `<IA home>/installed-kits-v1/<archive>/`, with origin `installed`. A kit is never read from an npm package folder; npm is transport only;
3. `<IA home>/kits/<folder>/<version>/`, unless `IA_CORE_NO_HOME_KITS=1`.

A kit that a lock entry names is taken from no other source. When the store lacks it, resolution refuses `IA-CORE-KIT-RESTORE-REQUIRED` (run `ia restore`), though a pinned task may still read its retained bytes. A kit that no source provides refuses `IA-CORE-KIT-UNKNOWN`. A kit's records are read from a restored read root under `<IA home>/kit-roots-v1/` (or a cache the caller names), never from the shared temporary folder. The door and the runtime carry every published language base (`assets/bases.json` and `assets/base/<digest>.ia.tgz`; `assets/base.json` stays the newest) and choose the base a kit's read root is restored on by one rule (`selectKitBase`). Exact: the archive the lock pins, when carried, is used whatever its version label says, and a stale label is corrected in the read root. Otherwise compatible: the newest carried base, when it is the same major, not a downgrade from the locked version, and admitted by both the range the kit declares in `.ia/release.json` and the range the lock requests (`^<locked version>` when neither is present). Anything else refuses `IA-CORE-CLI-UNSUPPORTED` and names what is needed: a newer door, or a kit release whose range admits the base. The kit's own folder is never changed; read roots are keyed by the effective base and the whole lock is verified on reuse. The packet's `envelope.base` records `{locked, effective, mode}`; its digests are unchanged.

A release row of `releases.json` may say which IA versions the release works with: `"works": ">=3.9.0 <4"`, a SemVer range over `@inventarch/cli` versions, beside `"cli": "@inventarch/cli 3.9.1"`, the version that packed it. When the latest row names `works`, a reader the range admits reads the kit and any other refuses `IA-CORE-CLI-UNSUPPORTED`, naming whether the reader or the kit needs the newer release; `cli` is then provenance only, so a new IA release inside the range needs no new kit release. A prerelease reader counts as the release it leads to, a reader whose version is not canonical SemVer is unknown and let through, and a `works` that is not a SemVer range admitting some release refuses `IA-CORE-KIT`. Because readers are compared as releases, a range that only a prerelease satisfies (`>=4.0.0-alpha <4.0.0`) admits no reader and is refused the same way, for a reader of unknown version too. A kit installed from a workspace's store carries no `works` and keeps the rule below. A row without `works` keeps the earlier rule: a reader of an earlier major than the one that packed the release refuses `IA-CORE-CLI-UNSUPPORTED`. Readers released before this rule (`@inventarch/cli` 3.9.1 and earlier) do not read `works` and apply the earlier rule to every row, so a range does not bind them: its lower bound does not keep an older reader out, and a range wider than the packing major does not let one in. The range is a claim about the reader; the language base a read root is restored on is still chosen by the rule above.

## 2 Bindings

`<repository>/.ia/bindings.json` says which kit capability answers an activity in that repository. It is a repository file, distinct from a kit's own `bindings.json` (section 5).

```json
{
  "format": 1,
  "bindings": {
    "delivery.probe": { "kit": "inventarch/ia-authoring-kit", "capability": "authoring-probing-the-ia-toolchain" },
    "work.*": [{ "kit": "a", "capability": "x" }, { "kit": "b", "capability": "y" }]
  },
  "precedence": ["inventarch/ia-authoring-kit", "inventarch/ia-method-kit"],
  "defaults": { "knowledge": { "kit": "inventarch/ia-kb-kit", "capability": "kb-knowledge" } }
}
```

- The file is read only as a file of the workspace, through db's workspace file reader (`readOptionalWorkspaceBytes`): a regular file with one name, reached through no symbolic link or junction (`.ia` included), of at most 4 MiB, the workspace metadata bound. Any other file at that name, a file that cannot be read, or one that changes while it is read refuses `IA-CORE-BINDINGS-UNSAFE` and binds nothing, for the catalogue and the resolver alike.
- The file must be JSON in exact UTF-8 with `format` 1, a `bindings` object and, when present, a `defaults` object, or reading it fails `IA-CORE-BINDINGS-MALFORMED`. A repository without the file has no bindings.
- A key is `<entry>.<activity>`, matching `^[a-z]+\.(?:[a-z][a-z0-9-]*|\*)$`. The entries (lanes) are `work`, `delivery` and `knowledge`. The retired entry `development` is refused with the name to write instead (`delivery`), never read as another entry.
- A binding is `{kit, capability}` with an optional `profile`. A key holds one binding or a list of candidates.
- Selection for `<entry>.<activity>` takes the first that applies: the exact key, then `<entry>.*`, then `defaults.<entry>`. The result records how it was chosen (`exact`, `wildcard` or `default`).
- Several candidates for the chosen key are a conflict unless `precedence`, a list of kit ids in which the first wins, orders them. Candidates that precedence does not rank, or two that tie, refuse `IA-CORE-CONFLICT`. A successful ranking is reported as `<via>+precedence`.
- With nothing bound, selection refuses `IA-CORE-NO-METHOD`. Nothing is bound on the person's behalf.

### 2a Migrating from `.ia/bindings.json` to native work-kind bindings

Workspaces adopting `@work-kind` records can move from `.ia/bindings.json` activity entries to workspace-authored `@execution-binding` (`binding.kind work`) records incrementally without breaking existing sidecar hosts:

1. **Keep `.ia/bindings.json` intact during authoring.** Existing `ia_catalogue` and `ia_method` CLI/MCP Door callers continue resolving `<entry>.<activity>` keys through `.ia/bindings.json` (`planBinding`); native work-kind activation (`activateWorkKindBinding`) is currently exposed as a `@inventarch/runtime` library API (no CLI command or MCP Door tool invokes it yet).
2. **Declare one `@execution-binding` (`binding.kind work`) per `@work-kind` in the workspace's band-100 authored closure.** Name `binding.workspace`, `binding.work`, `binding.target` (the installed kit's `@capability`), optional `binding.profile`, and `binding.implementation`. Capabilities that omit `serves` remain admissible and project as `unchecked` (emitting `IA-COMP-WORK-COMPAT-UNCHECKED` / `IA-CORE-WORK-COMPAT-UNCHECKED`).
3. **Verify sidecar parity before cutover.** Run `compareWorkKindWithSidecar` and `assertSidecarParity` against the corresponding `<entry>.<activity>` sidecar entry (and inspect `readOrphanWorkBindings` for bindings with a missing or unresolved `binding.work`), passing `workspaceRoot` so `.ia/distributions.lock.json` kit provenance resolves (including kits installed from npm packages; without `workspaceRoot`, store-installed kits compare as `name-only`): exact kit + capability + profile parity returns `match`; differing capability, profile, or kit returns `divergent`; workspace-local or unverified kit provenance returns `name-only`; invalid band-100 bindings (including refused bindings or orphan work bindings in the workspace, under a shared root, or outside all declared source folders when a work kind appears unbound, or a refused replacement binding; band-90 adopted kit orphans do not refuse host parity), conflicts, narrowed scopes, or unknown work-kinds return `refused`. `assertSidecarParity` fails closed (`IA-CORE-BINDING-DIVERGENCE`) on `divergent`, `name-only`, and `refused`.
4. **Replace a binding by explicit supersession.** Never silently delete or duplicate a live work binding: author the replacement `@execution-binding` with `relationships.supersedes @execution-binding <prior>` (either on the same `@work-kind` or on a replacement `@work-kind` that supersedes the prior kind) so at most one binding per live `@work-kind` is active. Retired historical bindings remain valid even if their old `@capability` is later removed.
5. **Library activation, `workspaceFacts`, format-4 pins, and rollback.** Hosts calling the `@inventarch/runtime` library API `activateWorkKindBinding(handle, { within, workKind, workspaceFacts, sidecar, pin })` must pass explicit `workspaceFacts` (`hasGitTree`, `host`) whenever the bound capability declares `git-tree`, `no-git-tree`, or host markers in `serves.requires` (unevaluated requirements refuse activation with `IA-CORE-WORK-COMPAT`). Passing `pin` verifies `workspaceRoot` against `handle.root`, derives kit provenance from the admitted capability, and writes a dedicated format-4 seven-tuple pin at `work-binding.json` (with `work-binding.<revision>.json` history, coexisting alongside format-3 activity `binding.json` pins in the same task folder); revalidation checks checkout root (`IA-CORE-RUN-MISMATCH`) and work-kind/binding/capability/profile/kit digests (`IA-CORE-REBIND-REQUIRED`, cleared only by explicit `rebind: true`). To roll back, restore the prior `.ia/bindings.json` entry and supersede or remove the native `binding.kind work` record together; older hosts ignore native `kind work` records while `.ia/bindings.json` remains present.

## 3 Checks sidecar

`checks.json` is `{format: 1, checks: {<name>: {argv, cwd?, record?, timeout?, arguments?}}}`. `argv` is a non-empty list of strings and is run without a shell. `cwd` is `workspace` (default), `kit` or `plugin`. `timeout` is a positive integer of seconds (default 600). A name that is not also a `@check` record of the kit is dropped and reported as undeclared. The tokens `${IA}`, `${NODE}`, `${WORKSPACE}`, `${KIT}` and `${PLUGIN}` are substituted, and an argument slot declared in `arguments` is filled by name.

The reference checker runs one declared check by name and nothing else. It picks the kits in this order ([`check.mjs` lines 55 to 78](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/check.mjs#L55-L78)): the task's pin, when one exists, in which case `--kit` only narrows to one of the pinned kits; else `--kit`; else every kit the repository's `.ia/bindings.json` names (bindings and defaults) that the plugin carries; else the kits installed in the repository that the plugin carries. The first of the chosen kits that declares the check runs it. An undeclared name refuses `IA-CORE-CHECK-UNKNOWN`. Only a trusted kit runs a check: another kit's check is refused with `IA-CORE-KIT-UNTRUSTED` and runs nothing. A check runs with an allowlisted environment, its process tree is killed at its deadline, and its output is bounded and kept as evidence.

## 4 Delivery sidecar

`delivery.json` is `{format: 1, whole: [<capability name>, ...]}`. The resolver chooses the instructions a packet carries from the cells the position delivers at the lane's scope key, and from every cell of the bound capability's playbooks (read by identity). It delivers every cell of those playbooks, not only the position's, in two cases ([`resolve.mjs` lines 246 and 251](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/resolve.mjs#L246-L251)):

1. the activity is a whole procedure, because `isWholeProcedure(entry, activity)` is true or the bound capability is listed in `whole`. `isWholeProcedure` reads the core's built-in `WHOLE_PROCEDURE` table ([`lib/workspace.mjs` line 66](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/lib/workspace.mjs#L66)), which is empty in the reference: the core names no whole activity, and a kit declares its own whole capabilities here;
2. the position delivers none of the bound playbooks' cells (`!own.length`, where `own` is the position's cells that belong to the bound capability's playbooks). Cells the position delivers for other playbooks are never delivered as the procedure.

Otherwise the packet carries only the position's cells for the bound playbooks. A capability with no playbooks but with checks carries no cells, and a capability with neither refuses `IA-CORE-COMPOSITION-MISSING`. A listed name that is not a `@capability` record of the kit is dropped and reported as undeclared. Without the file no capability is whole.

## 5 Kit bindings sidecar

A kit's own `bindings.json` is `{format: 1, recommend: {"<entry>.<activity>": {capability, profile?}}, unbound?: [<capability name>, ...]}`. `recommend` is what the kit suggests a repository bind. The core applies nothing by itself, and a recommendation is written to the repository's bindings only on an explicit apply. `unbound` lists the capabilities that may be resolved outside a workspace; when it is absent every capability may be. A key or name whose capability (or profile) is not a record of the kit is dropped and reported as undeclared.

## 6 On-write sidecar

`onwrite.json` is `{format: 1, onWrite: [{name, extensions, marker?, maxDepth?, argv, timeout?}]}`. An entry matches a written file when the file name ends in one of its extensions (compared without case) and, if a `marker` file name is given, that file exists in the written file's folder or in one of the `maxDepth` folders above it (default 12, at most 64). A match runs `argv` (`${NODE}`, `${KIT}` and `${PLUGIN}` only) with the hook payload on stdin. `timeout` is a whole number of seconds from 1 to 25 (default 20). The `additionalContext` the command answers with is handed to the session, at most 8,000 characters in all. The reference hook only reads and never blocks: an error, a timeout, or output that is not a hook answer is dropped. Only a trusted kit's commands run.

## 7 Lanes and scope

A lane is one of `work`, `delivery` or `knowledge`. An activity states a shape and a phase to the position. An activity the table does not name takes its lane's default, and an explicit shape or phase overrides either.

| Lane | Default | Named activities |
| --- | --- | --- |
| `work` | governance, plan | task, decision (governance, plan); dependencies (sequence, plan); delegation (execution, act); progress (context, orient); completion (learning, learn) |
| `delivery` | execution, act | understand, diagnose (context, orient); design (governance, plan); change (execution, act); review, deliver (learning, learn) |
| `knowledge` | context, orient | find, explain, packet (context, orient); place (governance, plan); reconcile (learning, learn); maintain (execution, act) |

Lanes, keys, words and phases are closed tokens. A subject is carried as the caller gives it and never reaches a position; the packet and the pin keep only `sha256:<hex>` of it.

The lane catalogue lists, for one lane, the keys that available kits recommend (section 5) and the capabilities they declare whole (section 4), each with its kit, version, capability, description and state.

## 8 The packet and the pin

Resolution reads the repository's binding, then the task's pin, then the kit's read root, then the position for the lane's scope, then the capability's playbooks, checks and effects, and assembles a packet. The packet's `digest` is the SHA-256 of its sorted-key canonical form, with the envelope and the binding excluded, so the same inputs give the same digest on every host.

Task pins live under `<IA home>/work-v1/<project>/<task>/`. The project is `<folder slug>-<workspace key>` when the runtime derives it, for a task given without a project: the workspace folder's name as a slug, at most 111 characters, then the first 16 hex digits of the SHA-256 of the workspace's real path. A project the caller gives is that caller's own namespace and is used as given. Pins are format 3; format 1 is read as format 3. The exact method bytes are retained under the closure store, so a pinned task reads them even when the kit is no longer installed.

A pin belongs to one workspace directory. Every read and write checks that the pin's `workspace.root` is physically that directory, whatever its spelling, and refuses `IA-CORE-RUN-MISMATCH` otherwise; a refused write changes nothing. Two writers of one pin take turns through the folder `.binding.lock`. A lock that stays held refuses `IA-CORE-PIN-CONFLICT` and names its path; it is never taken over, so after a crash the operator removes that folder.

Under a derived project, the pin there wins. When there is none, an earlier pin under the workspace folder's name, or under the name of a link the workspace was reached by, is read in place if it and all its history belong to this workspace and no other such pin does. The next update carries it over once: its revisions are copied byte for byte under the derived project, the new revision supersedes the last of them, and the earlier folder is never changed. Any other earlier pin is left untouched, the task starts at revision 1, and the packet's `missing` carries a note of kind `pin`.

## 9 The door contract

The MCP door exposes the method lanes through three tools: `ia_session`, `ia_catalogue` and `ia_method`. They take structured input only. These rules bind them:

- Each takes an optional absolute `root`. It must be the launch root or a row of `<IA home>/workspace-locations.json`, or the call refuses `IA-CORE-ROOT-UNREGISTERED`. The match is the directory on disk, never the spelling, and the tools then use that directory's real path. They never look for a workspace above the root: `ia_method` at a root without `.ia/src` refuses `IA-CORE-NO-WORKSPACE`. A root holding `.ia/src` must open, and its governing mandates must admit the read mode for the default actor.
- For carriers accepted by both readers, `ia_method` returns the packet the reference resolver prints, field for field and with the same digest, for the same consumer, bindings, kit bytes, carrier and task. Only the envelope differs. The door sets `host` to `mcp-door` and `cliSource` to `in-process`.
- Callers that can consume conditional rule references request `packetContract: 3` (reference resolver: `--packet-contract 3`). The default is 1. A version-1 request whose position leaves a rule undecided returns `IA-CORE-CONDITIONAL-PACKET-REQUIRED`, not a partial or unconditional method packet. Unsupported contract values are usage errors. A refusal never changes the route or writes a task-pin revision.
- For contract 3, a rule that applies at the position remains `when: always`; a contradicted rule remains omitted; an undecided rule is `{identity, digest, when: 'activation', activation}`, with the exact condition text delivered by the position. Callers do not re-parse the prose or assume it either holds or is optional. Resolve it through the authoritative position for an affected operation or stop and report what remains undecided. The contract number and exact references are digested; resolved packet/1 bytes and digest inputs are unchanged. The opt-in qualified retained packet/2 is a separate contract.
- A `task` pins under `<IA home>/work-v1/<project>/<task>/`, where the door derives the project, `<folder slug>-<workspace key>` (section 8). The reference takes its project from the caller: one who wants the door's pin passes the project shown in the `ia_session` briefing's task label, `<project>/<task>`, once that project is the derived `<folder slug>-<workspace key>`. A label under the folder name alone is an earlier pin that the door's next update for the task carries over; resolve with the derived project after that.
- When the bundled folder is a plugin's `config/kits`, the pin covers the plugin's `scripts/` and three required support files. Both readers retain the selected host manifest, `config/qualified-process-tools.json` and `config/trusted-publishers.json` at their original relative paths, so a pin written by either reader verifies in the other.
- For a new capture, the door checks `.claude-plugin/plugin.json`, `plugin.json`, `.codex-plugin/plugin.json` and `gemini-extension.json` in that order. It calls `lstat` on each component below the plugin root. Only `ENOENT` during that check permits trying the next candidate. Other filesystem errors propagate. A symbolic link (including a dangling link), a non-directory parent, a non-regular manifest or the absence of every candidate stops capture with `IA-CORE-CLOSURE-INTEGRITY`.
- The [reference resolver](https://github.com/inventarch/marketplace/blob/main/plugins/ia/scripts/lib/retained.mjs) retains the selected manifest as opaque bytes. The door also requires a UTF-8 JSON object on capture. A malformed manifest or one over 256 KiB stops capture with `IA-CORE-CLOSURE-INTEGRITY`. The door skips a leading UTF-8 byte order mark only when parsing. Both readers hash and retain the exact bytes, including that mark. Existing pins verify against the stored inventory without repeating host manifest selection or validation.
- `ia_session` at a workspace whose installation needs restoring (a fresh clone of a committed lock) opens with no workspace instead of refusing, and adds a `restore` field and a briefing line that says to run `ia restore`.
- `ia_session` records an optional `claim: {path, mode}` as advisory, never fenced: a path relative to the workspace root that stays inside it, of 1 to 1,024 characters counted in Unicode code points, and a mode, read or write; anything else refuses `IA-CORE-USAGE`, before the root is checked. Session logs have a storage budget (runtime SPEC, session log budget). A session whose start the budget has no room for, or that still finds the sessions folder's lock held after 5 seconds, opens without logging its start, and its `unlogged` field carries `IA-CORE-SESSION-LIMIT` or `IA-CORE-SESSION-LOCKED` with the reason, which the briefing repeats. A session log or sessions folder that is not safe to write refuses `IA-CORE-SESSION-UNSAFE`.

## 10 Not specified here

This specification does not define `handlers.json`, the hosted services that supply curated methods, or the contents of the language base. Nothing in it grants authority: a binding or a check selects what runs, and the governing mandates still decide whether a move is allowed.
