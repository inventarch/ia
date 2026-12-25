# @desk

Declares where one kind of work is done in a workspace: its occupant, the words it takes in and gives out, its activities, an optional procedure and the desks the work goes to next. It grants no authority.

Select when: Declare how one kind of work is done in a workspace and where its output goes next.

Avoid when: Use @workspace for the work boundary, @playbook for the procedure or @mandate for authority; a desk grants none.

Before authoring: Name the desk in lowercase letters with single hyphens, unique in the repository and not work, delivery, knowledge or development; name one workspace and the agent who works there, list the words taken and given, and route only to desks that exist; mark the one entry desk that receives requests from other workspaces.

Owner: workspace-system. Identity: workspace-system/binding/\<facet>/\<name>. Facets: desk. Artifact set: execution. Primitive: Attention. Move: Delegation.

Canonical schema: .ia/src/systems/workspace-system/schemas/desk.schema.ia.

Default file: desk.ia, relative to the workspace's authored root (the sources row at placement authored).

Section meaning: required.
Section seat: required.
Section work: required.
Section relationships: optional.

- meaning.says: text; required.
- meaning.answers: text; required.
- seat.workspace: ref to workspace; required. — The one workspace the desk sits in.
- seat.entry: flag; optional. — True for the front desk, where requests from other workspaces arrive.
- seat.occupant: ref to agent; required. — The agent who works at the desk; its mandate bounds what may happen there.
- work.takes: list of id; required. — The words the desk accepts.
- work.gives: list of id; required. — The words the desk produces.
- work.activities: list of text; required. — Each activity the desk answers, spelled \<name> \<shape> \<phase>; structural admission does not check this form.
- work.method: ref to playbook; optional. — The desk's own procedure.

Relationship route to desk: one-or-more; optional.

A valid declaration establishes structural conformance. Execution, host authority and evidence verification require their respective explicit consumers.
