# @workspace

Groups systems into an explicit work boundary; relationships can describe dependencies between boundaries. Its sources name the roots and placement bands its records are captured from, its steward the agent that directs it by default, and its optional purpose section states what the workspace exists to do and when to select or avoid it.

Select when: Select systems and source roots for an explicit work boundary.

Avoid when: Use @system to own vocabulary or @distribution to select packaging roots.

Before authoring: Declare source placements, an appropriate steward and optional purpose guidance (says, select-when and avoid-when); validate the selected closure before using it.

Owner: workspace-system. Identity: workspace-system/definition/\<facet>/\<name>. Facets: workspace. Artifact set: product-definition. Primitive: Attention. Move: Observation.

Canonical schema: .ia/src/systems/workspace-system/schemas/workspace.schema.ia.

Default file: workspace.ia, relative to the workspace's authored root (the sources row at placement authored).

Section meaning: required.
Section composition: required.
Section purpose: optional.
Section relationships: optional.

- meaning.says: text; required.
- meaning.answers: text; required.
- composition.systems: list of ref to system; required.
- composition.sources: list of text; optional. — A root and the placement it is captured at, spelled \<root> @\<placement> with the placement one of authored, adopted, open, floor or runtime; for example .ia/src @authored. Admission does not check this form; an entry spelled any other way declares no root.
- composition.steward: ref to agent; optional.
- composition.public-agent: ref to agent; optional. — The intake participant that receives cross-workspace requests for this workspace.
- composition.private-agent: ref to agent; optional. — The internal participant that carries out work inside this workspace.
- composition.decides: list of text; optional. — What this workspace decides, each entry spelled \<id>: \<one plain sentence>; structural admission does not check this form.
- purpose.says: text; required. — What this workspace exists to do and own, stated plainly for humans and intent routing.
- purpose.select-when: text; optional. — Signals or requests that belong in this workspace.
- purpose.avoid-when: text; optional. — Signals or requests that belong elsewhere.


A valid declaration establishes structural conformance. Execution, host authority and evidence verification require their respective explicit consumers.
