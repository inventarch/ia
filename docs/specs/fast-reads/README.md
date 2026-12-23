---
id: spec-fast-reads
genre: spec
title: Fast reads
status: draft
created: "2026-12-23"
last-reviewed: "2026-12-23"
owners: [inventarch]
---

# Fast reads

This is a proposal. Step one is implemented in [#419](https://github.com/inventarch/ia/pull/419). Nothing else in it is, and the package contracts it names stay in force until they are amended.

Reading one record costs the same as judging the whole workspace. Every `open` parses, builds and evaluates everything, so on a large workspace each command, hook and new door session waits several seconds before it answers. This proposal makes reads fast in three steps, each useful alone. The maintainers have one contract decision to make, on [D06](../../../packages/db/SPEC.md), and only the third step needs it.

## 1 Where the time goes

The workspace measured has 334 source files and 4,151 records, 3,305 of them authored there. It ran `@inventarch/cli` 3.13.0 on Node 22 on Windows. One `openWorkspaceSession` was profiled at 5.3 s:

| Work | Time | Share |
| --- | --- | --- |
| Building the graph (`load`) | 3.0 s | 57% |
| Reading and verifying inputs, done twice (`readInputs`) | 1.1 s | 20% |
| Preparing the views, parsing and compiling included (`viewBuilder`) | 0.5 s | 9% |
| Everything else, evaluation included | 0.7 s | 14% |

Two parts of `load` stand out. `snapshot` copies every record in order to freeze it, at about 1.5 s. `buildTextIndex` takes about 0.6 s, and only `search` reads the result. Parsing is a small part, so keeping parsed records alone would save little.

Timings on this computer varied by up to a factor of two between sessions. Compare the ratios, not the seconds.

## 2 Step one: do less work in `load`

1. Build the text index when it is first read, by a search or by serialization.
2. Copy each record once. `snapshot` made a new copy each time another index reached the same record. One shared frozen copy serves them all.

[#419](https://github.com/inventarch/ia/pull/419) makes both changes. Two pairs of runs compared it with `main` on the workspace above, with six opens per run and the builds alternating. The median open fell from 4,974 ms to 2,757 ms in the first pair and from 3,471 ms to 2,360 ms in the second. The revision, records, verdicts and two search results were identical.

An earlier trial froze the caller's records instead of copying them. Copying once is as fast, and the caller's records stay unfrozen and separate from the graph, so nothing changes for callers.

## 3 Step two: let a project supply a check

Only a built-in evaluator can enforce a blocking law. A host catalog can already declare another evaluator, and D13 can bind it, but no host implementation runs it in this release, so its outcome is `not-evaluated`.

A project that needs its own blocking rule must therefore patch the published packages. The workspace measured did this for three checks that decode images. They then ran on every open, reads included, and took the open from about 4 s to 12 s. The patches must also be redone for each release.

Proposed behaviour:

- `ia validate` runs an evaluator that the host catalog declares and the operator has approved. The process gets the workspace path and returns findings. It uses the `checks.json` form in the [kit runtime](../kit-runtime/README.md): an `argv` run without a shell, with a timeout.
- `open` never runs one. Opening a workspace must not execute a program that the workspace names.
- `ia validate` records the result against the authored revision and a digest of the files the evaluator declares as inputs. A read reports that result while both still match, and `not-evaluated` otherwise.
- A blocking law bound to such an evaluator fails validation when it fails, times out or cannot run.

The input digest matters. A check on images can go from pass to fail while the authored revision stays the same.

## 4 Step three: a stored index for reads

Keep the admitted graph in a SQLite file that a reading command can query without rebuilding it.

| Question | Proposal |
| --- | --- |
| Where | `.ia/.iadb/`, replacing `graph.json`, which saves no parsing or building today |
| Contents | Admitted records, edges, name and text postings, the report, and the revision |
| Key | The input fingerprint (sources, placements and the activation pointer), the open options that affect admission, the IA version and the index format |
| Freshness | Hash every source on every open, then compare. Never rely on dates or sizes |
| Written by | Any full open that admits the workspace, to a new file that is then renamed into place |
| Used by | `ia read`, `ia position`, `ia next`, search and the door's read routes |
| Never used by | `ia validate`, `ia preview`, `ia author`, install, update, restore and adopt. They always build fresh |
| When missing, stale or damaged | Build fresh, as now, and replace it |
| First version | The root view without a phase. Other views build fresh |

A prototype wrote a 26.7 MB index in 0.5 s from an open session. Opening it and running a first query took 12 ms, and hashing the 334 authored sources took 36 ms. It did not verify the installed packages, reproduce reach, phase or scope rules, or return `Node` objects. A real read would also pay for those, so expect well under a second, not 50 ms.

Use the existing postings and scoring for search. SQLite's own full-text ranking would order results differently. Load `node:sqlite` only when needed, as the publication lock already does.

### The decision on D06

D06 says a cached graph is accepted only after a fresh build matches it in full, because a matching stamp alone is insufficient. An index checked that way cannot save time.

The rule protects against a forged file. Someone who can write to `.ia/.iadb/` could make a read show a record that the sources do not contain. That person can usually edit the sources too, but a changed source appears in a diff and a changed ignored file does not.

| Option | Effect |
| --- | --- |
| Keep D06 | Reads stay as slow as a full build. Take steps one and two only |
| Relax D06 for reading commands | Reads trust the index after comparing its key. Commands that judge or write still build fresh, so a forged index cannot get a change admitted |
| Keep the index in the IA home, outside the workspace | As above, and a cloned or shared workspace cannot bring an index with it |

The recommendation is the third option. The index is then trusted no more than the installed tools beside it.

## 5 Order and acceptance

1. Step one, then measure again. It is the smallest change and helps every command, validation included.
2. Step two, which lets projects drop their patches.
3. Step three, only if reads are still too slow and D06 has been decided.

Each step is accepted when:

- the revision, records, verdicts and search results equal those of a fresh build, on this repository and on a workspace of at least 3,000 records;
- for step two, changing a declared input without changing any record turns a recorded pass into `not-evaluated`;
- for step three, a changed source, IA version, installed package or open option is never answered from an old index, and a damaged or half-written one is ignored;
- a benchmark in this repository records the open time before and after.

## 6 Open questions

- May input verification run once rather than twice per open? The second read detects sources that change during the build, so a cheaper comparison would have to give the same guarantee.
- How much slower are the first opens on Linux and macOS? Only Windows was measured.
