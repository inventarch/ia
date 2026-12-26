---
id: spec-desks
genre: spec
title: Desks
status: draft
created: "2026-12-23"
last-reviewed: "2026-12-23"
owners: [inventarch]
---

# Desks

This is a proposal. Step 2 of section 7, the word itself, and rules 1 to 4 of step 3 are implemented; the contracts it names stay in force until they are amended.

IA has words for a language (`@system`), for the boundary of some work (`@workspace`), for a procedure (`@playbook`), for tools (`@capability`) and for a release (`@distribution`). Before this proposal it had no word for the place that ties them together: who does one kind of work, what comes in and what goes out, which procedure is followed and where the work goes next. A workspace that needed one, such as a publishing workspace with an editor, a writer, an art desk and a fact-checker, had to describe that arrangement in code or in prose. This proposal adds one word, `@desk`, gives each of the five ideas around it one test, and states rules that `ia validate` can enforce.

## 1 Five ideas, one test each

| Idea | It is | Test | Record |
| --- | --- | --- | --- |
| System | Words, their schemas and the code that gives them meaning | Does it add kinds of record that others must share and that no existing system owns? | `@system` |
| Workspace | What the work is: a purpose, an owner, records and an audience | Does it have its own purpose, an owner who decides and records that persist under its own audience or custody rules? | `@workspace` |
| Desk | How one kind of work is done inside a workspace | Does it take something in, work on it in a set way and hand something on? | `@desk`, new |
| Kit | A versioned set of tools that desks share | Is it a capability, operation, template or check that more than one desk can use? | `@distribution` |
| App | Running software with users | Is it running software with users? | none |

The tests for a system, a workspace and an app are questions 1, 3 and 7 of the [boundary order](../../../.ia/src/systems/governance-system/records/canon/boundary.ia), shortened. The change is in question 4, which calls a kit "a repeatable way of doing a kind of work that more than one workspace could perform". This proposal splits that in two: the way of doing the work belongs to a desk, and a kit is the tools that desks share. A pencil is a pencil, and the editor and the artist use it differently. A new kind of work then needs a desk, not a new kit.

## 2 The desk record

`@desk` joins `workspace-system`, beside `@workspace`. A desk is part of how a workspace is organized, which that system already owns, so question 1 asks for no new system. A desk lowers to a binding: it connects an occupant to the work done there.

```ia
@desk editor
  meaning
    says "Chooses which updates become stories and assigns each one."
    answers "Which updates are worth a story, and who works on each?"
  seat
    workspace @workspace publishing
    entry true
    occupant @agent editor
  work
    takes [observation]
    gives [task]
    activities ["select governance plan", "assign execution act"]
    method @playbook story-selection
  relationships
    routes to @desk writing
    routes to @desk art
```

| Field | Required | Holds |
| --- | --- | --- |
| the name | yes | Lowercase letters, with single hyphens allowed between them, so that it can lead a binding key; unique in the repository, whatever the workspace; not `work`, `delivery`, `knowledge` or the retired `development` |
| `seat.workspace` | yes | The one workspace the desk sits in |
| `seat.entry` | no | Set, as `entry` or `entry true`, on the front desk, where requests from other workspaces arrive; a desk without it, or with `entry false`, is not an entry desk |
| `seat.occupant` | yes | The `@agent` who works there |
| `work.takes`, `work.gives` | yes | The words the desk accepts and the words it produces |
| `work.activities` | yes | Each activity as `<name> <shape> <phase>`, as a lane names its activities today: three words separated by whitespace, with whitespace around them ignored; the name is a lowercase name that may hold digits and hyphens, as in the activity part of a binding key, and never `*`, which a binding keeps for itself; the shape and the phase are ones the language defines |
| `work.method` | no | The desk's own `@playbook` |
| `routes to` | no | The desks the work goes to next |

