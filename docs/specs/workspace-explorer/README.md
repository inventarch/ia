---
id: spec-workspace-explorer
genre: spec
title: Workspace explorer
status: draft
created: "2026-12-28"
last-reviewed: "2026-12-28"
owners: [inventarch]
---

# Workspace explorer

This is a proposal. It changes no code, and the package contracts it names stay in force until they are amended.

Two pages open under the tool name `ia_open_explorer`: the workbench in the [`ia` plugin](https://github.com/inventarch/marketplace/tree/main/plugins/ia) and the explorer in [#427](https://github.com/inventarch/ia/pull/427). Both read the right data: every record, link and plan compared matches the `ia` CLI. What can improve is what a person sees first, how current it is, what stays on disk and which workspace opens.

The proposal is one read-only page that:

1. opens on what is blocked and what can start;
2. gives the same answer as text, for a host that shows no page;
3. reads the files again on Refresh;
4. keeps questions in memory, and writes a trace only when that is turned on;
5. shows the workspace that was asked for, or says why it can't.

The maintainers have one contract decision to make: whether a client may have the MCP door read its workspace again. Only Refresh needs it (section 4).

## 1 What was tried

Both pages ran on macOS with Node 22, in Chrome through a small MCP Apps host. They were compared with CLI 3.13.0 on this repository (336 records, no plans) and on a larger private workspace (1,062 records, 26 plans, 199 tasks).

| | Workbench, plugin 1.10.2 | #427 at `84ea4d3d` |
| --- | --- | --- |
| Same records as the CLI | 336 of 336 | 336 of 336, and 1,062 of 1,062 |
| Shows what is blocked | No. Its lists stop at 100 records, and on the larger workspace those are all decisions | Yes, in the eighth of ten tabs, one plan at a time. All 26 plans match `ia next` |
| Refresh after a record changes | Shows the old record until its server restarts | Updates the graph and the records. Plans, Documents, Knowledge Base and the record in view keep what they showed if they were already open |
| Reply on opening this repository | 0.7 KB of text and 27 KB of data, the first 80 records | 0.3 KB of text and 0.7 KB of data. With a question, 48 KB of data, mostly ids and counts |
| Saved on disk by the server | No question or record text | Each question it runs, word for word |
| Started in a folder without `.ia/src` | Reads the README and task lists. This works well | Opens the first other workspace it knows, such as a neighbouring folder |

In Claude Code for VS Code the workbench page did not appear, and only the model received the data. Not tried: Antigravity, which #427 is written for, Claude Desktop, Copilot chat in VS Code, and any host on Windows.

## 2 Open on what is blocked

The first view lists open work in at most four groups. A prototype prints this for a small example workspace:

```text
Blocked (1)
- Print the first edition: waits for Approve the cover proof (open)
Waiting only for exit evidence (1)
- Order the paper: waits for Choose the paper (closed)
Can start (1)
- Approve the cover proof
Open decisions (1)
- Colour of the cover
Not listed: 1 held
```

| Group | What it lists |
| --- | --- |
| Blocked | Open tasks whose `ia next` verdict is `blocked`, except those in the next group, with their unmet prerequisites |
| Waiting only for exit evidence | Open tasks that are `blocked` only because closed tasks have no current exit evidence |
| Can start | Open tasks whose verdict is `unblocked` |
| Open decisions | `@decision` records with `status open` |

Each task appears once. One with any other unmet prerequisite, such as a conditional one, stays in the first group. The verdicts come from `deliveryView` for every plan and don't change. A record's `work.status` only decides whether it is listed and in which group.

The second group matters because a closed task without exit evidence still blocks the next one. On the larger workspace 20 of the 43 blocked tasks were in that group. Without it, the page would say that they wait for work that looks finished.

- All groups are read from one revision, over the whole workspace. Narrowing the page to a nested workspace shortens the lists and changes no verdict.
- "Revision" in this document is the full `revision` of a read. `DeliveryView.revision` is the authored one, which stays the same when new runtime evidence changes a verdict.
- A group shows its first eight lines, and a line its first three prerequisites. Both say how many are left out. Tasks keep the order of `ia next`.
- The last line counts the `proposed` and `held` tasks, and the open tasks that already have exit evidence.
- A plan that `ia next` refuses, such as one with a cycle, is named with its refusal, and the view counts the tasks it leaves out. Refused files and work records are counted too, even when no plan could be read.
- When nothing is listed and nothing was refused, the view says "No open work to list here", or "This workspace tracks no plans, tasks or decisions" if it has no work records.
- The graph and the other tabs stay one click away.

On six private workspaces with 1 to 26 plans, the prototype added at most 0.15 s to the 0.3 to 0.6 s it takes to open them. It printed at most 2.8 KB. One function beside `deliveryView` in `packages/runtime` can serve both #427's page and the text below.

## 3 The same answer without a page

A host may show no page, or keep it out of sight, and some hosts pass only the structured data to the model. So the reply of `ia_open_explorer` would be the same small answer in every host:

- The text is the first view: the workspace, its revision, when its files were last read, the groups, and what was left out or couldn't be read. When the workspace didn't open, it is the reason and what to do next.
- `structuredContent` holds the same answer and never a list of records. The page loads its lists with its own tools, as #427's already does.
- For a project without IA, the reply also keeps the method text that the plugin's skills follow (section 7).
- When the person asked a question, the reply says whether it was used and, if so, gives the id that the page needs to load the result.

## 4 Refresh reads the files again

The MCP door opens the workspace once, when it starts, and [R12](../../../packages/runtime/SPEC.md) says that the `Door` it holds has no remote refresh. The workbench asks that door, so its Refresh button gets the old records. The model is affected too:

- After a record changes on disk, `ia_get` returns the old one without saying so. The knowledge tools refuse with `IA-KB-SCOPE-STALE` until the door restarts.
- A door that started before `ia restore` keeps refusing reads after it, although `ia_session` works.

The proposal is a new tool, `ia_refresh`. The MCP server owns it, as it owns `ia_session`, so it also works when the workspace never opened. It opens a second `Door` beside the one it serves, with the same options, and then decides:

| What happens with the second `Door` | What the server does |
| --- | --- |
| It doesn't open, or a revision that the host pinned no longer matches | Refuses with the code and message that opening gave, and keeps serving the first one if there is one |
| Nothing differs: the revision, the adopted folders and the last `ia capture` are the same | Closes it and keeps the first one, so tokens stay valid |
| Something differs, or there was no first one | Serves it and closes the first one. Calls without `within` read the new records |

The tool takes no parameters. It returns the `revision` and whether anything `changed`.

After a swap, a token from before refuses with `IA-DB-SCOPE-UNAVAILABLE`, because another `Door` issued it, even when the files are changed back later. A knowledge tool answers it with `IA-KB-SCOPE-UNAVAILABLE`. The door's texts already tell the model to call `ia_scope` on that second code and on `IA-DB-STALE`, and would name the first one too. Tried by hand with two `Door`s from the 3.13.0 packages, the refusals, tokens and reads came out this way.

In the plugin the page and the model share one door, so a Refresh that finds changes also retires the model's tokens. The plugin runs the door version that a project pins, but lists the tools from its own file. For a door without `ia_refresh`, the plugin would answer the tool itself, for the page and for the model: it restarts that door and says that every token is retired. Passing the call on would only stop the door and blame project trust.

#427's server keeps its own copy of the workspace, and its Refresh already reads the files again. It would also keep the open workspace when the new read fails, and clear what the tabs, the open record and the build trace hold. If the open record is gone, the page closes it and says so. Both pages would show when they last read the files.

### The decision

The question is whether a client may have the MCP door read its workspace again.

| Option | Effect |
| --- | --- |
| Let the MCP server own `ia_refresh` | Works in every host, for the page and for the model. R12, the protocol table and `@inventarch/db` stay as they are. The MCP door's [`SPEC.md`](../../../apps/mcp-door/SPEC.md) gains the tool and the second token code |
| Add an operation `refresh` to the `Door` | Old tokens refuse as stale, as [D08](../../../packages/db/SPEC.md) says. But R12 changes, the protocol table gets a version 4 row, and `@inventarch/db` needs separate prepare and commit steps, because `Handle.refresh()` takes effect before it returns. The server must still open a workspace that never opened |
| Add an argument to `ia_scope` | One tool fewer. But `scope` is a version 1 row, which can't change, so only the MCP door would know the argument, as with `format` on `ia_context` |
| Let the plugin restart its door on Refresh | No contract changes, but a door used without the plugin stays old |
| Compare the sources on every call | Always current, but each edit would retire the model's tokens while it works |

The recommendation is the first option. The MCP door's `SPEC.md` would then say that `ia_refresh` is the only tool that replaces what the door holds, and that no tool writes to the workspace.

## 5 Questions stay in memory, and a trace is written only when turned on

In #427 the door writes traces only with `IA_TRACE_CONSULTATIONS=1`, but the app always writes them, to the same file. The proposal is one switch for both.

| `IA_TRACE_CONSULTATIONS` | Door | App |
| --- | --- | --- |
| Not set, the default | Writes no trace | Keeps its latest 150 questions in memory until it stops, and neither reads nor writes the trace file |
| `1` | Writes to the trace file | Writes to the trace file and shows the door's entries live |

When it is on:

- only its owner can read the file (mode `0600` where the system has modes), and the first write tightens one that is already there. The size limit holds on every write, large entries included;
- no new entry holds raw arguments, as #427's description already asks for the door. An entry keeps the tool, the coordinate, the records and the counts, but no question or search text, and an `ia_method` subject only as its hash, as in a packet or a pin of the [kit runtime](../kit-runtime/README.md);
- the app's `SPEC.md` and README say what the file contains, where it is and how to delete it. A file from an earlier build of #427 holds whole questions, so the README says to delete that one.

## 6 The workspace that was asked for

#427 can show another workspace than the one asked for. Started in a folder without `.ia/src`, it opens the first other one it knows. Given a `root` that is relative, doesn't exist or isn't a workspace, it stays on the one already open. The reply names the workspace it shows, but doesn't say that it is a different one. The description of #427 already asks to restrict switching to authorized roots. The proposal:

- **Which folders.** The same ones that the door's method tools accept: the folder the server was started in, and the rows of the door's registry, `workspace-locations.json`. Neighbouring folders and #427's `IA_WORKSPACES` variable no longer count. No public command adds a registry row yet, so unless someone wrote one by hand, this is the start folder alone. Each folder is matched on disk and its mandates are checked, as `resolveRegistered` and `checkRoot` do for the door's method tools. The list of past questions covers only those folders, matched the same way each time it is read. The check runs again on Refresh, and a workspace that is no longer allowed closes.
- **Any other folder** refuses with `IA-CORE-ROOT-UNREGISTERED`, and a relative path with `IA-CORE-USAGE`, so both codes mean the same as in `ia_method`. The message names the folder and says to start the explorer there.
- **No workspace here.** A folder without `.ia/src` says so and lists the workspaces that can be opened. It doesn't pick one.
- **A failed switch.** The new workspace is opened before the old one is closed, so after a failure the old one is still open.
- **Several pages.** Today all pages of one server share a single open workspace, so a second page changes what the first one reads. Each read from a page would carry its workspace and revision, as the workbench's detail reads already do, and its filter: the nested workspace, and whether shared records show. The server answers for exactly that, or says that the page is out of date. The page drops a reply that no longer matches what it shows, as the workbench's page already does.
- **A workspace that doesn't open.** The page gives the reason and the command that the CLI gives for it. When the installation needs restoring, that is `ia restore --apply --yes --root <folder>`. Refresh then opens the workspace.

In the plugin, the folder that the host trusts stays the only one that opens, as today.

## 7 One page

Keep #427's page and its data, and give it the first view above. It is the better base because it reads every record and plan through the public packages, and its source is in this repository. From the workbench it needs:

- the plain project view, served from the plugin's own files as today, so a project without IA needs no npm access;
- the method text in the reply for such a project (`knowledge.structure`), which the plugin's skills follow;
- the check that the host trusts the folder;
- the inline size;
- the `objective` argument, which the plugin's skills use;
- the address `ui://inventarch/explorer.html`, which cards in old chats still ask for.

The plugin then ships this page in place of its own, under the same tool name. For a workspace with IA, the plugin's server already starts a pinned door and passes calls on to it. It would start #427's server the same way, at the same version as the door, and ask both to read again on Refresh.

Two things come with it:

- **Publishing.** `@inventarch/mcp-app` is marked private today and isn't on npm. A new name first needs [the owner's confirmation and setup](../../../tools/distribution/SETUP.md), so that is a step of its own, before the plugin uses it.
- **The end of the workbench.** A project that pins a supported version from before the app keeps the workbench, where only Refresh and the failure messages change. The plugin drops it in its first release whose oldest supported door has the app. That is IA 4 at the latest, because the plugin accepts only one major version.

