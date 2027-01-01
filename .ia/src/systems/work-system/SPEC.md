# @inventarch/work-system

Public language mechanism. The [language reference](LANGUAGE.md) defines vocabulary and evaluation limits. Package exports describe the installed API. Curated agent methods and hosted services are [supplied independently](https://github.com/inventarch/ia/blob/main/docs/reference/hosted-service/README.md).

## Maturity and ratification semantics

Every work-system word (`@decision`, `@spec`, `@task`, `@plan`, `@milestone`) keeps its own closed `work.status` set and maps onto one of two shared maturities: `provisional` or `ratified`. Non-work words carry no maturity.

| Word | `ratified` | `provisional` |
| --- | --- | --- |
| `@decision` | `made` | `open`, `superseded`, `withdrawn` |
| `@spec` | `accepted` | `draft`, `superseded`, `withdrawn` |
| `@task` | `closed` with qualifying independent exit evidence | `proposed`, `open`, `held`, `dropped`, `superseded`, or `closed` without qualifying independent exit evidence |
| `@milestone` | `closed` when independently satisfied (own qualifying independent exit evidence, or at least one task, every task with qualifying independent exit evidence and no unread or refused task) | `proposed`, `open`, `held`, `dropped`, `superseded`, or `closed` without independent satisfaction |
| `@plan` | `closed` when independently satisfied (own qualifying independent exit evidence, or at least one milestone, every milestone independently satisfied and no unread or refused milestone or task) | `proposed`, `open`, `held`, `dropped`, `superseded`, or `closed` without independent satisfaction |

### Ratification as an event

Ratification is the status change of a work record to a ratified status, attributed to the actor who made it. Where a word names a decider or acceptor (`decision.decider` on `@decision`), ratification by the record's own author (`decision.decider` matching `work.owner`, trimmed case-insensitively) is explicitly reported across readers (`selfRatified: true`), `ia next` review items (`kind: 'ratification'`), and governance compliance (`CANON-INDEPENDENT-VERIFICATION`).

### Independent verification

Per `governance-system/governance/law/canon-independent-verification`, exit evidence satisfies a task's verdict, prerequisites, milestone or plan satisfaction, and ratification only when an admitted `@observation` records `evidence.verdict success`, its `evidence.subject-revision` is `current`, and its attribution is `other` (a nonblank `evidence.evaluator` compared case-insensitively against at least one known `work.owner` or `work.owner-agent` — by canonical identity, short name, or `@agent <name>` — and matching none of them). For `@milestone` and `@plan` records, own exit evidence is also compared against the owners and owner-agents of its member tasks and milestones. Self-attributed evidence (`attribution: 'self'`, including when a missing or blank `evidence.evaluator` leaves `evidence.actor` matching an owner or owner-agent) and observations whose independence cannot be verified (`attribution: 'unknown'`, including a missing or blank `evidence.evaluator`, an excluded `work.owner-agent`, or a record declaring neither owner nor owner-agent) remain reported, but never satisfy completion.

Because `evidence.subject-revision` pins the subject's content digest (which includes `work.status`), **close first, then record independent exit evidence at the closed revision** so the evidence stays current for the closed record and establishes `ratified` maturity.

### Source of truth and orthogonality

Provisional records are valid readable inputs and may be cited as a basis for further provisional work, clearly marked as provisional. They are never presented as settled or as the source of truth; any basis line resting on a provisional record marks it `(provisional)`, and only ratified records are reported as settled. Maturity is orthogonal to workspace routing, work-kind identity, task status, focus and delivery existence.
