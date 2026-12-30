import { FLOOR_REGISTRATIONS, indexedResolver, isArtifactSet, isPlacementKind } from '@inventarch/language';
import type { CompiledField, CompiledValue, EdgeReference, Resolution } from '@inventarch/language';
import { canonicalRoot, reaches } from '@inventarch/graph';
import type { Graph, Node } from '@inventarch/graph';
import { SEVERITY_ORDER, canonSeverity, lawSeverity } from './canon/laws.js';
import { CAPABILITY_SERVES_CHECK, KIT_PRECEDENCE_CHECK, WORK_BINDING_CHECK, WORK_COMPAT_CHECK } from './check-ids.js';
import { fields, textField } from './graph-checks.js';
import { assess } from './types.js';
import type { Assessment, CompCode, EvidenceCode, Finding } from './types.js';
import type { WorkKindContext, WorkKindDeclaredRoot, WorkKindMembershipRow } from './workspace-purpose.js';

export const CAPABILITY_SERVES_CODE = 'IA-COMP-CAPABILITY-SERVES' as const;
export const WORK_BINDING_CODE = 'IA-COMP-WORK-BINDING' as const;
export const WORK_BINDING_SUPERSEDED_CODE = 'IA-COMP-WORK-BINDING-SUPERSEDED' as const;
export const WORK_COMPAT_CODE = 'IA-COMP-WORK-COMPAT' as const;
export const WORK_COMPAT_UNCHECKED_CODE = 'IA-COMP-WORK-COMPAT-UNCHECKED' as const;
export const KIT_RULE_CONFLICT_CODE = 'IA-COMP-KIT-RULE-CONFLICT' as const;

export type HostKind = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'grok';
const HOST_MARKERS: ReadonlySet<string> = new Set<HostKind>(['claude', 'codex', 'antigravity', 'gemini', 'grok']);
const READ_ONLY_EFFECTS: ReadonlySet<string> = new Set(['read', 'observe', 'verify']);
const READ_ONLY_ARTIFACT_SETS: ReadonlySet<string> = new Set(['inquiry', 'evidence']);

/** The eleven foundation systems shipped inside `inventarch/language`. */
const LANGUAGE_PACKAGE_SYSTEMS: ReadonlySet<string> = new Set([
  'agent-composition-system',
  'agent-system',
  'authoring-system',
  'compliance-system',
  'governance-system',
  'hook-authoring-system',
  'learning-system',
  'session-system',
  'template-system',
  'work-system',
  'workspace-system',
]);

/** Pure host/environment facts supplied to `COMP-WORK-COMPAT` (zero ambient filesystem I/O inside compliance). */
export interface WorkspaceFacts {
  readonly hasGitTree?: boolean;
  readonly host?: HostKind;
}

export interface WorkBindingContext extends WorkKindContext {
  readonly workspaceFacts?: WorkspaceFacts;
}

/** Three-layer governance rule precedence (`#155`): Layer 1 (`system`) > Layer 2 (`workspace-root`) > Layer 3 (`kit-adopted`). */
export type RuleLayer = 'system' | 'workspace-root' | 'kit-adopted';

