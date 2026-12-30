# @execution-binding

Connects a native target to a host-installed entry or operation descriptor, or binds a workspace-owned @work-kind to an explicit capability.

Select when: Connect a native target to an entry or descriptor installed by a host, or declare a workspace-accepted binding (kind work) from a @work-kind to a @capability.

Avoid when: Use @operation for the implementation contract, @work-kind for the work definition itself, or @harness to compose bindings.

Before authoring: Qualify against the actual host catalog; absent installations are unavailable evidence, not successful bindings. For kind work, name the owning workspace, work-kind and target capability and supersede at most one prior @execution-binding; kind work bindings are verified by compatibility checks and resolved through the work-kind binding contract rather than the host operation catalog.

Owner: agent-composition-system. Identity: agent-composition-system/binding/\<facet>/\<name>. Facets: execution-binding. Artifact set: execution. Primitive: Decision. Move: Execution.

Canonical schema: .ia/src/systems/agent-composition-system/schemas/execution-binding.schema.ia.

Default file: execution-binding.ia, relative to the workspace's authored root (the sources row at placement authored).

Section meaning: required.
Section binding: required.
Section relationships: optional.

- meaning.says: text; required.
- meaning.answers: text; required.
- binding.kind: id; required.
- binding.implementation: id; required.
- binding.workspace: ref to workspace; optional. — For binding.kind work: the owning workspace explicitly accepting this capability binding.
- binding.work: ref to work-kind; optional. — For binding.kind work: the workspace-owned @work-kind this binding serves.
- binding.target: ref; optional.
- binding.profile: ref to agent-profile; optional. — Optional explicit @agent-profile composing binding.target.
- binding.mapping: id; optional.
- binding.event: id; optional.
- binding.guard: id; optional.
- binding.tools: list of id; optional.
- binding.filters: list of text; optional.

Relationship supersede to execution-binding: one; optional.

A valid declaration establishes structural conformance. Execution, host authority and evidence verification require their respective explicit consumers.
