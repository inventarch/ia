# @work-kind

Declares one named kind of work owned by a workspace: the transformation it performs (`meaning.says`), its owning workspace and local identifier, the words, records and sources it reads and keeps, and what it delivers, where it lands and what makes it acceptable. It grants no authority.

Select when: Declare one kind of work owned by a workspace, what it reads and keeps, and what it delivers with its destination and acceptance.

Avoid when: Use @workspace for the owning work boundary, @playbook for a procedure, @task for a concrete work item or @mandate for authority; a work-kind grants none.

Before authoring: Name one owning workspace and a workspace-unique local-id, declare either delivery.words or the complete pair delivery.artifact-type and delivery.artifact-set (never mixed) with destination and acceptance, and supersede at most one prior @work-kind.

Owner: workspace-system. Identity: workspace-system/definition/\<facet>/\<name>. Facets: work-kind. Artifact set: product-definition. Primitive: Attention. Move: Observation.

Canonical schema: .ia/src/systems/workspace-system/schemas/work-kind.schema.ia.

Default file: work-kind.ia, relative to the workspace's authored root (the sources row at placement authored).

Section meaning: required.
Section owner: required.
Section knowledge: required.
Section delivery: required.
Section relationships: optional.

- meaning.says: text; required. — The transformation this work performs: what goes in and what comes out.
- meaning.answers: text; required. — The routing or outcome question this kind of work answers.
- owner.workspace: ref to workspace; required. — The workspace that owns this kind of work.
- owner.local-id: id; required. — Stable local identifier for this kind of work within its owning workspace.
- knowledge.reads: list of id; optional. — Record words this work reads as input.
- knowledge.read-refs: list of ref; optional. — Specific records this work reads as input.
- knowledge.read-sources: list of text; optional. — Repository-relative paths or source locations this work reads as input.
- knowledge.keeps: list of id; optional. — Record words this work writes or maintains.
- knowledge.keep-refs: list of ref; optional. — Specific records this work writes or maintains.
- knowledge.keep-sources: list of text; optional. — Repository-relative paths or source locations this work writes or maintains.
- delivery.words: list of id; optional. — Record words delivered by this kind of work.
- delivery.artifact-type: text; optional. — Non-record artifact type delivered by this kind of work.
- delivery.artifact-set: ref to artifact-set; optional. — Closed artifact-set genre for what this kind of work delivers.
- delivery.destination: text; required. — Where the delivered record or artifact lands.
- delivery.acceptance: text; required. — What makes the delivery acceptable and complete.

Relationship supersede to work-kind: one; optional.

A valid declaration establishes structural conformance. Execution, host authority and evidence verification require their respective explicit consumers.
