# What a result means

> [!TIP]
> **In short**
>
> - **Admitted** means the records conform to the language and their references resolve. It does not mean they are true.
> - A check with no evaluator reports **`not-evaluated`**. That is never a pass.
> - Naming an implementation or a hook in a record never installs it, runs it or grants it anything.

```mermaid
flowchart LR
  D["📝 Declared<br/>a record says so"]:::gray
  C["✅ Checked<br/>ia validate admits it"]:::blue
  E["🧪 Evaluated<br/>a bound evaluator passed or failed"]:::purple
  A["🔑 Authorized<br/>the host allowed it"]:::amber
  X["⚙️ Executed<br/>something actually ran"]:::green
  D -. "does not imply" .-> C
  C -. "does not imply" .-> E
  E -. "does not imply" .-> A
  A -. "does not imply" .-> X

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
```

IA keeps these five apart. Each is a separate fact, and having one does not prove the next.

## Which result answers which question

| Question | What answers it |
| --- | --- |
| Do the records conform, and do their references resolve? | `ia validate` reports **Admitted** with **0 errors**. |
| Are the records true and complete? | Not admission. A shared vocabulary makes records structurally interoperable; it does not show that their prose is true, their evidence genuine or nothing missing. |
| Was a requirement evaluated? | A bound evaluator's pass or fail. A fail reported by an error refuses admission. A fail that only warnings report refuses nothing, and is recorded as evidence as a pass is. With no evaluator the result stays `not-evaluated`. |
| Is an implementation available? | `ia validate` reports each `@execution-binding` as bound, unavailable or revoked against the installed implementation catalog. A revoked one fails the run; an unavailable one is never a pass. |
| Is a hook active? | The host registration and its receipt, as `ia doctor` reports them. A `@hook` record is only a declaration. |
| May this agent act? | The host's own authentication and permissions. A `@mandate` narrows what IA's tools will do; it never grants a host permission. |
| Is the design good? | Not IA. Conformance is not a design review; your own methods, contracts and evaluators decide what good means. |

## Checks and evidence

<details open>
<summary>🔍 Show how ia validate turns a check into evidence</summary>

```mermaid
flowchart TD
  CK["📏 @check record<br/>names its evaluator"]:::blue --> BI{"Built-in<br/>evaluator?"}:::amber
  BI -- yes --> AD["📋 verdicts from the<br/>admission report"]:::purple
  AD --> P["✅ pass"]:::green
  AD --> F["❌ fail"]:::red
  AD --> NE["⚪ not-evaluated"]:::gray
  BI -- no --> CAT{"In the host's<br/>evaluator catalog?"}:::amber
  CAT -- "supported, unavailable<br/>or not listed" --> NE
  CAT -- "revoked" --> RV["⛔ error"]:::red
  P --> OBS["🌱 @observation evidence<br/>.ia/work/evidence/"]:::green
  F -- "warnings only" --> OBS
  F -- "an error" --> RF["⛔ admission refused,<br/>nothing recorded"]:::red

  classDef gray fill:#f3f4f6,stroke:#6b7280,color:#111827
  classDef blue fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
  classDef purple fill:#ede9fe,stroke:#7c3aed,color:#3b0764
  classDef green fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef amber fill:#fef3c7,stroke:#d97706,color:#78350f
  classDef red fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
```

<sub>📎 Source: the binding rules in the header comment of `packages/db/src/checks.ts`; the evidence rule in `packages/db/src/evidence.ts` (nothing is recorded while an error refuses admission, so a recorded fail is one that only warnings report); `ruleOutcome` in `packages/compliance/src/types.ts`, which reads a verdict whose rule warnings report as broken as a fail. In this release no host implementation is bound to run a catalog evaluator, so only built-in evaluators produce a pass or fail. `CheckBindingStatus` (`bound`, `unavailable`, `revoked`) and `CheckOutcome` (`pass`, `fail`, `not-evaluated`) in `packages/db/src/checks.ts`; the evidence directory in `packages/db/src/inputs.ts` (`EVIDENCE_DIRECTORY`) and `packages/db/src/evidence.ts`.</sub>

</details>

Evidence never changes the authored revision. A pass is recorded as `success` and a fail as `refusal`. Nothing is recorded while an error refuses admission, so a recorded fail is one that only warnings report: the rule is broken, and nothing is refused for it. `--verify-conformance` does not change what is recorded. A file counts only while it says exactly what the checks say now. When an upgrade reads a check differently, readers no longer accept the stored file, and the next `ia validate` that admits the workspace writes it again, or removes it when nothing is left to record. Because `ia validate` can write evidence, a CI job that runs it needs a writable `.ia/work`.

### The two warnings on a new workspace

A fresh workspace reports `IA-COMP-NOT-EVALUATED` for `COMP-KERNEL` and `COMP-FIXTURES`, because no verification evidence was supplied for them. `ia validate --verify-conformance` verifies both in-process; add `--require-verified` to exit 1 unless both are verified passes.

<sub>📎 Source: `ia validate` options in `apps/cli/src/commands.ts`.</sub>

## Reporting results honestly

When you or an agent report on work in an IA workspace, name each check that ran and the environment it ran in. A declared test is not an executed one, and `not-evaluated` is not a pass.
