import {
  FLOOR_REGISTRATIONS,
  PURPOSE_UNSET_PLACEHOLDER,
  isArtifactSet,
  isPlacementKind,
  isPurposePlaceholder,
  isWorkKindLocalId,
  resolveTarget,
} from '@inventarch/language';
import type { Band, CompiledField, CompiledValue, EdgeReference, PlacementKind } from '@inventarch/language';
import { canonicalRoot, reaches } from '@inventarch/graph';
import type { Graph, Node } from '@inventarch/graph';
import { WORK_KIND_CHECK, WORKSPACE_PURPOSE_CHECK } from './check-ids.js';
import { fields } from './graph-checks.js';
import { assess } from './types.js';
import type { Assessment, Finding } from './types.js';

export const WORKSPACE_PURPOSE_CODE = 'IA-COMP-WORKSPACE-PURPOSE' as const;
export const WORK_KIND_CODE = 'IA-COMP-WORK-KIND' as const;

export interface WorkKindDeclaredRoot {
  readonly root: string;
  readonly placement: PlacementKind;
  readonly workspace: string;
}

export interface WorkKindMembershipRow {
  readonly identity: string;
  readonly root: string;
  readonly band: Band;
}

export interface WorkKindUnadmittedRow {
  readonly identity?: string;
  readonly word?: string;
  readonly name?: string;
  readonly ownerWorkspace?: string;
  readonly path: string;
  readonly band: Band;
}

export interface WorkKindContext {
  readonly declared?: readonly WorkKindDeclaredRoot[];
  readonly membership?: readonly WorkKindMembershipRow[];
  readonly unadmitted?: readonly WorkKindUnadmittedRow[];
  /** Identities already excluded by schema/graph checks in the current admission iteration (skipped in Phases B/C). */
  readonly priorRefused?: ReadonlySet<string>;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const posix = (path: string): string => path.replaceAll('\\', '/');
const SOURCE_ENTRY = /^(.+) @([a-z]+)$/;

/** Whether the graph's effective `work-kind` registration is the public `workspace-system` contract. */
const isPublicWorkKind = (graph: Graph): boolean =>
  graph.registry.registrations.get('work-kind')?.system === 'workspace-system';

function sourceTree(path: string): string {
  const norm = posix(path);
  const at = norm.indexOf('/.ia/src/');
  return norm.startsWith('.ia/src/') || at < 0 ? '' : norm.slice(0, at);
}

function systemMemberRoot(path: string): string | undefined {
  const norm = posix(path);
  const match =
    /^(\.ia\/(?:(?:(?:adopted|open)\/[a-z][a-z0-9-]*|distributions\/store)\/[a-f0-9]{64}\/\.ia\/)?src\/systems\/([^/]+))\//.exec(
      norm,
    ) ?? /^((?!\.ia\/)(?:[^/]+\/)+\.ia\/src\/systems\/([^/]+))\//.exec(norm);
  return match?.[1];
}

/** An authored workspace of the repository itself (matches workspace-structure.ts). */
const isAuthoredWorkspace = (node: Node): boolean => {
  const path = posix(node.source.path);
  return (
    node.discriminator === 'workspace' &&
    node.system === 'workspace-system' &&
    node.placement.kind === 'authored' &&
    node.band === 100 &&
    path.startsWith('.ia/src/') &&
    !path.startsWith('.ia/src/systems/') &&
    !path.startsWith('.ia/src/floor/')
  );
};

function computeDeclaredRoots(graph: Graph): readonly WorkKindDeclaredRoot[] {
  const out: WorkKindDeclaredRoot[] = [];
  for (const identity of graph.byDiscriminator.get('workspace') ?? []) {
    const node = graph.nodes.get(identity)!;
    if (node.system !== 'workspace-system') continue;
    for (const field of fields(node, 'composition', 'sources')) {
      if (field.value.kind !== 'list') continue;
      for (const item of field.value.items) {
        if (!('text' in item)) continue;
        const [, rawRoot, placement] = SOURCE_ENTRY.exec(item.text) ?? [];
        if (rawRoot === undefined || placement === undefined || !isPlacementKind(placement)) continue;
        try {
          const root = [sourceTree(node.source.path), canonicalRoot(rawRoot)].filter(Boolean).join('/');
          out.push({ root, placement, workspace: node.identity });
        } catch {
          // Malformed/escaping root declarations declare nothing.
        }
      }
    }
  }
  return out.sort((a, b) => b.root.length - a.root.length || compare(a.workspace, b.workspace));
}