## 8 Smaller changes

| Today | Proposed | Where |
| --- | --- | --- |
| Search needs the exact phrase. "blocking release" finds nothing in this repository | Use the word search behind `ia_search`. It finds 22 records, three of them with both words | #427 |
| A failed or refused call can leave an empty page, an endless "Computing…" or "[object Object]" | Keep the page, show the reason and what to do, and offer to try again | Both |
| A decision counts as decided once it has a choice, even if it was superseded or withdrawn | Show `work.status` | #427 |
| With no decisions to show, the tab suggests three workspaces by name, which the reader may not have | Say only that no decision matches | #427 |
| The overview counts recent sessions and lists task pins of every workspace, from fixed `*-v1` folders | Show only those of the open workspace, and find the folders with the runtime's `homeFolder` | #427 |
| The document list is partial and doesn't say so, and the reader also takes paths that aren't in it | Say that the list is partial, and open only what it lists | #427 |
| Opening can make the same calls twice, and the page reads the latest 60 questions again every 3.5 seconds | Load once, then ask only for new entries | #427 |

Three problems exist only in the workbench's page. The new page must not have them, and they stay in the workbench until it goes (section 7). The workbench puts a tick on the status "Done", while an IA task ends as `closed`, `dropped` or `superseded`. Its Graph starts from the first item in the list and not from the record that was just opened. It doesn't tell the host its height, so a long page scrolls inside a small frame.