export interface ScopedWorkKindRules {
  readonly workKindIdentity: string;
  readonly boundKitRoots: readonly string[];
  readonly system: readonly Node[];
  readonly workspaceRoot: readonly Node[];
  readonly kitAdopted: readonly Node[];
  readonly excludedKitRules: readonly Node[];
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const posix = (path: string): string => path.replaceAll('\\', '/');
const SOURCE_ENTRY = /^(.+) @([a-z]+)$/;
const CANON_LAWS = /^(?:\.ia\/distributions\/store\/[0-9a-f]{64}\/)?\.ia\/src\/systems\/[^/]+\/records\/canon\//;
const STORE_KIT_PREFIX =
  /^(\.ia\/(?:(?:adopted|open)\/[a-z][a-z0-9-]*|distributions\/store)\/[a-f0-9]{64})\/\.ia\/src\//;
const SYSTEM_MEMBER_RE =
  /^(\.ia\/(?:(?:(?:adopted|open)\/[a-z][a-z0-9-]*|distributions\/store)\/[a-f0-9]{64}\/\.ia\/)?src\/systems\/([^/]+))\//;
const NESTED_SYSTEM_MEMBER_RE = /^((?!\.ia\/)(?:[^/]+\/)+\.ia\/src\/systems\/([^/]+))\//;

type FastResolve = (ref: EdgeReference, expectedDiscriminator?: string) => Node | undefined;

function createFastResolver(graph: Graph, nonRuntimeNodes: readonly Node[]): FastResolve {
  const resolveRef: (ref: EdgeReference) => Resolution<Node> = indexedResolver(graph.registry, nonRuntimeNodes);
  return (ref: EdgeReference, expectedDiscriminator?: string): Node | undefined => {
    if (expectedDiscriminator !== undefined && ref.kind === 'ref' && ref.discriminator !== expectedDiscriminator) {
      return undefined;
    }
    const res = resolveRef(ref);
    if (res.kind !== 'resolved') return undefined;
    const node = graph.nodes.get(res.target.identity);
    if (node === undefined || node.band === 0 || node.placement.kind === 'runtime') return undefined;
    if (expectedDiscriminator !== undefined && node.discriminator !== expectedDiscriminator) return undefined;
    return node;
  };
}

function sourceTree(path: string): string {
  const norm = posix(path);
  const at = norm.indexOf('/.ia/src/');
  return norm.startsWith('.ia/src/') || at < 0 ? '' : norm.slice(0, at);
}

function systemMemberRoot(path: string): string | undefined {
  const norm = posix(path);
  const match = SYSTEM_MEMBER_RE.exec(norm) ?? NESTED_SYSTEM_MEMBER_RE.exec(norm);
  return match?.[1];
}

function systemNameOfPath(path: string): string | undefined {
  const norm = posix(path);
  const match = SYSTEM_MEMBER_RE.exec(norm) ?? NESTED_SYSTEM_MEMBER_RE.exec(norm);
  return match?.[2];
}

function isLanguagePackageRule(node: Node): boolean {
  if (node.band === 10 || node.placement.kind === 'floor') return true;
  if (node.band !== 90) return false;
  const sys = systemNameOfPath(node.source.path);
  return sys !== undefined && LANGUAGE_PACKAGE_SYSTEMS.has(sys);
}

function kitRootOf(node: Node): string | undefined {
  const norm = posix(node.source.path);
  const storeMatch = STORE_KIT_PREFIX.exec(norm);
  if (storeMatch !== null) return storeMatch[1];
  const sysMatch = SYSTEM_MEMBER_RE.exec(norm) ?? NESTED_SYSTEM_MEMBER_RE.exec(norm);
  if (sysMatch !== null && (node.band === 90 || node.band === 50)) return sysMatch[1];
  return undefined;
}

/**
 * Only enforce work-kind binding schemas (`binding.workspace`, `binding.work`) when the admitted `@schema
 * execution-binding` actually declares `binding.work` (language >= 3.5.0). Workspaces on language <= 3.4.0 may use
 * custom `binding.kind work` records without those fields and must keep validating cleanly.
 */
export function executionBindingSchemaSupportsWork(graph: Graph): boolean {
  const reg = graph.registry.registrations.get('execution-binding');
  const schema = reg === undefined ? undefined : graph.registry.schemas.get(reg.schema);
  return schema !== undefined && schema.fields.some((f) => f.section === 'binding' && f.key === 'work');
}

function computeDeclaredRoots(graph: Graph): readonly WorkKindDeclaredRoot[] {
  const out: WorkKindDeclaredRoot[] = [];
  for (const identity of graph.byDiscriminator.get('workspace') ?? []) {
    const node = graph.nodes.get(identity)!;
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

function admittedFloorDialectWords(graph: Graph): ReadonlySet<string> {
  const out = new Set<string>();
  for (const floorReg of FLOOR_REGISTRATIONS) {
    if (graph.nodes.has(`floor/contract/head/${floorReg.keyword}`)) {
      out.add(floorReg.keyword);
    }
  }
  return out;
}

function composedSystemsOf(workspace: Node, resolveNode: FastResolve): ReadonlySet<string> {
  const systems = new Set<string>();
  for (const { ref } of listRefs(workspace, 'composition', 'systems')) {
    const sys = resolveNode(ref, 'system');
    if (sys !== undefined) systems.add(sys.name);
  }
  return systems;
}

function allowedWordsForWorkspace(workspace: Node, graph: Graph, resolveNode: FastResolve): ReadonlySet<string> {
  const composed = composedSystemsOf(workspace, resolveNode);
  const allowed = new Set<string>(admittedFloorDialectWords(graph));
  for (const [keyword, registration] of graph.registry.registrations) {
    if (composed.has(registration.system)) allowed.add(keyword);
  }
  return allowed;
}

function allowedWordsForCapability(capability: Node, graph: Graph, resolveNode: FastResolve): ReadonlySet<string> {
  const systems = new Set<string>();
  const ownerSys = graph.nodes.get(`floor/definition/system/${capability.system}`);
  if (ownerSys !== undefined) {
    systems.add(ownerSys.name);
    for (const section of ownerSys.sections) {
      if (section.name !== 'requires') continue;
      for (const item of section.fields) {
        const text = 'key' in item ? item.key : item.item.kind === 'scalar' ? item.item.text : undefined;
        if (text !== undefined) systems.add(text);
      }
    }
  }
  for (const { ref } of listRefs(capability, 'serves', 'requires-systems')) {
    const sys = resolveNode(ref, 'system');
    if (sys !== undefined) systems.add(sys.name);
  }
  if (systemMemberRoot(capability.source.path) === undefined && capability.band !== 0) {
    for (const wsId of graph.byDiscriminator.get('workspace') ?? []) {
      const ws = graph.nodes.get(wsId)!;
      if (ws.band === capability.band && sourceTree(ws.source.path) === sourceTree(capability.source.path)) {
        for (const s of composedSystemsOf(ws, resolveNode)) systems.add(s);
      }
    }
  }
  const allowed = new Set<string>(admittedFloorDialectWords(graph));
  for (const [keyword, registration] of graph.registry.registrations) {
    if (systems.has(registration.system)) allowed.add(keyword);
  }
  return allowed;
}

function makeFinding(
  code: CompCode | EvidenceCode,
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

function makeClosureChecker(
  declared: readonly WorkKindDeclaredRoot[],
  rootOf: ReadonlyMap<string, string>,
): (record: Node, owner: Node) => boolean {
  const ownAuthoredRootsByWorkspace = new Map<string, Set<string>>();
  for (const d of declared) {
    if (d.placement !== 'authored') continue;
    let set = ownAuthoredRootsByWorkspace.get(d.workspace);
    if (!set) {
      set = new Set<string>();
      ownAuthoredRootsByWorkspace.set(d.workspace, set);
    }
    set.add(d.root);
  }
  return (record: Node, owner: Node): boolean => {
    if (record.band !== 100 || record.placement.kind !== 'authored') return false;
    if (owner.band !== 100 || owner.placement.kind !== 'authored') return false;
    const recRoot = rootOf.get(record.identity);
    const ownerRoot = rootOf.get(owner.identity);
    if (recRoot === undefined || ownerRoot === undefined) return false;
    const ownRoots = ownAuthoredRootsByWorkspace.get(owner.identity);
    if (ownRoots !== undefined && ownRoots.size > 0) return ownRoots.has(recRoot);
    const recSys = systemMemberRoot(record.source.path);
    const ownerSys = systemMemberRoot(owner.source.path);
    return recRoot === ownerRoot && recSys === ownerSys;
  };
}

/**
 * Compute valid same-owner `@work-kind` supersession maps (only counting replacing `@work-kind` records that reside
 * inside `owner`'s authored closure and are NOT already refused via `priorRefused`, so a rogue foreign or refused
 * replacing record cannot retire a live `@work-kind` or revoke its valid binding).
 */
function workKindSupersessionMaps(
  graph: Graph,
  resolveNode: FastResolve,
  inAuthoredClosure: (record: Node, owner: Node) => boolean,
  priorRefused?: ReadonlySet<string>,
): {
  readonly retired: ReadonlySet<string>;
  readonly supersedesMap: ReadonlyMap<string, readonly string[]>;
} {
  const retired = new Set<string>();
  const supersedesMap = new Map<string, string[]>();
  for (const wkId of graph.byDiscriminator.get('work-kind') ?? []) {
    if (priorRefused?.has(wkId)) continue;
    const wk = graph.nodes.get(wkId)!;
    if (wk.band !== 100 || wk.placement.kind !== 'authored' || wk.system !== 'workspace-system') continue;
    const wkOwnerRef = singleRef(wk, 'owner', 'workspace');
    const wkOwner = wkOwnerRef === undefined ? undefined : resolveNode(wkOwnerRef.ref, 'workspace');
    if (wkOwner === undefined || !inAuthoredClosure(wk, wkOwner)) continue;
    for (const edge of wk.edges) {
      if (edge.predicate !== 'supersede' || edge.direction !== 'out') continue;
      const target = resolveNode(edge.reference, 'work-kind');
      if (target === undefined || target.system !== 'workspace-system' || target.identity === wk.identity) continue;
      const targetOwnerRef = singleRef(target, 'owner', 'workspace');
      const targetOwner = targetOwnerRef === undefined ? undefined : resolveNode(targetOwnerRef.ref, 'workspace');
      if (targetOwner !== undefined && targetOwner.identity === wkOwner.identity) {
        retired.add(target.identity);
        const list = supersedesMap.get(wk.identity) ?? [];
        list.push(target.identity);
        supersedesMap.set(wk.identity, list);
      }
    }
  }
  return { retired, supersedesMap };
}

function workKindReplaces(
  newerWorkKindId: string,
  olderWorkKindId: string,
  supersedesMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (newerWorkKindId === olderWorkKindId) return true;
  const visited = new Set<string>([newerWorkKindId]);
  const queue: string[] = [newerWorkKindId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of supersedesMap.get(cur) ?? []) {
      if (next === olderWorkKindId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * COMP-CAPABILITY-SERVES (`#153`): blocking structural and semantic validation of optional `serves` sections on
 * `@capability` records (CS1–CS6). Capabilities omitting `serves` remain admissible and are checked as `unchecked`
 * by `COMP-WORK-COMPAT`.
 */
export function validateCapabilityServes(graph: Graph): readonly Assessment[] {
  const rawCapIds = graph.byDiscriminator.get('capability');
  if (rawCapIds === undefined || rawCapIds.length === 0) return Object.freeze([]);
  const nonRuntimeNodes = [...graph.nodes.values()].filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const resolveNode = createFastResolver(graph, nonRuntimeNodes);
  const capIds = [...rawCapIds].sort(compare);
  const assessments: Assessment[] = [];

  for (const capId of capIds) {
    const cap = graph.nodes.get(capId)!;
    if (cap.band === 0 || cap.placement.kind === 'runtime') continue;
    const servesSections = cap.sections.filter((s) => s.name === 'serves');
    if (servesSections.length === 0) continue;

    const findings: Finding[] = [];
    const addErr = (line: number, trace: string, message: string): void => {
      findings.push(makeFinding(CAPABILITY_SERVES_CODE, 'error', cap, line, trace, message));
    };

    // CS1: single serves block.
    if (servesSections.length > 1) {
      addErr(
        servesSections[1]!.span.line,
        'duplicate-serves',
        `@capability ${cap.name} declares ${servesSections.length} serves sections (first at line ${servesSections[0]!.span.line}); merge them into one serves section.`,
      );
    }

    // CS2: non-blank text fields.
    for (const key of ['transforms', 'produces-artifact-type'] as const) {
      for (const field of fields(cap, 'serves', key)) {
        const text = scalarText(field.value);
        if (text !== undefined && text.trim().length === 0) {
          addErr(field.span.line, 'blank-field', `serves.${key} must be nonblank text.`);
        }
      }
    }

    // CS3: strict produces XOR when any produces-* field is stated.
    const hasWords = statesField(cap, 'serves', 'produces-words');
    const hasArtifactType = statesField(cap, 'serves', 'produces-artifact-type');
    const hasArtifactSet = statesField(cap, 'serves', 'produces-artifact-set');
    const hasAnyArtifact = hasArtifactType || hasArtifactSet;
    const servesLine = servesSections[0]!.span.line;
    if (hasWords && hasAnyArtifact) {
      addErr(
        servesLine,
        'produces-mixed',
        `serves cannot mix produces-words with produces-artifact-type/produces-artifact-set; declare one delivery form.`,
      );
    } else if (hasWords) {
      const words = listTexts(cap, 'serves', 'produces-words');
      if (words.length === 0) {
        const line = fields(cap, 'serves', 'produces-words')[0]?.span.line ?? servesLine;
        addErr(line, 'produces-empty', `serves.produces-words must list at least one word when stated.`);
      }
    } else if (hasAnyArtifact && (!hasArtifactType || !hasArtifactSet)) {
      addErr(
        servesLine,
        'produces-incomplete',
        `serves artifact production requires both produces-artifact-type and produces-artifact-set.`,
      );
    }

    // CS5: blocking typed ref resolution.
    for (const { ref, line } of listRefs(cap, 'serves', 'read-artifact-sets')) {
      const target = resolveNode(ref, 'artifact-set');
      if (target === undefined || !isArtifactSet(target.name)) {
        const label = ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
        addErr(
          line,
          'broken-ref',
          `serves.read-artifact-sets target '${label}' must resolve to an admitted floor @artifact-set.`,
        );
      }
    }
    const prodSetRef = singleRef(cap, 'serves', 'produces-artifact-set');
    if (prodSetRef !== undefined) {
      const target = resolveNode(prodSetRef.ref, 'artifact-set');
      if (target === undefined || !isArtifactSet(target.name)) {
        const label =
          prodSetRef.ref.kind === 'ref'
            ? `@${prodSetRef.ref.discriminator} ${prodSetRef.ref.name}`
            : prodSetRef.ref.identity;
        addErr(
          prodSetRef.line,
          'broken-ref',
          `serves.produces-artifact-set target '${label}' must resolve to an admitted floor @artifact-set.`,
        );
      }
    }
    for (const { ref, line } of listRefs(cap, 'serves', 'requires-systems')) {
      const target = resolveNode(ref, 'system');
      if (target === undefined) {
        const label = ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
        addErr(line, 'broken-ref', `serves.requires-systems target '${label}' must resolve to an admitted @system.`);
      }
    }

    // CS4: Decision A word ownership for serves.reads and serves.produces-words.
    const allowedWords = allowedWordsForCapability(cap, graph, resolveNode);
    for (const key of ['reads', 'produces-words'] as const) {
      for (const { text: word, line } of listTexts(cap, 'serves', key)) {
        if (!allowedWords.has(word)) {
          addErr(
            line,
            'uncomposed-word',
            `serves.${key} word '${word}' is not registered by ${cap.system}, its required systems, serves.requires-systems, or admitted floor dialect {schema, system}.`,
          );
        }
      }
    }

    // CS6: contradictory requires (git-tree + no-git-tree).
    const reqItems = listTexts(cap, 'serves', 'requires');
    const reqSet = new Set(reqItems.map((item) => item.text));
    if (reqSet.has('git-tree') && reqSet.has('no-git-tree')) {
      const line = reqItems[0]?.line ?? servesLine;
      addErr(line, 'contradictory-requires', `serves.requires cannot require both 'git-tree' and 'no-git-tree'.`);
    }

    if (findings.length > 0) {
      assessments.push(assess(CAPABILITY_SERVES_CHECK, cap.identity, findings));
    }
  }

  return Object.freeze(assessments);
}

interface DeferredTargetError {
  readonly line: number;
  readonly trace: string;
  readonly message: string;
}

interface ParsedWorkBindingRecord {
  readonly node: Node;
  readonly workspace?: Node;
  readonly workKind?: Node;
  readonly capability?: Node;
  readonly profile?: Node;
  readonly supersedeEdges: readonly { readonly ref: EdgeReference; readonly line: number }[];
  readonly deferredTargetErrors: readonly DeferredTargetError[];
}

function profileComposesCapability(profile: Node, capabilityId: string, resolveNode: FastResolve): boolean {
  for (const { ref } of listRefs(profile, 'composition', 'capabilities')) {
    const cap = resolveNode(ref, 'capability');
    if (cap?.identity === capabilityId) return true;
  }
  return false;
}

/**
 * COMP-WORK-BINDING (`#154`, Decision B Layer 2): blocking structural, ownership, closure, multiplicity, and
 * supersession validation for `@execution-binding` (`binding.kind work`). Called inside BOTH `db/src/view.ts`
 * (fixpoint admission exclusion) and `compliance/src/report.ts` (`evaluate()`).
 *
 * Validation runs in five isolated phases:
 *   A. Per-record intrinsic/owner/closure checks (skipping installed/mounted non-band-100 example bindings whose
 *      declared workspace belongs to the same non-100 tree; deferring target/profile checks until Phase C).
 *   B. `supersedes` legality, branching, and cycles over Phase-A-valid bindings only (allowing explicit binding
 *      supersession across a same-owner `@work-kind` replacement chain).
 *   C. Flush deferred target/profile checks ONLY on non-retired bindings (deleting an old superseded capability never
 *      invalidates the workspace or its current replacement binding).
 *   D. Retired-work-kind (`WB5b`) and duplicate-live-binding (`WB4`) over Phase-A-valid, non-retired bindings only
 *      (so a foreign/closure-invalid record can never revoke another workspace's valid binding).
 *   E. Single-pass BFS cascade of `supersede-target` across broken chains in memory.
 */
export function validateWorkBindings(graph: Graph, context: WorkBindingContext = {}): readonly Assessment[] {
  const rawBindingIds = graph.byDiscriminator.get('execution-binding');
  if (rawBindingIds === undefined || rawBindingIds.length === 0) return Object.freeze([]);
  if (!executionBindingSchemaSupportsWork(graph)) return Object.freeze([]);

  const allNodes = [...graph.nodes.values()];
  const nonRuntimeNodes = allNodes.filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const resolveNode = createFastResolver(graph, nonRuntimeNodes);
  const declared = context.declared ?? computeDeclaredRoots(graph);
  const rootOf = computeRootMap(allNodes, declared, context.membership);
  const inAuthoredClosure = makeClosureChecker(declared, rootOf);

  const findingsByScope = new Map<string, Finding[]>();
  const addErr = (
    node: Node,
    line: number,
    trace: string,
    message: string,
    code: typeof WORK_BINDING_CODE | typeof WORK_BINDING_SUPERSEDED_CODE = WORK_BINDING_CODE,
  ): void => {
    const list = findingsByScope.get(node.identity) ?? [];
    list.push(makeFinding(code, 'error', node, line, trace, message));
    findingsByScope.set(node.identity, list);
  };

  const bindingIds = [...rawBindingIds].sort(compare);
  const workBindings: ParsedWorkBindingRecord[] = [];
  const bindingById = new Map<string, ParsedWorkBindingRecord>();
  const phaseAFailed = new Set<string>();

  // Phase A: intrinsic fields, workspace/work-kind resolution, closure & owner parity.
  for (const id of bindingIds) {
    const node = graph.nodes.get(id)!;
    if (node.band === 0 || node.placement.kind === 'runtime') continue;
    const kindField = singleTextField(node, 'binding', 'kind');
    const kind = kindField?.text;

    if (kind !== 'work') {
      // Non-work bindings must not declare work-kind binding fields.
      for (const forbidden of ['workspace', 'work'] as const) {
        for (const f of fields(node, 'binding', forbidden)) {
          addErr(
            node,
            f.span.line,
            'non-work-binding-field',
            `binding.${forbidden} is valid only when binding.kind is 'work' (found '${kind ?? 'unset'}').`,
          );
        }
      }
      continue;
    }

    const wsField = singleRef(node, 'binding', 'workspace');
    const workField = singleRef(node, 'binding', 'work');
    const targetField = singleRef(node, 'binding', 'target');
    const profileField = singleRef(node, 'binding', 'profile');
    const bindingLine = node.sections.find((s) => s.name === 'binding')?.span.line ?? node.source.line;

    // Non-band-100 installed/adopted/open bindings are non-live in consumer workspaces without error when:
    //  (a) neither `binding.workspace` nor `binding.work` is stated (legacy <= 3.4.0 kits using `binding.kind work`), or
    //  (b) their declared `binding.workspace` resolves to a workspace in the same non-100 band.
    // Any non-100 binding targeting a band-100 consumer workspace is still refused below as `binding-closure`.
    if (node.band < 100) {
      if (wsField === undefined && workField === undefined) {
        continue;
      }
      if (wsField !== undefined) {
        const ws = resolveNode(wsField.ref, 'workspace');
        if (ws !== undefined && ws.band === node.band) {
          continue;
        }
      }
    }

    let intrinsicError = false;
    const addPhaseAErr = (line: number, trace: string, message: string): void => {
      intrinsicError = true;
      addErr(node, line, trace, message);
    };

    if (wsField === undefined) {
      addPhaseAErr(
        bindingLine,
        'missing-workspace',
        `binding.kind work requires binding.workspace referencing an admitted @workspace.`,
      );
    }
    if (workField === undefined) {
      addPhaseAErr(
        bindingLine,
        'missing-work',
        `binding.kind work requires binding.work referencing an admitted @work-kind.`,
      );
    }

    let workspace: Node | undefined;
    if (wsField !== undefined) {
      workspace = resolveNode(wsField.ref, 'workspace');
      if (workspace === undefined) {
        const label =
          wsField.ref.kind === 'ref' ? `@${wsField.ref.discriminator} ${wsField.ref.name}` : wsField.ref.identity;
        addPhaseAErr(
          wsField.line,
          'missing-workspace',
          `binding.workspace target '${label}' does not resolve to an admitted @workspace.`,
        );
      }
    }

    let workKind: Node | undefined;
    if (workField !== undefined) {
      const resolvedWorkKind = resolveNode(workField.ref, 'work-kind');
      if (resolvedWorkKind === undefined || resolvedWorkKind.system !== 'workspace-system') {
        const label =
          workField.ref.kind === 'ref'
            ? `@${workField.ref.discriminator} ${workField.ref.name}`
            : workField.ref.identity;
        addPhaseAErr(
          workField.line,
          'missing-work',
          `binding.work target '${label}' does not resolve to an admitted workspace-system @work-kind.`,
        );
      } else {
        workKind = resolvedWorkKind;
      }
    }

    // Defer target & profile errors until Phase C so cleanly retired historical bindings stay valid even if their old
    // capability is later removed or dropped from a profile.
    const deferredTargetErrors: DeferredTargetError[] = [];
    if (targetField === undefined) {
      deferredTargetErrors.push({
        line: bindingLine,
        trace: 'missing-target',
        message: `binding.kind work requires binding.target referencing an admitted @capability.`,
      });
    }
    let capability: Node | undefined;
    if (targetField !== undefined) {
      capability = resolveNode(targetField.ref, 'capability');
      if (capability === undefined) {
        const label =
          targetField.ref.kind === 'ref'
            ? `@${targetField.ref.discriminator} ${targetField.ref.name}`
            : targetField.ref.identity;
        deferredTargetErrors.push({
          line: targetField.line,
          trace: 'missing-target',
          message: `binding.target '${label}' does not resolve to an admitted @capability.`,
        });
      }
    }
    let profile: Node | undefined;
    if (profileField !== undefined) {
      profile = resolveNode(profileField.ref, 'agent-profile');
      if (profile === undefined) {
        const label =
          profileField.ref.kind === 'ref'
            ? `@${profileField.ref.discriminator} ${profileField.ref.name}`
            : profileField.ref.identity;
        deferredTargetErrors.push({
          line: profileField.line,
          trace: 'missing-profile',
          message: `binding.profile '${label}' does not resolve to an admitted @agent-profile.`,
        });
      } else if (capability !== undefined && !profileComposesCapability(profile, capability.identity, resolveNode)) {
        deferredTargetErrors.push({
          line: profileField.line,
          trace: 'profile-capability-mismatch',
          message: `binding.profile @agent-profile ${profile.name} does not compose target capability ${capability.name}.`,
        });
      }
    }

    // WB3: band-100 authored closure & owner parity.
    if (workspace !== undefined) {
      if (!inAuthoredClosure(node, workspace)) {
        const wsHasDeclaredRoot = declared.some((r) => r.declarers.includes(workspace.identity));
        const bareHint =
          !wsHasDeclaredRoot && declared.length > 0
            ? ` Declare composition.sources on @workspace ${workspace.name} so its authored root is unambiguous.`
            : '';
        addPhaseAErr(
          wsField?.line ?? node.source.line,
          'binding-closure',
          `@execution-binding ${node.name} must reside at band 100 inside @workspace ${workspace.name}'s authored closure; installed kits or foreign workspaces cannot bind work kinds.${bareHint}`,
        );
      }
      if (workKind !== undefined) {
        const wkOwnerRef = singleRef(workKind, 'owner', 'workspace');
        const wkOwner = wkOwnerRef === undefined ? undefined : resolveNode(wkOwnerRef.ref, 'workspace');
        if (wkOwner === undefined || wkOwner.identity !== workspace.identity) {
          addPhaseAErr(
            workField?.line ?? node.source.line,
            'owner-mismatch',
            `@work-kind ${workKind.name} is owned by ${wkOwner?.identity ?? 'unresolved'}, not binding.workspace ${workspace.identity}; the current owner must author its own explicit work binding.`,
          );
        } else if (!inAuthoredClosure(workKind, workspace)) {
          addPhaseAErr(
            workField?.line ?? node.source.line,
            'work-kind-closure',
            `@work-kind ${workKind.name} lies outside @workspace ${workspace.name}'s band-100 authored closure.`,
          );
        }
      }
    }

    if (intrinsicError) phaseAFailed.add(node.identity);

    const supersedeEdges = node.edges
      .filter((e) => e.predicate === 'supersede' && e.direction === 'out')
      .map((e) => ({ ref: e.reference, line: e.span.line }));
    const parsed: ParsedWorkBindingRecord = {
      node,
      ...(workspace === undefined ? {} : { workspace }),
      ...(workKind === undefined ? {} : { workKind }),
      ...(capability === undefined ? {} : { capability }),
      ...(profile === undefined ? {} : { profile }),
      supersedeEdges,
      deferredTargetErrors,
    };
    workBindings.push(parsed);
    bindingById.set(node.identity, parsed);
  }

  const { retired: retiredWorkKinds, supersedesMap: workKindSupersedes } = workKindSupersessionMaps(
    graph,
    resolveNode,
    inAuthoredClosure,
    context.priorRefused,
  );

  // Phase B: supersedes legality, branching, and cycles over Phase-A-valid bindings only.
  const supersedesTarget = new Map<string, string>(); // newer -> older
  const supersededBy = new Map<string, string[]>(); // older -> [newer...]
  const phaseBFailed = new Set<string>();

  for (const b of workBindings) {
    if (phaseAFailed.has(b.node.identity) || b.supersedeEdges.length === 0) continue;
    if (b.supersedeEdges.length > 1) {
      phaseBFailed.add(b.node.identity);
      addErr(
        b.node,
        b.supersedeEdges[1]!.line,
        'supersede-multiple',
        `@execution-binding ${b.node.name} supersedes ${b.supersedeEdges.length} bindings; at most one prior binding is allowed.`,
      );
      continue;
    }
    const { ref, line } = b.supersedeEdges[0]!;
    const targetNode = resolveNode(ref, 'execution-binding');
    const older = targetNode === undefined ? undefined : bindingById.get(targetNode.identity);
    if (older === undefined || phaseAFailed.has(older.node.identity)) {
      const label = ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
      phaseBFailed.add(b.node.identity);
      addErr(
        b.node,
        line,
        'supersede-target',
        `supersedes target '${label}' must resolve to an admitted work @execution-binding.`,
      );
      continue;
    }
    if (older.node.identity === b.node.identity) {
      phaseBFailed.add(b.node.identity);
      addErr(b.node, line, 'supersede-cycle', `@execution-binding ${b.node.name} cannot supersede itself.`);
      continue;
    }
    const sameWorkspace =
      b.workspace !== undefined && older.workspace !== undefined && b.workspace.identity === older.workspace.identity;
    const compatibleWorkKind =
      b.workKind !== undefined &&
      older.workKind !== undefined &&
      workKindReplaces(b.workKind.identity, older.workKind.identity, workKindSupersedes);
    if (!sameWorkspace || !compatibleWorkKind) {
      phaseBFailed.add(b.node.identity);
      addErr(
        b.node,
        line,
        'supersede-owner-mismatch',
        `@execution-binding ${b.node.name} can only supersede a binding for the same workspace and either the same @work-kind or a @work-kind it replaces.`,
      );
      continue;
    }
    supersedesTarget.set(b.node.identity, older.node.identity);
    const newcomers = supersededBy.get(older.node.identity) ?? [];
    newcomers.push(b.node.identity);
    supersededBy.set(older.node.identity, newcomers);
  }

  for (const [olderId, newcomers] of supersededBy.entries()) {
    if (newcomers.length <= 1) continue;
    for (const id of newcomers) {
      phaseBFailed.add(id);
      const b = bindingById.get(id)!;
      const line = b.supersedeEdges[0]?.line ?? b.node.source.line;
      addErr(
        b.node,
        line,
        'supersede-branch',
        `Branching supersession: multiple bindings (${newcomers.join(', ')}) supersede ${olderId}.`,
      );
    }
  }

  const cyclicBindings = new Set<string>();
  for (const b of workBindings) {
    if (phaseAFailed.has(b.node.identity)) continue;
    const visited = new Set<string>([b.node.identity]);
    let cur = supersedesTarget.get(b.node.identity);
    while (cur !== undefined) {
      if (visited.has(cur)) {
        cyclicBindings.add(b.node.identity);
        phaseBFailed.add(b.node.identity);
        const line = b.supersedeEdges[0]?.line ?? b.node.source.line;
        addErr(b.node, line, 'supersede-cycle', `Cyclic supersession detected on @execution-binding ${b.node.name}.`);
        break;
      }
      visited.add(cur);
      cur = supersedesTarget.get(cur);
    }
  }

  // Retired bindings: superseded by a valid (Phase-A/B-clean, non-cyclic, non-branching) successor that is itself
  // either live with no deferred target/profile errors or cleanly retired by a valid successor further up the chain.
  const retiredBindings = new Set<string>();
  const singleCleanSuccessor = new Map<string, string>();
  for (const [olderId, newcomers] of supersededBy.entries()) {
    if (newcomers.length === 1 && !cyclicBindings.has(newcomers[0]!) && !phaseBFailed.has(newcomers[0]!)) {
      singleCleanSuccessor.set(olderId, newcomers[0]!);
    }
  }
  const retireQueue: string[] = [];
  for (const b of workBindings) {
    const id = b.node.identity;
    if (phaseAFailed.has(id) || phaseBFailed.has(id) || cyclicBindings.has(id)) continue;
    if (!singleCleanSuccessor.has(id) && b.deferredTargetErrors.length === 0) {
      retireQueue.push(id);
    }
  }
  while (retireQueue.length > 0) {
    const newerId = retireQueue.shift()!;
    const olderId = supersedesTarget.get(newerId);
    if (olderId === undefined || singleCleanSuccessor.get(olderId) !== newerId) continue;
    if (retiredBindings.has(olderId)) continue;
    retiredBindings.add(olderId);
    if (!phaseAFailed.has(olderId) && !phaseBFailed.has(olderId) && !cyclicBindings.has(olderId)) {
      retireQueue.push(olderId);
    }
  }

  // Phase C: flush deferred target/profile errors ONLY on non-retired bindings (and Phase-A-failed bindings).
  // Bindings failing Phase C are excluded from Phase D2 multiplicity so a broken target/profile never shadows its own
  // diagnostic with `duplicate-live-binding` or removes an unrelated valid sibling.
  const phaseCFailed = new Set<string>();
  for (const b of workBindings) {
    if (retiredBindings.has(b.node.identity)) continue;
    if (b.deferredTargetErrors.length > 0) {
      phaseCFailed.add(b.node.identity);
      for (const err of b.deferredTargetErrors) {
        addErr(b.node, err.line, err.trace, err.message);
      }
    }
  }

  // Phase D1 (WB5b): refuse any live Phase-A-valid binding targeting a retired @work-kind.
  for (const b of workBindings) {
    if (phaseAFailed.has(b.node.identity) || retiredBindings.has(b.node.identity)) continue;
    if (b.workKind !== undefined && retiredWorkKinds.has(b.workKind.identity)) {
      const line = singleRef(b.node, 'binding', 'work')?.line ?? b.node.source.line;
      addErr(
        b.node,
        line,
        'work-kind-retired',
        `@execution-binding ${b.node.name} targets retired (superseded) @work-kind ${b.workKind.name}; work bindings never auto-follow work-kind supersession. Author a binding for the replacement @work-kind that supersedes @execution-binding ${b.node.name}, or remove this binding.`,
        WORK_BINDING_SUPERSEDED_CODE,
      );
    }
  }

  // Phase D2 (WB4): multiplicity = 1 live binding per live @work-kind over Phase-A/B/C-valid bindings only.
  const liveByWorkKind = new Map<string, ParsedWorkBindingRecord[]>();
  for (const b of workBindings) {
    if (
      phaseAFailed.has(b.node.identity) ||
      phaseBFailed.has(b.node.identity) ||
      phaseCFailed.has(b.node.identity) ||
      retiredBindings.has(b.node.identity)
    )
      continue;
    if (b.workKind === undefined || retiredWorkKinds.has(b.workKind.identity)) continue;
    const list = liveByWorkKind.get(b.workKind.identity) ?? [];
    list.push(b);
    liveByWorkKind.set(b.workKind.identity, list);
  }
  for (const [wkId, group] of liveByWorkKind.entries()) {
    if (group.length <= 1) continue;
    const names = group.map((g) => g.node.name).sort(compare);
    for (const b of group) {
      const line = singleRef(b.node, 'binding', 'work')?.line ?? b.node.source.line;
      addErr(
        b.node,
        line,
        'duplicate-live-binding',
        `Multiple live @execution-binding records (${names.join(', ')}) target ${wkId}; keep exactly one live binding by superseding prior bindings explicitly.`,
      );
    }
  }

  // Phase E: single-pass in-memory BFS cascade along `supersededBy` so deep broken chains fail in 1 DB fixpoint pass.
  const cascadeQueue: string[] = [...findingsByScope.keys()];
  const cascaded = new Set<string>(cascadeQueue);
  while (cascadeQueue.length > 0) {
    const brokenId = cascadeQueue.shift()!;
    for (const dependentId of supersededBy.get(brokenId) ?? []) {
      if (cascaded.has(dependentId)) continue;
      cascaded.add(dependentId);
      const dep = bindingById.get(dependentId)!;
      const line = dep.supersedeEdges[0]?.line ?? dep.node.source.line;
      addErr(
        dep.node,
        line,
        'supersede-target',
        `supersedes target '${brokenId}' is not admitted as a valid work @execution-binding.`,
      );
      cascadeQueue.push(dependentId);
    }
  }

  const assessments: Assessment[] = [];
  for (const [scope, findings] of [...findingsByScope.entries()].sort(([a], [b]) => compare(a, b))) {
    assessments.push(assess(WORK_BINDING_CHECK, scope, findings));
  }
  return Object.freeze(assessments);
}

/**
 * Determine the most specific (longest matching declared authored root) workspaces owning `rawPath`.
 * Used to keep unrestricted mandates tucked inside a sibling workspace from governing unrelated workspaces.
 */
function declaredOwnersOfPath(
  rawPath: string,
  workspaces: readonly Node[],
  declared: readonly WorkKindDeclaredRoot[],
): readonly Node[] {
  const path = posix(rawPath);
  const owners = new Map<string, Node>();
  for (const ws of workspaces) {
    if (posix(ws.source.path) === path) owners.set(ws.identity, ws);
  }

  let bestLen = -1;
  let bestIds = new Set<string>();
  for (const d of declared) {
    if (d.placement !== 'authored') continue;
    if (!reaches(d.root, path)) continue;
    const normLen = posix(d.root).replace(/\/+$/, '').length;
    if (normLen > bestLen) {
      bestLen = normLen;
      bestIds = new Set([d.workspace]);
    } else if (normLen === bestLen) {
      bestIds.add(d.workspace);
    }
  }
  for (const ws of workspaces) {
    if (bestIds.has(ws.identity)) owners.set(ws.identity, ws);
  }
  return [...owners.values()];
}

function isWorkspaceGoverned(
  workspace: Node,
  graph: Graph,
  resolveNode: FastResolve,
  workspaces: readonly Node[],
  declared: readonly WorkKindDeclaredRoot[],
): boolean {
  // Admitted `governed-by @workspace` parent edge on workspace OR outgoing `governs` edge from parent workspace.
  for (const edge of workspace.edges) {
    if (edge.predicate === 'govern' && edge.direction === 'in') {
      const parent = resolveNode(edge.reference, 'workspace');
      if (parent !== undefined && parent.identity !== workspace.identity) return true;
    }
  }
  for (const edge of graph.edges) {
    if (
      edge.predicate === 'govern' &&
      edge.to === workspace.identity &&
      edge.from !== null &&
      edge.from !== workspace.identity
    ) {
      const from = graph.nodes.get(edge.from);
      if (from !== undefined && from.discriminator === 'workspace' && from.band !== 0) return true;
    }
  }
  // Admitted `@mandate` scoping this workspace, or an unrestricted band-100 mandate (no scope/covers) that belongs
  // either to this workspace's own longest-prefix root or sits at repository root outside any child workspace's root.
  for (const mandateId of graph.byDiscriminator.get('mandate') ?? []) {
    const mandate = graph.nodes.get(mandateId)!;
    if (mandate.band === 0 || mandate.placement.kind === 'runtime') continue;
    const scopes = listRefs(mandate, 'authority', 'scope');
    if (scopes.length > 0) {
      for (const { ref } of scopes) {
        const ws = resolveNode(ref, 'workspace');
        if (ws?.identity === workspace.identity) return true;
      }
    } else if (
      mandate.band === 100 &&
      !statesField(mandate, 'authority', 'covers') &&
      sourceTree(mandate.source.path) === sourceTree(workspace.source.path)
    ) {
      const pathOwners = declaredOwnersOfPath(mandate.source.path, workspaces, declared);
      if (pathOwners.length === 0 || pathOwners.some((ws) => ws.identity === workspace.identity)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * COMP-WORK-COMPAT (`#155`): validates compatibility between each live band-100 work `@execution-binding`'s
 * `@work-kind` and target `@capability`. Capabilities omitting `serves` admit with explicit warning
 * `IA-COMP-WORK-COMPAT-UNCHECKED`. Capabilities declaring `serves` are checked for delivery, knowledge availability,
 * required systems, workspace/host `serves.requires` properties (`WorkspaceFacts`), and read-only vs mutating effects.
 */
export function validateWorkCompatibility(graph: Graph, context: WorkBindingContext = {}): readonly Assessment[] {
  const rawBindingIds = graph.byDiscriminator.get('execution-binding');
  if (rawBindingIds === undefined || rawBindingIds.length === 0) return Object.freeze([]);
  if (!executionBindingSchemaSupportsWork(graph)) return Object.freeze([]);

  const allNodes = [...graph.nodes.values()];
  const nonRuntimeNodes = allNodes.filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const resolveNode = createFastResolver(graph, nonRuntimeNodes);
  const declared = context.declared ?? computeDeclaredRoots(graph);
  const rootOf = computeRootMap(allNodes, declared, context.membership);
  const inAuthoredClosure = makeClosureChecker(declared, rootOf);
  const { retired: retiredWorkKinds } = workKindSupersessionMaps(
    graph,
    resolveNode,
    inAuthoredClosure,
    context.priorRefused,
  );
  const workspaces = [...(graph.byDiscriminator.get('workspace') ?? [])]
    .map((id) => graph.nodes.get(id)!)
    .filter((ws) => ws.band !== 0 && ws.placement.kind !== 'runtime');

  // Identify live band-100 work bindings (installed non-band-100 bindings are non-live).
  const bindingIds = [...rawBindingIds].sort(compare);
  const workBindings: Node[] = [];
  const supersededBindings = new Set<string>();
  for (const id of bindingIds) {
    const node = graph.nodes.get(id)!;
    if (node.band !== 100 || node.placement.kind !== 'authored') continue;
    if (singleTextField(node, 'binding', 'kind')?.text !== 'work') continue;
    workBindings.push(node);
    for (const edge of node.edges) {
      if (edge.predicate !== 'supersede' || edge.direction !== 'out') continue;
      const older = resolveNode(edge.reference, 'execution-binding');
      if (older !== undefined && older.identity !== node.identity) supersededBindings.add(older.identity);
    }
  }

  const assessments: Assessment[] = [];
  const allowedCache = new Map<string, ReadonlySet<string>>();
  const composedCache = new Map<string, ReadonlySet<string>>();
  const governedCache = new Map<string, boolean>();

  for (const binding of workBindings) {
    if (supersededBindings.has(binding.identity)) continue;
    const wsRef = singleRef(binding, 'binding', 'workspace');
    const wkRef = singleRef(binding, 'binding', 'work');
    const capRef = singleRef(binding, 'binding', 'target');
    if (wsRef === undefined || wkRef === undefined || capRef === undefined) continue;

    const workspace = resolveNode(wsRef.ref, 'workspace');
    const workKind = resolveNode(wkRef.ref, 'work-kind');
    const capability = resolveNode(capRef.ref, 'capability');
    if (
      workspace === undefined ||
      workKind === undefined ||
      workKind.system !== 'workspace-system' ||
      capability === undefined
    )
      continue;
    if (retiredWorkKinds.has(workKind.identity)) continue;
    if (!inAuthoredClosure(binding, workspace) || !inAuthoredClosure(workKind, workspace)) continue;

    const wkOwnerRef = singleRef(workKind, 'owner', 'workspace');
    const wkOwner = wkOwnerRef === undefined ? undefined : resolveNode(wkOwnerRef.ref, 'workspace');
    if (wkOwner === undefined || wkOwner.identity !== workspace.identity) continue;

    const findings: Finding[] = [];
    const targetLine = capRef.line;
    const addErr = (trace: string, message: string): void => {
      findings.push(makeFinding(WORK_COMPAT_CODE, 'error', binding, targetLine, trace, message));
    };

    const servesSections = capability.sections.filter((s) => s.name === 'serves');
    // WC1: capability omitting serves admits with explicit visible warning.
    if (servesSections.length === 0) {
      findings.push(
        makeFinding(
          WORK_COMPAT_UNCHECKED_CODE,
          'warning',
          binding,
          targetLine,
          'serves-absent',
          `Target @capability ${capability.name} declares no serves section; compatibility with @work-kind ${workKind.name} is unchecked.`,
        ),
      );
      assessments.push(assess(WORK_COMPAT_CHECK, binding.identity, findings));
      continue;
    }

    // WC2: delivery compatibility (strict XOR words vs artifact-type + artifact-set).
    const wkDeliveryWords = listTexts(workKind, 'delivery', 'words').map((item) => item.text);
    const wkArtifactType = singleTextField(workKind, 'delivery', 'artifact-type')?.text;
    const wkArtifactSetRef = singleRef(workKind, 'delivery', 'artifact-set');
    const wkArtifactSet =
      wkArtifactSetRef === undefined ? undefined : resolveNode(wkArtifactSetRef.ref, 'artifact-set');

    const capProducesWords = new Set(listTexts(capability, 'serves', 'produces-words').map((item) => item.text));
    const capArtifactType = singleTextField(capability, 'serves', 'produces-artifact-type')?.text;
    const capArtifactSetRef = singleRef(capability, 'serves', 'produces-artifact-set');
    const capArtifactSet =
      capArtifactSetRef === undefined ? undefined : resolveNode(capArtifactSetRef.ref, 'artifact-set');

    if (wkDeliveryWords.length > 0) {
      const missingWords = wkDeliveryWords.filter((w) => !capProducesWords.has(w));
      if (capProducesWords.size === 0 || missingWords.length > 0) {
        addErr(
          'delivery-mismatch',
          `@capability ${capability.name} does not declare serves.produces-words covering @work-kind ${workKind.name}'s delivery.words [${wkDeliveryWords.join(', ')}] (missing: [${missingWords.join(', ')}]).`,
        );
      }
    } else if (wkArtifactType !== undefined && wkArtifactSet !== undefined) {
      if (
        capArtifactType === undefined ||
        capArtifactSet === undefined ||
        capArtifactType !== wkArtifactType ||
        capArtifactSet.identity !== wkArtifactSet.identity
      ) {
        addErr(
          'delivery-mismatch',
          `@capability ${capability.name} produces (${capArtifactType ?? 'none'}, ${capArtifactSet?.name ?? 'none'}) which does not match @work-kind ${workKind.name}'s delivery (${wkArtifactType}, ${wkArtifactSet.name}).`,
        );
      }
    }

    // WC3: knowledge availability (serves.reads within owner's AllowedWords AND supplied by work-kind reads/read-refs).
    let allowedWords = allowedCache.get(workspace.identity);
    if (allowedWords === undefined) {
      allowedWords = allowedWordsForWorkspace(workspace, graph, resolveNode);
      allowedCache.set(workspace.identity, allowedWords);
    }
    const workKindReadWords = new Set(listTexts(workKind, 'knowledge', 'reads').map((item) => item.text));
    for (const { ref } of listRefs(workKind, 'knowledge', 'read-refs')) {
      const target = resolveNode(ref);
      if (target !== undefined) workKindReadWords.add(target.discriminator);
    }
    for (const { text: word } of listTexts(capability, 'serves', 'reads')) {
      if (!allowedWords.has(word)) {
        addErr(
          'knowledge-unavailable',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) reads word '${word}', which is not in @workspace ${workspace.name}'s composed systems or admitted floor dialect.`,
        );
      } else if (!workKindReadWords.has(word)) {
        addErr(
          'knowledge-unavailable',
          `@capability ${capability.name} reads word '${word}', which @work-kind ${workKind.name} does not supply in knowledge.reads or knowledge.read-refs.`,
        );
      }
    }
    for (const { ref } of listRefs(capability, 'serves', 'read-artifact-sets')) {
      const setNode = resolveNode(ref, 'artifact-set');
      if (setNode === undefined || !isArtifactSet(setNode.name)) {
        const label = ref.kind === 'ref' ? `@${ref.discriminator} ${ref.name}` : ref.identity;
        addErr(
          'knowledge-unavailable',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) reads artifact-set '${label}', which is not an admitted floor @artifact-set.`,
        );
      }
    }

    // WC4: serves.requires-systems must be composed by owner workspace.
    let composedSystems = composedCache.get(workspace.identity);
    if (composedSystems === undefined) {
      composedSystems = composedSystemsOf(workspace, resolveNode);
      composedCache.set(workspace.identity, composedSystems);
    }
    for (const { ref } of listRefs(capability, 'serves', 'requires-systems')) {
      const sys = resolveNode(ref, 'system');
      if (sys === undefined || !composedSystems.has(sys.name)) {
        const label = ref.kind === 'ref' ? (sys?.name ?? ref.name) : ref.identity;
        addErr(
          'missing-required-system',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires system '${label}', which @workspace ${workspace.name} does not compose.`,
        );
      }
    }

    // WC5: serves.requires against explicit WorkspaceFacts.
    const reqs = listTexts(capability, 'serves', 'requires').map((item) => item.text);
    const facts = context.workspaceFacts;
    if (reqs.includes('governed')) {
      let governed = governedCache.get(workspace.identity);
      if (governed === undefined) {
        governed = isWorkspaceGoverned(workspace, graph, resolveNode, workspaces, declared);
        governedCache.set(workspace.identity, governed);
      }
      if (!governed) {
        addErr(
          'requires-governed',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a governed workspace, but @workspace ${workspace.name} has no admitted @mandate or parent workspace.`,
        );
      }
    }
    if (reqs.includes('git-tree')) {
      if (facts?.hasGitTree === undefined) {
        findings.push(
          makeFinding(
            'IA-COMP-NOT-EVALUATED',
            'warning',
            binding,
            targetLine,
            'requires-git-tree',
            `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires 'git-tree', which was not evaluated because WorkspaceFacts.hasGitTree was not supplied (checked by ia validate and runtime activation).`,
          ),
        );
      } else if (!facts.hasGitTree) {
        addErr(
          'requires-git-tree',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a git-tree workspace, which @workspace ${workspace.name} does not satisfy.`,
        );
      }
    }
    if (reqs.includes('no-git-tree')) {
      if (facts?.hasGitTree === undefined) {
        findings.push(
          makeFinding(
            'IA-COMP-NOT-EVALUATED',
            'warning',
            binding,
            targetLine,
            'requires-no-git-tree',
            `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires 'no-git-tree', which was not evaluated because WorkspaceFacts.hasGitTree was not supplied (checked by ia validate and runtime activation).`,
          ),
        );
      } else if (facts.hasGitTree) {
        addErr(
          'requires-no-git-tree',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires a no-git-tree workspace, but WorkspaceFacts.hasGitTree is true.`,
        );
      }
    }
    const hostRequirements = reqs.filter((r) => HOST_MARKERS.has(r));
    if (hostRequirements.length > 0) {
      if (facts?.host === undefined) {
        findings.push(
          makeFinding(
            'IA-COMP-NOT-EVALUATED',
            'warning',
            binding,
            targetLine,
            'requires-host',
            `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires host in [${hostRequirements.join(', ')}], which is evaluated at runtime activation when WorkspaceFacts.host is supplied.`,
          ),
        );
      } else if (!hostRequirements.includes(facts.host)) {
        addErr(
          'requires-host',
          `@capability ${capability.name} (bound to @work-kind ${workKind.name}) requires host in [${hostRequirements.join(', ')}], incompatible with active host '${facts.host}'.`,
        );
      }
    }

    // WC6: read-only capability (empty effects or only read/observe/verify) vs mutating work-kind effect fit.
    const capEffects = listTexts(capability, 'execution', 'effects').map((item) => item.text);
    const isReadOnlyCap = capEffects.length === 0 || capEffects.every((e) => READ_ONLY_EFFECTS.has(e));
    if (isReadOnlyCap) {
      const keepWords = listTexts(workKind, 'knowledge', 'keeps');
      const keepRefs = listRefs(workKind, 'knowledge', 'keep-refs');
      const keepSources = listTexts(workKind, 'knowledge', 'keep-sources');
      const hasMutatingKeeps = keepWords.length > 0 || keepRefs.length > 0 || keepSources.length > 0;
      const isReadOnlyArtifact =
        wkDeliveryWords.length === 0 && wkArtifactSet !== undefined && READ_ONLY_ARTIFACT_SETS.has(wkArtifactSet.name);
      if (hasMutatingKeeps || !isReadOnlyArtifact) {
        const effectLabel = capEffects.length === 0 ? 'none (empty effects)' : `[${capEffects.join(', ')}]`;
        addErr(
          'effects-readonly-mismatch',
          `Read-only @capability ${capability.name} (effects ${effectLabel}) cannot serve mutating @work-kind ${workKind.name}; bind a write-capable capability or declare a read-only inquiry/evidence work-kind with keeps [].`,
        );
      }
    }

    assessments.push(assess(WORK_COMPAT_CHECK, binding.identity, findings));
  }

  return Object.freeze(assessments);
}

/**
 * Classify an admitted governance rule (`@law`, `@convention`, `@principle`) into one of the three precedence layers:
 * - `'system'` (Layer 1, highest): floor (`band === 10`) or installed `inventarch/language` foundation-system rules (`band === 90`).
 * - `'workspace-root'` (Layer 2): band-100 workspace-authored rules, OR kit/mount rules explicitly adopted at workspace root.
 * - `'kit-adopted'` (Layer 3, lowest): third-party installed kit rules (band 90) and open/adopted mounts (band 50) not adopted at workspace root.
 */
export function ruleLayerOf(node: Node, graph: Graph): RuleLayer {
  if (isLanguagePackageRule(node)) return 'system';
  if (node.band === 100) return 'workspace-root';
  for (const edge of graph.edges) {
    if (edge.to !== node.identity || edge.from === null) continue;
    if (edge.predicate !== 'require' && edge.predicate !== 'govern' && edge.predicate !== 'cite') continue;
    const from = graph.nodes.get(edge.from);
    if (from !== undefined && from.discriminator === 'workspace' && from.band === 100) {
      return 'workspace-root';
    }
  }
  return 'kit-adopted';
}

const RULE_WORDS: ReadonlySet<string> = new Set(['law', 'convention', 'principle']);

/**
 * Pure helper (`#155`) that scopes governance rules for a specific `@work-kind`: Layer 1 (`system`) and Layer 2
 * (`workspace-root`) apply unconditionally, while Layer 3 (`kit-adopted`) rules apply ONLY when their kit supplies the
 * capability bound to this `@work-kind` via a live band-100 `@execution-binding`. (Note: enforcement wiring across
 * `evaluate()`/`ia validate` remains tracked on `#155`.)
 */
export function scopeRulesForWorkKind(graph: Graph, workKindIdentity: string): ScopedWorkKindRules {
  const nonRuntimeNodes = [...graph.nodes.values()].filter((n) => n.band !== 0 && n.placement.kind !== 'runtime');
  const resolveNode = createFastResolver(graph, nonRuntimeNodes);
  const superseded = new Set<string>();
  const bindingIds = [...(graph.byDiscriminator.get('execution-binding') ?? [])].sort(compare);
  const liveWorkBindings: Node[] = [];
  for (const id of bindingIds) {
    const node = graph.nodes.get(id)!;
    if (node.band !== 100 || node.placement.kind !== 'authored') continue;
    if (singleTextField(node, 'binding', 'kind')?.text !== 'work') continue;
    liveWorkBindings.push(node);
    for (const edge of node.edges) {
      if (edge.predicate !== 'supersede' || edge.direction !== 'out') continue;
      const older = resolveNode(edge.reference, 'execution-binding');
      if (older !== undefined && older.identity !== node.identity) superseded.add(older.identity);
    }
  }

  const boundKitRoots = new Set<string>();
  for (const binding of liveWorkBindings) {
    if (superseded.has(binding.identity)) continue;
    const wkRef = singleRef(binding, 'binding', 'work');
    const wk = wkRef === undefined ? undefined : resolveNode(wkRef.ref, 'work-kind');
    if (wk?.identity !== workKindIdentity) continue;
    const capRef = singleRef(binding, 'binding', 'target');
    const cap = capRef === undefined ? undefined : resolveNode(capRef.ref, 'capability');
    if (cap === undefined) continue;
    const root = kitRootOf(cap);
    if (root !== undefined) boundKitRoots.add(root);
  }

  const system: Node[] = [];
  const workspaceRoot: Node[] = [];
  const kitAdopted: Node[] = [];
  const excludedKitRules: Node[] = [];

  for (const node of nonRuntimeNodes.sort((a, b) => compare(a.identity, b.identity))) {
    if (!RULE_WORDS.has(node.discriminator)) continue;
    const layer = ruleLayerOf(node, graph);
    if (layer === 'system') {
      system.push(node);
    } else if (layer === 'workspace-root') {
      workspaceRoot.push(node);
    } else {
      const root = kitRootOf(node);
      if (root !== undefined && boundKitRoots.has(root)) {
        kitAdopted.push(node);
      } else {
        excludedKitRules.push(node);
      }
    }
  }

  return Object.freeze({
    workKindIdentity,
    boundKitRoots: Object.freeze([...boundKitRoots].sort(compare)),
    system: Object.freeze(system),
    workspaceRoot: Object.freeze(workspaceRoot),
    kitAdopted: Object.freeze(kitAdopted),
    excludedKitRules: Object.freeze(excludedKitRules),
  });
}

/**
 * COMP-KIT-PRECEDENCE (`#155`): enforces three-layer governance precedence (`system` > `workspace-root` > `kit-adopted`)
 * and D1 no-weakening across rules and suspension improvements:
 * - Layer 3 (`kit-adopted`) weakening Layer 2 (`workspace-root`) emits warning `IA-COMP-OBLIGATION-WEAKENED` (Layer 2 stays in force).
 * - Layer 3 (`kit-adopted`) or Layer 2 (`workspace-root`) weakening, contradicting, or suspending Layer 1 (`system`) refuses with blocking error `IA-COMP-KIT-RULE-CONFLICT`.
 * - Canon law targets already judged by active `CANON-LOCAL-TIGHTEN` (`records/canon/`) keep `CANON-LOCAL-TIGHTEN`'s
 *   advisory severity and `refusesInstallation: false` contract rather than escalating to a blocking installation error.
 */
export function validateKitRulePrecedence(graph: Graph): readonly Assessment[] {
  const hasRules =
    (graph.byDiscriminator.get('law')?.length ?? 0) > 0 ||
    (graph.byDiscriminator.get('convention')?.length ?? 0) > 0 ||
    (graph.byDiscriminator.get('improvement')?.length ?? 0) > 0;
  if (!hasRules) return Object.freeze([]);

  const nonRuntimeNodes = [...graph.nodes.values()]
    .filter((n) => n.band !== 0 && n.placement.kind !== 'runtime')
    .sort((a, b) => compare(a.identity, b.identity));
  const canonTightenActive = canonSeverity(nonRuntimeNodes, 'CANON-LOCAL-TIGHTEN', graph) !== null;

  const citesByFrom = new Map<string, Set<string>>();
  const rootAdoptedTargets = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from === null || edge.to === null) continue;
    if (edge.predicate === 'cite') {
      let set = citesByFrom.get(edge.from);
      if (!set) {
        set = new Set<string>();
        citesByFrom.set(edge.from, set);
      }
      set.add(edge.to);
    }
    if (edge.predicate === 'require' || edge.predicate === 'govern' || edge.predicate === 'cite') {
      const from = graph.nodes.get(edge.from);
      if (from !== undefined && from.discriminator === 'workspace' && from.band === 100) {
        rootAdoptedTargets.add(edge.to);
      }
    }
  }
  const layerCache = new Map<string, RuleLayer>();
  const fastLayer = (node: Node): RuleLayer => {
    const cached = layerCache.get(node.identity);
    if (cached !== undefined) return cached;
    let layer: RuleLayer;
    if (isLanguagePackageRule(node)) {
      layer = 'system';
    } else if (node.band === 100 || rootAdoptedTargets.has(node.identity)) {
      layer = 'workspace-root';
    } else {
      layer = 'kit-adopted';
    }
    layerCache.set(node.identity, layer);
    return layer;
  };

  const findingsByScope = new Map<string, Finding[]>();
  const addFinding = (
    node: Node,
    code: typeof KIT_RULE_CONFLICT_CODE | 'IA-COMP-OBLIGATION-WEAKENED',
    severity: 'error' | 'warning',
    trace: string,
    message: string,
  ): void => {
    const list = findingsByScope.get(node.identity) ?? [];
    list.push(makeFinding(code, severity, node, node.source.line, trace, message));
    findingsByScope.set(node.identity, list);
  };

  for (const node of nonRuntimeNodes) {
    // 1. Governance rules (`@law`, `@convention`) citing higher-layer rules.
    if (node.discriminator === 'law' || node.discriminator === 'convention') {
      const layer = fastLayer(node);
      if (layer === 'system') continue;
      const cited = citesByFrom.get(node.identity);
      if (cited === undefined || cited.size === 0) continue;
      const nodeSeverity = lawSeverity(node);
      const nodeWord = textField(node, 'subject', 'subject-word');

      for (const targetId of [...cited].sort(compare)) {
        const target = graph.nodes.get(targetId);
        if (target === undefined || (target.discriminator !== 'law' && target.discriminator !== 'convention')) continue;
        const targetLayer = fastLayer(target);
        const targetSeverity = lawSeverity(target);
        const targetWord = textField(target, 'subject', 'subject-word');

        const weakerSeverity = SEVERITY_ORDER[nodeSeverity] < SEVERITY_ORDER[targetSeverity];
        const mismatchedWord = targetWord !== undefined && nodeWord !== targetWord;

        // Layer 3 or Layer 2 weakening/contradicting Layer 1 (system) -> blocking refusal IA-COMP-KIT-RULE-CONFLICT,
        // except when CANON-LOCAL-TIGHTEN already owns this canon-law target (advisory, refusesInstallation: false).
        if (targetLayer === 'system' && (weakerSeverity || mismatchedWord)) {
          const judgedByCanonTighten =
            canonTightenActive && target.discriminator === 'law' && CANON_LAWS.test(posix(target.source.path));
          if (!judgedByCanonTighten) {
            addFinding(
              node,
              KIT_RULE_CONFLICT_CODE,
              'error',
              'system-law-conflict',
              `${layer} rule ${node.name} (${nodeSeverity}${nodeWord ? `, word ${nodeWord}` : ''}) contradicts or weakens Layer 1 system rule ${target.name} (${targetSeverity}${targetWord ? `, word ${targetWord}` : ''}).`,
            );
          }
        }

        // Layer 3 (kit-adopted) weakening Layer 2 (workspace-root) -> D1 warning IA-COMP-OBLIGATION-WEAKENED (Layer 2 stays in force).
        if (layer === 'kit-adopted' && targetLayer === 'workspace-root' && (weakerSeverity || mismatchedWord)) {
          addFinding(
            node,
            'IA-COMP-OBLIGATION-WEAKENED',
            'warning',
            'kit-weakens-root',
            `Kit-adopted rule ${node.name} (${nodeSeverity}) cannot weaken Layer 2 workspace-root rule ${target.name} (${targetSeverity}); the workspace-root rule remains in force.`,
          );
        }
      }
    }

    // 2. `@improvement` setting `review.status suspended` against a higher-layer law.
    if (node.discriminator === 'improvement') {
      const status = textField(node, 'review', 'status');
      if (status !== 'suspended') continue;
      const cited = citesByFrom.get(node.identity);
      if (cited === undefined || cited.size === 0) continue;
      const impLayer = fastLayer(node);
      for (const targetId of [...cited].sort(compare)) {
        const target = graph.nodes.get(targetId);
        if (target === undefined || target.discriminator !== 'law') continue;
        const targetLayer = fastLayer(target);
        if (targetLayer === 'system' && impLayer !== 'system') {
          addFinding(
            node,
            KIT_RULE_CONFLICT_CODE,
            'error',
            'system-law-suspended',
            `${impLayer} improvement ${node.name} cannot suspend Layer 1 system law ${target.name}.`,
          );
        } else if (impLayer === 'kit-adopted' && targetLayer === 'workspace-root') {
          addFinding(
            node,
            'IA-COMP-OBLIGATION-WEAKENED',
            'warning',
            'kit-suspends-root',
            `Kit-adopted improvement ${node.name} cannot suspend Layer 2 workspace-root law ${target.name}; the workspace-root law remains in force.`,
          );
        }
      }
    }
  }

  const assessments: Assessment[] = [];
  for (const [scope, findings] of [...findingsByScope.entries()].sort(([a], [b]) => compare(a, b))) {
    assessments.push(assess(KIT_PRECEDENCE_CHECK, scope, findings));
  }
  return Object.freeze(assessments);
}