A desk grants nothing: the occupant's `@mandate` bounds what may happen there. A desk lists no tools either: a binding places a kit's tool on a desk (section 4).

A desk's identity is `workspace-system/binding/desk/<name>`, and the workspace is not part of it. Two desks of one name that a repository authors at the same band are both refused, even when they sit in different workspaces: with `IA-LANG-IDENTITY-COLLISION` when one file holds them, and with `IA-GRAPH-IDENTITY-TIE` across files. A key such as `editor.select` therefore names one desk. A second workspace in the same repository names its desk differently, for example `recipes-editor`. A desk authored in the repository replaces an installed desk of the same name, as an authored record replaces any installed record of its identity, and routes and keys that name it then mean the authored desk.

## 3 What `ia validate` checks

Rules 1 to 4 become checks built into the language, beside the workspace structure checks. They run wherever a desk is declared, with no law present, and they report as warnings, as those checks do. A canon law would not reach every workspace: a workspace that `ia init` creates holds the language base only, and the canon laws ship in the system packages, not in that base. Rule 5 becomes a canon law with a check, because it relies on the canon's kit detection. Each rule has a passing and a failing case. The rules apply to declared desks, the `@desk` records; the built-in desks of section 4 are not records.

1. A desk sits in exactly one workspace. That workspace composes the systems that register the desk's `takes` and `gives` words. A word of the language's built-in systems, `floor` and `taxonomy`, needs no system in that list. A word that no system registers and a word whose system the workspace does not compose are two separate findings.
2. A workspace that declares desks has exactly one entry desk among them. Where the workspace names a public agent (`composition.public-agent`), that agent is the entry desk's occupant. Where it names none, as in a workspace that `ia init` creates, the occupant is not compared.
3. A desk routes only to a desk of its own workspace, or to the entry desk of another workspace whose records are admitted with it. Work crosses between workspaces through the front desk.
4. A desk's name and its activity names fit a binding key, and an activity's name is never `*`. The desk's name is read as written, before the language lowercases it for the identity, so `@desk Editor` is reported. Each activity is a name, a known shape and a known phase. The activity names are unique within the desk, and the desk's name is none of `work`, `delivery`, `knowledge` or `development`.
5. A kit ships no desk, and the kit laws stay in force (`canon-c4-kit-words`, `canon-c5a-kit-workspace`, `canon-c6-kit-scripts`). A desk is shipped when a kit's distribution lists it or when it sits under a kit system's folder. Those are the two ways the check behind `canon-c5a-kit-workspace` finds a shipped workspace; its exception for the repository's own `.ia/src/workspace.ia` has no equivalent here, so a desk that a distribution lists is shipped wherever it is authored. A repository that publishes a kit can still declare desks for its own workspace, outside those. Like the kit laws, the rule is a finding of `ia validate` where its law is in force, not a refusal to install.