## 9 Order and acceptance

Each step is useful alone and can be its own pull request. Its tests show the points listed under it.

1. **#427, before it merges:** sections 5 and 6, with the points its description already lists.
   - Without the switch, a question doesn't touch the trace file, and old entries in that file don't show.
   - With the switch, the door's entries show, new entries hold no question, search text or raw `ia_method` subject, and a large one keeps the file within its limit. Only its owner can read the file, even if it was there before.
   - A folder that `ia_method` would refuse as unregistered refuses here too, and so does an allowed one that can't be opened. Both times the open workspace stays open. One that is no longer allowed closes on Refresh.
   - Two pages on two workspaces, read in turn, each get their own data.
2. **The first view and its text, once #427 is merged:** sections 2 and 3.
   - An example workspace in this repository gives the expected groups, reasons and counts in the page, the text and `structuredContent`. It is built on the delivery fixture in `packages/runtime/tests`, and has a closed task without evidence, a dropped and a conditional prerequisite, a held task, a refused task, a plan with a cycle and more than eight blocked tasks.
   - Narrowing the page to a nested workspace changes no verdict.
   - After a question that was used, the page shows its result.
3. **Refresh:** section 4, once the decision is made. The MCP door comes first, then the plugin and #427's page.
   - After a record changes on disk, `ia_refresh` makes `ia_get` return the new one, and `ia_kb_read` too when the knowledge selection covers it. A token from before refuses, even when the file is changed back.
   - On a door that has `ia_refresh`, an old token still works when nothing changed. After an `ia capture` alone, `ia_position` reports it. When the workspace doesn't open, the old one keeps answering.
   - A door that started before `ia restore` opens the workspace.
   - On a project that pins 3.13.0, `ia_refresh` from the model restarts the door, and the next read returns the new record.
   - In both pages, Refresh updates the open record and every tab that was already open.
4. **The smaller changes:** section 8.
   - Each row has a test that fails on today's code.
5. **The first publication of `@inventarch/mcp-app`:** section 7, after the owner's confirmation.
   - The published package installs from npm and opens a workspace.
6. **One page:** section 7.
   - The new page shows the task list of a project without IA and without npm access, the four groups of a workspace with at least 1,000 records, and the restore command of one that needs it.
   - A card from workbench 1.10.2 opens the new page, and a project that pins 3.13.0 still opens the workbench.

Before step 6 ships, the page is also tried in Antigravity, Claude Code and VS Code, and on Windows.