function computeRootMap(
  nodes: readonly Node[],
  declared: readonly WorkKindDeclaredRoot[],
  membership?: readonly WorkKindMembershipRow[],
): ReadonlyMap<string, string> {
  if (membership !== undefined) {
    return new Map(membership.map((row) => [row.identity, row.root] as const));
  }
  const map = new Map<string, string>();
  for (const node of nodes) {
    const path = posix(node.source.path);
    const root =
      declared.find((d) => d.placement === node.placement.kind && reaches(d.root, path))?.root ??
      systemMemberRoot(path) ??
      (path.startsWith('.ia/src/floor/') ? '.ia/src/floor' : path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    map.set(node.identity, root);
  }
  return map;
}

function statesField(node: Node, section: string, key: string): boolean {
  return fields(node, section, key).length > 0;
}

function scalarText(value: CompiledValue): string | undefined {
  return value.kind === 'scalar' || value.kind === 'string' || value.kind === 'prose' ? value.text : undefined;
}

function listItems(field: CompiledField): readonly CompiledValue[] {
  return field.value.kind === 'list' ? field.value.items : [field.value];
}

function listRefs(
  node: Node,
  section: string,
  key: string,
): readonly { readonly ref: EdgeReference; readonly line: number }[] {
  const out: { readonly ref: EdgeReference; readonly line: number }[] = [];
  for (const field of fields(node, section, key)) {
    for (const item of listItems(field)) {
      if (item.kind === 'ref') {
        out.push({
          ref: {
            kind: 'ref',
            discriminator: item.discriminator,
            name: item.name,
            ...(item.fragment === undefined ? {} : { fragment: item.fragment }),
          },
          line: field.span.line,
        });
      }
    }
  }
  return out;
}

function listTexts(
  node: Node,
  section: string,
  key: string,
): readonly { readonly text: string; readonly line: number }[] {
  const out: { readonly text: string; readonly line: number }[] = [];
  for (const field of fields(node, section, key)) {
    for (const item of listItems(field)) {
      const text = scalarText(item);
      if (text !== undefined) out.push({ text, line: field.span.line });
    }
  }
  return out;
}

function singleRef(
  node: Node,
  section: string,
  key: string,
): { readonly ref: EdgeReference; readonly line: number } | undefined {
  const matched = fields(node, section, key);
  if (matched.length !== 1) return undefined;
  const field = matched[0]!;
  if (field.value.kind !== 'ref') return undefined;
  return {
    ref: {
      kind: 'ref',
      discriminator: field.value.discriminator,
      name: field.value.name,
      ...(field.value.fragment === undefined ? {} : { fragment: field.value.fragment }),
    },
    line: field.span.line,
  };
}

function singleTextField(
  node: Node,
  section: string,
  key: string,
): { readonly text: string; readonly line: number } | undefined {
  const matched = fields(node, section, key);
  if (matched.length !== 1) return undefined;
  const text = scalarText(matched[0]!.value);
  return text === undefined ? undefined : { text, line: matched[0]!.span.line };
}

/**
 * Decision A (`#152`): `AllowedWords(W, G) = ComposedSystemDiscriminators(W, G) ∪ AdmittedFloorDialectWords(G)`.
 * Floor words are restricted to `FLOOR_REGISTRATIONS` (`{schema, system}`) with an admitted floor contract head record.
 * Strictly excludes `any-adopter`, uncomposed `taxonomy` words, retired/unregistered keywords, and uncomposed systems.
 */
function vocabularyOf(
  workspace: Node,
  graph: Graph,
  nonRuntimeNodes: readonly Node[],
): { readonly composedSystems: ReadonlySet<string>; readonly allowed: ReadonlySet<string> } {
  const composedSystems = new Set<string>();
  for (const { ref } of listRefs(workspace, 'composition', 'systems')) {
    const res = resolveTarget(ref, graph.registry, nonRuntimeNodes);
    if (res.kind !== 'resolved') continue;
    const sys = graph.nodes.get(res.target.identity);
    if (sys !== undefined && sys.discriminator === 'system' && sys.band !== 0) {
      composedSystems.add(sys.name);
    }
  }
  const allowed = new Set<string>();
  for (const [keyword, registration] of graph.registry.registrations) {
    if (composedSystems.has(registration.system)) {
      allowed.add(keyword);
    }
  }
  for (const floorReg of FLOOR_REGISTRATIONS) {
    if (graph.nodes.has(`floor/contract/head/${floorReg.keyword}`)) {
      allowed.add(floorReg.keyword);
    }
  }
  return { composedSystems, allowed };
}

function declaredSourceSelectorsOf(workspace: Node): ReadonlySet<string> {
  const set = new Set<string>();
  for (const { text } of listTexts(workspace, 'composition', 'sources')) {
    const trimmed = text.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return set;
}

/**
 * Validate a repository-relative source path for `read-sources` / `keep-sources`.
 * Rejects empty strings, null bytes, explicit `@<placement>` suffixes (which must match `composition.sources`
 * verbatim), rooted/drive-qualified paths, and any `..` traversal segments.
 */
function safeRelativeSourcePath(raw: string): string | undefined {
  if (raw.length === 0 || raw.includes('\0') || /\s@[a-z]+$/i.test(raw)) return undefined;
  if (/^(?:[A-Za-z]:|[\\/])/.test(raw)) return undefined;
  if (raw.split(/[\\/]/).includes('..')) return undefined;
  try {
    const norm = canonicalRoot(raw);
    return norm.length > 0 || raw === '.' ? norm : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `target` is a schema or system contract belonging to a system `owner` composes (or the floor dialect). */
function isComposedSystemContract(
  target: Node,
  graph: Graph,
  composedSystems: ReadonlySet<string>,
  allowed: ReadonlySet<string>,
): boolean {
  if (target.discriminator === 'system') return composedSystems.has(target.name);
  if (target.discriminator === 'schema') {
    const path = posix(target.source.path);
    if (!path.startsWith('.ia/src/floor/') && systemMemberRoot(path) === undefined) return false;
    if (FLOOR_REGISTRATIONS.some((reg) => reg.schema === target.name && allowed.has(reg.keyword))) return true;
    for (const [keyword, registration] of graph.registry.registrations) {
      if (registration.schema === target.name && composedSystems.has(registration.system) && allowed.has(keyword)) {
        return true;
      }
    }
  }
  return false;
}

function makeFinding(
  code: typeof WORK_KIND_CODE | typeof WORKSPACE_PURPOSE_CODE,
  severity: 'error' | 'warning',
  node: Node,
  line: number,
  trace: string,
  message: string,
): Finding {
  return {
    code,
    severity,
    path: node.source.path,
    line,
    identity: node.identity,
    message: `${node.source.path}:${line}: ${node.identity}: ${trace}: ${message}`,
  };
}

/**
 * COMP-WORK-KIND (`#152`): blocking structural and semantic validation of duplicate `@workspace` `purpose` blocks and
 * public `workspace-system` `@work-kind` records. Called both inside `db/src/view.ts`'s root-view admission fixpoint
 * (so invalid records and colliding valid duplicate siblings are excluded from `graph.nodes`) and inside
 * `compliance/src/report.ts` `evaluate()`.
 *
 * Validation proceeds in isolated phases so one malformed `@work-kind` (or a reference to a refused record) never
 * revokes valid siblings, valid supersession branches, or records in another workspace, and broken chains cascade in a
 * single pass:
 *   A.  Per-record intrinsic checks (recording resolved `read-refs`/`keep-refs` targets and deferring `uncomposed-word`
 *       and out-of-scope existing `broken-ref` in `pendingScopeErrors`).
 *   C1. Per-node `supersedes` edge legality (dangling, self-cycle, cross-owner, same `local-id`).
 *   A2. Fixpoint invalidation before duplicate and branch accounting: iteratively refuses kinds whose `supersedes` or
 *       `read-refs`/`keep-refs` target is already invalid, refuses multi-node `supersedes` cycles, and flushes
 *       `pendingScopeErrors` for leaf kinds with no remaining valid same-owner superseder.
 *   B.  Duplicate `(owner.workspace, owner.local-id)` over surviving valid kinds (including retired kinds).
 *   C2. Linear `supersedes` chain recording and branching (fork) refusal over surviving targets.
 *   D.  Retire cleanly superseded historical kinds (skipping `pendingScopeErrors`) and flush remaining live kinds.
 *   E.  Single-pass in-memory cascade of `invalid-supersedes-dangling` along `supersededTargetOf`.
 */
export function validateWorkKinds(graph: Graph, context: WorkKindContext = {}): readonly Assessment[] {
  const allNodes = [...graph.nodes.values()];
  const nonRuntimeNodes = allNodes.filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const declared = context.declared ?? computeDeclaredRoots(graph);
  const rootOf = computeRootMap(allNodes, declared, context.membership);

  const ownAuthoredRootsOf = (wsId: string): ReadonlySet<string> =>
    new Set(declared.filter((d) => d.workspace === wsId && d.placement === 'authored').map((d) => d.root));
  const allDeclaredAuthoredRoots = new Set(declared.filter((d) => d.placement === 'authored').map((d) => d.root));

  // Count workspaces that omit `composition.sources` per fallback `(root, placement, band, tree, systemMemberRoot)` scope.
  // Two or more undeclared workspaces sharing the same fallback scope are ambiguous and cannot claim work-kinds.
  const undeclaredFallbackCounts = new Map<string, number>();
  for (const wsId of graph.byDiscriminator.get('workspace') ?? []) {
    const ws = graph.nodes.get(wsId)!;
    if (ws.system !== 'workspace-system' || ws.band === 0 || ws.placement.kind === 'runtime') continue;
    if (ownAuthoredRootsOf(ws.identity).size > 0) continue;
    if (ws.placement.kind === 'authored' && ws.band === 100) {
      const wsRoot = rootOf.get(ws.identity);
      if (wsRoot === undefined) continue;
      const key = `authored\0${wsRoot}\0${systemMemberRoot(ws.source.path) ?? ''}`;
      undeclaredFallbackCounts.set(key, (undeclaredFallbackCounts.get(key) ?? 0) + 1);
    } else if (ws.placement.kind === 'adopted' || ws.placement.kind === 'open') {
      const wsTree = sourceTree(ws.source.path);
      if (wsTree === '') continue;
      const key = `mount\0${ws.placement.kind}\0${ws.band}\0${wsTree}\0${systemMemberRoot(ws.source.path) ?? ''}`;
      undeclaredFallbackCounts.set(key, (undeclaredFallbackCounts.get(key) ?? 0) + 1);
    }
  }

  const ownerOwnsPlacementPath = (owner: Node, placement: PlacementKind, path: string): boolean => {
    const norm = posix(path);
    const matching = declared.filter((d) => d.placement === placement && reaches(d.root, norm));
    if (matching.length === 0) return false;
    const longestLength = matching[0]!.root.length;
    return matching.some((d) => d.root.length === longestLength && d.workspace === owner.identity);
  };

  const inAuthoredClosure = (
    record: Node,
    owner: Node,
  ): { readonly ok: boolean; readonly ambiguousFallback?: true } => {
    if (record.band !== owner.band || record.placement.kind !== owner.placement.kind) return { ok: false };
    if (record.placement.kind === 'adopted' || record.placement.kind === 'open') {
      const ownerTree = sourceTree(owner.source.path);
      if (ownerTree === '' || sourceTree(record.source.path) !== ownerTree) return { ok: false };
      const path = posix(record.source.path);
      const inMount = (root: string): boolean => root === ownerTree || root.startsWith(`${ownerTree}/`);
      const longest = declared.find(
        (d) => d.placement === 'authored' && inMount(d.root) && reaches(d.root, path),
      )?.root;
      const ownRoots = ownAuthoredRootsOf(owner.identity);
      if (ownRoots.size > 0) return { ok: longest !== undefined && ownRoots.has(longest) };
      const recSys = systemMemberRoot(record.source.path);
      const ownerSys = systemMemberRoot(owner.source.path);
      if (recSys !== ownerSys) return { ok: false };
      if (ownerSys === undefined && longest !== undefined) return { ok: false };
      const fallbackKey = `mount\0${owner.placement.kind}\0${owner.band}\0${ownerTree}\0${ownerSys ?? ''}`;
      if ((undeclaredFallbackCounts.get(fallbackKey) ?? 0) > 1) {
        return { ok: false, ambiguousFallback: true };
      }
      return { ok: true };
    }
    if (record.band !== 100 || record.placement.kind !== 'authored') return { ok: false };
    const recRoot = rootOf.get(record.identity);
    const ownerRoot = rootOf.get(owner.identity);
    if (recRoot === undefined || ownerRoot === undefined) return { ok: false };
    const ownRoots = ownAuthoredRootsOf(owner.identity);
    if (ownRoots.size > 0) return { ok: ownRoots.has(recRoot) };
    // Owner declares no authored roots:
    // - Inside a system folder (e.g. `.ia/src/systems/<kit>/`), match that system folder's own boundary.
    // - Outside any system folder, reject if another workspace declared a root capturing this record or if multiple
    //   undeclared workspaces share the same inferred fallback scope.
    const recSys = systemMemberRoot(record.source.path);
    const ownerSys = systemMemberRoot(owner.source.path);
    if (recRoot !== ownerRoot || recSys !== ownerSys) return { ok: false };
    if (ownerSys === undefined && allDeclaredAuthoredRoots.has(recRoot)) return { ok: false };
    const fallbackKey = `authored\0${ownerRoot}\0${ownerSys ?? ''}`;
    if ((undeclaredFallbackCounts.get(fallbackKey) ?? 0) > 1) {
      return { ok: false, ambiguousFallback: true };
    }
    return { ok: true };
  };

  const matchesDeclaredSource = (rawSource: string, owner: Node, declaredSelectors: ReadonlySet<string>): boolean => {
    const trimmed = rawSource.trim();
    if (declaredSelectors.has(trimmed)) return true;
    const norm = safeRelativeSourcePath(trimmed);
    if (norm === undefined) return false;
    const fullNorm = [sourceTree(owner.source.path), norm].filter(Boolean).join('/');
    const ownerRoots = declared.filter((d) => d.workspace === owner.identity && reaches(d.root, fullNorm));
    if (ownerRoots.length === 0) return false;
    // Ensure no other workspace claims a strictly narrower declared root of the same placement for this path.
    return ownerRoots.some((d) => ownerOwnsPlacementPath(owner, d.placement, fullNorm));
  };

  const inVisibleScope = (
    target: Node,
    owner: Node,
    access: 'read' | 'keep',
    vocab: { readonly composedSystems: ReadonlySet<string>; readonly allowed: ReadonlySet<string> },
  ): boolean => {
    if (target.band === 0 || target.placement.kind === 'runtime') return false;
    if (!vocab.allowed.has(target.discriminator)) return false;
    if (target.placement.kind === 'authored') {
      if (inAuthoredClosure(target, owner).ok) return true;
      if (access === 'read') {
        if (target.band <= owner.band) {
          const folder = systemMemberRoot(target.source.path)?.split('/').at(-1);
          if (folder !== undefined && vocab.composedSystems.has(folder)) return true;
        }
        return isComposedSystemContract(target, graph, vocab.composedSystems, vocab.allowed);
      }
      return false;
    }
    if (target.placement.kind === 'floor') {
      return access === 'read';
    }
    // `adopted` / `open` (band 50/90): require an explicit declared source root on `owner` matching the placement,
    // or the same mounted adopted/open tree closure (for mounted workspaces); for `read-refs` only, also admit
    // composed system/schema contracts (at any band) and same-or-lower-band records inside a composed system folder
    // (e.g. a composed kit's `@playbook` or a composed public system's `@agent`).
    if (ownerOwnsPlacementPath(owner, target.placement.kind, target.source.path)) return true;
    if (inAuthoredClosure(target, owner).ok) return true;
    if (access === 'read') {
      if (target.band <= owner.band) {
        const folder = systemMemberRoot(target.source.path)?.split('/').at(-1);
        if (folder !== undefined && vocab.composedSystems.has(folder)) return true;
      }
      return isComposedSystemContract(target, graph, vocab.composedSystems, vocab.allowed);
    }
    return false;
  };

  const findingsByScope = new Map<string, Finding[]>();
  const priorRefused = context.priorRefused ?? new Set<string>();
  const isAlreadyInvalid = (identity: string): boolean => findingsByScope.has(identity) || priorRefused.has(identity);
  const addError = (node: Node, line: number, trace: string, message: string): void => {
    const list = findingsByScope.get(node.identity) ?? [];
    list.push(makeFinding(WORK_KIND_CODE, 'error', node, line, trace, message));
    findingsByScope.set(node.identity, list);
  };

  // 1. Validate @workspace duplicate purpose sections (blocking; blank purpose fields are advisory in WORKSPACE-PURPOSE).
  for (const wsId of graph.byDiscriminator.get('workspace') ?? []) {
    const ws = graph.nodes.get(wsId)!;
    if (ws.system !== 'workspace-system' || ws.band === 0 || ws.placement.kind === 'runtime') continue;
    const purposeSections = ws.sections.filter((s) => s.name === 'purpose');
    if (purposeSections.length > 1) {
      addError(
        ws,
        purposeSections[1]!.span.line,
        'duplicate-purpose',
        `@workspace ${ws.name} declares ${purposeSections.length} purpose sections (first at line ${purposeSections[0]!.span.line}); merge them into one purpose section.`,
      );
    }
  }

  // 2. Validate every public workspace-system @work-kind record (a local system's own work-kind replaces the public word).
  const workKindIds = isPublicWorkKind(graph) ? [...(graph.byDiscriminator.get('work-kind') ?? [])].sort(compare) : [];
  const workKinds = workKindIds
    .map((id) => graph.nodes.get(id)!)
    .filter((node) => node.system === 'workspace-system' && node.band !== 0 && node.placement.kind !== 'runtime');

  const ownerByKind = new Map<string, Node>();
  const localIdByKind = new Map<string, string>();
  const localIdLineByKind = new Map<string, number>();
  const resolvedKnowledgeRefs = new Map<
    string,
    {
      readonly targetId: string;
      readonly key: 'read-refs' | 'keep-refs';
      readonly access: 'read' | 'keep';
      readonly label: string;
      readonly line: number;
      readonly ownerName: string;
    }[]
  >();
  const vocabCache = new Map<
    string,
    { readonly composedSystems: ReadonlySet<string>; readonly allowed: ReadonlySet<string> }
  >();
  const sourcesCache = new Map<string, ReadonlySet<string>>();
  // Deferred scope errors (`uncomposed-word` and out-of-scope existing `broken-ref`):
  // flushed in Phase A2 for current kinds that no other kind supersedes (so bad leaf kinds never collide with or fork
  // valid siblings), and skipped in Phase D for cleanly superseded historical kinds so dropping an unused system never
  // breaks live successors.
  const pendingScopeErrors = new Map<string, Finding[]>();
  const addPendingScopeError = (
    node: Node,
    line: number,
    trace: 'uncomposed-word' | 'broken-ref',
    message: string,
  ): void => {
    const list = pendingScopeErrors.get(node.identity) ?? [];
    list.push(makeFinding(WORK_KIND_CODE, 'error', node, line, trace, message));
    pendingScopeErrors.set(node.identity, list);
  };
  const flushPendingScopeErrors = (identity: string): void => {
    const pending = pendingScopeErrors.get(identity);
    if (pending === undefined || pending.length === 0) return;
    pendingScopeErrors.delete(identity);
    const list = findingsByScope.get(identity) ?? [];
    list.push(...pending);
    findingsByScope.set(identity, list);
  };

  const vocabOf = (ws: Node) => {
    let cached = vocabCache.get(ws.identity);
    if (cached === undefined) {
      cached = vocabularyOf(ws, graph, nonRuntimeNodes);
      vocabCache.set(ws.identity, cached);
    }
    return cached;
  };
  const sourcesOf = (ws: Node): ReadonlySet<string> => {
    let cached = sourcesCache.get(ws.identity);
    if (cached === undefined) {
      cached = declaredSourceSelectorsOf(ws);
      sourcesCache.set(ws.identity, cached);
    }
    return cached;
  };

  // Phase A: per-record intrinsic validation (deferring `uncomposed-word` until Phase D).
  for (const node of workKinds) {
    // 2a. Blank text checks on meaning & delivery required/present text fields.
    for (const [sec, key] of [
      ['meaning', 'says'],
      ['meaning', 'answers'],
      ['delivery', 'destination'],
      ['delivery', 'acceptance'],
      ['delivery', 'artifact-type'],
    ] as const) {
      for (const field of fields(node, sec, key)) {
        const text = scalarText(field.value);
        if (text !== undefined && text.trim().length === 0) {
          addError(
            node,
            field.span.line,
            'blank-field',
            `${sec}.${key} must be nonblank text; supply a concrete value.`,
          );
        }
      }
    }

    // 2b. owner.local-id slug check.
    const localIdField = singleTextField(node, 'owner', 'local-id');
    const localId = localIdField?.text;
    if (localIdField !== undefined) {
      localIdLineByKind.set(node.identity, localIdField.line);
      if (!isWorkKindLocalId(localIdField.text)) {
        addError(
          node,
          localIdField.line,
          'invalid-local-id',
          `owner.local-id '${localIdField.text}' must match ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$ (lowercase letters, digits and single hyphens only).`,
        );
      } else {
        localIdByKind.set(node.identity, localIdField.text);
      }
    }

    // 2c. owner.workspace resolution and owner closure check (band-100 authored, or same-mount declared-root closure for adopted/open mounts).
    const ownerField = singleRef(node, 'owner', 'workspace');
    let owner: Node | undefined;
    if (ownerField === undefined) {
      addError(node, node.source.line, 'orphan-owner', `owner.workspace must reference an admitted @workspace record.`);
    } else {
      const res = resolveTarget(ownerField.ref, graph.registry, nonRuntimeNodes);
      const target = res.kind === 'resolved' ? graph.nodes.get(res.target.identity) : undefined;
      if (
        target === undefined ||
        target.discriminator !== 'workspace' ||
        target.system !== 'workspace-system' ||
        target.band === 0
      ) {
        addError(
          node,
          ownerField.line,
          'orphan-owner',
          `owner.workspace does not resolve to a single admitted @workspace (${res.kind}); declare an admitted owning workspace.`,
        );
      } else {
        const closure = inAuthoredClosure(node, target);
        if (!closure.ok) {
          addError(
            node,
            ownerField.line,
            'foreign-owner-closure',
            closure.ambiguousFallback === true
              ? `@work-kind ${node.name} (local-id '${localId ?? '?'}') lies in an ambiguous fallback root shared by multiple @workspace records without composition.sources; declare explicit composition.sources on @workspace ${target.name}.`
              : `@work-kind ${node.name} (local-id '${localId ?? '?'}') lies outside @workspace ${target.name}'s band-100 authored closure; move the record into ${target.name}'s authored sources.`,
          );
        } else {
          owner = target;
          ownerByKind.set(node.identity, target);
        }
      }
    }

    // 2d. Knowledge: explicit read & keep declarations required (explicit empty [] is allowed).
    const knowledgeSection = node.sections.find((s) => s.name === 'knowledge');
    const knowledgeLine = knowledgeSection?.span.line ?? node.source.line;
    const hasReadDecl =
      statesField(node, 'knowledge', 'reads') ||
      statesField(node, 'knowledge', 'read-refs') ||
      statesField(node, 'knowledge', 'read-sources');
    const hasKeepDecl =
      statesField(node, 'knowledge', 'keeps') ||
      statesField(node, 'knowledge', 'keep-refs') ||
      statesField(node, 'knowledge', 'keep-sources');
    if (!hasReadDecl) {
      addError(
        node,
        knowledgeLine,
        'missing-knowledge-reads',
        `knowledge must declare at least one of reads, read-refs or read-sources (use 'reads []' for none).`,
      );
    }
    if (!hasKeepDecl) {
      addError(
        node,
        knowledgeLine,
        'missing-knowledge-keeps',
        `knowledge must declare at least one of keeps, keep-refs or keep-sources (use 'keeps []' for none).`,
      );
    }

    // 2e. Owner-dependent knowledge checks: AllowedWords (Decision A), scoped read/keep refs, declared sources/paths.
    if (owner !== undefined) {
      const vocab = vocabOf(owner);
      const declaredSources = sourcesOf(owner);

      for (const key of ['reads', 'keeps'] as const) {
        for (const { text: word, line } of listTexts(node, 'knowledge', key)) {
          if (!vocab.allowed.has(word)) {
            addPendingScopeError(
              node,
              line,
              'uncomposed-word',
              `knowledge.${key} word '${word}' is not registered by any system @workspace ${owner.name} composes (or admitted floor dialect {schema, system}); compose its owning system on ${owner.name} or remove '${word}'.`,
            );
          }
        }
      }

      for (const key of ['read-refs', 'keep-refs'] as const) {
        const access = key === 'read-refs' ? 'read' : 'keep';
        for (const { ref, line } of listRefs(node, 'knowledge', key)) {
          const res = resolveTarget(ref, graph.registry, nonRuntimeNodes);
          const target = res.kind === 'resolved' ? graph.nodes.get(res.target.identity) : undefined;
          const label = ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
          if (target === undefined) {
            addError(
              node,
              line,
              'broken-ref',
              `knowledge.${key} target '${label}' does not resolve to an admitted record in @workspace ${owner.name}'s ${access} scope (${res.kind}).`,
            );
          } else if (!inVisibleScope(target, owner, access, vocab)) {
            addPendingScopeError(
              node,
              line,
              'broken-ref',
              `knowledge.${key} target '${label}' does not resolve to an admitted record in @workspace ${owner.name}'s ${access} scope (out-of-scope).`,
            );
          } else {
            const list = resolvedKnowledgeRefs.get(node.identity) ?? [];
            list.push({ targetId: target.identity, key, access, label, line, ownerName: owner.name });
            resolvedKnowledgeRefs.set(node.identity, list);
          }
        }
      }

      for (const key of ['read-sources', 'keep-sources'] as const) {
        for (const { text: rawSource, line } of listTexts(node, 'knowledge', key)) {
          const trimmed = rawSource.trim();
          if (trimmed.length === 0) {
            addError(node, line, 'blank-field', `knowledge.${key} must not contain blank source selectors.`);
          } else if (!matchesDeclaredSource(trimmed, owner, declaredSources)) {
            addError(
              node,
              line,
              'undeclared-source',
              `knowledge.${key} selector '${trimmed}' is not declared in (or contained under) @workspace ${owner.name}'s composition.sources; declare the source root on ${owner.name} or use a path under a declared source.`,
            );
          }
        }
      }
    }

    // 2f. Delivery strict XOR: nonempty words OR (nonblank artifact-type AND admitted closed floor artifact-set).
    const deliverySection = node.sections.find((s) => s.name === 'delivery');
    const deliveryLine = deliverySection?.span.line ?? node.source.line;
    const hasWords = statesField(node, 'delivery', 'words');
    const hasArtifactType = statesField(node, 'delivery', 'artifact-type');
    const hasArtifactSet = statesField(node, 'delivery', 'artifact-set');
    const hasAnyArtifact = hasArtifactType || hasArtifactSet;

    if (!hasWords && !hasAnyArtifact) {
      addError(
        node,
        deliveryLine,
        'delivery-missing',
        `delivery must declare either nonempty words [...] or both artifact-type and artifact-set.`,
      );
    } else if (hasWords && hasAnyArtifact) {
      addError(
        node,
        deliveryLine,
        'delivery-mixed',
        `delivery cannot mix words with artifact-type/artifact-set in v1; choose one delivery form.`,
      );
    } else if (hasWords) {
      const deliveryWords = listTexts(node, 'delivery', 'words');
      if (deliveryWords.length === 0) {
        const line = fields(node, 'delivery', 'words')[0]?.span.line ?? deliveryLine;
        addError(
          node,
          line,
          'delivery-empty-words',
          `delivery.words must list at least one record word (use artifact-type + artifact-set for non-record deliverables).`,
        );
      } else if (owner !== undefined) {
        const vocab = vocabOf(owner);
        for (const { text: word, line } of deliveryWords) {
          if (!vocab.allowed.has(word)) {
            addPendingScopeError(
              node,
              line,
              'uncomposed-word',
              `delivery.words entry '${word}' is not registered by any system @workspace ${owner.name} composes (or admitted floor dialect {schema, system}); compose its owning system on ${owner.name} or change the deliverable.`,
            );
          }
        }
      }
    } else if (hasAnyArtifact) {
      if (!hasArtifactType || !hasArtifactSet) {
        addError(
          node,
          deliveryLine,
          'delivery-incomplete-artifact',
          `artifact delivery requires both delivery.artifact-type and delivery.artifact-set.`,
        );
      }
      if (hasArtifactSet) {
        const setField = singleRef(node, 'delivery', 'artifact-set');
        const line = setField?.line ?? fields(node, 'delivery', 'artifact-set')[0]?.span.line ?? deliveryLine;
        if (setField === undefined) {
          addError(
            node,
            line,
            'delivery-invalid-artifact-set',
            `delivery.artifact-set must reference a single admitted floor @artifact-set.`,
          );
        } else {
          const res = resolveTarget(setField.ref, graph.registry, nonRuntimeNodes);
          const target = res.kind === 'resolved' ? graph.nodes.get(res.target.identity) : undefined;
          if (
            target === undefined ||
            target.discriminator !== 'artifact-set' ||
            target.placement.kind !== 'floor' ||
            target.band !== 10 ||
            target.system !== 'taxonomy' ||
            !isArtifactSet(target.name)
          ) {
            addError(
              node,
              line,
              'delivery-invalid-artifact-set',
              `delivery.artifact-set does not resolve to an admitted closed floor @artifact-set (${target === undefined ? res.kind : `placement ${target.placement.kind}`}).`,
            );
          }
        }
      }
    }
  }

  // Pass C1 (before Phase A2 and Phase B): validate every outgoing supersede edge of every work-kind first
  // (dangling, self-cycle, cross-owner, same local-id), so a kind with an illegal supersession edge is already
  // excluded before duplicate-id and branching checks run.
  const candidateEdges = new Map<string, { readonly target: Node; readonly line: number }[]>();
  for (const node of workKinds) {
    const outSupersedes = node.edges.filter((e) => e.predicate === 'supersede' && e.direction === 'out');
    const validEdges: { readonly target: Node; readonly line: number }[] = [];
    for (const edge of outSupersedes) {
      const resolvedId =
        edge.target !== null && graph.nodes.has(edge.target)
          ? edge.target
          : (() => {
              const res = resolveTarget(edge.reference, graph.registry, nonRuntimeNodes);
              return res.kind === 'resolved' ? res.target.identity : null;
            })();
      const target = resolvedId === null ? undefined : graph.nodes.get(resolvedId);
      if (target === undefined || target.discriminator !== 'work-kind' || target.band === 0) {
        addError(
          node,
          edge.span.line,
          'invalid-supersedes-dangling',
          `supersedes edge does not resolve to an admitted @work-kind record; reference a retained same-owner @work-kind or remove the edge.`,
        );
        continue;
      }
      if (target.identity === node.identity) {
        addError(node, edge.span.line, 'invalid-supersedes-cycle', `@work-kind ${node.name} cannot supersede itself.`);
        continue;
      }
      let edgeInvalid = false;
      const owner = ownerByKind.get(node.identity);
      const targetOwner = ownerByKind.get(target.identity);
      if (owner !== undefined && targetOwner !== undefined && owner.identity !== targetOwner.identity) {
        addError(
          node,
          edge.span.line,
          'invalid-supersedes-cross-owner',
          `@work-kind ${node.name} (owner @workspace ${owner.name}) cannot supersede ${target.identity} (owner @workspace ${targetOwner.name}); supersession requires the same owner workspace.`,
        );
        edgeInvalid = true;
      }
      const myLocalId = localIdByKind.get(node.identity);
      const targetLocalId = localIdByKind.get(target.identity);
      if (myLocalId !== undefined && targetLocalId !== undefined && myLocalId === targetLocalId) {
        addError(
          node,
          edge.span.line,
          'invalid-supersedes-same-id',
          `@work-kind ${node.name} supersedes ${target.identity} with the same local-id '${myLocalId}'; a replacement must declare a distinct local-id.`,
        );
        edgeInvalid = true;
      }
      if (!edgeInvalid) validEdges.push({ target, line: edge.span.line });
    }
    if (validEdges.length > 0) candidateEdges.set(node.identity, validEdges);
  }

  // Phase A2 (fixpoint before Phase B and Phase C2):
  // 1. Refuse any still-valid kind whose candidate supersedes target is already invalid (`invalid-supersedes-dangling`).
  // 2. Refuse any still-valid kind whose resolved `read-refs`/`keep-refs` target is already invalid (`broken-ref`).
  // 3. Refuse any multi-node cycle among still-valid candidate edges (`invalid-supersedes-cycle`).
  // 4. Flush deferred scope errors (`uncomposed-word` and out-of-scope existing `broken-ref`) for every still-valid
  //    kind that no other still-valid same-owner work-kind supersedes.
  // Repeating to fixpoint ensures chains of bad kinds (e.g. `b2 -> b1` both carrying out-of-scope `keep-refs` or
  // uncomposed words, or a kind citing or superseding an already-refused record) are fully eliminated before Phase B
  // duplicate-id and Phase C2 branching checks run.
  for (;;) {
    let changed = false;
    for (const node of workKinds) {
      if (isAlreadyInvalid(node.identity)) continue;
      const validEdges = candidateEdges.get(node.identity);
      if (validEdges !== undefined) {
        for (const entry of validEdges) {
          if (isAlreadyInvalid(entry.target.identity)) {
            addError(
              node,
              entry.line,
              'invalid-supersedes-dangling',
              `supersedes target ${entry.target.identity} failed admission; repair ${entry.target.identity} or remove the edge.`,
            );
            changed = true;
          }
        }
      }
      const refs = resolvedKnowledgeRefs.get(node.identity);
      if (refs !== undefined) {
        for (const ref of refs) {
          if (isAlreadyInvalid(ref.targetId)) {
            addError(
              node,
              ref.line,
              'broken-ref',
              `knowledge.${ref.key} target '${ref.label}' does not resolve to an admitted record in @workspace ${ref.ownerName}'s ${ref.access} scope (refused).`,
            );
            changed = true;
          }
        }
      }
    }
    const cycleVisited = new Set<string>();
    for (const node of workKinds) {
      if (isAlreadyInvalid(node.identity) || cycleVisited.has(node.identity)) continue;
      const pathIds: string[] = [];
      const indexById = new Map<string, number>();
      const nextEdgeLine = new Map<string, number>();
      let cursor: string | undefined = node.identity;
      while (cursor !== undefined) {
        if (isAlreadyInvalid(cursor) || cycleVisited.has(cursor)) break;
        const seenAt = indexById.get(cursor);
        if (seenAt !== undefined) {
          const cycleMembers = pathIds.slice(seenAt);
          const chainLabel = [...cycleMembers, cycleMembers[0]!].join(' -> ');
          for (const memberId of cycleMembers) {
            const memberNode = graph.nodes.get(memberId)!;
            addError(
              memberNode,
              nextEdgeLine.get(memberId) ?? memberNode.source.line,
              'invalid-supersedes-cycle',
              `supersedes cycle detected (${chainLabel}); remove the cyclic supersede edge.`,
            );
          }
          changed = true;
          break;
        }
        indexById.set(cursor, pathIds.length);
        pathIds.push(cursor);
        const next: { readonly target: Node; readonly line: number } | undefined = candidateEdges
          .get(cursor)
          ?.find((e) => !isAlreadyInvalid(e.target.identity));
        if (next === undefined) break;
        nextEdgeLine.set(cursor, next.line);
        cursor = next.target.identity;
      }
      for (const id of pathIds) cycleVisited.add(id);
    }
    const hasCandidateSuperseder = new Set<string>();
    for (const node of workKinds) {
      if (isAlreadyInvalid(node.identity)) continue;
      const owner = ownerByKind.get(node.identity);
      const validEdges = candidateEdges.get(node.identity);
      if (owner === undefined || validEdges === undefined) continue;
      for (const entry of validEdges) {
        const targetOwner = ownerByKind.get(entry.target.identity);
        if (targetOwner !== undefined && owner.identity === targetOwner.identity) {
          hasCandidateSuperseder.add(entry.target.identity);
        }
      }
    }
    for (const node of workKinds) {
      if (isAlreadyInvalid(node.identity)) continue;
      if (!hasCandidateSuperseder.has(node.identity) && pendingScopeErrors.has(node.identity)) {
        flushPendingScopeErrors(node.identity);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Phase B: duplicate (owner.workspace, owner.local-id) check across structurally valid kinds (including retired kinds).
  // Already-invalid kinds (Phase A/C1/A2 or pre-existing DB schema/graph refusals) are excluded so one malformed record
  // cannot revoke a valid sibling sharing its local-id.
  const byOwnerLocal = new Map<string, Node[]>();
  for (const node of workKinds) {
    if (isAlreadyInvalid(node.identity)) continue;
    const owner = ownerByKind.get(node.identity);
    const localId = localIdByKind.get(node.identity);
    if (owner === undefined || localId === undefined) continue;
    const key = `${owner.identity}\0${localId}`;
    const bucket = byOwnerLocal.get(key) ?? [];
    bucket.push(node);
    byOwnerLocal.set(key, bucket);
  }
  for (const bucket of byOwnerLocal.values()) {
    if (bucket.length < 2) continue;
    const sorted = [...bucket].sort((a, b) => compare(a.identity, b.identity));
    const owner = ownerByKind.get(sorted[0]!.identity)!;
    const localId = localIdByKind.get(sorted[0]!.identity)!;
    for (const node of sorted) {
      const others = sorted
        .filter((other) => other.identity !== node.identity)
        .map((other) => `${other.identity} (${other.source.path}:${other.source.line})`)
        .join(', ');
      addError(
        node,
        localIdLineByKind.get(node.identity) ?? node.source.line,
        'duplicate-local-id',
        `@workspace ${owner.name} has duplicate work-kind local-id '${localId}' colliding with ${others}; keep one record per (workspace, local-id) or supersede with a distinct local-id.`,
      );
    }
  }

  // Phase C2: record surviving supersedes edges into `supersededTargetOf` and `supersedersByTarget` ONLY for nodes
  // remaining valid after Pass C1, Phase A2 and Phase B, then reject branching forks over surviving targets.
  const supersededTargetOf = new Map<string, { readonly target: Node; readonly line: number }>();
  const supersedersByTarget = new Map<string, { readonly node: Node; readonly line: number }[]>();
  for (const node of workKinds) {
    if (isAlreadyInvalid(node.identity)) continue;
    const validEdges = candidateEdges.get(node.identity);
    if (validEdges === undefined) continue;
    for (const entry of validEdges) {
      supersededTargetOf.set(node.identity, entry);
      if (!isAlreadyInvalid(entry.target.identity)) {
        const list = supersedersByTarget.get(entry.target.identity) ?? [];
        list.push({ node, line: entry.line });
        supersedersByTarget.set(entry.target.identity, list);
      }
    }
  }

  // Branching (fork): multiple otherwise-valid same-owner work-kinds superseding the same surviving target.
  for (const [targetId, superseders] of supersedersByTarget) {
    if (superseders.length < 2) continue;
    const sorted = [...superseders].sort((a, b) => compare(a.node.identity, b.node.identity));
    for (const entry of sorted) {
      const others = sorted
        .filter((o) => o.node.identity !== entry.node.identity)
        .map((o) => o.node.identity)
        .join(', ');
      addError(
        entry.node,
        entry.line,
        'invalid-supersedes-branch',
        `multiple @work-kind records supersede ${targetId} (${others}); supersession chains must be linear without forks.`,
      );
    }
  }

  // Phase D: flush deferred `uncomposed-word` and out-of-scope existing `broken-ref` errors for live kinds; retired
  // kinds cleanly superseded by a valid same-owner replacement skip them so dropping an unused system never breaks live
  // successors.
  const retiredIds = new Set<string>();
  const remainingLive = new Set<string>(workKinds.map((n) => n.identity));
  for (;;) {
    let changed = false;
    // Mark any node whose valid (error-free and non-pending-failing) superseder is already finalized as retired.
    for (const node of workKinds) {
      if (retiredIds.has(node.identity)) continue;
      const superseders = supersedersByTarget.get(node.identity);
      if (superseders === undefined || superseders.length !== 1) continue;
      const supId = superseders[0]!.node.identity;
      if (!remainingLive.has(supId) && !isAlreadyInvalid(supId)) {
        retiredIds.add(node.identity);
        remainingLive.delete(node.identity);
        changed = true;
      }
    }
    // Any remaining node with no unique error-free superseder is live: flush its pending scope errors and finalize it.
    for (const id of [...remainingLive]) {
      const superseders = supersedersByTarget.get(id);
      if (superseders !== undefined && superseders.length === 1 && !isAlreadyInvalid(superseders[0]!.node.identity))
        continue;
      flushPendingScopeErrors(id);
      remainingLive.delete(id);
      changed = true;
    }
    if (!changed) break;
  }

  // Phase E: single-pass in-memory cascade of `invalid-supersedes-dangling` so broken chains resolve in one pass
  // without repeated graph rebuilds in the DB admission fixpoint.
  for (;;) {
    let cascaded = false;
    for (const [nodeId, { target, line }] of supersededTargetOf) {
      if (findingsByScope.has(nodeId) || !isAlreadyInvalid(target.identity)) continue;
      const node = graph.nodes.get(nodeId)!;
      addError(
        node,
        line,
        'invalid-supersedes-dangling',
        `supersedes target ${target.identity} failed admission; repair ${target.identity} or remove the edge.`,
      );
      cascaded = true;
    }
    if (!cascaded) break;
  }

  return [...findingsByScope.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([scope, findings]) => assess(WORK_KIND_CHECK, scope, findings));
}

/**
 * WORKSPACE-PURPOSE (`#152`): advisory warning checks for authored `@workspace` records under the upgraded
 * workspace schema (one that declares a `purpose` section). Never refuses admission and leaves workspaces pinned to
 * older schemas without `purpose` unaffected.
 */
export function workspacePurposeAssessments(graph: Graph, context: WorkKindContext = {}): readonly Assessment[] {
  const workspaceSchema = graph.registry.schemas.get('workspace');
  if (workspaceSchema === undefined || !workspaceSchema.sections.some((s) => s.name === 'purpose')) {
    return [];
  }

  const allNodes = [...graph.nodes.values()];
  const nonRuntimeNodes = allNodes.filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const workspaces = nonRuntimeNodes.filter(isAuthoredWorkspace).sort((a, b) => compare(a.identity, b.identity));
  if (workspaces.length === 0) return [];

  const publicWorkKind = isPublicWorkKind(graph);
  const declared = context.declared ?? computeDeclaredRoots(graph);
  const allAuthoredRoots = new Set(declared.filter((d) => d.placement === 'authored').map((d) => d.root));
  const ownAuthoredRootsOf = (wsId: string): ReadonlySet<string> =>
    new Set(declared.filter((d) => d.workspace === wsId && d.placement === 'authored').map((d) => d.root));

  // Count admitted non-runtime public workspace-system @work-kind records per owner workspace.
  const admittedKindsByWorkspace = new Map<string, number>();
  if (publicWorkKind) {
    for (const id of graph.byDiscriminator.get('work-kind') ?? []) {
      const kind = graph.nodes.get(id)!;
      if (kind.system !== 'workspace-system' || kind.band === 0 || kind.placement.kind === 'runtime') continue;
      const ownerField = singleRef(kind, 'owner', 'workspace');
      if (ownerField === undefined) continue;
      const res = resolveTarget(ownerField.ref, graph.registry, nonRuntimeNodes);
      if (res.kind !== 'resolved') continue;
      admittedKindsByWorkspace.set(res.target.identity, (admittedKindsByWorkspace.get(res.target.identity) ?? 0) + 1);
    }
  }

  const knownWorkspaceIds = new Set<string>(
    nonRuntimeNodes
      .filter((n) => n.discriminator === 'workspace' && n.system === 'workspace-system')
      .map((n) => n.identity),
  );
  for (const entry of context.unadmitted ?? []) {
    if (entry.word !== 'workspace') continue;
    if (entry.identity !== undefined && entry.identity.startsWith('workspace-system/')) {
      knownWorkspaceIds.add(entry.identity);
    } else if (entry.identity === undefined && entry.name !== undefined && entry.name.length > 0) {
      knownWorkspaceIds.add(`workspace-system/definition/workspace/${entry.name.toLowerCase()}`);
    }
  }
  const hasUnadmittedWorkKindIn = (ws: Node): boolean => {
    const unadmitted = context.unadmitted ?? [];
    if (unadmitted.length === 0) return false;
    const ownRoots = ownAuthoredRootsOf(ws.identity);
    return unadmitted.some((entry) => {
      if (entry.band !== 100) return false;
      if (entry.word !== 'work-kind') return false;
      if (entry.identity !== undefined && !entry.identity.startsWith('workspace-system/')) return false;
      // Honor claimed ownerWorkspace when it names any known (admitted or refused) workspace so another workspace's
      // refused kind (including a refused nested workspace's kind) never masks `ws`'s missing-kinds warning; fall back
      // to the file's declared root only for nonexistent typos such as `@workspace ghost`.
      if (
        entry.ownerWorkspace !== undefined &&
        knownWorkspaceIds.has(entry.ownerWorkspace) &&
        entry.ownerWorkspace !== ws.identity
      ) {
        return false;
      }
      const entryPath = posix(entry.path);
      if (entryPath.startsWith('.ia/src/systems/') || entryPath.startsWith('.ia/src/floor/')) return false;
      const longest = declared.find((d) => d.placement === 'authored' && reaches(d.root, entryPath))?.root;
      if (ownRoots.size > 0) return longest !== undefined && ownRoots.has(longest);
      return longest === undefined || !allAuthoredRoots.has(longest);
    });
  };

  const findings: Finding[] = [];
  for (const ws of workspaces) {
    const purposeSections = ws.sections.filter((s) => s.name === 'purpose');
    if (purposeSections.length > 1) {
      // Blocking COMP-WORK-KIND already diagnoses duplicate purpose sections.
      continue;
    }
    const hasPurposeSection = purposeSections.length === 1;
    const saysField = singleTextField(ws, 'purpose', 'says');
    const isPlaceholder = hasPurposeSection && saysField !== undefined && isPurposePlaceholder(saysField.text);
    const isBlank = hasPurposeSection && saysField !== undefined && saysField.text.trim().length === 0;
    const hasGenuinePurpose = hasPurposeSection && saysField !== undefined && !isBlank && !isPlaceholder;
    const admittedKinds = admittedKindsByWorkspace.get(ws.identity) ?? 0;

    if (!hasPurposeSection) {
      if (admittedKinds > 0) {
        findings.push(
          makeFinding(
            WORKSPACE_PURPOSE_CODE,
            'warning',
            ws,
            ws.source.line,
            'kinds-without-purpose',
            `@workspace ${ws.name} owns ${admittedKinds} @work-kind record(s) but has no purpose section; its kinds were validated, and it stays excluded from semantic routing until a purpose section with purpose.says is authored.`,
          ),
        );
      } else {
        findings.push(
          makeFinding(
            WORKSPACE_PURPOSE_CODE,
            'warning',
            ws,
            ws.source.line,
            'purpose-missing',
            `@workspace ${ws.name} has no purpose section; add a purpose section with purpose.says stating what this workspace exists to own to enable intent routing.`,
          ),
        );
      }
      continue;
    }

    // Warn on blank optional purpose fields without excluding @workspace or stopping unrelated commands.
    for (const key of ['select-when', 'avoid-when'] as const) {
      for (const field of fields(ws, 'purpose', key)) {
        const text = scalarText(field.value);
        if (text !== undefined && text.trim().length === 0) {
          findings.push(
            makeFinding(
              WORKSPACE_PURPOSE_CODE,
              'warning',
              ws,
              field.span.line,
              'purpose-blank-field',
              `@workspace ${ws.name} purpose.${key} is blank; write a plain condition or remove the optional field.`,
            ),
          );
        }
      }
    }

    if (isBlank) {
      findings.push(
        makeFinding(
          WORKSPACE_PURPOSE_CODE,
          'warning',
          ws,
          saysField!.line,
          'purpose-blank',
          `@workspace ${ws.name} purpose.says is blank; write a plain statement of what this workspace exists to own (excluded from routing until authored).`,
        ),
      );
      if (admittedKinds > 0) {
        findings.push(
          makeFinding(
            WORKSPACE_PURPOSE_CODE,
            'warning',
            ws,
            ws.source.line,
            'kinds-without-purpose',
            `@workspace ${ws.name} owns ${admittedKinds} @work-kind record(s) while purpose.says is blank; write a nonblank purpose.says before enabling routing.`,
          ),
        );
      }
      continue;
    }

    if (isPlaceholder) {
      findings.push(
        makeFinding(
          WORKSPACE_PURPOSE_CODE,
          'warning',
          ws,
          saysField!.line,
          'purpose-placeholder',
          `@workspace ${ws.name} purpose.says still holds the starter placeholder '${PURPOSE_UNSET_PLACEHOLDER}'; replace it with a plain statement of what this workspace exists to own (excluded from routing until replaced).`,
        ),
      );
      if (admittedKinds > 0) {
        findings.push(
          makeFinding(
            WORKSPACE_PURPOSE_CODE,
            'warning',
            ws,
            ws.source.line,
            'kinds-without-purpose',
            `@workspace ${ws.name} owns ${admittedKinds} @work-kind record(s) while purpose.says is still the unset placeholder; replace '${PURPOSE_UNSET_PLACEHOLDER}' before enabling routing.`,
          ),
        );
      }
      continue;
    }

    if (publicWorkKind && hasGenuinePurpose && admittedKinds === 0 && !hasUnadmittedWorkKindIn(ws)) {
      findings.push(
        makeFinding(
          WORKSPACE_PURPOSE_CODE,
          'warning',
          ws,
          purposeSections[0]!.span.line,
          'work-kinds-missing',
          `@workspace ${ws.name} declares a purpose but owns no @work-kind records yet; it stays readable for orientation until at least one @work-kind is authored.`,
        ),
      );
    }
  }

  return findings.length === 0 ? [] : [assess(WORKSPACE_PURPOSE_CHECK, 'graph', findings)];
}