Rules 1 to 4 read records only. Where a record that a rule needs is not among the admitted records, such as a desk's workspace, the desk a route names, or the public agent or the occupant that rule 2 compares, the rule says that it was not checked there and reports no breach, as the workspace structure checks do. It still reports what it can decide without that record, and the unresolved reference keeps the warning it already gets. Rule 5 relies, like the kit laws, on the canon's kit detection, which is a heuristic until the language designates kits explicitly ([compliance SPEC](../../../packages/compliance/SPEC.md)). `ia validate` evaluates rules 1 to 4 in every workspace, and rule 5 where its law is present, authored or installed. Raising a rule from a warning to an error is a separate change. `ia kb check` does not evaluate workspace compliance today ([consumer CLI contract, section 7](../consumer-cli-contract/README.md#7-knowledge-commands)), and this proposal does not change that.

## 4 The three lanes are built-in desks

A binding key today is `<entry>.<activity>`, and the entry points are closed: `work`, `delivery` and `knowledge` ([kit runtime, section 2](../kit-runtime/README.md#2-bindings); [`bindings.ts`, line 15](../../../packages/runtime/src/method/bindings.ts#L15)). Each lane has a default shape and phase and its named activities ([section 7](../kit-runtime/README.md#7-lanes-and-scope)). That is already a desk: a named place with its activities, where a kit capability can be bound to each one.

Proposed:

- Every workspace has the three lanes as built-in desks. A workspace adds its own with `@desk` records.
- A key is `<desk>.<activity>`. The activity part keeps today's grammar: a lowercase name that may hold digits and hyphens, or `*`. The desk part is lowercase letters today, and a declared desk's name may also hold single hyphens between them; that widens the key pattern and changes no key that is valid today. Selection is unchanged: the exact key, then `<desk>.*`, then `defaults.<desk>`, with `precedence` for ties.
- A binding places a kit's tool on a desk: it names the kit and the capability that answer one activity. The resolver checks that the kit is installed, as it does today. A desk never pins or installs a kit. A kit's own recommendations ([kit runtime, section 5](../kit-runtime/README.md#5-kit-bindings-sidecar)) keep naming built-in desks only, so a declared desk is bound in the repository's bindings file.
- A built-in desk keeps its table and its default, so an activity it does not name still takes the lane's default. A declared desk answers only the activities it names: a key for any other activity is refused, and the message lists the desk's activities. So is a key whose activity the desk declares twice, or in a form that does not read: rule 4 warns about it in `ia validate`, and resolution refuses it.
- A key on a desk that is neither built in nor declared is refused, as an unknown entry point is today (`IA-CORE-USAGE`), and `development` keeps its rename message.
- The method reaches a desk in one of two ways. Either the bound capability's playbooks are the method, as at every built-in desk today. Or a declared desk names its own (`work.method`), and then:
  - The packet's instructions come from that playbook, read from the repository's own records and not from the kit. They are the cells that the repository's position delivers for it, seated at the desk's workspace, at the activity's shape and phase, and every cell of it when that position delivers no cell with text for it. A row that only reports a missing cell is not a cell. An explicit seat, shape or phase in the request still overrides the desk's, as it does for a lane ([kit runtime, section 7](../kit-runtime/README.md#7-lanes-and-scope)). This follows the rule of [kit runtime, section 4](../kit-runtime/README.md#4-delivery-sidecar) for a capability's playbooks, which are read from the kit, with one difference: there, a row that only reports a missing cell still counts as delivered, and this proposal leaves that as it is. A desk's playbook has no `whole` list, because that file belongs to a kit.
  - The bound capability supplies the tools and checks only, so a capability with neither playbooks nor checks resolves there.
  - A task pinned at the desk retains the playbook under the key it resolved, beside the kit's bytes, because two desks can bind one kit and name different playbooks. A later resolve of that key for the task reads the retained playbook, and a rebind replaces it, as it replaces a retained kit.

  This second way amends kit runtime section 4, where a capability with neither playbooks nor checks is refused (`IA-CORE-COMPOSITION-MISSING`), and section 8, which lists what resolution reads and what a pin retains.
- At a declared desk, with or without a method of its own, the packet also names the bound capability's operations and templates (`composition.operations`, `composition.templates`), each in a member of its own that lists record identities and is left out when it would be empty. No packet carries them today: resolution reads a capability's playbooks, checks and effects only. They are covered by the packet's digest when present, and a packet that names none, as every packet at a built-in desk, keeps the digest it has today.
- A method that stays with its author is supplied by the author's hosted service, on the separate path that `canon-hosted-method-path` and [the hosted-service relationship](../../reference/hosted-service/README.md) describe. This proposal does not specify that path.
- A binding that resolves today still resolves wherever the new version can still read its kit (the kit's `works` range and its language base), and the same request, for the same consumer, bindings, kit bytes, carrier, task and pin, gives a packet with the same digest. A kit that a plugin carries has the plugin's scripts in its digest, and step 4 changes the reference resolver, whose entry list is closed too. Such a kit gets a new digest on an unpinned resolve or a rebind under the new carrier, while a pinned task keeps reading the carrier it retained.
- A declared desk is found where a lane is found. `ia_catalogue` takes a declared desk's name and lists the activities its record declares, each with its key, shape and phase and with the binding that selection picks for it (the exact key, then `<desk>.*`, then `defaults.<desk>`, with `precedence` for ties), or as unbound where selection finds none, or as in conflict where selection refuses (`IA-CORE-CONFLICT`). A refusal that comes later in resolution, such as a task pinned to another kit, is not the catalogue's to report. `ia_session` returns the workspace's declared desks in a field of their own, because its briefing is cut at 2,500 characters. Both name only the three lanes today. The door also limits a lane name to 16 characters, a key to 96 and the catalogue's word filter to 64, and a desk's name can be longer. Step 4 sets those limits for desks and gives rule 4 the same ones, so that every desk and activity that rule 4 accepts can be found and called through the door. Rule 4 does not limit length until then.

How a kit is used at a desk then has an exact answer: the binding picks the tool, the desk's method says when to use it, and the occupant's mandate bounds it.

## 5 Apps

The boundary order already says what an app is: running software with users (question 7). It is a different container from a workspace: it serves desks to the people who use them, while the records stay in their workspaces. Nothing here builds apps. The one seam is that an app finds a workspace's declared desks, their activities and their routes in the desk records, and the built-in desks in the core's table, so apps need no new word.

## 6 Migration

- `@workspace` keeps `composition.public-agent`, the intake participant that receives cross-workspace requests, and `composition.private-agent`. Rule 2 of section 3 reports an entry desk whose occupant is not the workspace's public agent. A later release can retire the two fields once desks carry them.
- `@harness` and `@agent-profile` do not change. A harness still composes profiles and execution bindings in a workspace under a host contract. A profile names its agent, so a desk reaches its occupant's profiles through the agent and names none itself.
- The canon changes through an `@improvement` against each rule it touches, as `canon-change-proposal` asks:
  - `canon-boundary-order` gains a desk question after question 3, numbered 3a so that the rows other records cite keep their numbers (`canon-customer-corpus-workspace` cites rows 2 and 3). The count changes with it: the convention's "eight boundary questions" become nine, and the "ninth matrix row" of `canon-distribution-release-form` becomes a tenth. Questions 2, 4 and 8 place the method at a desk where they now place it in a kit: "how such a space works is a kit", "a repeatable way of doing a kind of work" and "method stays in kits".
  - `canon-boundary-authority-order` reads desk methods where it reads kit methods, and `canon-boundary-made-by-many` reads desk where it calls the making a kit.
  - The kit laws do not change.

  These change what the rules mean, so the owner accepts them (`canon-change-acceptance`).
- Existing kits keep working: they keep their playbooks, which remain the method wherever a desk names none (section 4).

## 7 Order and acceptance

1. This specification, then the `@improvement` records for the canon changes in section 6.
2. The `@desk` word: its schema, discriminator, authoring guide and generated outputs, workspace-system's consent to `route` between desks, and its steward's cover of `desk`. Accepted when the example in section 2 validates in a fixture workspace and a desk with an unknown field is refused. Done: the [desks example](../../../examples/public-language/records/desks.ia) holds it under the examples' own names, and the public-language tests refuse a section the schema does not list, a field it does not declare in one of its sections, a desk with no `seat.occupant` field, an occupant that is not an agent, a workspace or a method of the wrong word, and a route to a record that is not a desk. As for every closed schema, the checks for unlisted sections and undeclared fields do not cover the record's head or the floor's `cognition` and `activation` sections, which the language reads by its own grammar. A reference of the right word, or a route to a desk, whose target is not an admitted record is a warning.
3. Rules 1 to 4 as built-in checks and rule 5 as a canon law with a check. Accepted when each rule has a passing and a failing case, with rule 2 covered for the entry desk and for its occupant, a workspace that `ia init` created reports a broken rule 1, 2, 3 or 4, and this repository's own workspace, which declares no desk, still validates. Done for rules 1 to 4: the checks `DESK-SEAT`, `DESK-ENTRY`, `DESK-ROUTES` and `DESK-NAMES` are built into the language beside the workspace structure checks and report under `IA-COMP-WORKSPACE-STRUCTURE` as warnings ([compliance SPEC](../../../packages/compliance/SPEC.md)). The compliance tests hold a passing and a failing case for each rule, with rule 2 covered for the entry desk and for the occupant of every entry desk; a workspace that `ia init` created reports a broken rule 1, 2, 3 and 4 and is still admitted; and this repository's own workspace, which declares no desk, still validates and gets no desk verdict. A workspace that declares a desk gets a verdict for each of the four checks. Where that verdict is evaluated, a `@check` that reads it passes with the rule kept and fails with it broken, and a broken rule still refuses nothing, since each breach is a warning (C34 in the compliance SPEC). A workspace, an agent or a desk that a rule needs and that is not among the admitted records is reported as `not-checked-here`, with a not-evaluated verdict, and the rule still reports what the records it sees decide. A CLI test holds rule 4's reserved names to the runtime's entry points. Rule 5 is not done.
4. Desk keys in method resolution, and packet assembly at a declared desk (section 4). Accepted when:
   - every binding that resolves today, and whose kit the new version can still read, resolves to a packet with the same digest for the same request, consumer, bindings, kit bytes, carrier, task and pin;
   - a key on a declared desk resolves with that desk's shape, phase and method, read from the repository at the desk's workspace, and a playbook with no cell for the activity's phase is delivered whole;
   - a declared desk's packet names the bound capability's operations and templates, and a packet that names none keeps its digest;
   - a task pinned at the desk keeps, for each key, the playbook it was pinned with;
   - a key whose activity the desk declares twice, or in a form that does not read, is refused;
   - `ia_catalogue` and `ia_session` return the declared desks, the catalogue shows as in conflict an activity whose bindings selection cannot order, and every desk and activity that rule 4 accepts can be found and called through the door.

   The step names the release of the reference resolver that accepts desk keys. A desk named like an inherited property, such as `constructor`, must not be taken for a renamed entry point.

Within 3.x, each step keeps what the 3.8.1 compatibility test checks: the same export map and publish settings for each package present both at 3.8.1 and now, every 3.8.1 runtime export of the ten packages it names, and the constant values it pins. The built-in entry list stays as it is, and declared desks resolve beside it.

## 8 Not in this proposal

- **Lineage of each piece of work.** Tying a published story to the updates that fed it needs a record of what a desk took in and gave out on one occasion. No record ties a piece of work to a desk today, so no check could verify it.
- **A system's engine.** Six of the eleven public systems carry no code in their own folder. Naming the package that implements a system's words needs a field on `@system`.
- **Bindings as records.** Bindings stay in the repository file that kit runtime section 2 defines.
- **Apps.** Section 5 names the seam only.
- **How one piece of work fans out and comes back.** A route says where a desk's work may go next. Whether a desk gives one piece of work to one desk or to several, and whether it waits for all of them, is said by its method and by the tasks it gives, not by the route.
- **A release form for desks.** Rule 5 keeps desks out of kits, and this proposal adds no other way to release a set of desks. Until apps are specified, desks are shared by copying their records.

## 9 The open question

Should a new kit still carry playbooks? The recommendation is yes, for now. A bound capability's playbooks are the only way a procedure reaches a built-in desk today, so a kit that brings a procedure to one of the three lanes needs them. A kit written for desks that name their own method needs none, and can ship capabilities, operations, templates and checks alone. This can be decided again once a built-in desk can take a method from the workspace.
